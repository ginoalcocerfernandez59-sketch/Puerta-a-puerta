const express = require('express');
const { Pool } = require('pg');

const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static('.'));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);
const adminKey = process.env.ADMIN_KEY;\nconst driverKey = process.env.DRIVER_KEY;\nconst path = require('path');\napp.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

async function initDb() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL: configura una base PostgreSQL antes de usar pedidos compartidos.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      service TEXT NOT NULL CHECK (service IN ('Taxi Auto','Taxi Moto','Delivery')),
      customer TEXT NOT NULL,
      phone TEXT NOT NULL,
      pickup TEXT NOT NULL,
      destination TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Pendiente',
      driver TEXT NOT NULL DEFAULT '',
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

app.get('/api/health', async (_req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.status(503).json({ ok:false, database:false });
    await pool.query('SELECT 1');
    res.json({ ok:true, database:true });
  } catch {
    res.status(503).json({ ok:false, database:false });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const { service, customer, phone, pickup, destination, details = '' } = req.body || {};
    if (!services.has(service)) return res.status(400).json({ error:'Selecciona un servicio válido.' });
    if (![customer, phone, pickup, destination].every(v => typeof v === 'string' && v.trim())) {
      return res.status(400).json({ error:'Completa nombre, teléfono, recogida y destino.' });
    }
    const result = await pool.query(
      'INSERT INTO orders(service,customer,phone,pickup,destination,details) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
      [service, customer.trim(), phone.trim(), pickup.trim(), destination.trim(), String(details).trim()]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error:'No se pudo guardar el pedido. Comprueba la conexión del servidor.' });
  }
});

app.get('/api/orders', async (req, res) => {\n  if (!req.query.phone && (!driverKey || req.get('x-driver-key') !== driverKey)) return res.status(401).json({ error:'Clave de conductor incorrecta.' });
  try {
    const { phone, service, status } = req.query;
    const where = [];
    const values = [];
    if (phone) { values.push(String(phone).trim()); where.push('phone = $' + values.length); }
    if (service && services.has(service)) { values.push(service); where.push('service = $' + values.length); }
    if (status) { values.push(String(status)); where.push('status = $' + values.length); }
    const result = await pool.query(
      'SELECT * FROM orders ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 300',
      values
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error:'No se pudieron consultar los pedidos.' });
  }
});

app.post('/api/orders/:id/accept', async (req, res) => {\n  if (!driverKey || req.get('x-driver-key') !== driverKey) return res.status(401).json({ error:'Clave de conductor incorrecta.' });
  const { driver, service } = req.body || {};
  if (typeof driver !== 'string' || !driver.trim()) return res.status(400).json({ error:'Indica el nombre del conductor.' });
  try {
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1
       WHERE id=$2 AND status='Pendiente' AND ($3::text IS NULL OR service=$3)
       RETURNING *`,
      [driver.trim(), req.params.id, services.has(service) ? service : null]
    );
    if (!result.rowCount) return res.status(409).json({ error:'El pedido ya fue tomado o no está disponible.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error:'No se pudo aceptar el pedido.' });
  }
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(503).json({ error:'No se pudieron cargar los pedidos.' });
  }
});

const port = process.env.PORT || 10000;
initDb().catch(err => console.error('Error preparando la base de datos:', err));
app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
