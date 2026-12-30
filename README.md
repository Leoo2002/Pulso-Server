# Server

## Timeout de analitica de Ticketera

Las cuatro rutas `/api/tickets/analytics` (resumen, detalle, exportacion y
equipos) responden HTTP 504 y `code: ANALYTICS_TIMEOUT` cuando PostgreSQL
devuelve `57014`. El mensaje recomienda reducir las fechas o reintentar;
no se hacen reintentos automaticos ni se aumenta el timeout de la base.
El frontend muestra ese mensaje mediante el manejo de errores existente.

El correo clasifica el timeout como `DATABASE_TIMEOUT`, alerta **operativa**
de severidad media, no como ataque. Incluye funcion, codigo, duracion,
fechas, granularidad y cantidades de filtros, sin valores individuales.
La duracion incluye la espera de Supabase y el procesamiento hasta el fallo,
no es tiempo SQL puro. El detalle original permanece en los logs del servidor.
Otros fallos de la consulta se clasifican como `ANALYTICS_ERROR`; se conservan
los errores de validacion 400 y los permisos de acceso.

Preparar una copia de las definiciones de las dos funciones antes de migrar.
Aplicar primero en staging
`Pulso/supabase/migrations/20261229050000_optimize_ticketera_analytics.sql`,
basada en `Documentacion base de datos/ddl_completo.sql`. Requiere la vista
multi-servicio y los estados cerrados de DEGRA de las migraciones anteriores.
Reutiliza un conjunto por servicio, evita recalcular cierres para opciones y
casos fuera del periodo, y agrega indices para historial y detalles por caso.
Conserva firmas, resultados JSON, `STABLE`, `search_path` y permisos existentes;
el nuevo validador solo se concede a `service_role`.

La migracion es transaccional y crea indices no concurrentes: ejecutarla
en una ventana de mantenimiento porque puede bloquear escrituras. Tiene
`lock_timeout` de 5 segundos; un fallo revierte toda la migracion. No habilitar
`SECURITY DEFINER`, no conceder acceso a `anon`/`authenticated` ni modificar
el `statement_timeout` de produccion para ocultar el problema.
Si el esquema previo coincide con el DDL verificado y no hubo otros cambios,
`Pulso/supabase/optional/20261229_rollback_ticketera_analytics.sql` restaura
las dos funciones originales y elimina el nuevo validador. Conserva los indices.
En otro esquema, restaurar la copia tomada antes de migrar.

En una base vacia **aislada**, ejecutar con psql
`Pulso/supabase/tests/ticketera_analytics_optimization_isolated.sql`.
Construye el esquema de prueba, compara JSON completos con la funcion anterior
y mide ambas implementaciones con 6120 casos y 36484 observaciones sinteticas.
Los tiempos locales no garantizan rendimiento en produccion.
Para la consulta real, usar
`Pulso/supabase/optional/20261229_diagnosticar_analitica_ticketera.sql`
ajustando servicio y fechas; es de solo lectura pero ejecuta las consultas.
Desplegar el servidor para activar el nuevo tratamiento de errores.

## Edicion de tickets de Ventas

Los usuarios con rango Lider (2) y la herramienta de Ventas en su sesion pueden
actualizar estado, observacion y numero de IT de casos de Ventas. La API sigue
validando la herramienta y la ticketera de cada caso; el permiso no se extiende
a ONBO o Degra. Back Office y Desarrollo conservan sus permisos anteriores.
No requiere cambios en la base. Desplegar servidor y frontend y volver a
iniciar sesion si se cambiaron rango o herramientas, ya que el JWT conserva
las asignaciones hasta su vencimiento.

## Consultas de KPIs

`POST /api/kpis/productividad` y `POST /api/kpis/nps` comparten validacion
de sesion, fechas y filtros. Ejecutan `consultar_cxh` y `consultar_nps`,
respectivamente, con los siete parametros: `servicio`, `fecha_desde`,
`fecha_hasta`, `filtro_canal`, `filtro_empleado_id`, `filtro_legajo` y
`filtro_lider`. Los filtros opcionales se envian como null; empleado ID y
legajo son mutuamente excluyentes. Una fecha hasta nula solicita el mes.

