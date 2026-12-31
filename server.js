const express = require('express');
const { Pool } = require('pg');
const crypto = require('node:crypto');
const webpush = require('web-push');
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) webpush.setVapidDetails('mailto:soporte@central-riberalta.app', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

const app = express();
const allowedOrigins = new Set(['https://ccindex-html.onrender.com', 'https://central-riberalta.onrender.com', 'https://central-riberalta-admin.onrender.com']);
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-driver-name, x-driver-device, x-customer-phone, x-admin-key');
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
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT 'Riberalta', ADD COLUMN IF NOT EXISTS fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'Pendiente', ADD COLUMN IF NOT EXISTS service_fee_amount NUMERIC(12,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS fee_condition TEXT NOT NULL DEFAULT 'normal'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS payment_confirmed_by TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_id BIGINT REFERENCES drivers(id)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_push_subscriptions (id BIGSERIAL PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE, endpoint TEXT NOT NULL UNIQUE, subscription JSONB NOT NULL, city TEXT NOT NULL DEFAULT 'Riberalta', service_types TEXT[] NOT NULL DEFAULT '{}', vehicle_type TEXT NOT NULL DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_km NUMERIC(10,3), ADD COLUMN IF NOT EXISTS estimated_fare NUMERIC(12,2), ADD COLUMN IF NOT EXISTS actual_km NUMERIC(10,3) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS vehicle_type TEXT, ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS cancellation_reason TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS passenger_arrival_response TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS passenger_arrival_response_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS passenger_rating INTEGER, ADD COLUMN IF NOT EXISTS passenger_rating_comment TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS passenger_rated_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS driver_rating INTEGER, ADD COLUMN IF NOT EXISTS driver_rating_comment TEXT NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS driver_rated_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN commission_rate SET DEFAULT 0, ALTER COLUMN commission_amount SET DEFAULT 0`);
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
  // Permitir re-registros aunque existan conductores con el mismo nombre.
  // Eliminar primero el índice antiguo: crearlo antes del DROP hace fallar el arranque
  // cuando la base ya contiene nombres repetidos.
  await pool.query(`DROP INDEX IF EXISTS drivers_name_lower_unique`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS device_token_hash TEXT`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS whatsapp_phone TEXT`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS login_phone TEXT, ADD COLUMN IF NOT EXISTS password_hash TEXT`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS drivers_login_phone_unique ON drivers(login_phone) WHERE login_phone IS NOT NULL`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS drivers_whatsapp_phone_unique ON drivers(whatsapp_phone) WHERE whatsapp_phone IS NOT NULL`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS first_name TEXT, ADD COLUMN IF NOT EXISTS last_name TEXT, ADD COLUMN IF NOT EXISTS identity_number TEXT, ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved'`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS drivers_identity_number_unique ON drivers(identity_number) WHERE identity_number IS NOT NULL`);
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_whatsapp_codes (
    phone TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('register','login')),
    first_name TEXT, last_name TEXT, identity_number TEXT, code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);

  await pool.query(`UPDATE drivers SET device_token_hash=NULL WHERE whatsapp_phone IS NULL AND login_phone IS NULL`);
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_login_codes (phone TEXT PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (wallet_balance >= 0)`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS vehicle_type TEXT`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS service_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS online_latitude DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS online_longitude DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS online_city TEXT NOT NULL DEFAULT 'Riberalta', ADD COLUMN IF NOT EXISTS online_seen_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS priority_score INTEGER NOT NULL DEFAULT 100, ADD COLUMN IF NOT EXISTS completed_trips INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS rejected_requests INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS cancellation_count INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS cancellation_blocks INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS blocked_until TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS rule_violations INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS rule_blocked_until TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS rating_sum INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS rating_count INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS average_rating NUMERIC(3,2) NOT NULL DEFAULT 5.00`);
  await pool.query(`CREATE TABLE IF NOT EXISTS passenger_sanctions (phone TEXT PRIMARY KEY, false_reports INTEGER NOT NULL DEFAULT 0, blocks_count INTEGER NOT NULL DEFAULT 0, blocked_until TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS driver_rule_violations (id BIGSERIAL PRIMARY KEY, driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE, reason TEXT NOT NULL, violation_number INTEGER NOT NULL, sanction TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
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
  await pool.query('CREATE INDEX IF NOT EXISTS order_messages_order_id_id_idx ON order_messages(order_id,id)');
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

async function findDriverAccount(name) {
  if (!name) return null;
  // Identificar al conductor por su nombre, sin solicitar código.
  const result = await pool.query(
    `SELECT id,name,active,paid_until,wallet_balance,vehicle_type,service_types,whatsapp_phone,blocked_until,cancellation_count,cancellation_blocks,rule_violations,rule_blocked_until
     FROM drivers
     WHERE LOWER(translate(name,'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN')) =
           LOWER(translate($1,'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN'))
     LIMIT 1`,
    [String(name).trim()]
  );
  return result.rows[0] || null;
}
async function requireDriver(req, res, next) {
  const token = (req.get('x-driver-device') || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(401).json({ error: 'Este teléfono no está registrado. Ingresa una vez para activar tu acceso.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const found = await pool.query(
      `SELECT id,name,active,paid_until,wallet_balance,vehicle_type,service_types,blocked_until,cancellation_count,cancellation_blocks,rule_violations,rule_blocked_until
       FROM drivers WHERE device_token_hash=$1 LIMIT 1`, [tokenHash]
    );
    const account = found.rows[0] || null;
    if (!account || !account.active) return res.status(401).json({ error: 'Este teléfono no tiene acceso activo. Registra nuevamente el dispositivo.' });
    if (account.blocked_until && new Date(account.blocked_until).getTime() > Date.now()) return res.status(423).json({ error: 'Tu cuenta está bloqueada temporalmente por cancelaciones. Podrás conectarte nuevamente: ' + new Date(account.blocked_until).toLocaleString('es-BO') + '.', blocked_until: account.blocked_until });
    if (account.rule_blocked_until && new Date(account.rule_blocked_until).getTime() > Date.now()) return res.status(423).json({ error: 'Cuenta suspendida por incumplimiento del reglamento. Podrás conectarte nuevamente: ' + new Date(account.rule_blocked_until).toLocaleString('es-BO') + '.', blocked_until: account.rule_blocked_until });
    req.driverAccount = account;
    next();
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo verificar tu acceso.' }); }
}
function requireOwner(req, res, next) {
  const supplied = req.get('x-admin-key');
  const acceptedKeys = [ownerPanelKey, adminKey, process.env.CENTRAL_ADMIN_KEY].filter(Boolean);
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

// Recargo especial de Año Nuevo: Bs 3 únicamente el 31 de diciembre y 1 de enero (hora de Bolivia).
function newYearSurcharge(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/La_Paz', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const month = parts.find(p => p.type === 'month')?.value;
  const day = parts.find(p => p.type === 'day')?.value;
  return (month === '12' && day === '31') || (month === '01' && day === '01') ? 3 : 0;
}

async function routeDistanceKm(pickup,destination){
  const parse=(v)=>{const m=String(v||'').match(/^\\s*(-?\\d+(?:\\.\\d+)?)\\s*,\\s*(-?\\d+(?:\\.\\d+)?)\\s*$/);return m?[Number(m[1]),Number(m[2])]:null};
  const a=parse(pickup),b=parse(destination);
  if(!a||!b||Math.abs(a[0])>90||Math.abs(b[0])>90||Math.abs(a[1])>180||Math.abs(b[1])>180)return null;
  const url='https://router.project-osrm.org/route/v1/driving/'+a[1]+','+a[0]+';'+b[1]+','+b[0]+'?overview=false';
  const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
  if(!response.ok)return null;
  const data=await response.json();
  const meters=Number(data.routes?.[0]?.distance);
  return data.code==='Ok'&&Number.isFinite(meters)&&meters>0?Number((meters/1000).toFixed(3)):null;
}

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
    const fare=minimum+Math.max(0,km-1)*perKm+newYearSurcharge();
    res.json({estimated_km:Number(km.toFixed(3)),estimated_fare:Number(fare.toFixed(2)),currency:'BOB'});
  }catch(err){console.error('Cotización de tarifa:',err);res.status(503).json({error:'No se pudo calcular la ruta por calles. Intenta nuevamente.'});}
});

function normalizeDriverPhone(value) {
  let phone = String(value || '').replace(/[\s()-]/g, '');
  if (/^\d{8}$/.test(phone)) phone = '+591' + phone;
  else if (/^591\d{8}$/.test(phone)) phone = '+' + phone;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) return null;
  return phone;
}
function hashDriverPassword(password,salt=crypto.randomBytes(16).toString('hex')){return salt+':'+crypto.scryptSync(password,salt,64).toString('hex')}
function verifyDriverPassword(password,stored){if(!stored||!stored.includes(':'))return false;const [salt,hex]=stored.split(':');const actual=crypto.scryptSync(password,salt,64),expected=Buffer.from(hex,'hex');return expected.length===actual.length&&crypto.timingSafeEqual(actual,expected)}
function issueDriverToken(id){const token=crypto.randomBytes(32).toString('hex'),hash=crypto.createHash('sha256').update(token).digest('hex');return pool.query('UPDATE drivers SET device_token_hash=$1,updated_at=NOW() WHERE id=$2',[hash,id]).then(()=>token)}
async function sendWhatsAppOtp(phone,code) {
 const token=process.env.WHATSAPP_ACCESS_TOKEN, phoneNumberId=process.env.WHATSAPP_PHONE_NUMBER_ID;
 const template=process.env.WHATSAPP_OTP_TEMPLATE;
 if(!token||!phoneNumberId||!template) throw new Error('Falta configurar el envío oficial de WhatsApp en el servidor.');
 const version=String(process.env.WHATSAPP_GRAPH_API_VERSION||'v22.0').replace(/[^v0-9.]/g,'');
 const response=await fetch('https://graph.facebook.com/'+version+'/'+phoneNumberId+'/messages',{
  method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  body:JSON.stringify({messaging_product:'whatsapp',to:phone.replace('+',''),type:'template',template:{name:template,language:{code:'es'},components:[{type:'body',parameters:[{type:'text',text:code}]}]}})
 });
 const payload=await response.json().catch(()=>({}));
 if(!response.ok) { console.error('WhatsApp Cloud API:',payload); throw new Error('WhatsApp no pudo enviar el código. Revisa la plantilla aprobada y la configuración del servidor.'); }
}
app.post('/api/driver/whatsapp/send-code',async(req,res)=>{
 const purpose=req.body?.purpose==='login'?'login':'register';
 const phone=normalizeDriverPhone(req.body?.phone);
 const firstName=String(req.body?.first_name||'').trim(),lastName=String(req.body?.last_name||'').trim();
 if(!process.env.WHATSAPP_ACCESS_TOKEN||!process.env.WHATSAPP_PHONE_NUMBER_ID||!process.env.WHATSAPP_OTP_TEMPLATE)return res.status(503).json({error:'La verificación está preparada, pero falta conectar WhatsApp Business de CENTRAL RIBERALTA.'});
 const identity=String(req.body?.identity_number||'').replace(/[\s-]/g,'').toUpperCase();
 if(!phone)return res.status(400).json({error:'Escribe un número de WhatsApp válido con 8 dígitos.'});
 if(purpose==='register'&&(!firstName||firstName.length>60||!lastName||lastName.length>60||!/^[A-Z0-9]{5,20}$/.test(identity)))
  return res.status(400).json({error:'Completa nombre, apellido y carnet de identidad válido.'});
 try{
  if(purpose!=='register'){
   const account=await pool.query('SELECT id,active FROM drivers WHERE login_phone=$1 OR whatsapp_phone=$1 LIMIT 1',[phone]);
   if(!account.rowCount)return res.status(404).json({error:'No encontramos una cuenta con ese WhatsApp. Primero completa tu registro.'});
   if(!account.rows[0].active)return res.status(403).json({error:'Tu registro está pendiente de aprobación de CENTRAL RIBERALTA.'});
  }
  const recent=await pool.query('SELECT last_sent_at FROM driver_whatsapp_codes WHERE phone=$1',[phone]);
  if(recent.rowCount&&Date.now()-new Date(recent.rows[0].last_sent_at).getTime()<45000)
   return res.status(429).json({error:'Espera 45 segundos antes de pedir otro código.'});
  const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  const hash=crypto.createHash('sha256').update(phone+':'+code).digest('hex');
  await pool.query(`INSERT INTO driver_whatsapp_codes(phone,purpose,first_name,last_name,identity_number,code_hash,expires_at,attempts,last_sent_at)
   VALUES($1,$2,$3,$4,$5,$6,NOW()+INTERVAL '5 minutes',0,NOW())
   ON CONFLICT(phone) DO UPDATE SET purpose=EXCLUDED.purpose,first_name=EXCLUDED.first_name,last_name=EXCLUDED.last_name,
   identity_number=EXCLUDED.identity_number,code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,attempts=0,last_sent_at=NOW()`,
   [phone,purpose,firstName||null,lastName||null,identity||null,hash]);
  await sendWhatsAppOtp(phone,code);
  res.json({ok:true,message:'Código enviado por WhatsApp. Revisa tus mensajes; vence en 5 minutos.'});
 }catch(err){await pool.query('DELETE FROM driver_whatsapp_codes WHERE phone=$1',[phone]).catch(()=>{});console.error('Verificación WhatsApp:',err);res.status(503).json({error:err.message||'No se pudo enviar el código de WhatsApp.'});}
});
app.post('/api/driver/whatsapp/verify-code',async(req,res)=>{
 const phone=normalizeDriverPhone(req.body?.phone),code=String(req.body?.code||'').trim();
 if(!phone||!/^\d{6}$/.test(code))return res.status(400).json({error:'Escribe el número de WhatsApp y el código de 6 dígitos.'});
 try{
  const q=await pool.query('SELECT * FROM driver_whatsapp_codes WHERE phone=$1',[phone]),otp=q.rows[0];
  if(!otp||new Date(otp.expires_at).getTime()<Date.now())return res.status(410).json({error:'El código venció. Solicita uno nuevo por WhatsApp.'});
  if(otp.attempts>=5)return res.status(429).json({error:'Superaste los intentos. Solicita un código nuevo.'});
  const supplied=crypto.createHash('sha256').update(phone+':'+code).digest('hex');
  const a=Buffer.from(supplied,'hex'),b=Buffer.from(otp.code_hash,'hex');
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b)){
   await pool.query('UPDATE driver_whatsapp_codes SET attempts=attempts+1 WHERE phone=$1',[phone]);
   return res.status(401).json({error:'El código de WhatsApp es incorrecto.'});
  }
  await pool.query('DELETE FROM driver_whatsapp_codes WHERE phone=$1',[phone]);
  if(otp.purpose==='register'){
   const name=(otp.first_name+' '+otp.last_name).trim();
   const internal=crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
   const matches=await pool.query(
    'SELECT id FROM drivers WHERE identity_number=$1 OR login_phone=$2 OR whatsapp_phone=$2 ORDER BY id LIMIT 2',
    [otp.identity_number,phone]
   );
   if(matches.rowCount>1)
    return res.status(409).json({error:'Tus datos aparecen en más de una cuenta anterior. CENTRAL RIBERALTA debe unificarlas desde administración.'});
   let created;
   if(matches.rowCount===1){
    created=await pool.query(`UPDATE drivers SET name=$1,first_name=$2,last_name=$3,identity_number=$4,
      code_hash=$5,login_phone=$6,whatsapp_phone=$6,active=TRUE,approval_status='approved',
      device_token_hash=NULL,online_seen_at=NULL,updated_at=NOW() WHERE id=$7 RETURNING id,name`,
     [name,otp.first_name,otp.last_name,otp.identity_number,internal,phone,matches.rows[0].id]);
   }else{
    created=await pool.query(`INSERT INTO drivers(name,first_name,last_name,identity_number,code_hash,login_phone,whatsapp_phone,active,approval_status)
      VALUES($1,$2,$3,$4,$5,$6,$6,TRUE,'approved') RETURNING id,name`,
     [name,otp.first_name,otp.last_name,otp.identity_number,internal,phone]);
   }
   return res.status(201).json({ok:true,driver:{...created.rows[0],active:true,approval_status:'approved'},message:'WhatsApp verificado. Tu cuenta de conductor quedó activada automáticamente.'});
  }
  const account=await pool.query('SELECT id,name,active,vehicle_type,service_types FROM drivers WHERE login_phone=$1 OR whatsapp_phone=$1 LIMIT 1',[phone]);
  const d=account.rows[0];
  if(!d||!d.active)return res.status(403).json({error:'Tu cuenta todavía no está aprobada por CENTRAL RIBERALTA.'});
  const token=await issueDriverToken(d.id);
  res.json({ok:true,token,driver:{id:d.id,name:d.name,active:d.active,vehicle_type:d.vehicle_type,service_types:d.service_types}});
 }catch(err){if(err.code==='23505')return res.status(409).json({error:'El carnet, WhatsApp o nombre ya está registrado.'});console.error('Verificación de código:',err);res.status(503).json({error:'No se pudo completar la verificación.'});}
});
app.post('/api/driver/register-simple', async (req,res) => {
  const firstName=String(req.body?.first_name||'').trim();
  const lastName=String(req.body?.last_name||'').trim();
  const identity=String(req.body?.identity_number||'').replace(/[\\s-]/g,'').toUpperCase();
  const phone=normalizeDriverPhone(req.body?.phone);
  if(!firstName||firstName.length>60||!lastName||lastName.length>60||!/^[A-Z0-9]{5,20}$/.test(identity)||!phone)
    return res.status(400).json({error:'Completa nombre, apellido, carnet y WhatsApp válido.'});
  const name=firstName+' '+lastName;
  try {
    const matches=await pool.query('SELECT id FROM drivers WHERE identity_number=$1 OR login_phone=$2 OR whatsapp_phone=$2 ORDER BY id LIMIT 2',[identity,phone]);
    if(matches.rowCount>1) return res.status(409).json({error:'El carnet y el WhatsApp aparecen en cuentas diferentes. Contacta a CENTRAL RIBERALTA para corregirlos.'});
    let saved;
    if(matches.rowCount===1) {
      saved=await pool.query(`UPDATE drivers SET name=$1,first_name=$2,last_name=$3,identity_number=$4,
        code_hash=$5,login_phone=$6,whatsapp_phone=$6,active=TRUE,approval_status='approved',
        device_token_hash=NULL,is_online=FALSE,online_seen_at=NULL,updated_at=NOW() WHERE id=$7 RETURNING id,name,active,approval_status`,
        [name,firstName,lastName,identity,crypto.randomBytes(32).toString('hex'),phone,matches.rows[0].id]);
    } else {
      saved=await pool.query(`INSERT INTO drivers(name,first_name,last_name,identity_number,code_hash,login_phone,whatsapp_phone,active,approval_status)
        VALUES($1,$2,$3,$4,$5,$6,$6,TRUE,'approved') RETURNING id,name,active,approval_status`,
        [name,firstName,lastName,identity,crypto.randomBytes(32).toString('hex'),phone]);
    }
    return res.status(matches.rowCount?200:201).json({ok:true,driver:saved.rows[0],message:'Registro completado. Tu cuenta quedó activada automáticamente para conductores del grupo controlado de CENTRAL RIBERALTA.'});
  } catch(err) {
    if(err.code==='23505') return res.status(409).json({error:'El carnet o WhatsApp ya está asociado a otra cuenta.'});
    console.error('Solicitud de registro de conductor:',err);
    return res.status(503).json({error:'No se pudo enviar la solicitud. Intenta nuevamente.'});
  }
});
app.post('/api/driver/register-request', (_req,res) => res.status(410).json({error:'Usa el formulario de registro para enviar tu solicitud a Administración.'}));
app.post('/api/driver/login-simple', async (req,res) => {
  const phone=normalizeDriverPhone(req.body?.phone);
  const identity=String(req.body?.identity_number||'').replace(/[\\s-]/g,'').toUpperCase();
  if(!phone||!/^[A-Z0-9]{5,20}$/.test(identity))return res.status(400).json({error:'Ingresa tu WhatsApp y carnet de identidad.'});
  try {
    const found=await pool.query('SELECT id,name,active FROM drivers WHERE (login_phone=$1 OR whatsapp_phone=$1) AND identity_number=$2 LIMIT 1',[phone,identity]);
    const driver=found.rows[0];
    if(!driver)return res.status(401).json({error:'No encontramos una cuenta con esos datos. Revisa tu WhatsApp y carnet.'});
    if(!driver.active)return res.status(403).json({error:'Tu solicitud está pendiente de aprobación de CENTRAL RIBERALTA.'});
    const token=await issueDriverToken(driver.id);
    return res.json({ok:true,token,driver:{id:driver.id,name:driver.name,active:true}});
  } catch(err){console.error('Ingreso de conductor:',err);return res.status(503).json({error:'No se pudo validar tu acceso.'});}
});
app.post('/api/driver/register',(_req,res)=>res.status(410).json({error:'El registro ahora se completa con nombre, apellido, carnet y verificación por WhatsApp.'}));
app.post('/api/driver/login',(_req,res)=>res.status(410).json({error:'El ingreso vigente se realiza con tu número de WhatsApp y carnet de identidad.'}));

app.post('/api/driver/offline', requireDriver, async (req,res) => {
  try {
    await pool.query('UPDATE drivers SET is_online=FALSE,online_seen_at=NULL,updated_at=NOW() WHERE id=$1',[req.driverAccount.id]);
    res.json({ok:true,online:false});
  } catch(err){console.error('Desconexión de conductor:',err);res.status(503).json({error:'No se pudo registrar la desconexión.'});}
});

app.post('/api/driver/presence', requireDriver, async (req,res) => {
  const {latitude,longitude,city='Riberalta'}=req.body||{};
  if(!Number.isFinite(latitude)||latitude < -90||latitude > 90||!Number.isFinite(longitude)||longitude < -180||longitude > 180||!cities.has(city))
    return res.status(400).json({error:'Ubicación o ciudad no válida.'});
  try {
    await pool.query('UPDATE drivers SET online_latitude=$1,online_longitude=$2,online_city=$3,online_seen_at=NOW(),updated_at=NOW() WHERE id=$4',[latitude,longitude,city,req.driverAccount.id]);
    res.json({ok:true,online:true});
  } catch(err){console.error('Presencia de conductor:',err);res.status(503).json({error:'No se pudo actualizar tu ubicación conectada.'});}
});

app.get('/api/drivers/online', async (req,res) => {
  const city=String(req.query.city||'Riberalta');
  if(!cities.has(city)) return res.status(400).json({error:'Ciudad no válida.'});
  try {
    const result=await pool.query(`
      SELECT d.id,d.name,d.vehicle_type,d.online_latitude AS latitude,d.online_longitude AS longitude,
        CASE WHEN EXISTS(SELECT 1 FROM orders o WHERE o.driver=d.name AND o.status IN ('Aceptado','Conductor llegó','Viaje en curso')) THEN 'Ocupado' ELSE 'Disponible' END AS status
      FROM drivers d
      WHERE d.active=TRUE AND d.is_online=TRUE AND d.online_city=$1 AND d.online_seen_at>NOW()-INTERVAL '60 seconds'
        AND d.online_latitude IS NOT NULL AND d.online_longitude IS NOT NULL
      ORDER BY d.name
    `,[city]);
    res.json(result.rows);
  } catch(err){console.error('Conductores conectados:',err);res.status(503).json({error:'No se pudieron consultar los conductores conectados.'});}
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
    const phoneKey = clean.phone.replace(/\D/g, '');
    const sanction = await pool.query('SELECT false_reports,blocked_until FROM passenger_sanctions WHERE phone=$1', [phoneKey || clean.phone.trim()]);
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


app.post('/api/orders/:id/cancel-passenger', async (req, res) => {
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.replace(/\D/g, '') : '';
  if (!validOrderId(req.params.id) || !phone) return res.status(400).json({ error: 'Número de pedido o teléfono no válido.' });
  try {
    const result = await pool.query(
      "UPDATE orders SET status='Cancelado por pasajero', cancelled_at=NOW(), cancellation_reason='Cancelado por pasajero' WHERE id=$1 AND regexp_replace(phone, '[^0-9]', '', 'g')=$2 AND status='Pendiente' RETURNING id,status,cancelled_at",
      [req.params.id, phone]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Este pedido ya no está pendiente o los datos no coinciden. Si el conductor ya lo aceptó, comunícate con él.' });
    res.json({ id: result.rows[0].id, status: result.rows[0].status, cancelled: true });
  } catch (err) {
    console.error('Cancelación por pasajero:', err);
    res.status(503).json({ error: 'No se pudo cancelar el pedido. Intenta nuevamente.' });
  }
});

app.get('/api/orders', async (req, res) => {
  try {
    const driverName = (req.get('x-driver-name') || '').trim();
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    const { service, status, city } = req.query;
    const where = [];
    const values = [];
    const add = (clause, value) => { values.push(value); where.push(clause.replace('?', '$' + values.length)); };
    if (service && !services.has(service)) return res.status(400).json({ error: 'Filtro de servicio no válido.' });
    if (city && !cities.has(city)) return res.status(400).json({ error: 'Filtro de ciudad no válido.' });
    if (driverName) {
      const deviceToken = (req.get('x-driver-device') || '').trim();
      if (!/^[a-f0-9]{64}$/i.test(deviceToken)) return res.status(401).json({ error: 'Debes ingresar desde un dispositivo de conductor registrado.' });
      const tokenHash = crypto.createHash('sha256').update(deviceToken).digest('hex');
      const accountResult = await pool.query(
        'SELECT id,name,active,service_types,vehicle_type,blocked_until FROM drivers WHERE device_token_hash=$1 LIMIT 1',
        [tokenHash]
      );
      const account = accountResult.rows[0];
      if (!account || !account.active || account.name.trim().toLowerCase() !== driverName.toLowerCase()) return res.status(401).json({ error: 'El dispositivo no corresponde a una cuenta de conductor activa.' });
      if (account) {
        if (account.blocked_until && new Date(account.blocked_until).getTime() > Date.now()) return res.status(423).json({ error: 'Tu cuenta está bloqueada temporalmente por cancelaciones. Podrás conectarte nuevamente: ' + new Date(account.blocked_until).toLocaleString('es-BO') + '.', blocked_until: account.blocked_until });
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
        'SELECT id,service,city,customer,phone,pickup,destination,details,status,driver,vehicle_type,fare,estimated_km,estimated_fare,actual_km,commission_amount,passenger_arrival_response,driver_rating,driver_rating_comment,created_at FROM orders ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') + 'ORDER BY created_at DESC LIMIT 300', values
      );
      return res.json(result.rows);
    }
    if (!phone) return res.status(401).json({ error: 'Ingresa tu teléfono para consultar el estado de tus pedidos.' });
    // Aceptar el mismo número aunque el usuario lo escriba con espacios, guiones o prefijo +591.
    values.push(phone);
    where.push("regexp_replace(phone, '[^0-9]', '', 'g') = regexp_replace($" + values.length + ", '[^0-9]', '', 'g')");
    const result = await pool.query(
      'SELECT id,service,city,status,driver,vehicle_type,pickup,destination,fare,estimated_km,estimated_fare,actual_km,commission_amount,payment_status,passenger_rating,passenger_rating_comment,driver_rating,driver_rating_comment,created_at FROM orders WHERE ' +
      where.join(' AND ') + " AND ((status = 'Completado' AND COALESCE(completed_at, created_at) >= NOW() - INTERVAL '24 hours') OR (status IN ('Cancelado','Cancelado por pasajero','Rechazado','Expirado','No presentado') AND COALESCE(cancelled_at, created_at) >= NOW() - INTERVAL '2 hours') OR status NOT IN ('Completado','Cancelado','Cancelado por pasajero','Rechazado','Expirado','No presentado')) ORDER BY created_at DESC LIMIT 50", values
    );
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudieron consultar los pedidos.' }); }
});

function validOrderId(id) { return /^\d+$/.test(id); }

async function authorizeOrderParty(req, res) {
  // El conductor se autentica por el token del dispositivo, no por el nombre escrito.
  const token = (req.get('x-driver-device') || '').trim();
  if (/^[a-f0-9]{64}$/i.test(token)) {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const accountResult = await pool.query(
      'SELECT id,name,active FROM drivers WHERE device_token_hash=$1 LIMIT 1',
      [tokenHash]
    );
    const account = accountResult.rows[0];
    if (account && account.active) {
      const assigned = await pool.query(
        `SELECT id FROM orders WHERE id=$1
         AND (driver_id=$2 OR (driver_id IS NULL AND
           LOWER(translate(TRIM(driver),'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN')) =
           LOWER(translate(TRIM($3),'áéíóúüñÁÉÍÓÚÜÑ','aeiouunAEIOUUN'))))`,
        [req.params.id, account.id, account.name]
      );
      if (assigned.rowCount) return { role: 'conductor', name: account.name };
    }
  }
  // Normalizar el teléfono evita rechazos por espacios, guiones o prefijos.
  const phone = (req.get('x-customer-phone') || '').trim();
  if (phone) {
    const found = await pool.query(
      `SELECT id FROM orders WHERE id=$1
       AND regexp_replace(phone,'[^0-9]','','g') =
           regexp_replace($2,'[^0-9]','','g')`,
      [req.params.id, phone]
    );
    if (found.rowCount) return { role: 'pasajero', name: phone };
  }
  res.status(403).json({ error: 'No tienes acceso a esta solicitud. Verifica el teléfono del pedido o el dispositivo registrado del conductor.' });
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

app.patch('/api/orders/:id/arrival-response', async (req,res) => {
  const phone=typeof req.body?.phone==='string'?req.body.phone.trim():'';
  const response=String(req.body?.response||'');
  if(!validOrderId(req.params.id)||!phone||!['Ya salgo','Estoy arriba'].includes(response))
    return res.status(400).json({error:'Respuesta de recogida no válida.'});
  try{
    const result=await pool.query(
      `UPDATE orders SET passenger_arrival_response=$1,passenger_arrival_response_at=NOW()
       WHERE id=$2 AND phone=$3 AND status='Conductor llegó'
       RETURNING id,status,passenger_arrival_response,passenger_arrival_response_at`,
      [response,req.params.id,phone]
    );
    if(!result.rowCount)return res.status(409).json({error:'Este aviso ya no está activo. Comprueba el estado del viaje.'});
    res.json(result.rows[0]);
  }catch(err){console.error('Respuesta de llegada del pasajero:',err);res.status(503).json({error:'No se pudo enviar tu respuesta al conductor.'});}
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
    const orderResult = await client.query(`SELECT id,driver,status,service,actual_km,estimated_km,fare,pickup,destination FROM orders WHERE id=$1 AND driver=$2 FOR UPDATE`, [req.params.id, driverName]);
    if (orderResult.rowCount && orderResult.rows[0].status === 'Completado') {
      await client.query('COMMIT');
      return res.json({ id: orderResult.rows[0].id, status: 'Completado', driver: driverName, fare: Number(orderResult.rows[0].fare || 0), already_completed: true });
    }
    if (!orderResult.rowCount || !['Viaje en curso','Conductor llegó'].includes(orderResult.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No puedes finalizar este servicio en su estado actual.' });
    }
    const order=orderResult.rows[0];
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      let km=Number(order.actual_km||order.estimated_km||0);
      if(km<=0){try{km=Number(await routeDistanceKm(order.pickup,order.destination)||0);}catch(err){console.error('Recuperación de distancia para finalizar:',err);}}
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'No se pudo recuperar la distancia del recorrido. Comprueba la conexión e inténtalo nuevamente.'});}
      const minimum=order.service==='Taxi Moto'?10:15, perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm+newYearSurcharge()).toFixed(2));
    }else{
      fare=Number(req.body?.fare)+newYearSurcharge();
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'Indica un monto válido para el servicio.'});}
    }
    const feeCondition = ['lluvia','noche'].includes(req.body?.fee_condition) ? req.body.fee_condition : 'normal';
    const serviceFee = feeCondition === 'lluvia' ? 2 : feeCondition === 'noche' ? 3 : 1;
    const commission = Number((fare * 0.10).toFixed(2));
    const driverResult = await client.query('UPDATE drivers SET priority_score=LEAST(priority_score+2,1000), completed_trips=completed_trips+1, updated_at=NOW() WHERE LOWER(name)=LOWER($1) RETURNING id,priority_score,completed_trips', [driverName]);
    if (!driverResult.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'No se encontró la cuenta del conductor.' }); }
    const updated = await client.query(
      `UPDATE orders SET status='Completado', completed_at=NOW(), fare=$3, payment_status='Pendiente', commission_rate=10, commission_amount=$4, service_fee_amount=$5, fee_condition=$6
       WHERE id=$1 AND driver=$2
       RETURNING id,status,driver,fare,actual_km,payment_status,commission_rate,commission_amount,service_fee_amount,fee_condition`,
      [req.params.id, driverName, fare, commission, serviceFee, feeCondition]
    );
    await client.query('COMMIT');
    res.json({ ...updated.rows[0], service_fee_amount: serviceFee, commission_amount: commission, owner_total: Number((serviceFee + commission).toFixed(2)), priority_score: driverResult.rows[0].priority_score, completed_trips: driverResult.rows[0].completed_trips });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo finalizar el servicio.' });
  } finally { client.release(); }
});

