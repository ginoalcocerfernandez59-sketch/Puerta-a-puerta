const express = require('express');
const { Pool } = require('pg');

const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static(__dirname));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);
const cities = new Set(['Riberalta', 'Guayaramerín']);
const adminKey = process.env.ADMIN_KEY;
const driverKey = process.env.DRIVER_KEY;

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
      commission_rate NUMERIC(5,2) NOT NULL DEFAULT 10,
      commission_amount NUMERIC(12,2),
      payment_status TEXT NOT NULL DEFAULT 'Pendiente',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT 'Riberalta', ADD COLUMN IF NOT EXISTS fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2) NOT NULL DEFAULT 10, ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2), ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'Pendiente'`);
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
  console.log('Base de datos lista.');
}

function requireAdmin(req, res, next) {
  if (!adminKey || req.get('x-admin-key') !== adminKey) {
    return res.status(401).json({ error: 'Acceso de administración no autorizado.' });
  }
  next();
}

function requireDriver(req, res, next) {
  if (!driverKey || req.get('x-driver-key') !== driverKey) {
    return res.status(401).json({ error: 'Clave de conductor incorrecta.' });
  }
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

app.post('/api/orders', async (req, res) => {
  try {
    const { service, city = 'Riberalta', customer, phone, pickup, destination, details = '' } = req.body || {};
    if (!services.has(service)) return res.status(400).json({ error: 'Selecciona un servicio válido.' });
    if (!cities.has(city)) return res.status(400).json({ error: 'Selecciona Riberalta o Guayaramerín.' });
    if (![customer, phone, pickup, destination].every(v => typeof v === 'string' && v.trim())) {
      return res.status(400).json({ error: 'Completa nombre, teléfono, recogida y destino.' });
    }
    const result = await pool.query(
      'INSERT INTO orders(service,city,customer,phone,pickup,destination,details) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,service,city,status,created_at',
      [service, city, customer.trim(), phone.trim(), pickup.trim(), destination.trim(), String(details).trim()]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo guardar el pedido. Comprueba la conexión del servidor.' });
  }
});

app.get('/api/orders', async (req, res) => {
  try {
    const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
    if (isDriver) {
      const { service, status, city } = req.query;
      if (service && !services.has(service)) {
        return res.status(400).json({ error: 'Filtro de servicio no válido.' });
      }
      if (city && !cities.has(city)) return res.status(400).json({ error: 'Filtro de ciudad no válido.' });
      const where = [];
      const values = [];
      if (service && services.has(service)) { values.push(service); where.push('service = $' + values.length); }
      if (city && cities.has(city)) { values.push(city); where.push('city = $' + values.length); }
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,city,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (city && cities.has(city)) { values.push(city); where.push('city = 
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (city && cities.has(city)) { values.push(city); where.push('city = 
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,city,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (city && cities.has(city)) { values.push(city); where.push('city = 
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }

      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,city,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (city && cities.has(city)) { values.push(city); where.push('city = 
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
 + values.length); }
      if (status === 'Pendiente') {
        const driverName = (req.get('x-driver-name') || '').trim();
        if (!driverName) return res.status(400).json({ error: 'Indica tu nombre de conductor.' });
        values.push(driverName);
        where.push("(status = 'Pendiente' OR driver = $" + values.length + ")");
      } else if (status) {
        values.push(String(status));
        where.push('status = $' + values.length);
      }
      const result = await pool.query(
        'SELECT id,service,customer,phone,pickup,destination,details,status,driver,fare,commission_amount,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
        values
      );
      return res.json(result.rows);
    }
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!phone) return res.status(401).json({ error: 'Ingresa la clave de conductor o tu teléfono para consultar el estado.' });
    const result = await pool.query(
      'SELECT id,service,status,driver,fare,commission_amount,payment_status,created_at FROM orders WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudieron consultar los pedidos.' });
  }
});


function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  const isDriver = Boolean(driverKey && req.get('x-driver-key') === driverKey);
  const driverName = (req.get('x-driver-name') || '').trim();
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

app.patch('/api/orders/:id/complete', requireDriver, async (req, res) => {
  const driverName = (req.get('x-driver-name') || '').trim();
  if (!validOrderId(req.params.id) || !driverName) {
    return res.status(400).json({ error: 'Datos del conductor no válidos.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Completado'
       WHERE id=$1 AND driver=$2 AND status='Conductor llegó'
       RETURNING id,status,driver`,
      [req.params.id, driverName]
    );
    if (!result.rowCount) {
      return res.status(409).json({ error: 'Solo puedes finalizar un servicio asignado a tu nombre después de avisar tu llegada.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  }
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
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error: 'Indica el nombre del conductor.' });
  if (!services.has(service)) return res.status(400).json({ error: 'Selecciona el tipo de servicio que vas a aceptar.' });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Número de pedido no válido.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND service=$3
       RETURNING id,service,status,driver,created_at`,
      [driver.trim(), req.params.id, service]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error: 'No se pudo aceptar el pedido.' });
  }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const rate = 10; // Comisión fija de la plataforma: 10%.
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=ROUND(($1 * 10 / 100)::numeric, 2), payment_status=$2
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


app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL) AS priced_orders,
        COALESCE(SUM(commission_amount), 0) AS commission_total,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pagado'), 0) AS commission_paid,
        COALESCE(SUM(commission_amount) FILTER (WHERE payment_status='Pendiente'), 0) AS commission_pending,
        COALESCE(SUM(fare - COALESCE(commission_amount, 0)) FILTER (WHERE fare IS NOT NULL), 0) AS driver_total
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
