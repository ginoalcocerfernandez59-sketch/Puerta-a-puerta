const express = require('express');
const { Pool } = require('pg');
const crypto = require('node:crypto');
const webpush = require('web-push');
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) webpush.setVapidDetails('mailto:soporte@central-riberalta.app', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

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
const cities = new Set(['Riberalta', 'Guayaramerín', 'Trinidad']);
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
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_push_subscriptions (id BIGSERIAL PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE, endpoint TEXT NOT NULL UNIQUE, subscription JSONB NOT NULL, city TEXT NOT NULL DEFAULT 'Riberalta', service_types TEXT[] NOT NULL DEFAULT '{}', vehicle_type TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_km NUMERIC(10,3), ADD COLUMN IF NOT EXISTS estimated_fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS actual_km NUMERIC(10,3) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS vehicle_type TEXT, ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS cancellation_reason TEXT NOT NULL DEFAULT ''`);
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
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS priority_score INTEGER NOT NULL DEFAULT 100, ADD COLUMN IF NOT EXISTS completed_trips INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS rejected_requests INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS cancellation_count INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS cancellation_blocks INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS blocked_until TIMESTAMPTZ`);
  await pool.query(`CREATE TABLE IF NOT EXISTS passenger_sanctions (phone TEXT PRIMARY KEY, false_reports INTEGER NOT NULL DEFAULT 0, blocks_count INTEGER NOT NULL DEFAULT 0, blocked_until TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_rejected_orders (order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(order_id,driver_id))`);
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
    `SELECT id,name,active,paid_until,wallet_balance,vehicle_type,service_types,blocked_until,cancellation_count,cancellation_blocks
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
    if (account.blocked_until && new Date(account.blocked_until).getTime() > Date.now()) return res.status(423).json({ error: 'Tu cuenta está bloqueada temporalmente por cancelaciones. Podrás conectarte nuevamente: ' + new Date(account.blocked_until).toLocaleString('es-BO') + '.', blocked_until: account.blocked_until });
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
  const parse=(v)=>{const m=String(v||'').match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);return m?[Number(m[1]),Number(m[2])]:null};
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
    if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona Riberalta, Guayaramerín o Trinidad.' });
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
    const sanction = await pool.query('SELECT false_reports,blocked_until FROM passenger_sanctions WHERE phone=$1', [clean.phone]);
    if (sanction.rowCount && sanction.rows[0].blocked_until && new Date(sanction.rows[0].blocked_until).getTime() > Date.now()) return res.status(423).json({ error: 'Tu cuenta está bloqueada temporalmente por una solicitud falsa confirmada. Podrás solicitar nuevamente: ' + new Date(sanction.rows[0].blocked_until).toLocaleString('es-BO') + '.', blocked_until: sanction.rows[0].blocked_until });
    const km = Number(estimated_km), quote = Number(estimated_fare);
    const hasQuote = Number.isFinite(km) && km > 0 && km < 500 && Number.isFinite(quote) && quote >= 0 && quote < 100000;
    const result = await pool.query(
      'INSERT INTO orders(service,city,customer,phone,pickup,destination,details,estimated_km,estimated_fare) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,service,city,status,created_at,estimated_km,estimated_fare',
      [service, city, clean.customer, clean.phone, clean.pickup, clean.destination, clean.details, hasQuote ? km : null, hasQuote ? quote : null]
    );
    const createdOrder = result.rows[0];
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      notifyEligibleDrivers({ ...createdOrder, customer: clean.customer, pickup: clean.pickup, destination: clean.destination }).catch(err => console.error('Push de nueva solicitud:', err));
    }
    res.status(201).json(createdOrder);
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
    const add = (clause, value) => { values.push(value); where.push(clause.replace('?', '$' + values.length)); };
    if (service && !services.has(service)) return res.status(400).json({ error: 'Filtro de servicio no válido.' });
    if (city && !cities.has(city)) return res.status(400).json({ error: 'Filtro de ciudad no válido.' });
    if (driverName) {
      const account = await findDriverAccount(driverName, driverCode);
      const legacy = !account && driverKey && driverCode === driverKey;
      if (!legacy && (!account || !account.active)) return res.status(401).json({ error: 'Código de conductor no válido.' });
      if (account) {
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        values.push(account.id); where.push('NOT EXISTS (SELECT 1 FROM driver_rejected_orders dro WHERE dro.order_id=orders.id AND dro.driver_id=$' + values.length + ')');
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const driverResult = await client.query('UPDATE drivers SET wallet_balance=wallet_balance-1, priority_score=LEAST(priority_score+2,1000), completed_trips=completed_trips+1, updated_at=NOW() WHERE LOWER(name)=LOWER($1) AND wallet_balance>=1 RETURNING id,wallet_balance,priority_score,completed_trips', [driverName]);
    if (!driverResult.rowCount) { await client.query('ROLLBACK'); return res.status(402).json({ error: 'Saldo insuficiente para registrar el descuento de Bs 1 por viaje completado. Recarga tu saldo.' }); }
    await client.query(`INSERT INTO wallet_transactions(driver_id,order_id,type,gross_amount,central_amount,balance_change) VALUES($1,$2,'servicio',1,1,-1)`, [driverResult.rows[0].id, req.params.id]);
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 1, wallet_deducted: 1, wallet_balance: Number(driverResult.rows[0].wallet_balance), priority_score: driverResult.rows[0].priority_score, completed_trips: driverResult.rows[0].completed_trips });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(`SELECT id,service,city,status FROM orders WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])`, [req.params.id, city, allowedServices]);
    if (!result.rowCount) return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    await pool.query(`INSERT INTO driver_rejected_orders(order_id,driver_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, req.driverAccount.id]);
    const score = await pool.query(`UPDATE drivers SET priority_score=GREATEST(priority_score-5,0), rejected_requests=rejected_requests+1, updated_at=NOW() WHERE id=$1 RETURNING priority_score,rejected_requests,completed_trips`, [req.driverAccount.id]);
    res.json({ ...result.rows[0], driver_priority: score.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,phone,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cada tres cancelaciones del conductor aplica un bloqueo escalonado; jamás descuenta saldo.
    let driverPenalty = null;
    if (req.driverAccount?.id) {
      const penalty = await pool.query(`UPDATE drivers
        SET cancellation_count=cancellation_count+1,
            cancellation_blocks=CASE WHEN (cancellation_count+1)%3=0 THEN cancellation_blocks+1 ELSE cancellation_blocks END,
            blocked_until=CASE WHEN (cancellation_count+1)%3=0 THEN NOW()+CASE WHEN cancellation_blocks=0 THEN INTERVAL '30 minutes' WHEN cancellation_blocks=1 THEN INTERVAL '2 hours' ELSE INTERVAL '24 hours' END ELSE blocked_until END,
            updated_at=NOW()
        WHERE id=$1
        RETURNING cancellation_count,cancellation_blocks,blocked_until`, [req.driverAccount.id]);
      driverPenalty = penalty.rows[0] || null;
    }
    // Sanción escalonada al pasajero cuando el conductor reporta explícitamente pedido falso/no-show.
    const falseRequest = /(pedido\\s*falso|solicitud\\s*falsa|pasajero\\s*no\\s*aparece|no\\s*se\\s*present[oó]|pasajero\\s*no\\s*lleg[oó])/i.test(reason);
    let passengerPenalty = null;
    if (falseRequest) {
      const p = await pool.query(`INSERT INTO passenger_sanctions(phone,false_reports,blocks_count,blocked_until)
        VALUES($1,1,1,NOW()+INTERVAL '1 hour')
        ON CONFLICT(phone) DO UPDATE SET
          false_reports=passenger_sanctions.false_reports+1,
          blocks_count=passenger_sanctions.blocks_count+1,
          blocked_until=NOW()+CASE WHEN passenger_sanctions.blocks_count=0 THEN INTERVAL '1 hour' WHEN passenger_sanctions.blocks_count=1 THEN INTERVAL '6 hours' WHEN passenger_sanctions.blocks_count=2 THEN INTERVAL '24 hours' ELSE INTERVAL '72 hours' END,
          updated_at=NOW()
        RETURNING false_reports,blocks_count,blocked_until`, [result.rows[0].phone]);
      passengerPenalty = p.rows[0] || null;
    }
    res.json({ ...result.rows[0], wallet_deducted: 0, driver_penalty: driverPenalty, passenger_penalty: passengerPenalty });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance,priority_score,completed_trips,rejected_requests FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:1,priority_score:Number(result.rows[0]?.priority_score || 100),completed_trips:Number(result.rows[0]?.completed_trips || 0),rejected_requests:Number(result.rows[0]?.rejected_requests || 0),recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 0, wallet_deducted: 0 });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Rechazado'
       WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])
       RETURNING id,service,city,status`,
      [req.params.id, city, allowedServices]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:0,recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const driverResult = await client.query('UPDATE drivers SET wallet_balance=wallet_balance-1, priority_score=LEAST(priority_score+2,1000), completed_trips=completed_trips+1, updated_at=NOW() WHERE LOWER(name)=LOWER($1) AND wallet_balance>=1 RETURNING id,wallet_balance,priority_score,completed_trips', [driverName]);
    if (!driverResult.rowCount) { await client.query('ROLLBACK'); return res.status(402).json({ error: 'Saldo insuficiente para registrar el descuento de Bs 1 por viaje completado. Recarga tu saldo.' }); }
    await client.query(`INSERT INTO wallet_transactions(driver_id,order_id,type,gross_amount,central_amount,balance_change) VALUES($1,$2,'servicio',1,1,-1)`, [driverResult.rows[0].id, req.params.id]);
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 1, wallet_deducted: 1, wallet_balance: Number(driverResult.rows[0].wallet_balance), priority_score: driverResult.rows[0].priority_score, completed_trips: driverResult.rows[0].completed_trips });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(`SELECT id,service,city,status FROM orders WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])`, [req.params.id, city, allowedServices]);
    if (!result.rowCount) return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    await pool.query(`INSERT INTO driver_rejected_orders(order_id,driver_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, req.driverAccount.id]);
    const score = await pool.query(`UPDATE drivers SET priority_score=GREATEST(priority_score-5,0), rejected_requests=rejected_requests+1, updated_at=NOW() WHERE id=$1 RETURNING priority_score,rejected_requests,completed_trips`, [req.driverAccount.id]);
    res.json({ ...result.rows[0], driver_priority: score.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance,priority_score,completed_trips,rejected_requests FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:1,priority_score:Number(result.rows[0]?.priority_score || 100),completed_trips:Number(result.rows[0]?.completed_trips || 0),rejected_requests:Number(result.rows[0]?.rejected_requests || 0),recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 0, wallet_deducted: 0 });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Rechazado'
       WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])
       RETURNING id,service,city,status`,
      [req.params.id, city, allowedServices]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:0,recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const driverResult = await client.query('UPDATE drivers SET wallet_balance=wallet_balance-1, priority_score=LEAST(priority_score+2,1000), completed_trips=completed_trips+1, updated_at=NOW() WHERE LOWER(name)=LOWER($1) AND wallet_balance>=1 RETURNING id,wallet_balance,priority_score,completed_trips', [driverName]);
    if (!driverResult.rowCount) { await client.query('ROLLBACK'); return res.status(402).json({ error: 'Saldo insuficiente para registrar el descuento de Bs 1 por viaje completado. Recarga tu saldo.' }); }
    await client.query(`INSERT INTO wallet_transactions(driver_id,order_id,type,gross_amount,central_amount,balance_change) VALUES($1,$2,'servicio',1,1,-1)`, [driverResult.rows[0].id, req.params.id]);
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 1, wallet_deducted: 1, wallet_balance: Number(driverResult.rows[0].wallet_balance), priority_score: driverResult.rows[0].priority_score, completed_trips: driverResult.rows[0].completed_trips });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(`SELECT id,service,city,status FROM orders WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])`, [req.params.id, city, allowedServices]);
    if (!result.rowCount) return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    await pool.query(`INSERT INTO driver_rejected_orders(order_id,driver_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, req.driverAccount.id]);
    const score = await pool.query(`UPDATE drivers SET priority_score=GREATEST(priority_score-5,0), rejected_requests=rejected_requests+1, updated_at=NOW() WHERE id=$1 RETURNING priority_score,rejected_requests,completed_trips`, [req.driverAccount.id]);
    res.json({ ...result.rows[0], driver_priority: score.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance,priority_score,completed_trips,rejected_requests FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:1,priority_score:Number(result.rows[0]?.priority_score || 100),completed_trips:Number(result.rows[0]?.completed_trips || 0),rejected_requests:Number(result.rows[0]?.rejected_requests || 0),recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 0, wallet_deducted: 0 });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Rechazado'
       WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])
       RETURNING id,service,city,status`,
      [req.params.id, city, allowedServices]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:0,recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const driverResult = await client.query('UPDATE drivers SET wallet_balance=wallet_balance-1, priority_score=LEAST(priority_score+2,1000), completed_trips=completed_trips+1, updated_at=NOW() WHERE LOWER(name)=LOWER($1) AND wallet_balance>=1 RETURNING id,wallet_balance,priority_score,completed_trips', [driverName]);
    if (!driverResult.rowCount) { await client.query('ROLLBACK'); return res.status(402).json({ error: 'Saldo insuficiente para registrar el descuento de Bs 1 por viaje completado. Recarga tu saldo.' }); }
    await client.query(`INSERT INTO wallet_transactions(driver_id,order_id,type,gross_amount,central_amount,balance_change) VALUES($1,$2,'servicio',1,1,-1)`, [driverResult.rows[0].id, req.params.id]);
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 1, wallet_deducted: 1, wallet_balance: Number(driverResult.rows[0].wallet_balance), priority_score: driverResult.rows[0].priority_score, completed_trips: driverResult.rows[0].completed_trips });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(`SELECT id,service,city,status FROM orders WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])`, [req.params.id, city, allowedServices]);
    if (!result.rowCount) return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    await pool.query(`INSERT INTO driver_rejected_orders(order_id,driver_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, req.driverAccount.id]);
    const score = await pool.query(`UPDATE drivers SET priority_score=GREATEST(priority_score-5,0), rejected_requests=rejected_requests+1, updated_at=NOW() WHERE id=$1 RETURNING priority_score,rejected_requests,completed_trips`, [req.driverAccount.id]);
    res.json({ ...result.rows[0], driver_priority: score.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance,priority_score,completed_trips,rejected_requests FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:1,priority_score:Number(result.rows[0]?.priority_score || 100),completed_trips:Number(result.rows[0]?.completed_trips || 0),rejected_requests:Number(result.rows[0]?.rejected_requests || 0),recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
 + values.length + ')');
        if (!account.service_types || !account.service_types.length || !account.vehicle_type) return res.status(403).json({ error: 'Primero selecciona y guarda tu vehículo y los servicios que vas a atender.' });
        add('service = ANY(?::text[])', account.service_types);
        values.push(account.vehicle_type);
        const vehicleParam = '$' + values.length;
        where.push("(service = 'Delivery' OR (service = 'Taxi Auto' AND " + vehicleParam + " = 'Automóvil') OR (service = 'Taxi Moto' AND " + vehicleParam + " = 'Moto'))");
      }
      if (service) add('service = ?', service);
      if (city) add('city = ?', city);
      if (status === 'Pendiente') { values.push(driverName); where.push("(status = 'Pendiente' OR (driver = $" + values.length + " AND status IN ('Aceptado','Conductor llegó','Viaje en curso')))"); }
      else if (status) add('status = ?', String(status));
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    add('phone = ?', phone);
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND (status <> 'Completado' OR COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') AND (status <> 'Cancelado' OR COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const driverName = (req.get('x-driver-name') || '').trim();
  const driverCode = (req.get('x-driver-key') || '').trim();
  const driverAccount = await findDriverAccount(driverName, driverCode);
  const isDriver = Boolean((driverAccount && driverAccount.active) || (driverName && driverKey && driverCode === driverKey));
  const phone = (req.get('x-customer-phone') || '').trim();
  if (isDriver && driverName) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND driver=$2', [req.params.id, driverName]);
    if (found.rowCount) return { role: 'conductor', name: driverName };
  }
  if (phone) {
    const found = await pool.query('SELECT id FROM orders WHERE id=$1 AND phone=$2', [req.params.id, phone]);
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud.' });
  return null;
}

