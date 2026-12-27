# Deploy del transporte HTTP remoto (M2)

`mcp.lumbre.pro` está **desplegado y verificado** desde el 25 ago 2026. Esto ya
no es un plan: es cómo se opera.

## Cómo está montado

| Pieza | Dónde | Qué |
|---|---|---|
| Servicio | `/srv/lumbre-mcp` del VPS | `compose.yml` (el de `deploy/compose.yml`), `.env` con la imagen por huella y `despliegues.log`; la imagen sale del registro `git.dualhand.com/fodaveg/lumbre-mcp` |
| Contenedor | `lumbre-mcp` | `node dist/http.js`, escucha en 8787 |
| Borde | `/srv/edge/conf.d/mcp-lumbre-pro.caddy` | Caddy termina TLS y hace proxy |
| Estado | volumen `lumbre-mcp_state` | huella de notas + grants OAuth cifrados y clave estable |

El contenedor **no publica puertos al host**: Caddy lo alcanza por el DNS de la
red Docker externa `edge` (`lumbre-mcp:8787`), igual que hace con
`lumbre-app:3000`. El único camino de entrada es HTTPS por el borde.

No hay un `LUMBRE_TOKEN` global en el servidor. OAuth abre el consentimiento en
la sesión web de Lumbre y canjea por backchannel una credencial dedicada; el
relé la cifra y resuelve cada bearer OAuth opaco localmente. El bearer OAuth
nunca se reenvía a Lumbre y ningún token pasa por el navegador.

El despliegue falla cerrado si falta o mide menos de 32 caracteres
`LUMBRE_MCP_BACKCHANNEL_SECRET`. Debe configurarse con el mismo valor en los
contenedores de Lumbre y lumbre-mcp. Desde el 30 ago 2026 ambos lados de
producción lo tienen configurado y el flujo OAuth pasó QA real desde Codex. En
un despliegue nuevo hay que conservar esa igualdad y repetir el QA: discovery
verde solo certifica metadata, no el flujo OAuth.

`oauth.key` y `oauth-store.json` forman una unidad de backup: hay que copiar y
restaurar ambos juntos, con permisos `0600`, o descartar ambos y volver a
autorizar todos los clientes. Restaurar el store sin su clave, o con otra,
impide iniciar el listener; una instancia ya levantada respondería 503 en
`/readyz`. Nunca regenerar una clave encima de un store existente. El volumen
completo sigue siendo secreto aunque la credencial upstream esté cifrada. Los
stores provisionales v1/v2 se rechazan sin modificarlos: archiva store+clave,
retíralos manualmente y reautoriza por sesión web. La imagen actual corre con
el usuario de la imagen base;
moverla a non-root exige preparar ownership de `/state` en la imagen/volumen y
se deja para el cambio de runtime correspondiente, no para este lote OAuth.

El store se sirve de una **caché en memoria** que se sustituye dentro de la cola
de escritura, en cuanto el `rename` confirma: sin ella, cada petición con bearer
OAuth releía, parseaba y normalizaba el fichero entero. La premisa es que **un
solo proceso** escribe ese fichero, y hoy se cumple (un contenedor, un
`node dist/http.js`, sin réplicas). Si alguna vez se replica el servicio, dos
procesos no comparten esa memoria y se servirían grants viejos entre sí: habría
que mover el store a un almacén compartido o invalidarlo por `mtime` ANTES de
escalar. `/readyz` no se contesta desde la caché: relee del disco y adopta lo
leído (solo si nadie escribió mientras validaba), así que un cambio externo del
fichero acaba viéndose. El retraso máximo lo marca **el healthcheck, cada 30 s**
—es el único que consume `/readyz`, porque el borde no lo publica—, no los
cinco segundos de su caché interna, que solo evitan repetir la comprobación.

Cada reemplazo del store solicita `fsync` del temporal antes del `rename` y del
directorio de estado después. Los tests sabotean y verifican ese orden; esto no
equivale a certificar supervivencia a corte eléctrico del volumen o hardware del
VPS. `/readyz` comparte una sola comprobación concurrente, cacheada cinco
segundos, y Caddy la bloquea: solo la consume el healthcheck interno por
`127.0.0.1`.

### Una sola instancia, y por qué

El relé corre como **un único proceso** y tiene que seguir así: nada de
`docker compose up --scale`, de un segundo contenedor sobre el mismo volumen ni
de despliegues azul/verde que dejen dos vivos a la vez. `container_name` fijo ya
impide `--scale`, y el deploy recrea el contenedor (para el viejo y luego
arranca el nuevo), así que nunca hay dos. Lo que se rompería con dos:

- **Se pierden escrituras del store OAuth.** Cada proceso reescribe el fichero
  entero desde su caché en memoria. Medido el 10 oct 2026
  (`docs/audit-abuso-y-limites-20261010.md`, hallazgo 5): dos procesos sobre el
  mismo directorio, 10 `/authorize` alternados, todos 302, y solo 5 pendientes
  en disco. En la práctica: callbacks que responden «caducada o no existe» y
  refresh tokens que desaparecen.
