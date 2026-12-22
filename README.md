# Gestión de tareas (herramienta interna)

Proyecto interno para una sola empresa (máx. ~20 usuarios). Next.js (App Router) + TypeScript + Prisma + PostgreSQL + Tailwind.

## Requisitos

- Node.js 20+ (recomendado)
- PostgreSQL (Railway o local)

## Variables de entorno

Crea un archivo `.env` en la raíz:

```bash
DATABASE_URL="postgresql://USER:PASSWORD@HOST:PORT/DB?schema=public"
JWT_SECRET="cambia-esto-por-un-secreto-largo"

# NextAuth/Auth.js (usado por middleware y logout)
AUTH_SECRET="cambia-esto-por-un-secreto-largo"

# Opcional (recomendado en producción)
NEXTAUTH_URL="http://localhost:3000"

# Login con Google (opcional)
GOOGLE_CLIENT_ID="..."
GOOGLE_CLIENT_SECRET="..."
# Restringe el acceso por dominio corporativo
ALLOWED_GOOGLE_DOMAIN="comerciointeligentebc.com"
```

Notas:
- `JWT_SECRET` es el secreto del login por username/contraseña (cookie `auth_token`).
- `AUTH_SECRET` es el secreto usado por `next-auth/jwt` y la ruta `/api/auth/[...nextauth]`.

Login con Google:
- Solo se permite el dominio configurado en `ALLOWED_GOOGLE_DOMAIN` (por defecto `comerciointeligentebc.com`).
- Si un usuario inicia sesion por primera vez con Google y el dominio es valido, se crea automaticamente en la base de datos.

Opcional para seed:

```bash
SEED_ADMIN_USERNAME="admin"
SEED_ADMIN_PASSWORD="Admin12345!"
```

Cron de papelera:

```bash
CRON_SECRET="cambia-esto-por-un-secreto-distinto"
```

## Instalación y ejecución

```bash
npm install
npm run prisma:generate
npm run prisma:migrate
npm run prisma:seed
npm run dev
```

Abre `http://localhost:3000`.

## Uso

- No hay registro público: crea usuarios en la DB (o usa `prisma:seed`).
- Roles:
  - `ADMIN`: crear/editar/eliminar tareas, reasignar.
  - `USER`: ver tareas, mover estado si está asignado, comentar.

## Papelera y limpieza automática

- La papelera vive en `/dashboard/papelera`.
- Las tareas eliminadas lógicamente conservan estado, asignados, comentarios, etiquetas y adjuntos.
- La limpieza automática se expone en `POST /api/cron/purge-trash`.
- Protege esa ruta con `Authorization: Bearer <CRON_SECRET>`.
- Sin `dry-run=false`, el endpoint sólo inventaría tareas y notas vencidas; no elimina nada.
- Antes de habilitarlo, verifica una copia restaurable de la base activa y revisa el inventario de vencidos. La retención se mide como 30 días exactos desde `deletedAt`.
- La eliminación real requiere además `PURGE_TRASH_ENABLED=true`; si falta, responde `423` sin tocar la base. Mantén esta variable ausente durante el despliegue de las correcciones.
- Tras aprobar expresamente la activación y verificar una copia restaurable, configura un programador diario a las **03:00 America/Mexico_City** para hacer `POST` a `https://TU-DOMINIO/api/cron/purge-trash?dry-run=false` con ese encabezado y establece `PURGE_TRASH_ENABLED=true`. En un cron que use UTC, la hora actual equivalente es **09:00 UTC**; comprueba la zona horaria del programador antes de activarlo.
- Una segunda ejecución simultánea devuelve HTTP 409. Cada ejecución registra inicio, corte, modo y recuentos en los logs del servicio.
- El borrado definitivo elimina referencias de tareas, pero conserva los archivos físicos para proteger adjuntos compartidos. Una limpieza de huérfanos requerirá inventario y una política de almacenamiento aparte.
- Las subidas y descargas de archivos usan un Railway Bucket privado compatible con S3. La configuración, la ventana de bloqueo previa al despliegue, el rescate de archivos efímeros, el costo y los respaldos están en [docs/attachment-storage-transition.md](docs/attachment-storage-transition.md).

### Diagnóstico de `Unauthorized`

1. En el navegador afectado, abre DevTools → Network, repite el envío a la papelera y anota hora, ruta, método, estado y el encabezado de respuesta `X-Auth-Stage`. Inspecciona **sólo los nombres** de cookies enviados; no compartas valores de cookies ni tokens.
2. Si `X-Auth-Stage: middleware` acompaña un 401, busca en los logs del servicio `[auth] middleware` para esa hora y ruta. `missing_session_cookie`, `invalid_nextauth_cookie` e `invalid_legacy_jwt` identifican fallos distintos.
3. Si el 401 no tiene ese encabezado, busca `[auth] handler` para distinguir un error de sesión NextAuth, identidad ausente o JWT propio inválido. Un `403` con `[auth] permission` indica una tarea o nota fuera de la papelera o del alcance del usuario.
4. Repite con una sesión iniciada por NextAuth y con el inicio de sesión propio en la base aislada. Compara las respuestas con `scripts/test-trash-http.ts`. No atribuyas un incidente histórico a una causa sin la solicitud y los logs correspondientes.