app.patch('/api/orders/:id/arrival', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Conductor llegó'
       WHERE id=$1 AND driver=$2 AND status='Aceptado'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'No se pudo actualizar. Verifica que este viaje esté asignado a tu nombre.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo avisar la llegada.' });
  }
});

app.patch('/api/orders/:id/start-trip', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Viaje en curso'
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Primero acepta el servicio y confirma la recogida del pasajero.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo iniciar el viaje.' });
  }
});

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      const km=Number(order.actual_km||0);
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'Todavía no hay distancia GPS registrada. Mantén el GPS activo durante el viaje antes de finalizar.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm).toFixed(2));
    }else{
      fare=Number(req.body?.fare);
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=0, commission_amount=0
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status`,
      [req.params.id, driverName, fare]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], deducted: 0, wallet_deducted: 0 });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.get('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200',
      [req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el chat.' });
  }
});

app.post('/api/orders/:id/messages', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de hasta 1000 caracteres.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'INSERT INTO order_messages(order_id,sender_role,sender_name,body) VALUES($1,$2,$3,$4) RETURNING id,sender_role,sender_name,body,created_at',
      [req.params.id, party.role, party.name, body]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo enviar el mensaje.' });
  }
});

app.post('/api/orders/:id/accept', requireDriver, async (req, res) => {
  const { driver, vehicle_type, service, city } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!['Automóvil','Moto'].includes(vehicle_type)) return res.status(400).json({ error: 'Selecciona si conduces Automóvil o Moto.' });
  if (!req.driverAccount.service_types?.includes(service) || req.driverAccount.vehicle_type !== vehicle_type) return res.status(403).json({error:'Este servicio no coincide con los servicios y vehículo que registraste.'});
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona una ciudad válida.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const account = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [driver.trim()]);
    if (account.rowCount && Number(account.rows[0].wallet_balance) < 1) return res.status(402).json({ error: 'Tu saldo está agotado. Recarga para aceptar servicios.' });
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, vehicle_type=$2
       WHERE id=$3 AND status='Pendiente' AND service=$4 AND city=$5
       RETURNING id,service,city,status,driver,vehicle_type,created_at`,
      [driver.trim(), vehicle_type, req.params.id, service, city]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado, no está disponible o pertenece a otra ciudad.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});


