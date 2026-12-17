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

for (const required of ['Taxi Auto', 'Taxi Moto', 'Delivery', 'Riberalta', 'Guayaramerín']) {
  if (!server.includes(required) || !html.includes(required)) {
    throw new Error('Falta el servicio obligatorio: ' + required);
  }
}
if (!server.includes('commission_amount=ROUND(($1 * 10 / 100)::numeric, 2)')) {
  throw new Error('No se encontró el cálculo de comisión del 10%.');
}
if (!server.includes("AND city=$4") || !server.includes("!cities.has(city)")) {
  throw new Error('La aceptación de pedidos no valida la ciudad del conductor.');
}
if (!html.includes("body:JSON.stringify({driver:n,service,city:$('driverCity').value})")) {
  throw new Error('La interfaz no envía la ciudad del conductor al aceptar.');
}
console.log('OK: sintaxis del servidor y del navegador; servicios y comisión del 10% presentes.');