Se conserva temporalmente el acceso a servicios y lideres editables de
productividad para probar las RPC; la autorizacion por roles especificos
queda pendiente. `/api/kpis/contexto` sugiere servicio y lider del JWT.
No se aceptan nombres de RPC enviados por el cliente.

`GET /api/kpis/alcances` usa los mismos permisos de KPI y ejecuta
`consultar_kpis_alcances`. Devuelve solo parejas unicas de subarea y servicio
de todos los meses, sin resultados historicos. Los registros incompletos se
omiten con una advertencia; los errores o formatos invalidos se notifican.
El historico puede omitir servicios de `dim_filtro_pliego` sin registros.

Para un servicio, NPS devuelve `periodo`, `general`, `por_lider` y `servicio`. Acepta tanto
la RPC anterior con `por_lider` en la raiz como la jerarquia
`subareas[].canalidades[].servicios[]`: en esta ultima selecciona la unica
entrada del servicio solicitado y conserva su resumen y equipos, sin mezclar
otros servicios ni usar el resumen global. Expone su area, subarea y canalidad
en `dimensiones` para las sugerencias del formulario. Si la RPC aun no incluye
area, ese metadato es null; no se infiere a partir de la subarea.
Una jerarquia invalida, sin el servicio solicitado o con coincidencias ambiguas
responde 502. Una jerarquia vacia con todos los conteos generales en cero es
un resultado valido sin encuestas, no un error de formato.
Los errores de negocio responden 400, las fallas de consulta 500
y los formatos inesperados 502. Las respuestas no se cachean por HTTP y
usan la compresion existente. La adaptacion de la jerarquia se aplica al
reiniciar o redesplegar el backend, sin modificar los calculos de Supabase.

Las rutas registradas de productividad, NPS y FCR incluyen `Server-Timing`
en las respuestas que reciben resultado de Supabase. `supabase` mide la espera
de la RPC, incluida la comunicacion HTTP y la lectura de su respuesta; no es
tiempo SQL puro. En respuestas exitosas, `preparacion` mide la adaptacion y
validacion posteriores a la RPC, antes de `res.json`. No incluye serializacion,
compresion, descarga, autenticacion previa ni arranque de la funcion del servidor.
Los valores estan en milisegundos, no contienen filtros ni datos individuales.
Para diagnosticar produccion, desplegar el backend y revisar la cabecera en
Network junto con TTFB y Content Download. No cambia los calculos ni requiere SQL.

Las tres rutas NPS (`/api/kpis/nps`, `/api/kpis/nps/detalle` y
`/api/kpis/nps/textos`) aceptan ademas `filtro_area`, `filtro_subarea`,
`filtro_canalidad` y `filtro_jefe`. Se validan como texto de hasta 250 caracteres
y se envian solo cuando tienen contenido. No se habilitan para la ruta anterior de CxH.
La comparacion con el periodo anterior y las consultas de textos/encuestas
deben recibir la misma segmentacion que el resumen.

El DDL actualizado ya incluye esos argumentos en las tres RPC y el helper.
Para cargar tambien las sugerencias de area, aplicar
`Pulso/supabase/migrations/20261204000000_add_nps_organization_filters.sql`:
solo agrega `area` al JSON de cada servicio de `consultar_nps`, sin alterar
argumentos, calculos, permisos ni funciones auxiliares. Requiere las firmas del
DDL actualizado de `Documentacion base de datos/ddl_completo.sql`. Desplegar
frontend y backend.

En las tres rutas NPS y las tres rutas FCR, `servicio` puede omitirse, ser null o estar vacio
si existe otro filtro informado (area, subarea, canalidad, jefe, lider o
identidad de agente; se conserva tambien el canal para consumidores anteriores).
Un servicio vacio se envia como null a Supabase; las tres respuestas lo
identifican como `servicio: ""`. Sin ningun filtro se responde 400 antes de
ejecutar la RPC. Las rutas anteriores de CxH y TMO conservan el servicio obligatorio.

### Productividad unificada