- **Los topes se multiplican.** Los límites de ritmo de OAuth, las ventanas de
  `/authorize` y el tope de `tools/call` en vuelo son de cada proceso: con N
  réplicas, N veces el cupo.
- **Las cachés divergen.** La de existencia de tareas (`src/existence-cache.ts`)
  y la del store no se invalidan entre procesos.

Si algún día hace falta escalar, antes hay que mover el store a un almacén
compartido (o poner un lock de fichero y releer antes de cada escritura) y
llevar los contadores a un sitio común.

### Límites del transporte

Medidos y elegidos el 11 oct 2026 a partir de
`docs/audit-abuso-y-limites-20261010.md` (hallazgos 1 y 3):

| Límite | Valor | Dónde se cambia | Al pasarse |
| --- | --- | --- | --- |
| Lotes JSON-RPC (array) en `/mcp` | no se admiten | — | 400, `-32600` |
| `tools/call` en vuelo, todo el proceso | 32 | `LUMBRE_MCP_MAX_TOOL_CALLS` | 429, `-32003`, `Retry-After: 1` |
| `tools/call` en vuelo, misma credencial | 8 | `LUMBRE_MCP_MAX_TOOL_CALLS_PER_BEARER` | 429, ídem |
| Recibir la petición entera | 60 s | `MCP_REQUEST_TIMEOUT_MS` (`src/http.ts`) | 408 |
| Recibir las cabeceras | 20 s | `MCP_HEADERS_TIMEOUT_MS` | 408 |
| Conexiones abiertas a la vez | 64 | `MCP_MAX_CONNECTIONS` | la nueva se cierra en el acto (502 en el borde) |
| Memoria del contenedor | 512 MB límite, 128 MB reserva | `mem_limit` / `mem_reservation` (`deploy/compose.yml`) | el kernel mata el proceso y `restart` lo levanta |

- **Por qué estos topes de `tools/call`.** El uso real son 1-3 cuentas y un
  cliente MCP lanza un puñado de tools en paralelo; 32 da para cuatro cuentas
  con 8 a la vez cada una. El global es el que frena a quien inventa un bearer
  distinto en cada petición; el de credencial (contada por el hash de la
  credencial upstream, nunca en claro) impide que una cuenta se coma el cupo de
  las demás. Lo que no cabe recibe 429 en el acto, sin cola: una cola también
  retiene memoria. El cliente del SDK MCP no reintenta un 429: la llamada le
  llega al modelo como error, y por eso los topes son holgados. El hueco se
  devuelve cuando la tool termina con la app, aunque el cliente se haya ido
  antes, y como mucho a los 120 s (`TOOL_CALL_SLOT_TIMEOUT_MS`), con una línea
  en el log, por si una tool se quedara colgada.
- **Cambiarlos.** Las dos variables se leen al arrancar; ponerlas en
  `/srv/lumbre-mcp.env` (Compose las pasa al contenedor) y recrear el
  contenedor. Un valor que no sea un entero entre 1 y 10 000 cae al defecto y
  deja una línea en el log; nunca quita el tope.
- **Memoria, medida en `node:22-alpine`** con las sondas del audit más una de
  peor caso: reposo de la sonda ~90 MB (el contenedor real en reposo, 28 MiB
  en local y 45-69 MiB en producción); 500 `tools/call` concurrentes con el
  upstream a 3 s, 32 × 200 y el resto 429 o conexión cerrada, ~110 MB;
  64 cuerpos de 2 MB a medio llegar, ~225 MB; 32 `add_attachment` de 1 MiB en
  vuelo, ~320 MB de pico, que es el peor caso y lo que fija el límite en 512 MB.
  `maxConnections` es lo que acota los cuerpos a medio llegar: con 256 eran
  ~520 MB. Detrás de Caddy ya no llegan cuerpos a medias (`request_buffers`,
  ver «Cambiar el fragmento de Caddy»); el tope queda para quien alcance el
  contenedor por la red `edge`.

### Arranque fallido y parada

Si el relé no puede arrancar, la línea del log dice la causa, de un conjunto
fijo y sin el texto del error (un `JSON.parse` fallido copiaría un trozo del
store):

```
[lumbre-mcp-http] estado OAuth no disponible (causa: store_json_invalido); listener no iniciado
```

| Causa | Qué es |
| --- | --- |
| `clave_ausente` | hay `oauth-store.json` y falta `oauth.key` |
| `clave_invalida` | la clave no mide 32 bytes o no descifra el store |
| `store_json_invalido` | el store no es JSON (truncado o editado a mano) |
| `store_incoherente` | JSON válido que no cumple el contrato |
| `store_version` | store provisional v1/v2 |
| `secreto_backchannel` | `LUMBRE_MCP_BACKCHANNEL_SECRET` falta o no mide 32-512 caracteres |
| `app_base_url` | `LUMBRE_APP_BASE_URL` no es `https://app.lumbre.pro` |
| `proveedor_login` | `LUMBRE_MCP_LOGIN_PROVIDER` no es `lumbre` ni `sumego` |
| `oidc_config` | alguna `LUMBRE_MCP_OIDC_*` inválida, o `sumego` sin `LUMBRE_MCP_OIDC_CLIENT_SECRET` |
| `io:<código>` | error del sistema de ficheros (`io:EACCES`, `io:ENOSPC`…) |
| `desconocido` | ninguna de las anteriores |

