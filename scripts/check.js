const fs = require('node:fs');
const vm = require('node:vm');
const server = fs.readFileSync('server.js', 'utf8');
const html = fs.readFileSync('central-riberalta/index.html', 'utf8');
new vm.Script(server, { filename: 'server.js' });
if (html.includes('async async function')) throw new Error('Interfaz: se encontró una declaración async duplicada.');

const scripts = html.split('<script').slice(1).map(part => part.slice(part.indexOf('>') + 1).split('</script>')[0]);
if (!scripts.length) throw new Error('No se encontró JavaScript en la app.');
scripts.forEach((source, index) => { if (source.trim()) new vm.Script(source, { filename: 'central-riberalta:inline-' + (index + 1) + '.js' }); });
const requiredServer = ["app.post('/api/driver/presence'", "app.get('/api/drivers/online'", "online_seen_at>NOW()-INTERVAL '60 seconds'", "const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);", "status IN ('Aceptado','Conductor llegó','Viaje en curso')", 'fare=$3', "payment_status='Pendiente'", 'commission_amount=$4', 'ADD COLUMN IF NOT EXISTS payment_status'];
for (const item of requiredServer) if (!server.includes(item)) throw new Error('Servidor: falta ' + item);
if (server.includes('commission_amount=ROUND(($1 * 10 / 100)')) throw new Error('No debe existir comisión por carrera.');
const requiredUi = ['onlineDriversStatus','refreshOnlineDrivers','renderOnlineDrivers','/driver/presence', 'Taxi Auto','Taxi Moto','Delivery','driverMap','customerLiveMap','router.project-osrm.org/route/v1/driving','customerTrailLine','Total a pagar al conductor','finalFare','function complete()','startGPS()'];
for (const item of requiredUi) if (!html.includes(item)) throw new Error('Interfaz: falta ' + item);
if (!html.includes("localStorage.setItem('central-active-order'")) throw new Error('No se guarda el seguimiento del pasajero.');
const requiredSettlement = ["commission_rate=10","service_fee_amount","fee_condition","feeCondition === 'lluvia' ? 2","feeCondition === 'noche' ? 3","owner_total"];
for (const item of requiredSettlement) if (!server.includes(item)) throw new Error('Liquidación de servicios: falta ' + item);
if (server.includes("wallet_balance=wallet_balance-1") || server.includes("wallet_balance>=1")) throw new Error('No debe exigirse ni descontarse saldo al conductor.');
const requiredCancellation = ["app.post('/api/orders/:id/cancel'", "app.delete('/api/admin/orders/:id'", "wallet_deducted: 0", "ADD COLUMN IF NOT EXISTS cancellation_reason", "cancellation_count=cancellation_count+1", "INTERVAL '30 minutes'", "INTERVAL '2 hours'", "INTERVAL '24 hours'", "CREATE TABLE IF NOT EXISTS passenger_sanctions", "INTERVAL '1 hour'", "INTERVAL '6 hours'", "INTERVAL '72 hours'", "blocked_until"];
for (const item of requiredCancellation) if (!server.includes(item)) throw new Error('Cancelación/administración: falta ' + item);
if (server.includes('Saldo insuficiente') || server.includes('Recarga para aceptar servicios')) throw new Error('No debe exigirse recarga para aceptar o completar un servicio.');
for (const item of ["app.post('/api/orders/:id/passenger-complete'", "app.post('/api/orders/:id/rating'", "app.post('/api/orders/:id/driver-rating'", 'rating_sum INTEGER', 'average_rating NUMERIC', 'driver_rating_comment', "INTERVAL '24 hours'"]) if (!server.includes(item)) throw new Error('Finalización/valoraciones/historial: falta ' + item);
if (!server.includes("req.body.phone.replace(/\\D/g, '')")) throw new Error('La cancelación del pasajero debe normalizar correctamente el teléfono.');
if (!html.includes("async function cancelPassengerOrder()") || !html.includes("'/orders/'+id+'/cancel-passenger'")) throw new Error('Falta el flujo completo para cancelar un pedido pendiente y volver a pedir.');
if (!html.includes('No necesitas recargar saldo')) throw new Error('La interfaz debe indicar que no hay recargas obligatorias.');
if (html.includes('rechargeAmount') || html.includes('sendRechargeRequest')) throw new Error('La interfaz no debe ofrecer recargas.');
if (!html.includes("localStorage.removeItem('central-active-order')")) throw new Error('Al finalizar, el pedido activo del pasajero debe limpiarse automáticamente.');
const requiredPriority = ['priority_score INTEGER NOT NULL DEFAULT 100','completed_trips INTEGER NOT NULL DEFAULT 0','rejected_requests INTEGER NOT NULL DEFAULT 0','driver_rejected_orders','priority_score-5','priority_score+2','ORDER BY d.priority_score DESC','rating_sum INTEGER','rating_count INTEGER','average_rating NUMERIC'];
for (const item of requiredPriority) if (!server.includes(item)) throw new Error('Puntaje/prioridad del conductor: falta ' + item);
const requiredFare = ["app.post('/api/fare-quote'", "estimated_km NUMERIC", "estimated_fare NUMERIC", "actual_km NUMERIC", "distanceMeters", "Math.max(0,km-1)*perKm", "actual_km=COALESCE(actual_km,0)+$1"];
for (const item of requiredFare) if (!server.includes(item)) throw new Error('Tarifas/GPS: falta ' + item);
const requiredFareUi = ['fareEstimate','scheduleFareQuote','latestQuote?.estimated_km','finalFareHint','RECORRIDO GPS:'];
for (const item of requiredFareUi) if (!html.includes(item)) throw new Error('Interfaz de tarifas: falta ' + item);