Las consultas de productividad, TMO, NPS y FCR admiten la cabecera
`X-KPI-Formato: base64-json-v1`. Con ella las respuestas exitosas contienen
`{ formato: "base64-json-v1", datos: "..." }`, donde `datos` es el JSON UTF-8
codificado en Base64. El frontend solicita y decodifica este formato para las
consultas de KPI, incluidas las respuestas desde cache; errores HTTP mantienen
su formato habitual. Sin la cabecera se conserva el JSON original para otros
clientes. El contexto y el catalogo compartidos no se codifican.
Base64 solo dificulta la lectura casual: no cifra ni protege los datos de
quien tiene acceso a ellos. Aumenta el tamaño sin comprimir y agrega trabajo de
codificacion. Desplegar el backend antes que el frontend actualizado.

`POST /api/kpis/productividad/unificada` ejecuta `public.consultar_productividad`
con los once argumentos: `servicio`, `fecha_desde`, `fecha_hasta`,
`filtro_empleado_id`, `filtro_legajo`, `filtro_lider`, `filtro_area`,
`filtro_canal`, `filtro_subarea`, `filtro_canalidad` y `filtro_jefe`.
Los omitidos se envian como null. Admite servicio vacio si existe otro filtro;
sin ninguno responde 400. Conserva la jerarquia `subareas/canalidades/servicios`
y las ramas `general.telefonico` y `general.digital`, incluso si son null.
No requiere `fuente` ni `por_lider` en la raiz ni aplana mediciones diferentes.
El frontend elige TMO para TELEFONICO, GxH para SOPORTE-RRSS DIGITAL y CxH
para los demas servicios DIGITAL, usando los totales exactos por servicio.

La ruta unificada reutiliza respuestas validas durante 30 segundos por instancia
del backend, con un maximo de 8 entradas y 8 MiB de JSON almacenado en total.
La clave incluye un hash de la sesion autenticada completa y los parametros RPC:
no se comparte entre sesiones ni alcances diferentes. La autorizacion y los
filtros se validan antes de leer la cache. No guarda errores ni respuestas
invalidas; una consulta anterior no puede sobrescribir una actualizacion nueva.
`X-KPI-Cache: HIT` identifica la reutilizacion y `MISS` una consulta a Supabase.
Las respuestas siguen usando `Cache-Control: no-store` para caches HTTP.
Actualizar y Reintentar en el frontend envian `Cache-Control: no-cache` para
invalidar la entrada y consultar nuevamente, tambien en comparaciones forzadas.
La cache evita RPC repetidas al cambiar de vista; no acelera la primera carga,
no comparte entradas entre procesos y desaparece al reiniciar el backend.
Los cambios externos de datos pueden tardar hasta 30 segundos en reflejarse en
esta capa; Actualizar evita esa espera. Desplegar frontend y backend juntos.

La nueva ruta comparte permisos, validacion, cancelacion y limite de tiempo
de las demas consultas. No altera `/api/kpis/productividad` (CxH anterior)
ni `/api/kpis/tmo`, utilizados por otras pantallas. No requiere migraciones
si ya existe la funcion suministrada; reiniciar el backend y desplegar el frontend.

Para incluir `area` en `subareas[].canalidades[].servicios[]`, aplicar
`Pulso/supabase/migrations/20261204020000_add_productividad_service_area.sql`.
Agrega el campo desde el catalogo interno de `consultar_tmo` y `consultar_cxh`;
la RPC unificada lo conserva sin modificar sus calculos. Es transaccional e
idempotente y no cambia argumentos ni permisos. El area se conserva como
metadato y argumento de la API; las vistas NPS, FCR y productividad ya no
ofrecen ese selector.

`Pulso/supabase/migrations/20261204030000_add_productividad_daily_totals.sql`
expone en los datos diarios de `consultar_cxh` los acumuladores originales
de GxH, los segundos working de ambas metricas, login, TMNL y los conteos de
cierre. La RPC unificada los transmite sin cambios para alimentar los graficos
originales sin reconstruir denominadores desde horas o ratios redondeados.
No cambia calculos, firmas, permisos ni los otros campos y conserva el area;
es transaccional e idempotente. Despues de aplicarla, actualizar la consulta
en el frontend.

