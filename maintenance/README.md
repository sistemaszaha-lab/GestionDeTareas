# Mantenimiento diario de Zaha Lab

Este directorio contiene el servicio Railway `zaha-lab-maintenance` del proyecto `devoted-spirit`. Su horario es `0 9 * * *` UTC: **03:00 America/Mexico_City** con la zona horaria vigente. El servicio termina después de cada ejecución; Railway omite una ejecución si la anterior sigue activa. La aplicación protege adicionalmente la purga con un bloqueo consultivo de PostgreSQL.

## Estado seguro

- `MAINTENANCE_MODE=dry-run` es obligatorio para arrancar el ejecutor actual. La llamada usa siempre `?dry-run=true` y exige `CRON_SECRET` por Bearer. El secreto se referencia desde `GestionDeTareas`, no se copia al repositorio ni se imprime.
- `PURGE_TRASH_ENABLED` permanece **ausente** en la aplicación. Aun con una llamada manual `dry-run=false`, el endpoint responde `423`.
- El volcado PostgreSQL usa `Postgres-Clean.DATABASE_URL` en la red privada. Los adjuntos se leen del Bucket `zaha-lab-attachments` con clave **de sólo lectura**. Los respaldos se escriben en `zaha-lab-backups` con una clave distinta.
- Cada ejecución hace `pg_dump` en formato custom, restaura el archivo en PostgreSQL temporal aislado y cuenta usuarios, tareas, notas, comentarios y asignaciones. Copia cada objeto de adjuntos por SHA-256, lo vuelve a descargar y comprueba el hash. Publica un manifiesto sólo después de completar todas las verificaciones. Entonces ejecuta el `dry-run` de la purga.
- Los objetos son direccionados por contenido (`database/<sha256>.dump`, `objects/<sha256>`); un respaldo diario añade un manifiesto `runs/<fecha>-<id>.json`. **La retención de respaldos es de 30 días**, independiente de los 30 días de la papelera. Sólo después de generar y comprobar un respaldo nuevo y terminar el `dry-run` se eliminan manifiestos vencidos y objetos sin referencias que también tengan más de 30 días. Siempre se conserva el manifiesto actual y sus objetos compartidos; un manifiesto inválido detiene la limpieza. Los 55 adjuntos históricos que ya faltaban siguen ausentes: la base conserva sus referencias, pero el respaldo no puede recrear sus bytes.

## Costos y alertas

El respaldo aborta si el dump supera **200 MiB** o si los adjuntos fuente superan **1 GiB** en una ejecución. Estos límites se pueden cambiar con `MAINTENANCE_MAX_DUMP_BYTES` y `MAINTENANCE_MAX_SOURCE_BYTES` tras revisar capacidad y presupuesto. El Bucket de respaldo se factura a USD 0.015/GB-mes; el cron usa cómputo mientras corre y puede generar egreso del servicio. El costo es variable. No se ha cambiado el límite del workspace, que también aloja otros proyectos.

Cada ejecución escribe un registro JSON de éxito con ID, manifiesto, SHA-256 del ejecutor (`sourceSha256`), recuentos restaurados, resultado `dry-run` y objetos retirados por retención; un fallo escribe el paso y sale con código 1 para que Railway marque el run fallido. Comparar `sourceSha256` con `sha256sum maintenance/run.mjs` del commit publicado para comprobar la versión desplegada. Railway mantiene historial en `railway cron list --service zaha-lab-maintenance --json` y logs en `railway logs --service zaha-lab-maintenance`. El ejecutor usa `MAINTENANCE_ALERT_WEBHOOK_URL` HTTPS para notificación inmediata de fallo, incluyendo fallos de respaldo, `dry-run` y límites de tamaño. El payload sólo incluye proyecto, ID, paso y motivo clasificado; nunca secretos. Las pruebas aisladas verifican la entrega al receptor HTTP local, pero **aún falta configurar y probar el destino HTTPS real**. Hasta entonces, revisar que exista un run `EXITED` con `status=success` por día: un run omitido por concurrencia no genera un respaldo nuevo.

Railway no permite activar sus snapshots nativos en este workspace **Hobby**; la API exige Pro. Este respaldo lógico y de objetos funciona sin cambiar el plan. Ambos Buckets y la base siguen en Railway, de modo que conviene añadir en el futuro una copia fuera del proveedor para desastres regionales.

## Restauración verificable

1. Elegir un manifiesto `runs/*.json` del Bucket de respaldo. Descargar el manifiesto, el objeto `database.key` y cada `attachments[].backupKey` a un directorio fuera de Git con permisos `700/600`. Usar las credenciales del Bucket de respaldo mediante variables de entorno, sin pegarlas en comandos compartidos ni activar proxies públicos.
2. Comprobar SHA-256 de `database.key` y de **cada** objeto contra el manifiesto. Interrumpir la restauración si falta un objeto o difiere un hash.
3. Crear una instancia PostgreSQL **aislada** y vacía. Ejecutar `pg_restore --no-owner --no-acl --dbname=<base_aislada> postgres.dump`. Comparar usuarios, tareas, notas, comentarios y asignaciones con `database.restoredCounts`; comprobar también tareas y notas activas.
4. Importar los adjuntos al Bucket privado de destino preservando las claves `sourceKey`, verificar descarga y SHA-256, y sólo entonces probar la aplicación apuntando a la base y Bucket aislados. Nunca restaurar encima de producción como ensayo.

El ensayo del 22 de diciembre de 2026 recuperó en PostgreSQL local aislado 11 usuarios, 304 tareas, 12 notas, 150 comentarios y 376 asignaciones; el único adjunto existente verificó su SHA-256. El respaldo descargado se conserva fuera de Git en `/home/david-va/Backups/ZahaLab/2026-12-22-automatic-verify`. La versión con límites de tamaño se desplegó con estado `SUCCESS` (`9313431f-c2e7-4b91-a1f0-e9c4f353e3a1`) y su ensayo posterior registró `status=success`, `dryRun=true`, 262 tareas y 8 notas vencidas, con los mismos recuentos restaurados (`runs/2026-12-23T01-28-17-887Z-c148b9dd.json`).

## Activación posterior de la purga real

**Requiere autorización expresa nueva.** Antes de la primera purga, verificar un respaldo reciente descargado y restaurado, revisar el inventario de vencidos y comprobar que la retención de 30 días corresponde a `deletedAt`. Ejecutar el primer borrado real de forma manual y supervisada después de habilitar `PURGE_TRASH_ENABLED=true` sólo en la aplicación; la ruta exige `CRON_SECRET`. Comparar después los identificadores y relaciones de tareas activas, notas, usuarios, comentarios y asignaciones. El cron continuará en `dry-run` hasta una modificación y despliegue separados de `run.mjs` que cambien explícitamente la URL a `dry-run=false` y el control `MAINTENANCE_MODE`. Nunca activar el modo real sólo por cambiar el horario. Ante una regresión, quitar `PURGE_TRASH_ENABLED` y redesplegar la aplicación; conservar respaldos y objetos del Bucket.

Fuentes: [cron de Railway](https://docs.railway.com/cron-jobs), [precios](https://docs.railway.com/pricing), [respaldos nativos](https://docs.railway.com/volumes/backups), [Buckets](https://docs.railway.com/storage-buckets/billing).
