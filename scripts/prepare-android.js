const fs = require('node:fs');
const role = process.argv[2];
if (!['cliente', 'repartidor'].includes(role)) throw new Error('Uso: node scripts/prepare-android.js cliente|repartidor');
fs.mkdirSync('www', { recursive: true });
for (const file of ['index.html', 'manifest.webmanifest', 'sw.js', 'icon.svg']) fs.copyFileSync(file, 'www/' + file);
const htmlPath = 'www/index.html';
let html = fs.readFileSync(htmlPath, 'utf8');
const hiddenRole = role === 'cliente' ? 'repartidor' : 'cliente';
html = html.replace('</head>', '<style>[data-tab="' + hiddenRole + '"],#' + hiddenRole + '{display:none!important}</style></head>');
if (role === 'repartidor') {
  html = html.replace('</body>', '<script>document.querySelector("[data-tab=\\"repartidor\\"]")?.click();</script></body>');
}
fs.writeFileSync(htmlPath, html);
const appId = role === 'cliente' ? 'bo.puertaapuerta.delivery.cliente' : 'bo.puertaapuerta.delivery.repartidor';
const appName = role === 'cliente' ? 'Puerta a Puerta Cliente' : 'Puerta a Puerta Repartidor';
fs.writeFileSync('capacitor.config.json', JSON.stringify({ appId, appName, webDir: 'www' }, null, 2) + '\n');
console.log('Preparada variante Android:', role, appId);