Si PostgreSQL cancela la consulta con `57014`, la API devuelve HTTP 504 con
un mensaje explicito de tiempo de espera, sin reintentos automaticos.
Aplicar
`Pulso/supabase/migrations/20261204040000_fix_productividad_query_plan.sql`
para evitar planes genericos inadecuados para los filtros opcionales:
establece `plan_cache_mode = force_custom_plan` solo durante
`consultar_productividad` y sus llamadas internas a CxH/TMO, y restaura la
configuracion de la sesion al salir. No aumenta el timeout, no modifica
datos, calculos, JSON ni permisos, y es independiente de las migraciones
de area y totales diarios. Requiere que ya exista la RPC unificada.

FCR (`/api/kpis/fcr`, `/api/kpis/fcr/tabulaciones`, `/api/kpis/fcr/detalle`)
tambien admite `filtro_area`, `filtro_subarea`, `filtro_canalidad` y
`filtro_jefe`, validados como texto de hasta 250 caracteres. El servicio se
envia como `filtro_servicio`, sin renombrar su valor. Se conserva la validacion
del servicio devuelto por la RPC; una consulta sin servicio admite el null
del SQL y lo identifica como `servicio: ""` en HTTP.

Aplicar `Pulso/supabase/migrations/20261204010000_add_fcr_organization_dimensions.sql`
sobre las funciones del DDL actualizado: el resumen conserva servicio,
area, subarea y canalidad en `agentes[].dimensiones`, sin mezclar grupos
antes de los filtros locales. Mantiene el contrato `general`/`por_lider` y
los calculos de interacciones y recall para los consumidores existentes.
El helper reconoce los valores SIN LIDER y SIN JEFE de los registros sin
asignacion. Desplegar frontend y reiniciar el backend.

En NPS, sin servicio, el resumen conserva el `general` global de la RPC y devuelve
`por_servicio`, con los equipos y `dimensiones` de cada servicio de la jerarquia.
El frontend valida cada grupo y consolida lideres, identidades de agente y dias
sumando conteos, nunca promediando NPS. Asi evita perder servicios o repetir un
agente compartido en rankings y tendencias. Las sugerencias conservan todos
los servicios, canalidades, subareas, areas y jefes presentes.
Esta ampliacion no necesita otra migracion: el DDL actualizado ya permite
filtrar por area/subarea sin servicio. Si `dim_filtro_pliego.area` es null,
no se puede inferir un area ni generar su sugerencia a partir de la subarea.

Todas las consultas `POST /api/kpis/*` tienen un limite de 30 segundos:
si se supera, abortan la peticion a Supabase, registran la RPC afectada y
responden HTTP 504 con un error visible. Si el cliente cancela la peticion
o abandona la pantalla, tambien se aborta la peticion a Supabase. No se
reintenta automaticamente ni se devuelven datos vacios como si fuera un exito.
El frontend tiene un respaldo de 35 segundos para fallas de red o de
intermediarios. Reiniciar o redesplegar ambos para aplicar el cambio;
no requiere migraciones. El limite evita cargas indefinidas, pero no
reemplaza analizar el rendimiento real de las RPC en PostgreSQL.

```powershell
node --test .\src\routes\metricas.routes.test.js .\src\middlewares\compression.test.js
```

## Compresion de respuestas

Express comprime respuestas de mas de 1 KB cuando el cliente anuncia soporte
(`Accept-Encoding`, por ejemplo gzip). El navegador descomprime el contenido
automaticamente; el JSON y las rutas no cambian. Reiniciar o redesplegar el
backend para aplicar el middleware.

Prueba local:

```powershell
node --test .\src\middlewares\compression.test.js
```

## Registros de autenticacion

Los errores de JWT se clasifican segun la validacion real: `token_missing`
(cookie ausente), `token_expired` (JWT vencido) y `token_invalid` (JWT
invalido). Los errores genericos que mencionan tokens se registran como
`token_error`, sin asumir que estan vencidos. Se mantiene la politica anterior
de no enviar correos para errores de token.