Al parar (`docker stop`, deploy), `init: true` pone un init como PID 1 que
entrega SIGTERM a Node, y el relé deja de aceptar conexiones, espera a las
peticiones en vuelo y a la cola de escritura del store, y sale. Si en 10 s no ha
terminado, corta lo que quede y sale con 1; `stop_grace_period: 15s` deja 5 s
más antes del SIGKILL de Docker. Medido en local con la imagen: `docker stop`
tarda menos de un segundo y sale con 0 (antes, 10 s y SIGKILL en cada deploy).

### Qué guarda el volumen de cada conexión y cuándo se borra

Por cada conexión OAuth hay dos cosas en `/state/lumbre-mcp`: la credencial
dedicada de Lumbre, cifrada, dentro de `oauth-store.json`, y un fichero de
huella de notas `notes-seen-<id>.json` (identificadores de tarea, fecha de la
última edición de su nota y longitud; ni texto de notas ni credencial, y el
`<id>` es un hash, no el token).

- **Al salir la autorización del almacén** (revocación desde el cliente,
  refresh reutilizado, credencial inactiva al refrescar, familia caducada a
  los 30 días) se retira del store y se borra su fichero de huella en la misma
  operación. Si la revocación nace aquí, la credencial cifrada queda en la
  outbox hasta el ACK de Lumbre o 30 días.
- **Barrido de credenciales**: al arrancar el proceso (con el store ya
  validado) y cada 60 minutos, el relé introspecciona en serie cada credencial
  que guarda. Solo un `{ "active": false }` explícito de Lumbre (credencial
  revocada desde la app, cuenta borrada o usuario no activo) purga la
  autorización, sus tombstones y su huella. Así, revocar en la app o borrar la
  cuenta se refleja aquí como mucho unos 60 minutos después, **siempre que el
  contenedor esté en marcha y `app.lumbre.pro` responda**. El barrido también
  aplica la caducidad de las familias, reintenta la outbox entera y borra las
  huellas con más de 30 días sin escrituras.

Qué esperar al operarlo:

- Red caída, timeout, 5xx, 429, 401 del canal (el secreto no coincide) o una
  respuesta fuera de contrato **no purgan nada** y cortan el barrido hasta el
  ciclo siguiente. Con Lumbre caída o el secreto mal puesto no se borra nada
  por error, pero tampoco se purga lo revocado hasta que se arregle.
- Un barrido que purga o descarta algo escribe UNA línea en stderr,
  `[lumbre-mcp-oauth] barrido de credenciales: …`, con recuentos y nada más
  (ni tokens, ni identificadores, ni nombres de fichero). Uno que no hace nada
  no escribe nada. Si un fichero de huella no se pudo borrar, sale otra línea
  con el recuento, `[lumbre-mcp-oauth] huella de notas: …`.
- No marca `/readyz` ni reinicia el contenedor: un barrido fallido se
  reintenta en el siguiente ciclo. No tiene configuración: el intervalo es una
  constante (`CREDENTIAL_SWEEP_INTERVAL_MS` en `src/http.ts`).
- Coste hacia Lumbre: una introspección por autorización guardada y hora. La
  ruta `/introspect` de la app solo limita los intentos con secreto inválido,
  así que con el secreto correcto no hay límite que gastar.

Límites que se quedan:

- La **conexión antigua por token de la API** (Bearer directo o `/mcp/<token>`)
  no deja credencial en el relé: el relé no puede saber que el token se rotó o
  que la cuenta se borró. Su fichero de huella se borra a los 30 días sin
  escrituras, que ahora aplica el barrido sin depender de que haya tráfico.
- Un 401 de la app durante una tool no borra nada; lo cubre el barrido.
- Si el borrado de una huella falla, o una tool en vuelo la reescribe justo
  después de la retirada, queda un fichero huérfano hasta esos mismos 30 días.
- Esto borra del volumen en uso. Una copia de `oauth-store.json` hecha antes
  de la purga conserva lo que tuviera.

### Un `.env` local nunca acaba en git, en la imagen ni en el servidor

El repo es público y `.env.example` invita a crear un `.env` local con una
clave de configuración. Estas capas lo mantienen fuera:

- `.gitignore` y `.dockerignore` ignoran `.env` y `.env.*`, con la excepción
  `!.env.example` para que la plantilla siga versionada (compruébalo con
  `git check-ignore -v .env .env.local .env.example`: solo los dos primeros
  deben salir en la lista).
- El `.dockerignore` deja fuera `.env*` (salvo `.env.example`) del contexto del
  build, así que ninguno llega a la imagen. Ya no hay `rsync` del árbol al
  servidor: el server solo baja la imagen y tiene su `compose.yml` y su `.env`
  (con la huella de la imagen, sin secretos).