app.post('/api/orders/:id/reject', requireDriver, async (req, res) => {
  const city = req.body?.city;
  if (!/^\d+$/.test(req.params.id) || !cities.has(city)) {
    return res.status(400).json({ error: 'Solicitud o ciudad no válida.' });
  }
  const allowedServices = req.driverAccount.service_types || [];
  if (!allowedServices.length) {
    return res.status(403).json({ error: 'Primero guarda los servicios que vas a atender.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Rechazado'
       WHERE id=$1 AND status='Pendiente' AND city=$2 AND service=ANY($3::text[])
       RETURNING id,service,city,status`,
      [req.params.id, city, allowedServices]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'La solicitud ya no está disponible o no corresponde a tus servicios.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo rechazar la solicitud.' });
  }
});


app.post('/api/orders/:id/cancel', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0,300) : '';
  if (!validOrderId(req.params.id) || !driverName) return res.status(400).json({ error: 'Solicitud o conductor no válido.' });
  if (!reason) return res.status(400).json({ error: 'Indica el motivo de la cancelación.' });
  try {
    const result = await pool.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' });
    await pool.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Cancelar no genera cobros, descuentos ni movimientos en el saldo del conductor.
    res.json({ ...result.rows[0], wallet_deducted: 0 });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 0; // No se cobra comisión por viaje; el conductor conserva el 100%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=0,
       commission_amount=0, payment_status=$2
       WHERE id=$3 RETURNING id, fare, commission_rate, commission_amount, payment_status`,
      [fare, paymentStatus, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el cobro y la comisión.' });
  }
});


app.get('/api/driver/account', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT id,name,active,wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    const d = result.rows[0];
    res.json({id:d.id,name:d.name,active:d.active,wallet_balance:Number(d.wallet_balance || 0),currency:'Bs'});
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu saldo.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  const amount=Number(req.body?.amount);
  const data=typeof req.body?.receipt_data==='string'?req.body.receipt_data:'';
  const mime=String(req.body?.receipt_mime||'');
  const match=data.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!Number.isFinite(amount)||amount<20||amount>1000000||Math.round(amount*100)!==amount*100)
    return res.status(400).json({error:'La recarga mínima es Bs 20. Ingresa un monto válido.'});
  if(!match||match[1]!==mime||Buffer.byteLength(match[2],'base64')>5*1024*1024)
    return res.status(400).json({error:'Adjunta una foto JPG, PNG o WEBP de máximo 5 MB.'});
  try{
    const account=await pool.query('SELECT id,name FROM drivers WHERE LOWER(name)=LOWER($1) AND active=TRUE LIMIT 1',[req.driverAccount.name]);
    if(!account.rowCount)return res.status(404).json({error:'No se encontró la cuenta activa del conductor.'});
    const pending=await pool.query("SELECT id FROM recharge_requests WHERE driver_id=$1 AND status='Pendiente' LIMIT 1",[account.rows[0].id]);
    if(pending.rowCount)return res.status(409).json({error:'Ya tienes una recarga pendiente de verificación. Espera la revisión.'});
    const result=await pool.query(
      'INSERT INTO recharge_requests(driver_id,amount,receipt_data,receipt_mime) VALUES($1,$2,$3,$4) RETURNING id,amount,status,created_at',
      [account.rows[0].id,amount,data,mime]
    );
    res.status(201).json({...result.rows[0],driver_name:account.rows[0].name});
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo enviar el comprobante. Intenta nuevamente.'});}
});

app.get('/api/driver/recharge-requests', requireDriver, async (req,res) => {
  try{
    const result=await pool.query(
      'SELECT id,amount,status,created_at,reviewed_at FROM recharge_requests WHERE driver_id=(SELECT id FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1) ORDER BY created_at DESC LIMIT 10',
      [req.driverAccount.name]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo consultar el estado de tus recargas.'});}
});

app.get('/api/admin/recharge-requests', requireOwner, async (req,res) => {
  const status=['Pendiente','Aprobada','Rechazada'].includes(req.query.status)?req.query.status:'Pendiente';
  try{
    const result=await pool.query(
      `SELECT r.id,r.amount,r.receipt_data,r.receipt_mime,r.status,r.created_at,r.reviewed_at,d.id AS driver_id,d.name AS driver_name
       FROM recharge_requests r JOIN drivers d ON d.id=r.driver_id
       WHERE r.status=$1 ORDER BY r.created_at ASC LIMIT 200`,[status]
    );
    res.json(result.rows);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudieron cargar los comprobantes.'});}
});

app.post('/api/admin/recharge-requests/:id/approve', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const request=await client.query(
      `SELECT r.id,r.driver_id,r.amount,r.status,d.name FROM recharge_requests r
       JOIN drivers d ON d.id=r.driver_id WHERE r.id=$1 FOR UPDATE OF r`,[req.params.id]
    );
    if(!request.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Comprobante no encontrado.'});}
    const r=request.rows[0];
    if(r.status!=='Pendiente'){await client.query('ROLLBACK');return res.status(409).json({error:'Esta recarga ya fue revisada.'});}
    const driver=await client.query('SELECT id,wallet_balance FROM drivers WHERE id=$1 FOR UPDATE',[r.driver_id]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'La cuenta del conductor no está activa.'});}
    const amount=Number(r.amount),central=Math.round(amount*10)/100,credit=Math.round(amount*90)/100;
    const balance=await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,r.driver_id]);
    await client.query("INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)",[r.driver_id,amount,central,credit]);
    await client.query("UPDATE recharge_requests SET status='Aprobada',reviewed_at=NOW() WHERE id=$1",[r.id]);
    await client.query('COMMIT');
    res.json({id:r.id,driver_name:r.name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:Number(balance.rows[0].wallet_balance),status:'Aprobada'});
  }catch(err){await client.query('ROLLBACK');console.error(err);res.status(503).json({error:'No se pudo aprobar la recarga.'});}
  finally{client.release();}
});