Un GET a `/auth/recargar-storage` sin cookie registra una linea informativa;
otros errores siguen generando el evento de seguridad detallado. Las rutas se
registran completas, sin el query string. La ausencia de cookie no permite
determinar si el usuario cerro sesion o si el navegador dejo de enviarla.

Las rutas protegidas responden 401 para JWT ausente, invalido o vencido, y 403
para una sesion valida sin permisos. Las rutas publicas se registran fuera del
middleware JWT; no hay excepciones basadas en rutas relativas. El frontend
guarda la ruta solicitada, la valida antes de regresar despues del login y
ofrece reintento si falla la comprobacion por red o por el servicio.
Actualmente el retorno seguro admite las rutas activas `/logok/inicio` y
`/logok/tickets`, con sus parametros; al habilitar otras vistas protegidas
se debe actualizar la lista en `Pulso/src/app/guards/return-url.ts`.
Desplegar backend y frontend juntos: clientes que interpreten 403 como sesion
vencida deben actualizarse para reconocer 401.

```powershell
node --test .\src\middlewares\security-validation.middleware.test.js .\src\routes\auth.routes.test.js
```

## Datos de nomina en el JWT

El login con Google consulta `obtener_datos_usuario_nomina` con
`{ p_email: email }` del token Google verificado. Acepta el objeto
`{ datos, origen }` o una lista con una unica fila de ese formato.
Los campos de `datos` se incorporan a la raiz del JWT: `id`, `dni`, `mail`,
`lider`, `nombre`, `usuario`, `herramientas`, `rango`, `segmento` y `rol`
(si viene informado). `origen` se conserva en la raiz.

Nomina tiene prioridad: solo si `rol` o `rango` son nulos o faltan se consulta
`getrol` o `getrango`, respectivamente. Si falta `segmento` se mantiene
`SOPORTE-RRSS`; una lista vacia es valida y no activa ese valor anterior.
Sin registro (null, lista vacia o `datos: null`) se permite el login con
el esquema anterior y `nomina: null`. Un fallo RPC devuelve 500 y un formato
invalido 502, sin emitir cookie. No se ignoran errores de consulta.

Se conservan los claims de identidad de Google; la expiracion del JWT sigue
siendo de ocho horas. El login y `/auth/recargar-storage` devuelven el mismo
payload firmado, incluidos los datos de nomina. `rol` es el titulo del header,
no una fuente alternativa de autorizacion. Ticketera verifica por solicitud los
rangos y herramientas del JWT, sin volver a consultar asignaciones por RPC.
Las asignaciones permanecen vigentes hasta vencer la sesion (8 horas).
El acceso especial requiere `U_SECRET` configurado y usa el perfil fijo de
Desarrollo de Leonel Quiroga (`U936558`, rango 1, herramientas 10/11/12);
ignora el rango enviado por el navegador. Sin secreto devuelve 503.

Reiniciar el backend y volver a iniciar sesion para actualizar tokens existentes.
No requiere migraciones si la RPC ya esta desplegada. El frontend admite tanto
el segmento anterior (string) como la nueva lista de segmentos.

```powershell
node --test .\src\routes\auth.routes.test.js
```

## Alcance de alertas operativas

Las nuevas alertas se publican solo en la ticketera activa (`servicio`),
validada contra los accesos del usuario autenticado. `servicios` es opcional:
si se envia debe contener exactamente esa ticketera, incluso para administradores.
Publicacion y eliminacion admiten rangos 1 a 5, incluidos Lider, Jefatura y
Gerencia; siempre dentro de las herramientas asignadas en el JWT.

La eliminacion admite rangos 1 a 5, nunca agentes (0) ni perfiles invalidos.
Antes de ejecutar la RPC de borrado por ID, el servidor consulta las alertas
de la ticketera activa y verifica el ID y su pertenencia. Un ID ajeno o un
fallo de verificacion no ejecuta el borrado. Las alertas antiguas compartidas
requieren acceso a todos sus destinos, ya que el borrado es global.
No requiere migraciones; desplegar backend y frontend juntos.

## Optimizacion de imagenes antes de Supabase Storage