- `SSH_HOST`, `REMOTE_DIR`, `LUMBRE_MCP_ENV_FILE` y `LUMBRE_MCP_LOG_DIR` pasan
  por una validación de formato (alias de `~/.ssh/config` o `usuario@host`;
  rutas absolutas canónicas, sin `.`/`..` ni dobles barras). Un valor inválido
  aborta antes de tocar `docker` o `ssh`.

### Secreto del backchannel

El secreto vive en `/srv/lumbre-mcp.env`, fuera de `/srv/lumbre-mcp`: el script
de publicación solo deja ahí el compose, el `.env` de la imagen y el historial, y
el secreto no debe mezclarse con ellos. Crear el fichero una sola vez con permisos restrictivos:

```bash
sudo install -m 0600 -o "$USER" /dev/null /srv/lumbre-mcp.env
sudoedit /srv/lumbre-mcp.env
```

Contenido (valor aleatorio estable de 32 caracteres o más, igual al configurado
en el contenedor Lumbre):

```dotenv
LUMBRE_MCP_BACKCHANNEL_SECRET=<secreto-aleatorio>
```

`deploy/publicar.sh` comprueba que el fichero existe, es legible y tiene modo
exacto `0600` antes de tocar nada en el server, y pasa explícitamente
`--env-file /srv/lumbre-mcp.env` a Compose. `LUMBRE_MCP_ENV_FILE` permite otra
ruta absoluta canónica si el operador la necesita, siempre fuera de
`REMOTE_DIR`; el script rechaza rutas equivalentes con `.`/`..` o dobles
barras. Para rotar, preparar el mismo valor
nuevo en ambos servicios y reiniciarlos en una ventana coordinada; mientras no
coincidan, `/requests` falla cerrado y no se emiten grants locales.

### `LUMBRE_APP_BASE_URL`

Origen de la app de Lumbre al que el relé OAuth llama por backchannel
(`/api/integrations/lumbre-mcp/…`, con el secreto de arriba como bearer). Lo
lee `src/oauth.ts` y lo valida `src/lumbre-oauth-backchannel.ts`: si falta o
está vacío vale `https://app.lumbre.pro`, y cualquier otro valor (otro
origen, con ruta, query o credenciales) aborta el arranque con un error. En
`deploy/compose.yml` ya va fijado a ese valor; no es lo mismo que
`LUMBRE_BASE_URL`, que es la API de tareas a la que el relé reenvía las
llamadas de las tools.

### Login con Sumego (`LUMBRE_MCP_LOGIN_PROVIDER`)

Con quién se identifica la persona al conectar Claude o Codex. Mismo patrón que
las apps (§4.1 del `SPEC.md` de Sumego), con el prefijo del relé:

| Variable | Valor | Por defecto |
| --- | --- | --- |
| `LUMBRE_MCP_LOGIN_PROVIDER` | `lumbre` o `sumego`; cualquier otro valor no arranca (`proveedor_login`) | `lumbre` |
| `LUMBRE_MCP_OIDC_ISSUER` | issuer de Sumego: `https://id.sumego.es`; `https://id.lumbre.pro` sigue admitido y cualquier otro valor no arranca | `https://id.sumego.es` |
| `LUMBRE_MCP_OIDC_CLIENT_ID` | client_id del relé en Sumego | `lumbre-mcp` |
| `LUMBRE_MCP_OIDC_CLIENT_SECRET` | secreto de ese cliente (`client_secret_basic`) | — |

Las cuatro van en `deploy/compose.yml` como opcionales (`${VAR:-}`): vacías, el
relé se comporta exactamente como antes. El secreto solo es obligatorio con
`sumego`; si falta, el relé no arranca (causa `oidc_config`) y el mensaje nombra
la variable, nunca su valor. Lo pone la sesión de Sumego en
`/srv/lumbre-mcp.env`, junto al del backchannel:

```dotenv
LUMBRE_MCP_LOGIN_PROVIDER=sumego
LUMBRE_MCP_OIDC_CLIENT_SECRET=<secreto-del-cliente-lumbre-mcp>
```

En Sumego, el cliente `lumbre-mcp` es confidencial (`client_secret_basic`), con
`redirect_uri` exacta `https://mcp.lumbre.pro/oauth/sumego/callback`,
`backchannel_logout_uri` `https://mcp.lumbre.pro/oauth/sumego/backchannel-logout`
y `backchannel_logout_session_required: true` (sin `sid` en el ID token el relé
rechaza el login). Además, Sumego tiene que emitirle refresh token
(`issueRefreshToken`, SPEC §4.0.1): el relé lo exige al conectar y lo renueva cada
hora como red de seguridad del logout, y sin él rechaza el login. Si el discovery
publica `revocation_endpoint`, el relé revoca ahí el refresh de lo que desconecta.
Las tres rutas del relé (`/oauth/sumego/callback`,
`/oauth/sumego/consent`, `/oauth/sumego/backchannel-logout`) pasan por el
catch-all de `deploy/mcp-lumbre-pro.caddy`, igual que `/oauth/lumbre/callback`.