app.post('/api/admin/recharge-requests/:id/reject', requireOwner, async (req,res) => {
  if(!/^\d+$/.test(req.params.id))return res.status(400).json({error:'Solicitud no válida.'});
  try{
    const result=await pool.query("UPDATE recharge_requests SET status='Rechazada',reviewed_at=NOW() WHERE id=$1 AND status='Pendiente' RETURNING id,status",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'La recarga no está pendiente o ya fue revisada.'});
    res.json(result.rows[0]);
  }catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la recarga.'});}
});

app.get('/api/admin/drivers', requireOwner, async (_req, res) => {
  try {
    const result = await pool.query(`SELECT id,name,active,wallet_balance FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,codeHash]);
    res.status(201).json({ ...result.rows[0], code, message: 'Código creado. Entrégalo en privado; no se volverá a mostrar.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo crear el código.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || Math.round(amount*100)!==amount*100) return res.status(400).json({error:'Indica una recarga válida en bolivianos.'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driver = await client.query('SELECT id,name,wallet_balance FROM drivers WHERE id=$1 AND active=TRUE FOR UPDATE',[req.params.id]);
    if (!driver.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Conductor no encontrado o desactivado.'}); }
    const central = Math.round(amount*10)/100;
    const credit = Math.round(amount*90)/100;
    const updated = await client.query('UPDATE drivers SET wallet_balance=wallet_balance+$1,updated_at=NOW() WHERE id=$2 RETURNING wallet_balance',[credit,req.params.id]);
    await client.query(`INSERT INTO wallet_transactions(driver_id,type,gross_amount,central_amount,balance_change) VALUES($1,'recarga',$2,$3,$4)`,[req.params.id,amount,central,credit]);
    await client.query('COMMIT');
    res.json({name:driver.rows[0].name,recharge:amount,central_share:central,driver_credit:credit,wallet_balance:updated.rows[0].wallet_balance});
  } catch(err) { await client.query('ROLLBACK'); console.error(err); res.status(503).json({error:'No se pudo registrar la recarga.'}); }
  finally { client.release(); }
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query('UPDATE drivers SET active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until', [req.body.active,req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Conductor no encontrado.' });
    res.json(result.rows[0]);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cambiar el estado.' }); }
});

app.get('/api/push/public-key', (_req,res) => {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return res.status(503).json({error:'Notificaciones push aún no configuradas.'});
  res.json({publicKey:process.env.VAPID_PUBLIC_KEY});
});
app.post('/api/driver/push-subscription', requireDriver, async (req,res) => {
  const sub=req.body?.subscription, city=req.body?.city||'Riberalta';
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth || !cities.has(city)) return res.status(400).json({error:'Suscripción de notificaciones no válida.'});
  try {
    const account=req.driverAccount;
    const prefs=await pool.query('SELECT vehicle_type,service_types FROM drivers WHERE id=$1',[account.id]);
    const p=prefs.rows[0]||{};
    await pool.query(`INSERT INTO driver_push_subscriptions(driver_id,endpoint,subscription,city,service_types,vehicle_type,updated_at)
      VALUES($1,$2,$3::jsonb,$4,$5,$6,NOW())
      ON CONFLICT(endpoint) DO UPDATE SET driver_id=EXCLUDED.driver_id,subscription=EXCLUDED.subscription,city=EXCLUDED.city,service_types=EXCLUDED.service_types,vehicle_type=EXCLUDED.vehicle_type,updated_at=NOW()`,
      [account.id,sub.endpoint,JSON.stringify(sub),city,p.service_types||[],p.vehicle_type||'']);
    res.json({ok:true,enabled:true});
  } catch(err){console.error('Guardar suscripción push:',err);res.status(503).json({error:'No se pudo activar el aviso en segundo plano.'});}
});
async function notifyEligibleDrivers(order) {
  const result=await pool.query(`SELECT s.id,s.subscription,d.priority_score,d.completed_trips,d.rejected_requests FROM driver_push_subscriptions s
    JOIN drivers d ON d.id=s.driver_id
    WHERE d.active=true AND s.city=$1 AND $2=ANY(s.service_types)
    AND ($2='Delivery' OR ($2='Taxi Auto' AND s.vehicle_type='Automóvil') OR ($2='Taxi Moto' AND s.vehicle_type='Moto'))
    ORDER BY d.priority_score DESC,d.completed_trips DESC,d.rejected_requests ASC,s.updated_at ASC`,
    [order.city,order.service]);
  const payload=JSON.stringify({title:'CENTRAL RIBERALTA · NUEVA SOLICITUD',body:order.service+' · '+(order.estimated_fare!=null?'Bs '+Number(order.estimated_fare).toFixed(2):'Tarifa por confirmar'),tag:'central-order-'+order.id,url:'/'});
  for (let i=0;i<result.rows.length;i++) { const row=result.rows[i]; try { if(i>0) await new Promise(resolve=>setTimeout(resolve,Math.min(i*350,2500))); await webpush.sendNotification(row.subscription,payload,{TTL:90,urgency:'high'}); }catch(err){if(err.statusCode===404||err.statusCode===410)await pool.query('DELETE FROM driver_push_subscriptions WHERE id=$1',[row.id]);else console.error('No se pudo enviar push:',err.statusCode||err.message); } }
}
app.post('/api/driver/preferences', requireDriver, async (req,res) => {
  const vehicle = req.body?.vehicle_type;
  const selected = req.body?.service_types;
  if (!['Automóvil','Moto'].includes(vehicle)) return res.status(400).json({error:'Selecciona Automóvil o Moto.'});
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(x=>!services.has(x)) || new Set(selected).size!==selected.length) return res.status(400).json({error:'Selecciona al menos un servicio válido.'});
  if (selected.includes('Taxi Auto') && vehicle !== 'Automóvil') return res.status(400).json({error:'Para Taxi Auto debes seleccionar Automóvil.'});
  if (selected.includes('Taxi Moto') && vehicle !== 'Moto') return res.status(400).json({error:'Para Taxi Moto debes seleccionar Moto.'});
  try {
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT wallet_balance FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,wallet_balance:Number(result.rows[0]?.wallet_balance || 0),fee_per_service:0,recharge_share:0.10,driver_share:0.90});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el saldo.'}); }
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        0::numeric AS commission_total,
        0::numeric AS commission_paid,
        0::numeric AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
      FROM orders
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo cargar el resumen financiero.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron cargar los pedidos.' });
  }
});


app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Pedido no encontrado.' });
    // Los mensajes y ubicaciones se eliminan por cascada; los movimientos contables conservan su registro.
    res.json({ id: result.rows[0].id, deleted: true });
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo eliminar el pedido.' });
  }
});

function distanceMeters(aLat,aLng,bLat,bLng){
  const rad=v=>v*Math.PI/180, dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
}
app.post('/api/orders/:id/location', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  const { latitude, longitude, accuracy } = req.body || {};
  if (!validOrderId(req.params.id) || !driverName ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100000))) {
    return res.status(400).json({ error: 'Ubicación GPS no válida.' });
  }
  try {
    const order=await pool.query('SELECT status FROM orders WHERE id=$1 AND driver=$2',[req.params.id,driverName]);
    if(!order.rowCount||!['Aceptado','Conductor llegó','Viaje en curso'].includes(order.rows[0].status))
      return res.status(403).json({error:'El pedido no está asignado a este conductor o ya terminó.'});
    const previous=await pool.query('SELECT latitude,longitude FROM order_locations WHERE order_id=$1',[req.params.id]);
    let addedKm=0;
    if(order.rows[0].status==='Viaje en curso'&&previous.rowCount&&(accuracy==null||accuracy<=100)){
      const meters=distanceMeters(Number(previous.rows[0].latitude),Number(previous.rows[0].longitude),latitude,longitude);
      if(meters>=5&&meters<=250) addedKm=meters/1000;
    }
    const result = await pool.query(
      `INSERT INTO order_locations(order_id,driver,latitude,longitude,accuracy,updated_at)
       VALUES($1,$2,$3,$4,$5,NOW())
       ON CONFLICT(order_id) DO UPDATE SET driver=EXCLUDED.driver,
         latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,
         accuracy=EXCLUDED.accuracy,updated_at=NOW()
       RETURNING order_id,latitude,longitude,accuracy,updated_at`,
      [req.params.id, driverName, latitude, longitude, accuracy ?? null]
    );
    if(addedKm>0) await pool.query('UPDATE orders SET actual_km=COALESCE(actual_km,0)+$1 WHERE id=$2 AND status=\'Viaje en curso\'',[addedKm,req.params.id]);
    const km=await pool.query('SELECT actual_km FROM orders WHERE id=$1',[req.params.id]);
    res.json({...result.rows[0],actual_km:Number(km.rows[0]?.actual_km||0)});
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar la ubicación GPS.' });
  }
});

app.get('/api/orders/:id/location', async (req, res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Pedido no válido.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const result = await pool.query(
      'SELECT latitude,longitude,accuracy,updated_at FROM order_locations WHERE order_id=$1',
      [req.params.id]
    );
    res.json(result.rows[0] || null);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo consultar la ubicación.' });
  }
});

const port = process.env.PORT || 10000;

async function start() {
  try {
    await initDb();
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
