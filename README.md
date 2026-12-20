# Puerta a Puerta Delivery

Aplicación web exclusivamente para coordinar envíos y entregas en Riberalta y Guayaramerín. Incluye panel de Cliente, panel de Repartidor y administración.

## Publicar en Render

El repositorio incluye `render.yaml` para crear el servicio Node y una base PostgreSQL.

1. Inicia sesión en Render y elige **New → Blueprint**.
2. Conecta el repositorio `ginoalcocerfernandez59-sketch/Puerta-a-puerta`.
3. Selecciona la rama `main` y confirma la creación de los recursos definidos en `render.yaml`.
4. Espera a que termine el despliegue. Render instalará dependencias con `npm install` y arrancará con `npm start`.
5. En el servicio web, revisa que existan `DATABASE_URL`, `ADMIN_KEY` y `DRIVER_KEY`. Render genera las dos claves si se crea el Blueprint tal como está definido.
6. Abre la URL pública del servicio y visita `/api/health`. La respuesta esperada es JSON con `"ok": true` y `"database": true`.
7. Prueba crear un pedido de prueba, verlo desde el panel Repartidor y comprobar que solo un repartidor pueda aceptarlo.

## Accesos de los paneles

- **Cliente:** solicita entregas con nombre, teléfono, punto de recogida y dirección de entrega.
- **Repartidor:** administración debe entregar la clave compartida `DRIVER_KEY` por un canal privado.
- **Administración:** el administrador debe usar la clave `ADMIN_KEY` configurada en Render.

No publiques ni compartas las claves en enlaces, capturas o grupos públicos. Si una clave se expone, cámbiala desde las variables de entorno de Render y reinicia el servicio.

## Instalar en el teléfono

Con el sitio publicado y abierto por HTTPS, usa el menú del navegador **Instalar aplicación** o **Añadir a pantalla de inicio**. La PWA almacena la interfaz básica para abrirla; las solicitudes y los datos requieren conexión al servidor.

## Comprobaciones

Ejecuta localmente:

```sh
npm install
npm test
npm start
```

El chequeo `npm test` valida sintaxis y contratos básicos. No reemplaza una prueba real entre varios teléfonos ni confirma que el servicio esté desplegado.

## Antes de operar con clientes

- Hacer pedidos de prueba en ambas ciudades y distintos pedidos de Delivery.
- Verificar aceptación simultánea desde dos repartidores, cambios de estado y chat.
- Configurar y custodiar las claves privadas.
- La autenticación actual de cliente usa el número telefónico enviado por el navegador; todavía no verifica la titularidad con SMS/OTP. No debe tratarse como identidad segura.
- El QR Altoque no está integrado. No anunciar cobros automáticos por QR hasta completar y probar esa integración.
- La aplicación no debe usarse para cobrar o liquidar dinero real hasta probar el flujo financiero y las condiciones de operación.

