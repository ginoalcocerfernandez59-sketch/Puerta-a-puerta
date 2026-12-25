const fs = require('node:fs');
const vm = require('node:vm');

const server = fs.readFileSync('server.js', 'utf8');
const html = fs.readFileSync('index.html', 'utf8');

new vm.Script(server, { filename: 'server.js' });

const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
if (!scripts.length) throw new Error('No se encontró JavaScript en index.html');
scripts.forEach((match, index) => {
  if (match[1].trim()) new vm.Script(match[1], { filename: 'index.html:inline-script-' + (index + 1) + '.js' });
});

for (const required of ['Delivery', 'Riberalta', 'Guayaramerín']) {
  if (!server.includes(required) || !html.includes(required)) {
    throw new Error('Falta el servicio obligatorio: ' + required);
  }
}
if (!server.includes('commission_amount=ROUND(($1 * 10 / 100)::numeric, 2)')) {
  throw new Error('No se encontró el cálculo de comisión del 10%.');
}
if (!server.includes('clean.customer.length > 100') ||
    !server.includes('clean.phone.length > 30') ||
    !server.includes('clean.pickup.length > 300') ||
    !server.includes('clean.destination.length > 300') ||
    !server.includes('clean.details.length > 1000')) {
  throw new Error('Faltan límites de longitud para los datos de los pedidos.');
}
if (!server.includes("AND city=$4") || !server.includes("!cities.has(city)")) {
  throw new Error('La aceptación de pedidos no valida la ciudad del conductor.');
}
if (!html.includes("body:JSON.stringify({driver:n,service,city:$('driverCity').value})")) {
  throw new Error('La interfaz no envía la ciudad del conductor al aceptar.');
}

const manifest = JSON.parse(fs.readFileSync('manifest.webmanifest', 'utf8'));
if (manifest.name !== 'Puerta a Puerta Delivery' || manifest.display !== 'standalone' || !manifest.icons?.length) {
  throw new Error('El manifiesto PWA no contiene los datos básicos de instalación.');
}
new vm.Script(fs.readFileSync('sw.js', 'utf8'), { filename: 'sw.js' });
if (!html.includes("serviceWorker.register('/sw.js')") || !html.includes('rel="manifest"')) {
  throw new Error('La interfaz no registra el service worker o el manifiesto PWA.');
}
if (!server.includes("const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);")) throw new Error('Central Riberalta debe aceptar Taxi Auto, Taxi Moto y Delivery.');
if (!html.includes('data-tab="cliente"') || !html.includes('data-tab="conductor">Repartidor')) throw new Error('Faltan los paneles Cliente y Repartidor.');
if (!html.includes("+'&service=Delivery'")) throw new Error('El panel Repartidor no filtra solo pedidos Delivery.');
if (html.includes('data-service="Taxi Auto"') || html.includes('data-service="Taxi Moto"')) throw new Error('La interfaz aún muestra opciones de taxi.');
if (!html.includes("const p={service:'Delivery'")) throw new Error('El cliente no fuerza solicitudes de Delivery.');
if (!html.includes("const API_BASE='https://puerta-a-puerta-nsev.onrender.com'")) throw new Error('La interfaz no apunta al servidor de Delivery.');
if (!server.includes("https://ccindex-html.onrender.com") || !server.includes('Access-Control-Allow-Origin')) throw new Error('Falta CORS para la página Cliente/Repartidor.');
if (!server.includes("const services = new Set(['Taxi Auto', 'Taxi Moto', 'Delivery']);")) throw new Error('El servidor no acepta todos los servicios de Central Riberalta.');
if (!server.includes('DROP CONSTRAINT IF EXISTS orders_service_check') || !server.includes("CHECK (service IN ('Taxi Auto','Taxi Moto','Delivery'))")) throw new Error('Falta la migración compatible de la restricción de servicios.');
const central = fs.readFileSync('central-riberalta/index.html', 'utf8');\nconst centralScripts = [...central.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)];\ncentralScripts.forEach((match, index) => { if (match[1].trim()) new vm.Script(match[1], { filename: 'central-riberalta:inline-script-' + (index + 1) + '.js' }); });\nfor (const required of ['Taxi Auto', 'Taxi Moto', 'Delivery', 'central-riberalta.onrender.com', 'puerta-a-puerta-nsev.onrender.com', '/orders/', 'driverMap']) if (!central.includes(required)) throw new Error('Central Riberalta: falta ' + required);\nconsole.log('OK: sintaxis servidor, ambas interfaces, servicios Taxi/Delivery, mapa y API compartida.');