app.post('/api/orders/:id/passenger-complete', async (req,res) => {
  const phone=typeof req.body?.phone==='string'?req.body.phone.trim():'';
  if(!validOrderId(req.params.id)||!phone)return res.status(400).json({error:'Pedido o teléfono no válido.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const found=await client.query('SELECT id,phone,driver,status,service,actual_km,estimated_km,estimated_fare,fare,pickup,destination FROM orders WHERE id=$1 FOR UPDATE',[req.params.id]);
    if(!found.rowCount||found.rows[0].phone!==phone){await client.query('ROLLBACK');return res.status(403).json({error:'No se encontró el pedido con ese teléfono.'});}
    const order=found.rows[0];
    if(order.status==='Completado'){await client.query('COMMIT');return res.json({id:order.id,status:'Completado',fare:Number(order.fare||0),already_completed:true});}
    if(!['Viaje en curso','Conductor llegó'].includes(order.status)){await client.query('ROLLBACK');return res.status(409).json({error:'Solo puedes finalizar cuando el servicio está en curso.'});}
    let fare;
    if(order.service==='Taxi Moto'||order.service==='Taxi Auto'){
      let km=Number(order.actual_km||order.estimated_km||0);
      if(km<=0){try{km=Number(await routeDistanceKm(order.pickup,order.destination)||0);}catch(err){console.error('Recuperación de distancia para pasajero:',err);}}
      if(km<=0){await client.query('ROLLBACK');return res.status(409).json({error:'No se pudo recuperar la distancia del recorrido. Comprueba la conexión e inténtalo nuevamente.'});}
      const minimum=order.service==='Taxi Moto'?10:15,perKm=order.service==='Taxi Moto'?2:3;
      fare=Number((minimum+Math.max(0,km-1)*perKm+newYearSurcharge()).toFixed(2));
    }else{
      fare=Number(order.fare??order.estimated_fare??req.body?.fare)+newYearSurcharge();
      if(!Number.isFinite(fare)||fare<0||fare>100000){await client.query('ROLLBACK');return res.status(400).json({error:'No hay una tarifa válida registrada. Solicita al conductor que confirme el monto.'});}
    }
    const feeCondition = ['lluvia','noche'].includes(req.body?.fee_condition) ? req.body.fee_condition : 'normal';
    const serviceFee = feeCondition === 'lluvia' ? 2 : feeCondition === 'noche' ? 3 : 1;
    const commission = Number((fare * 0.10).toFixed(2));
    const driver=await client.query('UPDATE drivers SET priority_score=LEAST(priority_score+2,1000),completed_trips=completed_trips+1,updated_at=NOW() WHERE LOWER(name)=LOWER($1) RETURNING id,priority_score,completed_trips',[order.driver]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'No se encontró la cuenta del conductor.'});}
    const updated=await client.query("UPDATE orders SET status='Completado',completed_at=NOW(),fare=$2,payment_status='Pendiente',commission_rate=10,commission_amount=$3,service_fee_amount=$4,fee_condition=$5 WHERE id=$1 RETURNING id,status,driver,fare,actual_km,payment_status,commission_rate,commission_amount,service_fee_amount,fee_condition",[req.params.id,fare,commission,serviceFee,feeCondition]);
    await client.query('COMMIT');
    res.json({...updated.rows[0],service_fee_amount:serviceFee,commission_amount:commission,owner_total:Number((serviceFee+commission).toFixed(2)),priority_score:driver.rows[0].priority_score,completed_trips:driver.rows[0].completed_trips});
  }catch(err){await client.query('ROLLBACK');console.error('Finalización por pasajero:',err);res.status(503).json({error:'No se pudo finalizar el servicio. Intenta nuevamente.'});}
  finally{client.release();}
});

