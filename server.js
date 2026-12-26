const express = require('express');
const { Pool } = require('pg');
const crypto = require('node:crypto');

const app = express();
const allowedOrigins = new Set(['https://ccindex-html.onrender.com', 'https://central-riberalta.onrender.com']);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-driver-key, x-driver-name, x-customer-phone, x-admin-key');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '8mb' }));
app.use(express.static(__dirname));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);
const cities = new Set(['Riberalta', 'Guayaramerín']);
const adminKey = process.env.ADMIN_KEY;
const driverKey = process.env.DRIVER_KEY;
const ownerPanelKey = process.env.OWNER_PANEL_KEY || adminKey;

async function initDb() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL: configura PostgreSQL para guardar pedidos compartidos.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      service TEXT NOT NULL CHECK (service IN ('Taxi Auto','Taxi Moto','Delivery')),
      city TEXT NOT NULL DEFAULT 'Riberalta',
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      pickup TEXT NOT NULL,
      destination TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Pendiente',
      driver TEXT NOT NULL DEFAULT '',
      fare NUMERIC(12,2),
      commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
      commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      payment_status TEXT NOT NULL DEFAULT 'Pendiente',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT 'Riberalta', ADD COLUMN IF NOT EXISTS fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'Pendiente'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_km NUMERIC(10,3), ADD COLUMN IF NOT EXISTS estimated_fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS actual_km NUMERIC(10,3) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS vehicle_type TEXT`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN commission_rate SET DEFAULT 0, ALTER COLUMN commission_amount SET DEFAULT 0`);
  await pool.query(`UPDATE orders SET commission_rate=0, commission_amount=0`);
  // Compatibilidad con bases de datos creadas por versiones anteriores.
  // La API solo acepta Delivery; se conserva el CHECK ampliado para no romper registros históricos.
  await pool.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_service_check`);
  await pool.query(`ALTER TABLE orders ADD CONSTRAINT orders_service_check CHECK (service IN ('Taxi Auto','Taxi Moto','Delivery'))`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS drivers (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      paid_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS drivers_name_lower_unique ON drivers (LOWER(name))`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (wallet_balance >= 0)`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_type TEXT`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS service_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id BIGSERIAL PRIMARY KEY,
      driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      order_id BIGINT REFERENCES orders(id) ON DELETE SET NULL,
      type TEXT NOT NULL CHECK (type IN ('recarga','servicio')),
      gross_amount NUMERIC(12,2) NOT NULL,
      central_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      balance_change NUMERIC(12,2) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(order_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS recharge_requests (
      id BIGSERIAL PRIMARY KEY,
      driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL CHECK (amount >= 20),
      receipt_data TEXT NOT NULL,
      receipt_mime TEXT NOT NULL CHECK (receipt_mime IN ('image/jpeg','image/png','image/webp')),
      status TEXT NOT NULL DEFAULT 'Pendiente' CHECK (status IN ('Pendiente','Aprobada','Rechazada')),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS driver_payments (
      id BIGSERIAL PRIMARY KEY,
      driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      amount NUMERIC(8,2) NOT NULL CHECK (amount = 20),
      weeks INTEGER NOT NULL DEFAULT 1 CHECK (weeks = 1),
      paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      paid_until TIMESTAMPTZ NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_messages (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      sender_role TEXT NOT NULL CHECK (sender_role IN ('pasajero','conductor')),
      sender_name TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_locations (
      order_id BIGINT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      driver TEXT NOT NULL,
      latitude DOUBLE PRECISION NOT NULL,
      longitude DOUBLE PRECISION NOT NULL,
      accuracy DOUBLE PRECISION,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  console.log('Base de datos lista.');
}

function requireAdmin(req, res, next) {
  if (!adminKey || req.get('x-admin-key') !== adminKey) {
    return res.status(401).json({ error: 'Acceso de administración no autorizado.' });
  }
  next();
}

async function findDriverAccount(name, code) {
  if (!name || !code) return null;
  // Los códigos se generan en mayúsculas; aceptar minúsculas al ingresarlos.
  const normalizedCode = String(code).trim().toUpperCase();
  const codeHash = crypto.createHash('sha256').update(normalizedCode).digest('hex');
  // Comparar nombres sin distinguir tildes (Fernandez/Fernández).
  const result = await pool.query(
    `SELECT id,name,active,paid_until,wallet_balance,vehicle_type,service_types
     FROM drivers
     WHERE LOWER(translate(name,'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN')) =
           LOWER(translate($1,'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN'))
       AND code_hash=$2
     LIMIT 1`,
    [String(name).trim(), codeHash]
  );
  return result.rows[0] || null;
}
async function requireDriver(req, res, next) {
  const name = (req.get('x-driver-name') || '').trim();
  const code = (req.get('x-driver-key') || '').trim();
  if (!name || !code) return res.status(400).json({ error: 'Ingresa tu nombre y tu código personal.' });
  try {
    const account = await findDriverAccount(name, code);
    if (!account && driverKey && code === driverKey) {
      req.driverAccount = { name, active: true, paid: true, legacy: true };
      return next();
    }
    if (!account || !account.active) return res.status(401).json({ error: 'Código de conductor no válido o cuenta desactivada.' });
    req.driverAccount = account;
    next();
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo verificar tu acceso.' }); }
}
function requireOwner(req, res, next) {
  const supplied = req.get('x-admin-key');
  const acceptedKeys = [process.env.CENTRAL_ADMIN_KEY || ownerPanelKey || adminKey].filter(Boolean);
  if (!acceptedKeys.includes(supplied)) return res.status(401).json({ error: 'Clave privada de administración incorrecta.' });
  next();
}

app.get('/api/health', async (_req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.status(503).json({ ok: false, database: false });
    await pool.query('SELECT 1');
    res.json({ ok: true, database: true });
  } catch {
    res.status(503).json({ ok: false, database: false });
  }
});

app.post('/api/fare-quote', async (req,res) => {
  const {service,pickup,destination}=req.body||{};
  if(!['Taxi Auto','Taxi Moto'].includes(service)) return res.status(400).json({error:'La tarifa automática está disponible para Taxi Auto y Taxi Moto.'});
  const parse=(v)=>{const m=String(v||'').match(/^\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*$/);return m?[Number(m[1]),Number(m[2])]:null};
  const a=parse(pickup),b=parse(destination);
  if(!a||!b||Math.abs(a[0])>90||Math.abs(b[0])>90||Math.abs(a[1])>180||Math.abs(b[1])>180) return res.status(400).json({error:'Marca recogida y destino en el mapa.'});
  try{
    const url='https://router.project-osrm.org/route/v1/driving/'+a[1]+','+a[0]+';'+b[1]+','+b[0]+'?overview=false';
    const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
    if(!response.ok) throw new Error('Servicio de rutas no disponible.');
    const data=await response.json();
    if(data.code!=='Ok'||!data.routes?.[0]) throw new Error('No se encontró una ruta por calles.');
    const km=data.routes[0].distance/1000;
    const minimum=service==='Taxi Moto'?10:15, perKm=service==='Taxi Moto'?2:3;
    const fare=minimum+Math.max(0,km-1)*perKm;
    res.json({estimated_km:Number(km.toFixed(3)),estimated_fare:Number(fare.toFixed(2)),currency:'BOB'});
  }catch(err){console.error('Cotización de tarifa:',err);res.status(503).json({error:'No se pudo calcular la ruta por calles. Intenta nuevamente.'});}
});

app.post('/api/orders', async (req, res) => {
  try {
    const { service, city = 'Riberalta', customer, phone, pickup, destination, details = '', estimated_km, estimated_fare } = req.body || {};
    if (!services.has(service)) return res.status(400).json({ error: 'Selecciona un servicio válido.' });
    if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona Riberalta o Guayaramerín.' });
    if (![customer, phone, pickup, destination].every(v => typeof v === 'string' && v.trim())) {
      return res.status(400).json({ error: 'Completa nombre, teléfono, recogida y destino.' });
    }
    const clean = {
      customer: customer.trim(),
      phone: phone.trim(),
      pickup: pickup.trim(),
      destination: destination.trim(),
      details: typeof details === 'string' ? details.trim() : null
    };
    if (clean.customer.length > 100 || clean.phone.length > 30 ||
        clean.pickup.length > 300 || clean.destination.length > 300 ||
        clean.details === null || clean.details.length > 1000) {
      return res.status(400).json({ error: 'Revisa los límites: nombre 100, teléfono 30, direcciones 300 y detalle 1000 caracteres.' });
    }
    const km = Number(estimated_km), quote = Number(estimated_fare);
    const hasQuote = Number.isFinite(km) && km > 0 && km < 500 && Number.isFinite(quote) && quote >= 0 && quote < 100000;
    const result = await pool.query(
      'INSERT INTO orders(service,city,customer,phone,pickup,destination,details,estimated_km,estimated_fare) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,service,city,status,created_at,estimated_km,estimated_fare',
      [service, city, clean.customer, clean.phone, clean.pickup, clean.destination, clean.details, hasQuote ? km : null, hasQuote ? quote : null]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el pedido. Comprueba la conexión del servidor.' });
  }
});

app.get('/api/orders', async (req, res) => {
  try {
    const driverName = (req.get('x-driver-name') || '').trim();
    const driverCode = (req.get('x-driver-key') || '').trim();
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    const { service, status, city } = req.query;
    const where = [];
    const values = [];
    const add = (clause, value) => {
      values.push(value);
      where.push(clause.replace('?', '$' + values.length));
    };

    if (service && !services.has(service)) return res.status(400).json({ error: 'Filtro de servicio no válido.' });
    if (city && !cities.has(city)) return res.status(400).json({ error: 'Filtro de ciudad no válido.' });

    if (driverName) {
      const account = await findDriverAccount(driverName, driverCode);
      const legacy = !account && driverKey && driverCode === driverKey;
      if (!legacy && (!account || !account.active)) return res.status(401).json({ error: 'Código de conductor no válido.' });

      if (account) {
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) {
          return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        }
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') {
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        add('status = ?', String(status));
      }

      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }

    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + ' ORDER BY created_at DESC LIMIT 50',
      values
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


start();