Las nuevas cargas de alertas operativas, `/crearTicketera` y `/tickets`
usan el mismo procesador `src/utils/optimize-image.js`, basado en `sharp`.
No requiere migraciones ni cambios de buckets.

- Detecta y decodifica el formato real JPEG/PNG/WebP, aunque difiera de otro
  MIME declarado permitido o sea `application/octet-stream`. La diferencia se
  registra como advertencia en el servidor con ruta y usuario del JWT, sin
  nombre ni contenido del archivo y sin generar por si sola un correo de seguridad. ITracker y Ventas
  mantienen la restriccion de JPEG/PNG tambien sobre el formato real. Rechaza
  formatos no permitidos, archivos corruptos, animaciones y entradas de mas de
  40 megapixeles con un error 400 visible. Conserva los limites de bytes y permisos.
- Corrige orientacion EXIF, elimina metadatos y limita el lado mayor a 1920px,
  sin agrandar imagenes pequenas. Conserva la proporcion y transparencia.
- Codifica siempre una nueva imagen WebP con calidad 82. Si supera el peso de
  entrada, compara tambien una version reprocesada del formato de origen;
  nunca reutiliza los bytes originales.
  La limpieza o reduccion obligatoria puede aumentar el peso en casos extremos;
  no se sacrifica legibilidad con recompresiones sucesivas para alcanzar un peso fijo.
- Guarda una sola version; la extension, el MIME y el peso registrado corresponden
  al archivo almacenado. En `ticketera_imagenes`, `nombre_original` conserva el
  nombre enviado como referencia; `ruta_archivo` y `tipo_mime` identifican la salida.
- Por proceso se admiten dos solicitudes multipart activas y cuatro en espera,
  por hasta 15 segundos; al saturarse responde 503 con `Retry-After`. La plaza
  se reserva antes de recibir archivos y se mantiene hasta terminar el trabajo,
  incluso si el cliente se desconecta durante el procesamiento. Se registran
  estado y tiempos; el limite no es compartido entre instancias.
  Dos cargas simultaneas pueden ser exigentes para una instancia de 512 MB;
  monitorear el uso real de memoria y ajustar el limite si es necesario.
- Valida todos los adjuntos de una solicitud antes de subir el primero. Mantiene
  la limpieza de objetos y registros si falla la persistencia.

Los enlaces firmados y las descargas sirven directamente la version almacenada,
sin guardar miniaturas ni copias del original. No modifica imagenes existentes.
El ahorro depende del contenido: validar capturas con texto pequeno antes de
produccion; 1920px y calidad 82 son el criterio inicial, no una garantia de peso.

Despliegue: instalar las dependencias (`npm install`; este repositorio ignora
el lockfile) y reiniciar o redesplegar el backend. `sharp` requiere Node.js
18.17+ o 20.3+; usar un Node LTS
compatible y permitir instalar las dependencias opcionales nativas del sistema
destino. El frontend no necesita cambios para consumir WebP.

Pruebas locales, sin conectar con Supabase:

```powershell
node --test .\src\utils\optimize-image.test.js .\src\routes\image-uploads.routes.test.js .\src\routes\alertas-operativas.routes.test.js .\src\middlewares\ticketera-access.test.js
```

## Proxy de Render

Cuando Render define `RENDER=true`, Express confia en un salto de proxy
(`trust proxy = 1`) antes de los limitadores. Fuera de Render se mantiene
`trust proxy = false`. No usar `true` para confiar en toda la cadena ni
desactivar las validaciones de express-rate-limit.

Esto permite usar la IP que el proxy de entrada informa en X-Forwarded-For.
Si Netlify actua como proxy, esa IP puede ser la de Netlify y compartir
limites entre usuarios. No aumentar los saltos sin verificar la cadena y
restringir los caminos de acceso directo al backend.
Redesplegar el servidor para aplicar el ajuste.

## Notificaciones de seguridad

Los eventos se registran en consola también en desarrollo local, pero no se
envían notificaciones por email, Slack ni Discord. Los envíos configurados se
habilitan cuando `RENDER=true` o `NODE_ENV=production`; no utilizar estos valores
localmente si no se desea enviar alertas reales. Los emails incluyen en copia
`fabrizio.zambanini@konecta.com`.