app.post('/api/orders/:id/rating', async (req,res) => {
  const phone=typeof req.body?.phone==='string'?req.body.phone.trim():'';
  const rating=Number(req.body?.rating);
  const comment=typeof req.body?.comment==='string'?req.body.comment.trim().slice(0,500):'';
  if(!validOrderId(req.params.id)||!phone||!Number.isInteger(rating)||rating<1||rating>5)return res.status(400).json({error:'Selecciona una valoración de 1 a 5 estrellas.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const order=await client.query("UPDATE orders SET passenger_rating=$1,passenger_rating_comment=$2,passenger_rated_at=NOW() WHERE id=$3 AND phone=$4 AND status='Completado' AND passenger_rating IS NULL RETURNING id,driver,passenger_rating,passenger_rating_comment,passenger_rated_at",[rating,comment,req.params.id,phone]);
    if(!order.rowCount){
      const existing=await pool.query("SELECT id,driver,passenger_rating,passenger_rating_comment,passenger_rated_at FROM orders WHERE id=$1 AND phone=$2 AND status='Completado'",[req.params.id,phone]);
      if(existing.rowCount&&existing.rows[0].passenger_rating!=null){await client.query('COMMIT');return res.json({...existing.rows[0],already_rated:true});}
      await client.query('ROLLBACK');
      return res.status(403).json({error:'No se pudo guardar la valoración de este viaje.'});
    }
    const scoreDelta=rating===5?3:rating===4?2:rating===3?0:rating===2?-2:-3;
    const driver=await client.query("UPDATE drivers SET rating_sum=rating_sum+$1,rating_count=rating_count+1,average_rating=ROUND(((rating_sum+$1)::numeric/(rating_count+1)),2),priority_score=GREATEST(0,LEAST(1000,priority_score+$2)),updated_at=NOW() WHERE LOWER(name)=LOWER($3) RETURNING priority_score,average_rating,rating_count",[rating,scoreDelta,order.rows[0].driver]);
    if(!driver.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'No se encontró el conductor para actualizar su puntaje.'});}
    await client.query('COMMIT');
    res.json({...order.rows[0],priority_score:driver.rows[0].priority_score,average_rating:Number(driver.rows[0].average_rating),rating_count:driver.rows[0].rating_count,priority_change:scoreDelta});
  }catch(err){await client.query('ROLLBACK');console.error('Valoración del pasajero:',err);res.status(503).json({error:'No se pudo guardar tu valoración. Intenta nuevamente.'});}
  finally{client.release();}
});