Si se vuelve a `lumbre` con grants de Sumego vivos, conviene dejar puesto el
secreto: sin él, la comprobación horaria de esos grants no puede preguntar a Sumego
y se trata como «Sumego no disponible» (no corta nada), así que solo el back-channel
logout y la caducidad de 30 días los cierran.

Cambiar el proveedor es cambiar el fichero y reiniciar el contenedor (sin
recompilar), y **no corta los grants vivos**: los nacidos con cualquiera de los
dos siguen refrescando y resolviendo con el otro, y el back-channel logout de
Sumego se sigue atendiendo con `lumbre`. Con Sumego caído solo fallan las
conexiones nuevas; `/mcp`, `/token` y `/revoke` no le preguntan nada.

### Transición al acceso a Correo por buzón

El [modelo por buzón](../README.md#correo-personal-opcional-solo-oauth-remoto)
requiere `LUMBRE_MCP_MAIL_ENABLED=1` y `LUMBRE_MCP_MAIL_SCOPE=mailbox-v1`
en **Lumbre y el relé**, con el origen oficial. La segunda variable está
ausente por defecto. El modelo anterior solo comprueba
`LUMBRE_MCP_MAIL_ENABLED` y puede estar activo.

El relé llama a `POST /api/mail/mcp` con la credencial dedicada. Lumbre llama a
`POST /oauth/mail/introspect` con el secreto del canal como Bearer. Ambas rutas
requieren `X-Lumbre-Mail-Scope: mailbox-v1` en la petición y en todas las
respuestas, incluidos los errores. La introspección conserva el cuerpo
`{"credentialId":"<uuid>"}` y devuelve `{"active":true}` o `{"active":false}`
cuando comprueba la vigencia. Si la cabecera falta o difiere, se falla cerrado
con un `503` genérico y `Cache-Control: no-store`. El consumidor descarta una
respuesta incompatible y la introspección se trata como `unknown`
(vigencia sin verificar). No hay reintento automático ni entrega de datos.

1. Coordina la ventana con la sesión responsable de Lumbre. **Antes de migrar o
   volver atrás**, desactiva el acceso MCP a Correo en ambos servicios y
   comprueba que hayan terminado las peticiones de correo en curso en ambos
   extremos. Mantén el acceso apagado durante el cambio, incluidas las versiones
   intermedias. Durante toda la transición, incluso con Correo apagado, cada
   conexión OAuth nueva debe recibir un aviso previo sobre el acceso a los
   buzones habilitados ahora o después. El relé muestra ese aviso también con
   login de Sumego, que omite la pantalla de consentimiento de Lumbre.
2. Aplica la migración de Lumbre y el cambio coordinado de los dos servicios.
   La selección por buzón empieza vacía, se invalidan los permisos anteriores y
   se cancelan sus propuestas pendientes. Informa de que hay que volver a elegir
   los buzones. Una vuelta atrás debe conservar esa invalidación, incluidas las
   concesiones retiradas. Deja Correo apagado si la versión anterior o sus
   clientes pueden recuperar o ampliar acceso.
3. Antes de habilitar, comprueba ambos servicios con personas, conexiones y
   mensajes sintéticos. Cubre la denegación inicial, el cliente antiguo, las
   cabeceras incompatibles, la revocación en curso, la migración y la vuelta
   atrás. Verifica los ajustes por buzón y la revisión de propuestas. Actualiza
   la política de privacidad y el registro de tratamiento para cubrir la
   entrega de datos al cliente externo. Verifica los avisos previos a la
   autorización OAuth con ambos proveedores de inicio de sesión.

## Publicar una versión nueva

Desde el 8 nov 2026 la imagen se despliega **por el registro de imágenes del
Forgejo propio** (`git.dualhand.com/fodaveg/lumbre-mcp`), con despliegue por
huella (`@sha256:…`) y vuelta atrás, como Senda. El server ya no tiene clon de
este repo ni construye nada: baja la imagen.

```bash
./deploy/publicar.sh                  # despliega el HEAD
./deploy/publicar.sh --anterior       # vuelve a la imagen anterior (sin gate ni build)
./deploy/publicar.sh --version <sha>  # despliega la imagen de ese commit (ya corrió, o se construyó aquí)
./deploy/publicar.sh --historial      # historial de despliegues del server
./deploy/publicar.sh --dry-run        # ensayo en seco: dice qué haría
```

Sirve igual desde el Mac que desde Fedora. Requisitos:

- `docker login git.dualhand.com` en la máquina que publica, con un token de
  **escritura** (Mac y Fedora). En el server, `docker login` de **solo
  lectura** (para el `docker pull`). El script no crea ni pide credenciales.
- El clon de `dashboard_agents` en `~/code/dashboard_agents`: su `scripts/huella-imagen.sh` dice
  qué huella es de fiar (HOU-13). Sin él, el deploy para y dice qué clonar.
- Fedora no necesita Node si la imagen del commit ya corrió en el server.
  Construirla (primer deploy de un commit) exige Node y `node_modules` (`npm ci`).

### Deploy normal del HEAD

1. Exige árbol limpio (`git status --porcelain` vacío) y el HEAD contenido en
   `origin/main` tras un `git fetch`: producción solo sale de `main`.
2. Busca la huella conocida de la imagen de ese commit: la que ya corrió en el
   server (`despliegues.log`) o la que esta máquina apuntó al construirla
   (`<git-common-dir>/imagenes-construidas.tsv`). La etiqueta
   `git.dualhand.com/fodaveg/lumbre-mcp:<sha completo>` no decide nada: quien
   controle el Forgejo la puede mover a otra imagen.
   - **Se conoce, y está en el registro para la arquitectura del server**
     (`linux/arm64`, por `ssh lumbre-arm uname -m`) → se reutiliza SIN gate ni build.
   - **No se conoce, o ya no está** → recompila `dist/` y aborta si no coincide con lo commiteado
     (la imagen copia `dist/` tal cual, sin compilar), pasa el gate del repo
     (`npm test`: typecheck + vitest), `docker buildx build --platform
     linux/arm64 --push` y lee la huella de `--metadata-file`, que comprueba
     contra el Docker local (en el Mac, buildx se la pregunta al registro) y
     contra el registro, y la apunta. Si no es la construida aquí, para sin
     tocar el server.
   - **Registro caído o sin credenciales** → para ANTES del gate; no hay vía
     alternativa.
3. En el server (`/srv/lumbre-mcp`), con un candado `flock` (un deploy a la
   vez): comprueba que `/srv/lumbre-mcp.env` es legible y `0600`; instala el
   `deploy/compose.yml` del commit como `compose.yml` solo si lee
   `LUMBRE_MCP_IMAGE`; baja la imagen por huella ANTES de tocar nada; escribe
   `LUMBRE_MCP_IMAGE=<repo>@sha256:…` en el `.env`; para el contenedor saliente
   y guarda su log (ver abajo); `docker compose up -d --wait` y comprueba que
   se queda en marcha. Si no arranca, restaura la imagen anterior, la levanta y
   sale con error. Apunta una línea en `despliegues.log`.
4. Con `LUMBRE_TOKEN` en el entorno (y Node), corre `scripts/smoke-remote.mjs`
   (el token va por el entorno). Si falla, sale con 1 y dice cómo volver. Sin
   token o sin Node el deploy sale bien pero avisa de que NO está verificado.

Compose recibe los secretos con `--env-file /srv/lumbre-mcp.env` y la imagen por
huella como variable de **entorno** (`LUMBRE_MCP_IMAGE`, leída del `.env` del
directorio): un `--env-file` explícito sustituye al `.env` del directorio, y el
entorno gana sobre cualquier fichero. Para un `docker compose` a mano en el
server:

```bash
ssh lumbre-arm 'cd /srv/lumbre-mcp && set -a && . ./.env && set +a && \
  docker compose --env-file /srv/lumbre-mcp.env ps'
```

### Vuelta atrás

Para una versión que cruza el cambio de modelo de Correo, sigue primero la
[transición por buzón](#transición-al-acceso-a-correo-por-buzón).

```bash
./deploy/publicar.sh --anterior          # la imagen que corría antes de la actual
./deploy/publicar.sh --version <sha>     # la de un commit que ya corrió o que se construyó aquí
```

Sin gate ni build, con el mismo candado, `up --wait` y línea de historial.
`--anterior` busca en `despliegues.log` la línea cuya imagen nueva es la del
`.env` y vuelve a su anterior; dos seguidas alternan entre las dos últimas. El
`compose.yml` que se instala sale de `origin/main` tras `git fetch` (no del
HEAD ni del árbol de trabajo), así que no exige árbol limpio ni estar en `main`.
Si la imagen anterior aún está en el server no hace falta registro.

**Primer despliegue por registro.** La imagen que corría antes (construida en el
server, `lumbre-mcp:latest`) se etiqueta `lumbre-mcp:previo-registro` y queda
como destino de la primera vuelta atrás; después se retira la etiqueta
`lumbre-mcp:latest`. El volumen `lumbre-mcp_state` y el nombre del contenedor no
cambian (el proyecto de compose sigue siendo `lumbre-mcp`). Las etiquetas viejas
`lumbre-mcp:<sha>` y `anterior` quedan hasta que se borren a mano
(`docker image rm`); el directorio `/srv/lumbre-mcp/deploy/` de la copia
antigua también es inofensivo y se puede retirar.

Qué commit corre en el servidor:

```bash
ssh lumbre-arm "docker inspect -f '{{index .Config.Labels \"org.opencontainers.image.revision\"}}' lumbre-mcp"
./deploy/publicar.sh --historial
```

**Logs de contenedores anteriores.** Compose recrea el contenedor en cada
deploy y Docker borra su log con él, así que el deploy lo para (apagado ordenado,
`docker stop -t 15`) y lo guarda antes en
`/var/log/lumbre-mcp/<fecha UTC>-saliente-<sha12>.log.gz` (y `…-fallido.log.gz`
si la nueva no llega a arrancar), `0600`, conservando los 30 más recientes.
`LUMBRE_MCP_LOG_DIR` cambia el directorio. Se leen con `zcat <fichero> | tail`.

Variables de `publicar.sh`: `SSH_HOST` (`lumbre-arm`), `REMOTE_DIR`
(`/srv/lumbre-mcp`), `LUMBRE_MCP_ENV_FILE` (`/srv/lumbre-mcp.env`),
`LUMBRE_MCP_LOG_DIR`, `DEPLOY_REGISTRY` (`git.dualhand.com/fodaveg`),
`DOCKER_PLATFORM`, `LUMBRE_MCP_SMOKE_URL`, `LUMBRE_TOKEN`. Las rutas del server y
el host se validan antes de tocar nada (ruta absoluta canónica; alias o
`usuario@host`).

La mecánica común vive en `deploy/lib/deploy-registro.sh` (lado local) y
`deploy/lib/remote-release.sh` (lado server, que viaja entero por `ssh bash -s`);
`src/deploy-registro.test.ts` los prueba con `docker`, `ssh`, `npm` y `node`
falsos.

## Cambiar el fragmento de Caddy

`deploy/mcp-lumbre-pro.caddy` es la copia versionada de
`/srv/edge/conf.d/mcp-lumbre-pro.caddy`. Vive aquí porque **`/srv/edge` del VPS
no es un checkout de git** y el repo `edge-infra` lleva divergido desde el 31
jul 2026 (le faltan `app-lumbre-pro.caddy`, `admin`, `preview`,
`demo-lumbre-pro`, `lumbre-staging` y `vega.caddy`): no es la fuente de verdad
de nada.

```bash
scp deploy/mcp-lumbre-pro.caddy lumbre:/srv/edge/conf.d/
ssh lumbre-arm 'cd /srv/edge && docker compose --env-file .env exec -T caddy \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile'
ssh lumbre-arm 'cd /srv/edge && docker compose --env-file .env exec -T caddy \
  caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile'
```

El fragmento trae además dos cosas que hay que recargar para que surtan efecto:
`request_body { max_size 2MB }` (el borde corta un cuerpo desmedido antes de que
ocupe al contenedor; el tope de la app, 2 MiB, queda como red de seguridad para
quien lo alcance por la red `edge` sin pasar por aquí) y un HSTS con
`includeSubDomains` — sin `preload`, que se pide desde el ápice y afecta a todo
el dominio. `src/caddy-config.test.ts` comprueba que el `max_size` del borde no
se despega de la constante de la app.

Cada `reverse_proxy` lleva además:

- `request_buffers 2MiB`: el borde recibe el cuerpo entero antes de abrir la
  petición al contenedor, así que el relé solo ve cuerpos completos y una
  subida lenta no le ocupa una de sus 64 conexiones. Medido con Caddy real
  delante de un upstream Node (11 oct 2026): con el búfer, el upstream recibe
  las cabeceras cuando el cliente termina (3030 ms, con la segunda mitad del
  cuerpo enviada a los 3000 ms); sin él, a los 14 ms.
- Plazos hacia el contenedor (`transport http`): `dial_timeout 5s`,
  `response_header_timeout 90s` (las cabeceras salen cuando la tool termina, y
  una tool puede encadenar varias peticiones de hasta 30 s a la app),
  `write_timeout 60s`, igual que el `requestTimeout` del relé, y
  `keepalive 4s`, por debajo de los 5 s tras los que Node cierra una conexión
  ociosa: así Caddy nunca reutiliza una que Node está cerrando (502).

Validado con `caddy adapt` (Caddy v2.11.7); el test comprueba que los tres
bloques llevan los mismos valores y que el búfer cubre `MAX_MCP_BODY_BYTES`.

**Paso manual recomendado en el borde (no está en este repo).** Con el búfer,
quien sube despacio ya no ocupa al relé, pero sí a Caddy mientras tanto. El
plazo para leer el cuerpo del cliente es una opción GLOBAL del servidor de
Caddy, que no cabe en este fragmento; se pone en el bloque global de
`/srv/edge/Caddyfile` y afecta a TODOS los sitios del borde, así que hay que
comprobar antes que ninguno necesite subidas más largas:

```
{
	servers {
		timeouts {
			read_body 30s
		}
	}
}
```

Validar ANTES de recargar: el `reload` de Caddy es en caliente y no corta
conexiones vivas, pero una config inválida deja el borde entero (Lumbre, Senda,
fodaveg, Vega y las demos) sirviendo la anterior sin avisar de por qué.

### La pieza que NO está en este repo

El silencio del log de este host son DOS piezas, y la segunda vive en
`/srv/edge/Caddyfile` (el bloque global del borde, que no es de este repo ni
está en git en ninguna parte). Si alguna vez se reconstruye ese fichero, esto
tiene que volver a entrar o el token vuelve a caer en el log:

```
{
	email {$ACME_EMAIL}

	log mcp_errores {
		output discard
		include http.log.error.mcp
	}
}

import conf.d/*.caddy
```

Por qué hacen falta las dos: el bloque `log mcp { output discard }` del sitio
solo tapa `http.log.access.mcp`. La entrada que lleva la URI completa (y por
tanto el token del path) sale por `http.log.error.mcp`, y el `include` que la
atrapa no se admite dentro del bloque `log` de un sitio, solo en el global.

**Cómo se comprueba, porque validar y recargar NO lo prueban** (el bloque puede
estar puesto y no tapar nada; pasó dos veces el 25 ago 2026):

```bash
ssh lumbre-arm 'docker stop lumbre-mcp'
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  https://mcp.lumbre.pro/mcp/f00dfacef00dfacef00dfacef00dface   # 502 esperado
ssh lumbre-arm 'docker start lumbre-mcp
  docker logs edge-caddy --since 2m 2>&1 | grep -c f00dface'    # tiene que ser 0
```

El token del `curl` es FALSO a propósito: si la prueba sale mal, lo que queda
escrito en el log no es un secreto de verdad. Y el control que hace falta al
lado: `docker exec edge-caddy wget -q -O - http://127.0.0.1:2019/config/` y
mirar `logging.logs.default.exclude`, que debe listar SOLO
`http.log.access.mcp` y `http.log.error.mcp`. Si excluye más cosas, has
apagado el registro de otro host sin querer.

## Smoke test tras cada deploy

`scripts/smoke-remote.mjs` es el guardarraíl del deploy: sin dependencias,
habla Streamable HTTP crudo contra la URL ya desplegada. `publicar.sh` lo corre
solo si hay `LUMBRE_TOKEN` en el entorno; si no, a mano (sin el segundo
argumento lo lee de `LUMBRE_TOKEN`, que no queda a la vista en `ps`):

```bash
node scripts/smoke-remote.mjs https://mcp.lumbre.pro/mcp
```

Comprueba el descubrimiento OAuth (PRM path-specific + alias y metadata del
authorization server), el challenge exacto del 401, `initialize` +
`tools/list` con token directo en cabecera (200, todas las tools, techo de bytes), y
las dos mismas comprobaciones con el token en el PATH (`<url>/<token>`,
compatibilidad temporal), más su propio NEGATIVO con un segmento mal formado.
Un deploy no se da por bueno solo con el camino feliz en verde: si un caso
negativo alguna vez sale distinto de 401 (por ejemplo 200, o un 500 que
delate un fail-open), el script sale con exit 1 igual que si fallara el
camino feliz.

Este smoke remoto **no certifica OAuth**: PRM/AS y el challenge pueden estar
perfectos con code/refresh/revoke rotos o con el backchannel ausente. Los canary
locales son `npx vitest run src/lumbre-oauth-backchannel.test.ts` y
`npx vitest run src/oauth.test.ts`; cubren el contrato HTTP negativo, code+PKCE,
persistencia tras reinicio, introspect, refresh/replay y el outbox de revoke con
Lumbre simulada. La aceptación real exige además el secreto desplegado en
Lumbre y QA de claude.ai web/móvil.

Exit 0 = todas las comprobaciones en verde (el propio script imprime `N/N` al
final, no hace falta contar a mano). Exit 1 =
al menos una en rojo, con el detalle impreso por comprobación.

**El smoke no prueba el relé.** `initialize` y `tools/list` los contesta el
servidor MCP sin hablar con `app.lumbre.pro`: pasarían igual con la API caída o
con el `LUMBRE_BASE_URL` mal puesto. Tras un deploy, una llamada real:

```bash
curl -s --max-time 30 -X POST https://mcp.lumbre.pro/mcp \
  -H "Authorization: Bearer $LUMBRE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_lists","arguments":{}}}'
```

## Conectar un cliente

Claude Code, transporte HTTP con cabecera estática heredada:

```bash
claude mcp add --transport http lumbre https://mcp.lumbre.pro/mcp \
  --header "Authorization: Bearer $LUMBRE_TOKEN"
```

claude.ai (web y móvil) se conecta desde «Añadir conector personalizado»
pegando **solo**:

```
https://mcp.lumbre.pro/mcp
```

Claude descubre OAuth 2.1 y el callback exacto es
`https://claude.ai/api/mcp/auth_callback`; el consentimiento sucede en
`app.lumbre.pro`. Las formas stdio, Bearer directo y `/mcp/<token>` se conservan
solo por compatibilidad; las configuraciones nuevas deben usar OAuth.

La compatibilidad con `/mcp/<token>` sigue tocando las DOS piezas del deploy:
además de `./deploy/publicar.sh` (publica la imagen con `dist/`), hay que volver a
subir `deploy/mcp-lumbre-pro.caddy` con los pasos de "Cambiar el fragmento de
Caddy" de arriba — trae el bloque `log` que apaga el registro del borde para
este host (necesario porque Caddy vuelca la URI completa en sus entradas de
error, y con el token en el path eso lo dejaría en claro en el log del
contenedor `edge-caddy`). Publicar solo el contenedor sin recargar Caddy deja
el borde sirviendo la config vieja: sin el bloque `log`, el token seguiría
cayendo en `http.log.error` cada 502 o timeout.