Al guardar un feedback se envía un correo con su tipo, mensaje, nombre, correo,
rol y fecha informada. Usa los mismos destinatarios, configuración SMTP y
restricciones de entorno que los emails de seguridad, sin cooldown. Si el envío
falla, el feedback permanece guardado y el error se registra en el servidor; no
hay reintentos automáticos.

## CORS

Se permiten solicitudes desde `https://pulso-arg.netlify.app`,
`https://pulso-arg.vercel.app`, el origen
configurado en `FRONTEND_URL`, `http://localhost:4200` y `http://localhost:3000`.
Los origenes se comparan sin barra final. Se mantienen las credenciales,
los metodos GET/POST/PUT/PATCH/DELETE/OPTIONS y los encabezados
Content-Type/Authorization. Otros origenes no reciben autorizacion CORS.

La configuracion esta en `src/config/cors.js`; reiniciar o redesplegar el
servidor para aplicar cambios. Prueba local sin servicios externos:

```powershell
node --test .\src\config\cors.test.js
```

## Acceso a Ticketera

`src/middlewares/ticketera-access.js` resuelve acceso a partir de las
`herramientas` y el `rango` del JWT verificado, emitido con datos de
`obtener_datos_usuario_nomina`. No consulta `obtener_herramientas_usuario` para
autorizar ni confia en mail, rango, segmentos o herramientas del body, query
o sessionStorage. No hay excepcion de acceso por rango: incluso Desarrollo
requiere las herramientas en su JWT.

| Perfil | Crear/buscar/detalle | Listar / metricas / exportar | Editar estados/comentarios | Crear/borrar alertas | Vista previa |
|---|---|---|---|---|---|
| Agente 0 | Si | No | No | No | No |
| Desarrollo 1 | Si | Si | Si | Si | Si |
| Lider 2, Jefatura 3, Gerencia 4 | Si | Si | No | Si | No |
| BO 5 | Si | Si | Si | Si | No |

Todas las acciones de la tabla exigen la herramienta de la ticketera concreta.
Otros rangos y perfiles invalidos se rechazan.
Mapeo: 10 ONBOARDING, 11 VENTAS, 12 ABONO/DEGRA; se comprueban ID y nombre
canonicos `TICKETERA_ONBOARDING`, `TICKETERA_VENTAS`, `TICKETERA_ABONO_DEGRA`.
El nombre ignora mayusculas y espacios exteriores.
`GET /api/ticketera/acceso` devuelve las herramientas efectivas de la sesion.
`GET /api/ticketera/permisos` devuelve `{ herramientas, permisos, perfil }`;
el frontend usa sus capacidades para mostrar controles. `perfil` contiene
email, rango, rol, usuario y segmentos del JWT. Sin asignacion, herramientas
ausentes/malformadas o rango invalido devuelve 403; sin identidad, 401.

El alcance de segmento acordado es la ticketera (ONBOARDING/VENTAS/DEGRA),
no la subdivison HOGAR/MOVIL/WSP dentro de ella. Cada RPC de listado recibe
`p_servicio` autorizado; una respuesta de otra ticketera se rechaza antes de
firmar adjuntos. Los casos a modificar se verifican contra su ticketera real.
No se puede ampliar el alcance cambiando el servicio en el navegador.

Un agente solo puede consultar `scope=mine` (correo del JWT) o buscar texto
concreto. `All`, texto vacio, comodines SQL `%`/`_` y filtros generales solos
no habilitan el listado (403), tanto en el endpoint unificado como en los
alternativos y legacy. Las coincidencias de agentes se verifican tambien
contra valores reales: las claves del JSON serializado de la RPC (por ejemplo
`email`) y los metadatos de imagenes no cuentan como coincidencia.
La busqueda por ID permite consultar detalle/adjuntos,
sin habilitar edicion. Para los demas rangos, el listado sin busqueda y sin
fechas explicitas se limita al ultimo mes calendario movil; buscar, Mis casos
y los filtros de fechas explicitos conservan su alcance. Los contadores del
inicio siguen siendo globales dentro de ONBOARDING, tambien para agentes.