app.post('/api/orders/:id/driver-rating', requireDriver, async (req,res) => {
  const driverName=(req.get('x-driver-name')||'').trim();
  const rating=Number(req.body?.rating);
  const comment=typeof req.body?.comment==='string'?req.body.comment.trim().slice(0,500):'';
  if(!validOrderId(req.params.id)||!driverName||!Number.isInteger(rating)||rating<1||rating>5)return res.status(400).json({error:'Selecciona una valoración de 1 a 5 estrellas.'});
  try{
    const result=await pool.query("UPDATE orders SET driver_rating=$1,driver_rating_comment=$2,driver_rated_at=NOW() WHERE id=$3 AND LOWER(driver)=LOWER($4) AND status='Completado' AND driver_rating IS NULL RETURNING id,driver_rating,driver_rating_comment,driver_rated_at",[rating,comment,req.params.id,driverName]);
    if(!result.rowCount){
      const existing=await pool.query("SELECT id,driver_rating,driver_rating_comment,driver_rated_at FROM orders WHERE id=$1 AND LOWER(driver)=LOWER($2) AND status='Completado'",[req.params.id,driverName]);
      if(existing.rowCount&&existing.rows[0].driver_rating!=null)return res.json({...existing.rows[0],already_rated:true});
      return res.status(403).json({error:'No se pudo guardar la valoración de este pasajero.'});
    }
    res.json(result.rows[0]);
  }catch(err){console.error('Valoración del conductor:',err);res.status(503).json({error:'No se pudo guardar la valoración. Intenta nuevamente.'});}
});

