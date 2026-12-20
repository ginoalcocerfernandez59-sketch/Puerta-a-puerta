# Puerta a Puerta Delivery

App ligera de DELIVERY para Riberalta y Guayaramerín. Roles: Cliente y Repartidor. No incluye taxi ni pasajeros.

Tarifa base provisional: Bs 8 de día y Bs 10 de noche. El importe final se confirma según distancia; no es tarifa oficial validada. GPS/rutas y cálculo automático por distancia no están integrados todavía.

Backend Node.js + Express y PostgreSQL en Render. Variables privadas: DATABASE_URL, ADMIN_KEY y DRIVER_KEY. Ejecutar npm install, npm test y npm start. /api/health comprueba la base de datos.

La consulta por teléfono no verifica titularidad mediante OTP. Antes del uso público debe añadirse SMS/OTP o token privado por pedido. Ubicación en vivo, rutas, QR Altoque y pagos digitales tampoco están implementados. Los pedidos requieren conexión al backend.

GitHub Actions compila APK de depuración mediante Capacitor. La compilación usa actualmente el icono SVG temporal; falta integrar el logotipo oficial adjuntado por el propietario antes de considerar la entrega final. Es un contenedor Android de esta aplicación web y necesita el backend publicado.