En `/api/obtenerTickets`, `types` y `statuses` aceptan valores separados por
comas, y `motivoPrincipal` y `submotivo` filtran la clasificación propia de
cada ticketera. En ONBOARDING el motivo de ITracker se consulta en su detalle;
ITracker no tiene submotivo. `requiereContacto` y `contacto` solo aplican a
DEGRA. Estos filtros no amplían los permisos ni reemplazan la búsqueda concreta
o `scope=mine` exigidos a agentes.

El control cubre validar-acceso de la vista, listado/creacion por ticketera,
rutas legacy `/tickets`, resumen, analitica/detalle/exportacion ONBOARDING,
lideres, alertas operativas y carga de imagenes segun la ticketera real del caso.
Las actualizaciones ONBOARDING/VENTAS comprueban tambien el tipo del caso para
impedir usar la ruta de otra ticketera. No cambia permisos de otras herramientas.

`TICKETERA_ALLOW_ANY_PROFILE` ya no concede permisos. Solo Desarrollo puede
usar la vista previa de otro perfil: modifica datos visuales, nunca identidad,
herramientas ni acciones efectivas. Consultar perfiles ajenos por las rutas
de nomina/herramientas tambien exige rango 1.

### Imagenes inmutables despues de crear

`POST /api/crearTicketera` recibe JSON `{ servicio, ticket }` sin archivos, o
multipart con `servicio`, `ticket` (JSON) e `imagenes` (hasta 3). Comprueba y
optimiza todos los archivos antes de crear el caso; los guarda en esa misma
solicitud. La ruta legacy `/tickets` tambien recibe sus archivos al crear.
`POST /api/subirImagenesTicketera` devuelve 403 para todos, incluso Desarrollo
y BO: no se pueden agregar ni modificar imagenes de casos existentes.
Las rutas antiguas de creacion JSON siguen disponibles, sin carga posterior.

Si falla Storage o la persistencia de metadatos despues de crear el caso,
se limpian los adjuntos de esa solicitud y se devuelve 500 con `ticketCreado`,
`caso_id` e `id_tck`. El caso puede persistir sin adjuntos; no se garantiza una
transaccion atomica entre SQL y Storage. El frontend muestra el error y bloquea
el reenvio del formulario para evitar duplicados, sin ofrecer carga posterior.

### Despliegue

1. Verificar asignaciones de nomina -> segmentos_nomina ->
   herramientas_segmentos y las herramientas 10/11/12.
2. Aplicar en Supabase las migraciones previas de analitica/exportacion faltantes
   y luego `20261028000000_scope_onboarding_analytics.sql` del repo frontend.
   Preparar respaldo y revisar consumidores de la vista antes de aplicarla:
   la vista compartida pasa a devolver solo ONBOARDING.
3. Desplegar backend y luego frontend. No se aplican migraciones automaticamente
   al iniciar Express. Sin la nueva migracion, analitica devuelve error y no
   recurre a las RPC antiguas que mezclan ticketeras.
4. Verificar cuentas sin asignacion, con una o varias, y la matriz por rango.
   Emitir nuevos JWT con herramientas; los anteriores sin asignaciones no
   obtienen acceso. Este cambio no requiere nuevas migraciones.

La ruta historica `/tickets/statistics` ya no ejecuta su RPC global sin alcance:
devuelve 410 para perfiles antes habilitados y mantiene 403 para los demas.
Usar `/tickets/analytics`, limitado a ONBOARDING, con sus rutas de detalle/exportacion.

Alcance pendiente: aislamiento de filas entre subsegmentos de una misma
ticketera y
los riesgos de grants/RPC/Storage descritos en el reporte. Estos controles
de Express no sustituyen el endurecimiento del acceso directo a Supabase.

### Pruebas locales (Supabase simulado)

```powershell
node --test .\src\utils\ticket-access.test.js .\src\routes\auth.routes.test.js .\src\middlewares\ticketera-access.test.js .\src\routes\ticketera-analytics.routes.test.js .\src\routes\alertas-operativas.routes.test.js .\src\routes\image-uploads.routes.test.js
```