app.get('/api/orders/:id/messages', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (!validOrderId(req.params.id)) return res.status(400).json({ error: 'Solicitud no válida.' });
  try {
    const party = await authorizeOrderParty(req, res);
    if (!party) return;
    const afterId = Math.max(0, Number.parseInt(req.query.after_id,10)||0);
    const result = await pool.query(
      'SELECT id,sender_role,sender_name,body,created_at FROM order_messages WHERE order_id=$1 AND id>$2 ORDER BY id ASC LIMIT 100',
      [req.params.id, afterId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Carga de chat de carrera:', err);
    res.status(503).json({ error: 'No se pudo cargar el chat. Intenta nuevamente.' });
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
    const result = await pool.query(
      `UPDATE orders SET status='Aceptado', driver=$1, driver_id=$2, vehicle_type=$3
       WHERE id=$4 AND status='Pendiente' AND service=$5 AND city=$6
       RETURNING id,service,city,status,driver,driver_id,vehicle_type,created_at`,
      [driver.trim(), req.driverAccount.id, vehicle_type, req.params.id, service, city]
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
  const falseRequest = /(pedido\s*falso|solicitud\s*falsa|pasajero\s*no\s*aparece|no\s*se\s*present[oó]|pasajero\s*no\s*lleg[oó])/i.test(reason);
  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN'); inTransaction = true;
    const result = await client.query(
      `UPDATE orders
       SET status='Cancelado', cancelled_at=NOW(), cancellation_reason=$3
       WHERE id=$1 AND driver=$2 AND status IN ('Aceptado','Conductor llegó','Viaje en curso')
       RETURNING id,service,status,driver,phone,cancelled_at,cancellation_reason`,
      [req.params.id, driverName, reason]
    );
    if (!result.rowCount) { await client.query('ROLLBACK'); inTransaction = false; return res.status(409).json({ error: 'Este servicio ya terminó, fue cancelado o no está asignado a tu nombre.' }); }
    await client.query('DELETE FROM order_locations WHERE order_id=$1', [req.params.id]);
    // Un pedido falso/no-show confirmado sanciona al pasajero, no cuenta como cancelación del conductor.
    let driverPenalty = null;
    if (req.driverAccount?.id && !falseRequest) {
      const penalty = await client.query(`UPDATE drivers
        SET cancellation_count=cancellation_count+1,
            cancellation_blocks=CASE WHEN (cancellation_count+1)%3=0 THEN cancellation_blocks+1 ELSE cancellation_blocks END,
            blocked_until=CASE WHEN (cancellation_count+1)%3=0 THEN NOW()+CASE WHEN cancellation_blocks=0 THEN INTERVAL '30 minutes' WHEN cancellation_blocks=1 THEN INTERVAL '2 hours' ELSE INTERVAL '24 hours' END ELSE blocked_until END,
            updated_at=NOW()
        WHERE id=$1
        RETURNING cancellation_count,cancellation_blocks,blocked_until`, [req.driverAccount.id]);
      driverPenalty = penalty.rows[0] || null;
    }
    let passengerPenalty = null;
    if (falseRequest) {
      const rawPhone = String(result.rows[0].phone || '').trim();
      const phoneKey = rawPhone.replace(/\D/g, '') || rawPhone;
      const p = await client.query(`INSERT INTO passenger_sanctions(phone,false_reports,blocks_count,blocked_until)
        VALUES($1,1,1,NOW()+INTERVAL '1 hour')
        ON CONFLICT(phone) DO UPDATE SET
          false_reports=passenger_sanctions.false_reports+1,
          blocks_count=passenger_sanctions.blocks_count+1,
          blocked_until=NOW()+CASE WHEN passenger_sanctions.blocks_count=0 THEN INTERVAL '1 hour' WHEN passenger_sanctions.blocks_count=1 THEN INTERVAL '6 hours' WHEN passenger_sanctions.blocks_count=2 THEN INTERVAL '24 hours' ELSE INTERVAL '72 hours' END,
          updated_at=NOW()
        RETURNING false_reports,blocks_count,blocked_until`, [phoneKey]);
      passengerPenalty = p.rows[0] || null;
    }
    await client.query('COMMIT'); inTransaction = false;
    res.json({ ...result.rows[0], wallet_deducted: 0, false_request_reported: falseRequest, driver_penalty: driverPenalty, passenger_penalty: passengerPenalty });
  } catch (err) {
    if (inTransaction) await client.query('ROLLBACK');
    console.error(err);
    res.status(503).json({ error: 'No se pudo cancelar el servicio.' });
  } finally { client.release(); }
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const fare = Number(req.body?.fare);
  const commission = Number((fare * 0.10).toFixed(2));
  const paymentStatus = req.body?.payment_status;
  if (!/^\d+$/.test(req.params.id) || !Number.isFinite(fare) || fare < 0 || fare > 100000000 ||
      !['Pendiente', 'Pagado'].includes(paymentStatus)) {
    return res.status(400).json({ error: 'Importe o estado de pago no válido.' });
  }
  try {
    const result = await pool.query(
      `UPDATE orders SET fare=$1, commission_rate=10,
       commission_amount=$3, payment_status=$2
       WHERE id=$4 RETURNING id, fare, commission_rate, commission_amount, service_fee_amount, payment_status`,
      [fare, paymentStatus, commission, req.params.id]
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
    const result = await pool.query('SELECT id,name,active,priority_score,completed_trips FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudo consultar tu cuenta.'}); }
});
app.post('/api/driver/recharge-requests', requireDriver, async (req,res) => { return res.status(410).json({error:'Las recargas de conductores fueron eliminadas. No necesitas saldo para trabajar.'});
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
    const result = await pool.query(`SELECT id,name,first_name,last_name,identity_number,active,(whatsapp_phone IS NOT NULL OR login_phone IS NOT NULL) AS has_password,approval_status,login_phone,whatsapp_phone,vehicle_type,service_types,wallet_balance,rule_violations,rule_blocked_until,online_seen_at FROM drivers ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) { console.error(err); res.status(503).json({ error: 'No se pudo cargar la lista de conductores.' }); }
});

app.post('/api/admin/drivers', requireOwner, async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 80) return res.status(400).json({ error: 'Escribe un nombre de hasta 80 caracteres.' });
  // code_hash se conserva por compatibilidad con la base de datos, pero ya no se genera ni entrega un código de acceso al conductor.
  const internalHash = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
  try {
    const result = await pool.query('INSERT INTO drivers(name,code_hash) VALUES($1,$2) RETURNING id,name,active,paid_until', [name,internalHash]);
    res.status(201).json({ ...result.rows[0], message: 'Conductor creado. El conductor debe registrarse con celular y contraseña; aprueba su cuenta desde la lista de conductores.' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Ya existe un conductor con ese nombre.' });
    console.error(err); res.status(503).json({ error: 'No se pudo registrar el conductor.' });
  }
});

app.post('/api/admin/drivers/:id/renew', requireOwner, (_req,res) => res.status(410).json({error:'El cobro semanal fue reemplazado por recargas.'}));

app.post('/api/admin/drivers/:id/recharge', requireOwner, async (req,res) => { return res.status(410).json({error:'Las recargas de conductores fueron eliminadas.'});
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

app.post('/api/admin/drivers/:id/violation', requireOwner, async (req,res) => {
  const reason=typeof req.body?.reason==='string'?req.body.reason.trim().slice(0,500):'';
  if(!/^\d+$/.test(req.params.id)||reason.length<5)return res.status(400).json({error:'Indica el conductor y describe la falta (mínimo 5 caracteres).'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const found=await client.query('SELECT id,name,rule_violations FROM drivers WHERE id=$1 FOR UPDATE',[req.params.id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Conductor no encontrado.'});}
    const d=found.rows[0],count=Number(d.rule_violations||0)+1;
    let sanction='Advertencia registrada',until=null,active=true;
    if(count===2){sanction='Suspensión de 24 horas';until=new Date(Date.now()+24*60*60*1000);}
    else if(count===3){sanction='Suspensión de 7 días';until=new Date(Date.now()+7*24*60*60*1000);}
    else if(count>=4){sanction='Desactivación hasta revisión del administrador';active=false;}
    await client.query('UPDATE drivers SET rule_violations=$1,rule_blocked_until=$2,active=$3,updated_at=NOW() WHERE id=$4',[count,until,active,d.id]);
    await client.query('INSERT INTO driver_rule_violations(driver_id,reason,violation_number,sanction) VALUES($1,$2,$3,$4)',[d.id,reason,count,sanction]);
    await client.query('COMMIT');
    res.json({driver:d.name,violations:count,sanction,blocked_until:until,active});
  }catch(err){await client.query('ROLLBACK');console.error('Sanción de reglamento:',err);res.status(503).json({error:'No se pudo registrar la sanción.'});}
  finally{client.release();}
});

app.patch('/api/admin/drivers/:id/reject', requireOwner, async (req,res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({error:'Conductor no válido.'});
  try {
    const result=await pool.query("UPDATE drivers SET active=FALSE,approval_status='rejected',device_token_hash=NULL,updated_at=NOW() WHERE id=$1 AND active=FALSE RETURNING id,name",[req.params.id]);
    if(!result.rowCount)return res.status(409).json({error:'Solo se pueden rechazar solicitudes que aún no fueron aprobadas.'});
    res.json({id:result.rows[0].id,name:result.rows[0].name,approval_status:'rejected'});
  } catch(err){console.error(err);res.status(503).json({error:'No se pudo rechazar la solicitud.'});}
});

app.patch('/api/admin/drivers/:id/active', requireOwner, async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'Cambio de estado no válido.' });
  try {
    const result = await pool.query("UPDATE drivers SET active=$1,approval_status=CASE WHEN $1 THEN 'approved' ELSE 'pending' END,updated_at=NOW() WHERE id=$2 RETURNING id,name,active,paid_until,approval_status", [req.body.active,req.params.id]);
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
    WHERE d.active=true AND d.is_online=TRUE AND (d.blocked_until IS NULL OR d.blocked_until<=NOW()) AND s.city=$1 AND $2=ANY(s.service_types)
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
    const result = await pool.query('UPDATE drivers SET vehicle_type=$1, service_types=$2, is_online=TRUE, updated_at=NOW() WHERE id=$3 RETURNING name,vehicle_type,service_types,is_online', [vehicle, selected, req.driverAccount.id]);
    if (!result.rowCount) return res.status(404).json({error:'No se encontró tu cuenta de conductor.'});
    res.json(result.rows[0]);
  } catch(err) { console.error(err); res.status(503).json({error:'No se pudieron guardar tus servicios.'}); }
});

app.get('/api/driver/access', requireDriver, async (req,res) => {
  try {
    const result = await pool.query('SELECT priority_score,completed_trips,rejected_requests,average_rating,rating_count FROM drivers WHERE LOWER(name)=LOWER($1) LIMIT 1', [req.driverAccount.name]);
    res.json({name:req.driverAccount.name,priority_score:Number(result.rows[0]?.priority_score || 100),completed_trips:Number(result.rows[0]?.completed_trips || 0),rejected_requests:Number(result.rows[0]?.rejected_requests || 0),average_rating:Number(result.rows[0]?.average_rating || 5),rating_count:Number(result.rows[0]?.rating_count || 0)});
  } catch (err) { console.error(err); res.status(503).json({error:'No se pudo consultar el perfil del conductor.'}); }
});

app.post('/api/admin/reset-all', requireOwner, async (_req,res) => {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const removed={};
    for (const table of ['orders','wallet_transactions','recharge_requests','driver_payments','driver_login_codes','driver_push_subscriptions','driver_rule_violations','driver_rejected_orders','passenger_sanctions']) {
      const result=await client.query('DELETE FROM '+table);
      removed[table]=result.rowCount;
    }
    const reset=await client.query(`UPDATE drivers SET
      login_phone=NULL,password_hash=NULL,device_token_hash=NULL,whatsapp_phone=NULL,
      wallet_balance=0,active=FALSE,paid_until=NULL,vehicle_type=NULL,service_types=ARRAY[]::TEXT[],
      online_latitude=NULL,online_longitude=NULL,online_seen_at=NULL,
      priority_score=100,completed_trips=0,rejected_requests=0,cancellation_count=0,
      cancellation_blocks=0,blocked_until=NULL,rule_violations=0,rule_blocked_until=NULL,
      rating_sum=0,rating_count=0,average_rating=5.00,updated_at=NOW()`);
    await client.query('COMMIT');
    res.json({ok:true,removed,drivers_reset:reset.rowCount,message:'Reinicio completado. Los perfiles se conservaron y los conductores deben registrarse nuevamente.'});
  } catch(err) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Reinicio general CENTRAL RIBERALTA:',err);
    res.status(503).json({error:'No se pudo completar el reinicio. No se aplicaron cambios.'});
  } finally {client.release();}
});

app.get('/api/admin/summary', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE fare IS NOT NULL AND status='Completado') AS priced_orders,
        COALESCE(SUM(COALESCE(commission_amount,0)+COALESCE(service_fee_amount,0)) FILTER (WHERE status='Completado'),0) AS commission_total,
        COALESCE(SUM(COALESCE(commission_amount,0)+COALESCE(service_fee_amount,0)) FILTER (WHERE status='Completado' AND payment_status='Pagado'),0) AS commission_paid,
        COALESCE(SUM(COALESCE(commission_amount,0)+COALESCE(service_fee_amount,0)) FILTER (WHERE status='Completado' AND payment_status<>'Pagado'),0) AS commission_pending,
        COALESCE(SUM(fare) FILTER (WHERE fare IS NOT NULL AND status='Completado'), 0) AS driver_total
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


app.post('/api/admin/orders/:id/confirm-payment', requireOwner, async (req,res) => {
  if (!validOrderId(req.params.id)) return res.status(400).json({error:'Número de pedido no válido.'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const found=await client.query('SELECT id,status,payment_status,commission_amount,service_fee_amount FROM orders WHERE id=$1 FOR UPDATE',[req.params.id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Servicio no encontrado.'});}
    const order=found.rows[0];
    if(order.status!=='Completado'){await client.query('ROLLBACK');return res.status(409).json({error:'Solo se puede liquidar un servicio completado.'});}
    if(order.payment_status==='Pagado'){await client.query('ROLLBACK');return res.status(409).json({error:'Este pago ya fue confirmado.'});}
    const updated=await client.query("UPDATE orders SET payment_status='Pagado',payment_confirmed_at=NOW(),payment_confirmed_by='Administrador' WHERE id=$1 RETURNING id,payment_status,payment_confirmed_at,commission_amount,service_fee_amount",[req.params.id]);
    await client.query('COMMIT');
    const r=updated.rows[0];
    res.json({...r,owner_total:Number((Number(r.commission_amount||0)+Number(r.service_fee_amount||0)).toFixed(2))});
  } catch(err) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error(err);res.status(503).json({error:'No se pudo confirmar el pago.'});
  } finally {client.release();}
});

app.delete('/api/admin/orders/history', requireOwner, async (_req,res) => {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    const removed=await client.query('DELETE FROM orders RETURNING id');
    await client.query('COMMIT');
    res.json({deleted:true,count:removed.rowCount,message:'Historial de pedidos eliminado. Conductores y cuentas conservados.'});
  } catch(err) {
    await client.query('ROLLBACK').catch(()=>{});
    console.error('Borrado de historial:',err);
    res.status(503).json({error:'No se pudo borrar el historial.'});
  } finally { client.release(); }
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
    const purgeExpiredOrders=async()=>{try{const removed=await pool.query("DELETE FROM orders WHERE (status='Completado' AND COALESCE(completed_at,created_at)<NOW()-INTERVAL '24 hours') OR (status IN ('Cancelado','Cancelado por pasajero','Rechazado','Expirado','No presentado') AND COALESCE(cancelled_at,created_at)<NOW()-INTERVAL '2 hours')");if(removed.rowCount)console.log('Historial vencido eliminado: '+removed.rowCount+' pedidos');}catch(err){console.error('Limpieza automática de historial:',err)}};
    await purgeExpiredOrders();
    setInterval(purgeExpiredOrders,60*60*1000);
    app.listen(port, () => console.log('Puerta a Puerta escuchando en puerto ' + port));
  } catch (err) {
    console.error('No se pudo preparar la base de datos. El servidor no iniciará:', err);
    process.exit(1);
  }
}

start();
