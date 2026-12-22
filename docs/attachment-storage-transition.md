# Transición de adjuntos a Railway Bucket

Procedimiento operativo para la transición y futuras restauraciones. La purga automática debe permanecer desactivada.

## Configuración del servicio

Usar el Railway Bucket **privado** `zaha-lab-attachments` en `devoted-spirit`. En el servicio `GestionDeTareas`, usar referencias del Bucket, sin copiar secretos al repositorio:

| Variable del servicio | Referencia Railway |
| --- | --- |
| `ATTACHMENT_S3_BUCKET` | `${{Bucket.BUCKET}}` |
| `ATTACHMENT_S3_REGION` | `${{Bucket.REGION}}` |
| `ATTACHMENT_S3_ENDPOINT` | `${{Bucket.ENDPOINT}}` |
| `ATTACHMENT_S3_ACCESS_KEY_ID` | `${{Bucket.ACCESS_KEY_ID}}` |
| `ATTACHMENT_S3_SECRET_ACCESS_KEY` | `${{Bucket.SECRET_ACCESS_KEY}}` |
| `ATTACHMENT_S3_FORCE_PATH_STYLE` | `false` para Buckets recientes; `true` sólo si la ficha de credenciales indica estilo path |
| `ATTACHMENT_UPLOADS_DISABLED` | `true` durante mantenimiento; después `false` |

Si falta la configuración, falla HTTPS o falla S3, la subida de archivos devuelve `503` sin escribir en `public/uploads` ni publicar la referencia en PostgreSQL. La ruta `/uploads/<nombre>` mantiene las URL históricas y exige sesión y acceso a una tarea que referencia el objeto. Un objeto histórico ausente devuelve `404`; ninguna referencia de los 55 faltantes se elimina. Quitar un adjunto de una tarea retira sólo su referencia y conserva el objeto compartido.

## Ventana que bloquea al contenedor anterior

1. Anotar el ID del despliegue activo, hacer un respaldo PostgreSQL restaurable y revisar `/app/public/uploads`. No iniciar si faltan respaldos o si no se puede bloquear la ruta.
2. **Antes de reemplazar el contenedor**, crear en `GestionDeTareas` una Railway Edge Rule `block` con estado `423`, cuerpo `Subidas en mantenimiento` y condición **Path matches `/api/tasks/*/attachments`**. Esta ruta sólo acepta altas de adjuntos; no añadir `*` al final para no bloquear la ruta de quitar referencias. Conservar el resto de reglas y colocar ésta antes de cualquier regla `allow` más amplia. Las Edge Rules requieren dominio público y disponibilidad en el plan; si no están disponibles, detener el despliegue.
3. Probar desde el dominio público con `POST /api/tasks/maintenance-probe/attachments` y cuerpo vacío, sin cookies. Debe responder `423` con el texto de la regla. Sin bloqueo, el middleware actual respondería `401`; cualquier resultado distinto de `423` exige detenerse. Comprobar que el ID del despliegue activo no cambió y que las lecturas ordinarias siguen funcionando. La regla sólo impide solicitudes **nuevas**: esperar el drenaje de las solicitudes iniciadas antes de activarla y revisar los logs HTTP de esa ruta. Railway limita la recepción del cuerpo a 5 minutos y la duración total a 15 minutos; usar 15 minutos como ventana conservadora antes del rescate final.
4. Tras el drenaje, comprobar otra vez `/app/public/uploads` **en la instancia antigua** y repetir la comprobación inmediatamente antes del push. Si existe, transmitir `tar -C /app/public -cf - uploads` por `railway ssh --deployment-instance <ID>` a un directorio local fuera de Git con permisos `700/600`; verificar `tar -tf` y SHA-256. Comparar nombres con las referencias de la base y conservar también archivos sin referencia para análisis. Si aparecen archivos entre comprobaciones, rescatarlos y reiniciar la ventana de estabilidad.
5. Extraer el archivo en un directorio restringido. Ejecutar `IMPORT_UPLOADS_DIR=/ruta/absoluta npx tsx scripts/import-upload-files.ts` para inventario y hashes; sólo tras revisión ejecutar con `IMPORT_UPLOADS_APPLY=true` y variables del Bucket disponibles. El importador conserva los nombres, rechaza sobrescribir un objeto distinto y comprueba el SHA-256 tras descargar. No modifica PostgreSQL.
6. Configurar el Bucket y `ATTACHMENT_UPLOADS_DISABLED=true`; desplegar la versión con almacenamiento S3 **mientras la Edge Rule sigue activa**. Verificar `SUCCESS`, lectura de objetos rescatados con permisos, `404` para los faltantes y `503` para una subida controlada.
7. Cuando el Bucket y la aplicación estén verificados, cambiar `ATTACHMENT_UPLOADS_DISABLED=false` manteniendo aún la Edge Rule; esperar el nuevo despliegue `SUCCESS`. Retirar la regla sólo después de una nueva comprobación del contenedor y del Bucket. Probar una subida y descarga con una tarea de prueba autorizada y revisar que no aparece `public/uploads`.

La regla de borde es necesaria porque una variable leída por el código **nuevo** no puede detener subidas al contenedor **antiguo** antes del primer reemplazo. Si el plan no admite Edge Rules, se necesita otro bloqueo externo verificable; no continuar sólo con una comprobación puntual de que el directorio está vacío.

## Costo y respaldo

Railway publica un precio de **USD 0.015 por GB-mes** para Buckets, sin cargo por operaciones S3 ni salida del Bucket; la transferencia desde el servicio puede generar cargos de egreso del servicio. Como referencia, 1 GB cuesta aproximadamente USD 0.015/mes y 10 GB USD 0.15/mes, sujetos a la tarifa vigente. El Bucket de Zaha Lab fue creado tras autorización explícita; comprobar su consumo en Railway.

No configurar reglas de ciclo de vida para `uploads/`. Railway Buckets todavía no ofrece versionado ni bloqueo de objetos, por lo que se requiere exportación periódica independiente de objetos y base de datos, manifiestos SHA-256 y ensayos de restauración conjuntos. Un respaldo PostgreSQL por sí solo conserva metadatos, no los bytes de los archivos. Retener los objetos aunque se quite una referencia evita borrar archivos compartidos; inventariar huérfanos antes de cualquier política de limpieza.

## Reversión

Ante una regresión, volver a activar la Edge Rule de bloqueo y `ATTACHMENT_UPLOADS_DISABLED=true` antes de revertir código. Conservar el Bucket y todos sus objetos nuevos; exportar sus claves y SHA-256. No retirar la regla mientras el código antiguo, que escribe en almacenamiento efímero, pueda recibir subidas. La reversión de código no implica borrar archivos del Bucket ni referencias de PostgreSQL.

Fuentes: [Railway Buckets](https://docs.railway.com/storage-buckets), [Edge Rules](https://docs.railway.com/networking/edge-rules), [límites de solicitudes](https://docs.railway.com/networking/public-networking/specs-and-limits), [facturación de Buckets](https://docs.railway.com/storage-buckets/billing).