const requiredInvitations = ["CREATE TABLE IF NOT EXISTS driver_invitations","app.post('/api/admin/driver-invitations'","invitation_token","INTERVAL '7 days'","used_at IS NULL","active=TRUE","driver_invitations SET used_at=NOW()"];
for (const item of requiredInvitations) if (!server.includes(item)) throw new Error('Invitaciones personales: falta ' + item);
if (!server.includes("https://puerta-a-puerta-nsev.onrender.com")) throw new Error('La invitación debe abrir la URL real de la aplicación cliente/conductor.');
if (!server.includes("active=TRUE,approval_status='approved'")) throw new Error('El registro por invitación debe activar al conductor automáticamente.');
if (!server.includes("FOR UPDATE")) throw new Error('El uso de la invitación debe bloquearse transaccionalmente para impedir dobles registros.');
if (!html.includes("history.replaceState(null,'',location.pathname+'#driver')")) throw new Error('El enlace usado debe salir de la URL tras completar el registro.');
if (!html.includes("new URLSearchParams(location.search).get('inv')")) throw new Error('La app debe leer el enlace de invitación.');
const requiredDriverRegistration = ["app.post('/api/driver/register-request'", "app.post('/api/driver/login-simple'", "identity_number", "active)", "Tu solicitud está pendiente de aprobación"];
for (const item of requiredDriverRegistration) if (!server.includes(item)) throw new Error('Registro y aprobación del conductor: falta ' + item);
for (const item of ['driverFirstName','driverLastName','driverIdentity','COMPLETAR REGISTRO','CONECTARSE EN LÍNEA','DESCONECTARSE','/driver/register-request','/driver/login-simple']) if (!html.includes(item)) throw new Error('Formulario y conexión del conductor: falta ' + item);
if (html.includes('driverPassword') || html.includes('verifyDriverWhatsapp')) throw new Error('El registro no debe pedir contraseña ni código WhatsApp.');

console.log('OK: sintaxis, seguimiento GPS, solicitud de registro y aprobación, conexión/desconexión, liquidación 10% + tarifa variable, sin recargas ni saldo obligatorio, cancelación sin descuento, valoraciones y prioridad.');
