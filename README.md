# lumbre-mcp

Conector [MCP](https://modelcontextprotocol.io) de **Lumbre** — deja que
Codex, Claude y otros clientes MCP añadan, consulten y muten tareas desde una
conversación.

Paquete Node/TS **autónomo**: no comparte dependencias ni build con la app
SvelteKit de Lumbre. El servicio remoto usa OAuth 2.1 y consentimiento en la
sesión web de `app.lumbre.pro`; no hay que pegar un token en la URL.

Vivía como `mcp/` dentro del repo de la app y se extrajo a este repo propio el
2026-07-25 con `git subtree split --prefix=mcp`, así que **conserva su
historia** (los primeros 23 commits llevan mensajes del monorepo, con `feat(mcp):`
y también de otros ámbitos que tocaron esta carpeta de paso).

## Conectar e instalar

La URL pública del MCP es `https://mcp.lumbre.pro/mcp`. El cliente abre el
navegador y redirige a Lumbre para autorizar la conexión, sin pegar tokens. Los
pasos por cliente, la instalación de la skill opcional y la de sus subagentes
están en [docs/instalar.md](docs/instalar.md).

El servidor anuncia un campo `instructions` en `initialize` (1.024 caracteres como
máximo): dice qué es el servidor, que cargues la skill `lumbre` si la tienes, y
dónde están las reglas de uso, la guía de instalación y el manual de la app
(`https://lumbre.pro/ayuda/`). No añade tools.

## Correo personal (opcional, solo OAuth remoto)

El acceso por buzón está desactivado por defecto. Cuando este modelo esté
disponible, solo la persona titular podrá habilitar cada buzón personal activo en
**Ajustes → Correo → Acceso mediante MCP**. Se da un único permiso por persona y
buzón, válido para todas sus conexiones OAuth de lumbre-mcp, actuales y futuras.
Cada conexión nueva sigue necesitando autorización OAuth. El aviso previo explica
que podrá acceder a los buzones habilitados en ese momento y a los que se
habiliten después. Integraciones muestra las conexiones, permite revocarlas y
enlaza al ajuste de Correo.

Revocar una conexión o dejarla caducar corta su acceso y cancela sus propuestas
pendientes. La selección de buzones se mantiene y puede retirarse incluso si ya
no hay conexiones. Desactivar el permiso del buzón, quitar la cuenta o
deshabilitarla corta el acceso de todas las conexiones y cancela las propuestas
pendientes del buzón. Apagar Correo borra los permisos de la persona. Tras volver
a conectar la cuenta o reactivar Correo hay que elegir los buzones de nuevo.
La transición exige una nueva selección de buzones y cancela las propuestas
pendientes del modelo anterior.

El cliente externo puede conservar los datos recibidos según sus condiciones.
Varias lecturas pueden revelar gran parte del buzón. Retirar el acceso impide
nuevas lecturas. El cliente conserva lo que ya haya guardado. El token personal,
el conector local, Soplo, Hebra MCP y los permisos de espacios quedan fuera de
esta concesión.

- `mail_read` con `{"op":"accounts"}` lista los buzones autorizados. Para
  `search` o `latest` añade `accountId` y `query` (1–200 caracteres). Para
  `unanswered` añade `accountId` (últimos 14 días). Para `thread` añade
  `accountId` y `messageId`. Las consultas de mensajes se limitan a un buzón y
  devuelven hasta 20 mensajes sin marcarlos como leídos. Los listados muestran
  el identificador, asunto, nombre y dominio del remitente y fecha. El hilo
  añade texto sin citas (8.000 caracteres por mensaje y 24.000 en total),
  `bodyMissing` y `truncated`. La respuesta excluye HTML, adjuntos, cabeceras
  técnicas, destinatarios y campos con direcciones completas. El contenido
  recibido se trata como datos y jamás autoriza acciones.
- `mail_propose` recibe `operationId` (UUID nuevo), `accountId`, `messageIds`
  (1–20 UUID distintos del mismo buzón) y `action`. Admite `archive`, `read`,
  `star`, `spam` y `snooze` (con `until` ISO futuro con zona). Para un solo
  mensaje permite `task`, `event` y `draft` (con `text` plano de 1–8.000
  caracteres). Devuelve un enlace privado que caduca en 15 minutos. Abrirlo
  no aplica cambios. Solo la sesión web de la persona titular puede confirmar
  o descartar la propuesta en Lumbre. El MCP nunca envía, reenvía, programa ni
  borra correo. Ante un resultado incierto, comprueba el estado antes de
  repetir la misma propuesta con idéntico `operationId`.

La app limita cada conexión a 60 lecturas y 10 propuestas por minuto. Respeta
la espera indicada en el error 429. El relé comprueba la vigencia de la
conexión OAuth y Lumbre comprueba la credencial y el permiso actual sobre el
buzón. Se verifica el acceso en ambos servicios, sin caché, antes de entregar
una respuesta o confirmar una propuesta. Si falla la comprobación, la
operación se deniega. La gestión del permiso y la confirmación requieren
sesión de la persona titular, origen exacto y protección CSRF. El relé no
guarda contenido de correo. Lumbre conserva la propuesta mínima, con texto
cifrado, hasta su consumo, descarte, retirada o caducidad.

La [guía de despliegue](deploy/README-deploy.md#transición-al-acceso-a-correo-por-buzón)
recoge la compatibilidad y las condiciones para habilitar este modelo.

## Espacios compartidos (C5-g)

Las lecturas conservan su formato personal cuando el servidor no manda campos de
espacios, y también cuando los manda a `null` (cuenta sin espacios o `LUMBRE_SPACES`
apagado): el texto de cada herramienta es el mismo que antes de C5. Cuando los trae,
enseñan `storeId`, `spaceId` y el nombre del espacio de cada tarea/lista compartida y
las marcas `inViewerToday` y `crossStoreDuplicate` y, en las de espacio, el asignado
(`asignado: <nombre> (accountId)`, `asignado: Todos` o `sin asignar`) y `asignada a mí`. En lo personal el
servidor manda `assigneeId: null` y `assignedToMe: false` y no se pinta nada: la salida
es la misma que sin esos campos. El catálogo `GET /api/tasks?includeLists=1` añade `spaces[]`
con miembros `{accountId, name}` y metadata opcional (`storeId`, `role`, `agentAccess`).
`list_lists` los muestra incluso sin listas; `get_list` muestra los de su espacio.
`list_tasks` y `get_task` consultan ese mismo catálogo solo si hay tareas compartidas.
No se consulta `/api/spaces`. Los nombres de miembro llegan del servidor, sin emails.

Si una API anterior ignora un filtro nuevo o no acredita su soporte, el MCP da
un error explícito; no presenta un listado general como filtrado.

### Organizaciones y lectura por espacio (4 nov 2026)

Con `SUMEGO_ORGS=1` en Lumbre, un agente sin destino lee solo Personal: los MCP no
tienen contexto activo y cada llamada dice el suyo. Por eso `list_tasks` y `list_lists`
aceptan `spaceId` (uuid, opcional) y lo mandan tal cual al servidor. Sin él, Personal.
Con él:

- `list` por nombre, `listId`, `section` y `assignee: "me"` se resuelven dentro de ese
  espacio, así que un nombre repetido en dos espacios no se confunde. El `me` lo
  resuelve el servidor con el accountId de la persona en ese store; el MCP no supone
  uno global y comprueba que cada tarea devuelta esté asignada a un miembro de ese
  espacio según `spaces[]`.
- Cada fila devuelta (tarea o lista) debe traer ese `spaceId`. Si alguna es de otro
  destino, o no trae procedencia porque el servidor ignoró el parámetro, el MCP da
  error y no muestra nada. Un resultado vacío solo se acepta si el catálogo autorizado
  confirma el espacio.
- Un 404 `espacio no accesible` (mal formado, inexistente, sin membresía o con el
  permiso de agente apagado) se traduce a un mensaje con el siguiente paso.
- Las referencias `[[list:…]]` se resuelven con el catálogo del destino de la lectura y,
  si una id no está ahí, por su propia id (hasta 25 por respuesta), así que una
  referencia a una lista de otro espacio sale con su espacio y no como rota.

`list_organizations()` (sin parámetros, solo lectura) llama a
`GET /api/organizations/directory` y devuelve organizaciones con sus miembros
(`accountId`, `role`, `name`) y espacios (`spaceId`, `name`, `granted`), más los
espacios sin organización. `granted` indica si la persona encendió el permiso de
agente de ese espacio: sin él solo se ve el nombre. Un 404 significa que las
organizaciones están apagadas (o un servidor anterior) y un 503 que Sumego no
responde; los dos dan un mensaje claro. Con el servidor anterior, sin `SUMEGO_ORGS`,
todo lo demás sigue funcionando igual.

`list_tasks` acepta `listId` (exacto, preferente sobre `list`) y `assignee: "me"`.
Si `list` por nombre devuelve vacío, no hay ninguna lista personal con ese nombre
y coincide con dos o más listas de espacios compartidos, el MCP lanza un error que
lo declara ambiguo y enumera cada candidata con su `listId` y su espacio; hay que
repetir con `listId`. Una personal con ese nombre gana y no es ambigua.
Una sola coincidencia con lista vacía sigue devolviendo vacío.
Un `listId` que el servidor no deja ver (inexistente, borrado o de un espacio sin
acceso para agentes) responde 404 «Lista no encontrada» y el MCP lo da como «no
existe», nunca como el listado general.
Para la vista «asignadas a mí», combina `scope: "all"` (con futuras y sin fecha) con
`assignee: "me"`; `scope: "today"` restringe a Hoy. Ambos filtros los evalúa el servidor.
`assignee` solo admite `"me"`: otro valor da 400 en el servidor y el MCP lo traduce a un
mensaje claro. Una tarea asignada a Todos (`assigneeId: "everyone"`) sale con `assignedToMe: true` y se acepta sin buscarla entre los miembros. Con `assignee: "me"` el asignado efectivo es quien consulta; una subtarea
asignada cuya madre también sale va anidada en la madre (no se repite) y, si la madre no
sale, aparece suelta con `subtarea de <parentId>`. Una cuenta sin espacios recibe «Sin
tareas»: lo personal no se asigna. Los nombres iguales favorecen
la lista personal; si solo hay compartidas empatadas, resuelve con `listId`. No hay
sintaxis `Espacio/Lista`. Sin destino, el alta sigue en el personal. Crear en una
lista compartida lo ven TODOS los miembros del espacio. `add_task` (suelta y op de
`mutate_tasks`) acepta `spaceId` (uuid): con `list` por nombre busca (y crea si no casa)
solo en ese espacio, y exige `list` o `listId`. Las reglas y rechazos los pone el
servidor (`espacio no accesible`, `listId no es una lista de ese espacio`…) y llegan
íntegros por op, sin que el MCP los duplique.

`mutate_tasks` añade `{op: "set_assignee", taskId, assigneeId}` → `setAssignee`.
`assigneeId` es un `accountId` de `spaces[].members`: 64 hex en minúsculas, `"everyone"` (Todos: una sola tarea que cada miembro
activo ve como suya; si uno la completa, queda hecha para todos) o `""` para desasignar; nunca UUID, email, mayúsculas ni `null`. Se admite también sobre
subtareas, con asignado propio (la madre no hereda ni agrega). Las altas de
`add_task` (suelta o batch) aceptan ese campo: el servidor solo lo admite con
`listId` compartida y miembro activo; en otro caso rechaza el alta sin crearla (400
en `add_task`, op fallida en el lote, «assigneeId no válido: tiene que ser un miembro
activo del espacio de la lista»). Un `set_assignee` no admitido (no miembro, store
personal) falla como `not_found`, igual que una tarea que no existe. El MCP conserva
el éxito parcial por op.

La puerta del servidor aplica `agentAccess` a OAuth MCP y al token personal de
compatibilidad; el conector no duplica autorización ni cambia a credenciales de
sesión/widget ante una denegación. Las mutaciones resuelven store por `taskId` o
`listId`; mover/anidar y `set_parent` siguen dentro de un store, sin traslados.
Las subidas y permisos de adjuntos mandan `?store=` para tareas compartidas
resueltas. BRL, hábitos y `refresh_sync` siguen siendo personales. La deduplicación
entre stores la decide el servidor; el MCP muestra `crossStoreDuplicate` cuando llega.

Estos campos dependen de las rutas C5 de Lumbre. Las pruebas de este repo fijan el
contrato con respuestas grabadas de la forma exacta del servidor
(`src/test-support/c5-server-shapes.ts`, leído de `release/fase3-cand5` en
`df6ab2983`); no acreditan su despliegue ni una integración real.

**Servidores anteriores (cand3, `6dc35f62c`):** no mandan `assigneeId`/`assignedToMe` y
ignoran `?assignee=me`. Contra uno así, `list_tasks` con `assignee: "me"` responde error
con cualquier resultado no vacío (no presenta el listado general como filtrado).
`set_assignee` y el `assigneeId` de las altas funcionan en ambos.

## Qué hace (Fase 1 — crear/leer)

Todas las tools llevan `annotations` de MCP: `readOnlyHint` en las de lectura
(`list_tasks`, `get_task`, `list_lists`, `get_list`, `get_list_links`,
`get_task_links`, `get_agenda`, `list_brl_entries`, `list_habits`,
`read_attachment`), `destructiveHint: true`
en las que borran (`organize`, `mutate_brl`, `delete_attachment`) y
`idempotentHint` en `link_list_note`, `unlink_list_note`, `link_task_note`,
`unlink_task_note` y `refresh_sync`.
`destructiveHint: false` solo en las escrituras puramente aditivas (`add_task`,
`add_attachment`, `link_list_note`, `link_task_note`, `refresh_sync`): `mutate_tasks` (su `update`
reemplaza contenido y notas), `unlink_list_note` y `unlink_task_note` (retiran un vínculo) no lo
declaran y quedan con el valor por defecto de la especificación. `list_tasks` y
`get_task` van como solo lectura aunque actualizan la huella local de notas
vistas del conector (no son datos del usuario en Lumbre, pero sí dato personal
seudónimo: ids de tarea y marcas de edición ligados a una cuenta; ver su
retención en «Qué guarda el relé»).

- `add_task` — añade una tarea nueva a Lumbre (vía `POST /api/ingest`, el
  mismo endpoint que usan los Atajos de iOS). La app la encola y la
  materializa en el servidor en la misma petición; tus dispositivos la reciben
  al sincronizar. La respuesta reenvía los avisos de la app (`notices`), por
  ejemplo si el proyecto pedido estaba borrado y la tarea fue a la Bandeja.
  Acepta un `clientTaskId` (uuid) opcional o lo genera, y lo devuelve como id
  de la tarea; reintentar con el mismo `clientTaskId` no la duplica (solo
  cubre altas).
  `text` se guarda TAL CUAL (`literal: true` SIEMPRE, tarea `cd39f028`,
  2026-09-24 — el conector lo fuerza, no es un campo que el modelo controle):
  la app NO interpreta fecha, hora, prioridad, `!`/`!!`, «cada …», `$Lista` ni
  `#tags` dentro del texto — una fecha escrita en `text` se queda como texto,
  usa el campo `date` para agendarla. La COLOCACIÓN no cambia por esto (mismo
  resultado que sin `literal`): texto solo (sin `list`/`date`/el resto de
  metadata) aterriza en "hoy"; con alguna metadata estructurada (`priority`/
  `deadline`/`subtasks`/`tags`) y sin `date` ni `list`, en la Bandeja de
  entrada; con `list` (o `listId` vivo), en esa lista; con `date`, ese día.
  `someday: true` (booleano opcional, también en la op `add_task` de
  `mutate_tasks`; 5 nov 2026) la deja en "Algún día": sin fecha, en su lista si
  se indica `list`/`listId`, y si no en la Bandeja. En el servidor una fecha,
  hora o repetición prevalecen y apagan `someday`, así que el conector
  RECHAZA `someday: true` junto con `date`, `time` o `recurrence`, antes de
  mandar nada y con un mensaje claro, en vez de dejar que se pierda en
  silencio. `someday: false` equivale a omitirlo (no se envía: en el servidor
  `false` es "Anytime explícito" y cambiaría el destino del solo texto, que
  aterriza hoy). `get_task` enseña `- algún día: sí` cuando es `true`.
  `time` sin `date` agenda hoy y gana a la Bandeja. `recurrence` sin `date`
  también aterriza HOY (la app le pone la fecha de hoy para que la regla
  tenga ancla, `inbound-materialize.ts` del repo principal), no en la
  Bandeja; con `list`, hoy dentro de esa lista.
  Acepta `list` (nombre, se crea como proyecto si no existe) o `listId` (id
  ESTABLE del proyecto o área, preferente sobre `list`, inmune a renames —
  sácalo de `list_tasks`). `tags` fija sus tags propios; `[]` declara
  explícitamente que nace sin tags. Un tag `acked`/`wip`/`done`/`not-done`
  (case-insensitive) se RECHAZA: ese estado de desarrollo va como marca
  `@estado` al final de `content`, nunca en `tags` (tarea 2db86c2d,
  2026-09-24). `recurrence` admite la regla completa de
  la app: `freq*` (`daily|weekly|monthly|yearly`), `interval`, `mode`
  (`calendar` por defecto o `afterCompletion`, que cuenta desde que la
  completas), `byWeekday` (solo semanal, `0` = lunes … `6` = domingo),
  `until` (último día, inclusive), `count` (máximo de ocurrencias) y `streak`
  (`true` = hábito). `subtasks` tiene tope 50 elementos de hasta 500
  caracteres cada uno (MISMOS topes que la app aplica hoy en silencio,
  `MAX_SUBTASKS`/`MAX_SUBTASK_LEN`; el conector los rechaza en voz alta).
  Un campo desconocido es un error, no se descarta en
  silencio.
- `list_tasks` — lee tus tareas (vía `GET /api/tasks`, solo lectura, con
  `limit=500` SIEMPRE: antes no mandaba límite y la app cortaba en 200 sin
  avisar; si llegan exactamente 500, la cabecera añade «⚠ resultado cortado en
  500: acota con list, section o scope»). Acota
  por `scope`: `today` (default), `week`, `upcoming`, `inbox`/`someday` (sin
  fecha; `someday` es un ALIAS de `inbox` en el servidor, `scope.ts`: da lo
  mismo, no "solo las aparcadas"), `overdue` o `all`; puede incluir completadas con `includeDone`.
  `includeArchived: true` amplía el mismo filtro a tareas archivadas — se
  combina con `includeDone` y el resto de parámetros, y cada archivada se
  identifica con su fecha de archivo. El servidor exige el literal booleano
  `true`; el MCP lo serializa como `includeArchived=true`.
  `upcoming` es la ventana RODANTE de `days` días **contando hoy** (default 7,
  máximo 14) y existe porque `week` es la semana de CALENDARIO: un domingo
  —o un viernes— `week` apenas tiene nada por delante, así que responde a
  «qué queda de esta semana», no a «qué viene». `days` con cualquier otro
  scope es un error del servidor (400), no un parámetro que se ignora. (Ojo:
  `upcoming` lo sirve la APP; hasta que la versión con ese scope esté
  desplegada, pedirlo responde `scope inválido` — comprobado contra prod el
  2026-07-26.) `list`
  filtra además por el nombre (case-insensitive) de un proyecto o área — sin
  `scope` explícito junto con `list`, el alcance temporal por defecto pasa a
  `all` (la mayoría de sus tareas no tienen fecha). Un `list` que no existe
  (aún) devuelve una consulta vacía, no un error. Si alguna tarea del lote
  pertenece a un proyecto o área, la respuesta empieza con una leyenda
  (`· proyecto/área "Nombre" — listId: <uuid>`), una línea por destino distinto, para
  que puedas usar ese `listId` en `add_task` o en `mutate_tasks` (`op:
  "move_to_list"`) sin ambigüedad.
  Cada tarea distingue `#tags` propios de `heredados:#tags` efectivos y muestra
  su `createdAt` (recortado a minuto) para desempatar duplicados. `notes`
  controla las notas de cada tarea, default `'auto'`
  (2026-07-25, sustituye al viejo truncado fijo a 240 chars): GARANTÍA — una
  nota sale ÍNTEGRA (si lleva `@done` inline o el tag propio `done`; `#done`
  inline queda como fallback para servidores antiguos sin arrays de tags; si `notesUpdatedAt`
  —la marca de última edición de la nota que expone la API, derivada del HLC
  de su celda CRDT— es POSTERIOR a la última vez que este MCP la mostró
  —huella local best-effort en
  `${XDG_STATE_HOME:-~/.local/state}/lumbre-mcp/notes-seen.json` (conector
  stdio local; el transporte HTTP remoto usa un fichero POR CUENTA,
  `notes-seen-<id>.json`, `<id>` derivado del token y nunca la credencial en
  sí — dos cuentas nunca comparten huella; el de una autorización OAuth se
  borra cuando esa autorización sale del relé y el resto caduca a los 30 días
  sin escrituras, ver «Qué guarda el relé de cada conexión y cuándo lo borra»
  más abajo), comparación EXACTA, sin ventana—,
  o si se tocó dentro de `notesRecentHours`, default 24h,
  cuando aún no hay huella —bootstrap, solo la 1ª vez que el MCP ve esa
  tarea—) o como marcador `✎N ↻DDmmm` con su tamaño en chars Y la fecha de la
  última edición (p. ej. `✎573 ↻24jul`) — NUNCA un texto recortado a medias
  (motivo: el preview de 240 truncaba justo la cola, que es donde David deja
  su feedback, y el resultado se leía como una nota completa; la fecha del
  marcador es lo que hace honesto el hueco que queda del bootstrap — permite
  juzgar si la nota se tocó DESPUÉS de cerrar la tarea incluso sin el texto).
  La cabecera del listado declara el criterio aplicado y los recuentos
  (`N íntegras (@done · cambiadas · tocadas <24h) · M con marcador`) y remite
  a `get_task` para las que quedaron sin leer. `'none'` omite las notas,
  `'preview'` es el recorte legado a ~240 chars colapsado a una línea, `'full'`
  las deja íntegras y sin colapsar saltos de línea para TODO el lote
  — útil si vas a reeditar una nota
  con `mutate_tasks({op:"update"})` (que la REEMPLAZA entera) y el lote ya está acotado. Para
  una sola tarea concreta, mejor `get_task` (también íntegra siempre, y
  también registra la huella). `notesSince` (`"YYYY-MM-DD"` o ISO completo)
  es una consulta de precisión APARTE, SIN estado y con exclusividad de
  criterio: ignora `notes`, `@done`/`#done` y la huella local por
  completo — íntegra SOLO si `notesUpdatedAt` es igual o posterior a esa
  fecha, marcador el resto (incluida una tarea `@done` con nota vieja; va en
  las mismas dos fases que `'auto'`, así que solo baja el texto de las notas
  editadas desde esa fecha); la
  cabecera lo declara (`tocadas desde 2026-07-20`). Úsalo para "qué ha
  cambiado desde X", no para lectura normal (para eso, el default `'auto'`).
  Internamente, `'auto'` (y `notesSince`) piden las notas EN DOS FASES (perf, 2026-08-25 —
  medido contra datos reales: de un `scope=all` de 542 KB, 307 KB —56,6%—
  eran texto de notas que la mayoría de las veces se tiraban en local): fase 1,
  `GET /api/tasks?notes=length` (cada tarea trae `notesLength` en vez del
  texto); fase 2, SOLO para las que la decisión marca íntegras, `GET
  /api/tasks?ids=<esos ids>&notes=full` para traer su texto (trocea en lotes
  de 200 ids si hace falta). Un servidor que aún no conozca `notes=`/
  `notesLength` (versión previa a esta feature) ignora el parámetro y devuelve
  las notas enteras en la fase 1 — el MCP lo detecta (ninguna tarea trae la
  propiedad `notesLength`) y NO manda la fase 2: mismo resultado, sin el
  ahorro, coste CERO peticiones extra. Si la fase 2 falla (red, 5xx) o
  devuelve menos tareas de las pedidas (p. ej. una se borró entre medias), esa
  nota se repliega a marcador — nunca a medias ni vacía haciéndose pasar por
  "sin nota" (misma garantía de arriba). El resultado observable es idéntico
  al de una sola petición; solo cambia cuántos bytes viajan.
- `list_lists()` — enumera TODOS tus proyectos y áreas, con su recuento de
  tareas (vía `GET /api/tasks?includeLists=1`) — INCLUIDOS los que todavía no
  tienen ninguna tarea. A diferencia de `list_tasks({ list })`, que responde
  `[]` tanto si el destino no existe como si existe pero está vacío, `list_lists`
  distingue ambos casos: úsala para comprobar si un proyecto o área existe (p. ej. el
  usuario dice que la acaba de crear) o para resolver su `listId` sin
  depender de que ya tenga tareas. Sin parámetros. La salida es un ÁRBOL:
  cada lista va bajo su padre, con dos espacios de sangría por nivel y el orden
  de llegada entre hermanas (una lista cuyo padre no viene en la respuesta se
  pinta en la raíz). Las áreas llevan `[área]`; un proyecto cerrado lleva
  `[cerrado]` (cierre «hecho») o `[cancelado]`, sin fecha y sin reagrupar al
  final; un proyecto abierto no lleva marca. La cabecera explica las marcas.
  La Bandeja de un espacio COMPARTIDO no es un destino (`docs/20` §3.1,
  punto 5; lee `isInbox` de `includeLists=1`): sin tareas no sale; con tareas
  sale marcada `[bandeja, no es destino]`. La Bandeja personal se pinta como
  siempre, y un servidor que no mande `isInbox` no cambia nada.
  `get_list` da la fecha del cierre. Si un proyecto o área tiene
  nota, su línea termina con el marcador `✎N` (2026-09-16, tarea
  827a7878) — el MISMO marcador que usa `list_tasks` para una nota sin leer,
  pero aquí SOLO con el tamaño en chars (p. ej. `✎267`): la app no manda
  `notesUpdatedAt` para listas, así que no hay fecha (`↻DDmmm`); si algún día
  la manda, el conector la pinta sin cambios. Nunca vuelca la nota entera
  aquí, que es un listado de MUCHOS destinos; léela íntegra con `get_list`.
  Pide `notes=length` (R6): la app manda solo `notesLength`, sin el texto de
  las notas. Contra una app anterior (que ignora el parámetro y manda `notes`
  entera) la longitud se mide en cliente y el resultado es el mismo. Servidores
  anteriores a esta feature (sin `notes`/`notesUpdatedAt` en la respuesta)
  simplemente no muestran marcador, sin romper nada.
- `get_list({ listId })` — devuelve el detalle completo de UN proyecto o área:
  nombre, tipo (proyecto/área), padre (`nombre (uuid)`, con una segunda
  petición solo si hay padre; si falla, se pinta solo el id sin fallar), estado (cierre/aparcado/fecha, cuando
  el servidor los trae), `deadline` y etiquetas (propias y `heredados:`; solo
  cuando existen) y recuento de tareas, la misma marca `[bandeja, no es
  destino]` si es la Bandeja de un espacio compartido, y sus SECCIONES con su
  recuento de tareas y `sectionId` (5 nov 2026; segunda petición
  `GET /api/tasks?listId=<id>&includeSections=1`, por `listId` y no por
  nombre para que dos listas homónimas de espacios distintos no se confundan,
  con el `spaceId` de la lista si es de un espacio; las tareas sin sección no
  cuentan, las secciones vacías salen con 0; una lista SIN secciones no añade
  ninguna línea, así que su texto es el de siempre; si esa petición falla,
  `get_list` responde igual con «secciones: no disponibles (<motivo breve>)»,
  salvo un 401, que se relanza como cualquier error de autenticación),
  seguidos de su nota ÍNTEGRA y
  verbatim (2026-09-16, tarea 827a7878) — útil para leerla ANTES de
  reescribirla con `organize({ op: "set_list_notes" })`, que la reemplaza
  entera. `pinned`, `icon` y `color` viajan en la respuesta de la app pero son
  de presentación: se omiten a propósito. Da error explícito si el `listId` no
  existe entre los proyectos/áreas visibles del usuario. Pide `listId=<id>`
  (R6) para bajar solo esa lista con la nota íntegra. Solo un 404 cuyo cuerpo
  dice `Lista no encontrada` o trae `code: "not_found"` significa «no existe»; cualquier otro 404 da un
  error aparte (ruta sin ese mensaje: `LUMBRE_BASE_URL` equivocado o app sin la
  ruta). Contra una app anterior, que ignora el parámetro, filtra por id en
  cliente con el mismo resultado.
- `get_list_links({ listId })` — lee los vínculos configurados para un proyecto o área
  (vía `GET /api/list-links?listId=`), con su URL y metadata completa. Puede
  devolver destinos `obsidian://` y notas Hebra con URL
  `https://app.hebra.pro/note/<uuid>`; muestra `kind`, `targetKey` y la URL sin
  abrir ni leer su contenido. Si el destino no tiene vínculos, devuelve
  una respuesta vacía clara. Un error de autenticación o de la API se devuelve
  como error, nunca como una lista vacía. Si la respuesta trae `spaceId` no nulo (lista de un
  espacio compartido; un servidor viejo no lo manda), se muestra como `espacio: <spaceId>`; lo mismo en
  `link_list_note` y `unlink_list_note`. Como el resto de tools, un 401
  contra Lumbre viaja como error de autenticación — el texto depende del modo
  del conector (ver "Autenticación — OAuth 2.1 con consentimiento en Lumbre" y
  "Conector stdio local" más abajo): con `LUMBRE_TOKEN` (stdio, o Bearer
  directo/path HTTP) dice que el token no está configurado o no es válido; con
  el conector remoto autorizado por OAuth dice que la autorización OAuth no es
  válida o fue revocada, sin mencionar `LUMBRE_TOKEN` ni exponer ningún token.
- `link_list_note({ listId, url, label })` — vincula de forma síncrona e
  idempotente una nota de Obsidian o Hebra con un proyecto o área mediante
  `POST /api/list-links`. `url` debe ser un deep link `obsidian://`, el enlace
  universal `https://app.hebra.pro/note/<uuid>` exacto (sin query ni fragmento, con
  esquema, host y `/note/` en minúsculas) o el esquema nativo `hebra://note/<uuid>`
  (con o sin `?target=note:<uuid>[:heading:…|:block:…]`), sin credenciales ni
  puerto ni saltos de línea (máx. 2.048 caracteres y bytes UTF-8); lo que el servidor
  rechazaría con 400 se rechaza antes de llamarle. Las dos formas de Hebra de la
  misma nota producen el mismo `noteId`/`targetKey` (UUID RFC de versión 1 a 8,
  variante `[89ab]`, en minúsculas; incluye las notas importadas con UUID v5), así
  que no crean vínculos duplicados. El MCP infiere `kind` y, para Hebra, el
  `noteId` del UUID de la ruta. `label`, tras recortarlo,
  debe medir 1..300 caracteres. Solo se recortan los extremos: la URL se guarda
  sin normalizar. La respuesta incluye `deleted=true` si la lista está en la
  papelera y devuelve la metadata del vínculo confirmado.
- `unlink_list_note({ listId, url, label })` — retira ese vínculo por la URL
  exacta para Obsidian o por el `noteId` de Hebra (tras recortar extremos).
  Es síncrona e idempotente: `removed=false`
  confirma que ya no estaba registrado; también muestra `deleted`. La API exige
  `label` aunque no forme parte de la identidad. Ambas escrituras usan
  el mismo Bearer que el resto del MCP, incluido el conector remoto OAuth cuando
  el endpoint compatible está desplegado.
- `link_task_note({ taskId, url, label })` y `unlink_task_note({ taskId, url, label })` —
  vinculan o desvinculan, síncronas e idempotentes, una nota de Obsidian o Hebra con
  una TAREA mediante `POST /api/task-links`. Las tareas de un espacio con `agentAccess` solo
  llegan con la concesión OAuth `mcp`; con token personal (stdio) solo vale una tarea del
  espacio personal y una de espacio da 404 (`findLinkableTask`).
  `url` admite `obsidian://…`, `https://app.hebra.pro/note/<uuid>` exacta (sin query ni
  fragmento) y `hebra://note/<uuid>` con o sin `?target=note:<uuid>[:heading:…|:block:…]`
  (el ancla se conserva; `targetKey` máx. 300 caracteres). También admite una tarea de
  Fragua con `https://app.fragua.pro/i/<clave>` exacta (clave en mayúsculas, sin query,
  fragmento ni barra final): manda `kind: 'fragua'` y `targetKey` = la clave. El cliente rechaza antes de la
  red las formas que solo admitiría el token personal, para que el comportamiento no dependa
  de la credencial, y envía siempre `noteId` y `targetKey` en Hebra. A diferencia de
  `/api/list-links`, `targetKey` es `note:<uuid>` (o el `target`), no el uuid pelado.
  `link_task_note` dice si la tarea está archivada o cancelada (el vínculo se guarda igual);
  `unlink_task_note` devuelve `removed` (`false` es un 200). Con OAuth, una tarea inexistente,
  ajena o de un espacio sin permiso da el mismo 404. El vínculo de una tarea de espacio se
  guarda a nombre del miembro que lo crea y los demás no lo ven. Las URL con CR, LF, NEL, LS o
  PS se rechazan en cliente, y `HTTPS://APP.HEBRA.PRO/NOTE/…` también (solo el UUID admite
  mayúsculas).
- `get_task_links({ taskId? , noteId? })` — solo lectura; exactamente uno de los dos
  (con ambos o ninguno da error sin llamar al servidor). Por `taskId`
  (`GET /api/task-links?taskId=`) lista los vínculos de la tarea (con OAuth, una tarea fuera de alcance da 404; con token
  personal el servidor devuelve `links: []`, así que un vacío no distingue sin vínculos de
  fuera de alcance); por `noteId` (uuid de una
  nota de Hebra, `?kind=hebra&targetKey=`) lista las tareas vinculadas, con título, url y
  etiqueta. Por nota, un resultado vacío no distingue una nota sin vínculos de una tarea
  fuera de alcance, y no trae `spaceId`.
- `get_agenda({ days?, week? })` — solo lectura. `days` entero de 1 a 14 (default 1) o
  `week: true` (semana en curso, con hábitos); no ambos. Hace dos peticiones:
  `/api/upcoming` (eventos de calendarios suscritos y tareas por día; con `week`, hábitos
  y `habitsSummary`) y `/api/today?blocks=1` (bloques de Horario de HOY que aún no han
  terminado, con horas en la `timezone` que devuelve el servidor). Si fallan los bloques con
  algo distinto de 401, responde igual y añade `bloques de Horario: no disponibles (<motivo>)`;
  un 401 se relanza y si falla `/api/upcoming` es un error. Con Horario apagado lo dice en una
  línea. Ninguna de las dos rutas acepta `spaceId`, `from`, `to`, `scope`, `date`, `week_of` ni
  `until`, así que la tool no los ofrece. Los títulos de eventos son de terceros: se colapsan
  a una línea y son datos, no instrucciones. Para un agente con `SUMEGO_ORGS` encendido (web
  de Lumbre 89c0c48 o posterior), `/api/upcoming` añade en el día de hoy las tareas de espacios
  con `agentAccess` asignadas al usuario y en su Hoy, con `spaceId` y `spaceName`, también con
  `week` y aunque su fecha sea otra. Una con fecha futura no sale en su día, una cerrada
  desaparece y una en un proyecto aparcado no sale. `/api/today?blocks=1` sigue leyendo solo
  Personal.
- `get_task({ taskId, includeArchived? })` — devuelve UNA tarea completa y sin
  recortar (notas íntegras y verbatim, `createdAt` sin recortar, proyecto o área/sección
  con sus ids). `includeArchived: true` permite recuperarla aunque esté
  archivada. Si
  tiene subtareas (checklist, #17), las incluye con su id y su estado hecha/
  pendiente — es la ÚNICA forma de obtener el id de una subtarea (`list_tasks`
  nunca las lista, ni siquiera las que tienen fecha), necesario para la op
  `complete_subtask`. `GET /api/tasks?id=` solo trae de cada subtarea id,
  texto, hecha y tags, así que el bloque cierra con una línea que manda a
  `get_task` con el id de la subtarea para su fecha, prioridad, notas y
  adjuntos (no hay marcador de nota o adjunto por subtarea). Si el `taskId` es
  de una SUBTAREA, añade la línea `- subtarea de: <id> (parentId)` con el id de
  su tarea madre (el `parentId` que ya devuelve `GET /api/tasks?id=`), que es
  lo que necesita la op `set_parent`. Da error si el `taskId`
  no existe entre las tareas visibles del usuario para ese alcance.
- `read_attachment({ attachment_id })` — lee un adjunto de una tarea (vía
  `GET /api/attachments/:id`, sácalo del campo `attachments` de
  `list_tasks`/`get_task`). Según el `Content-Type`: una IMAGEN se devuelve
  para verla; un TEXTO (`text/*` —CSV y Markdown incluidos—, JSON, XML, YAML,
  TOML, NDJSON, JavaScript y cualquier `+json`/`+xml`) como bloque de texto,
  UTF-8 estricto, tras una línea de metadata; un PDF como recurso embebido
  (`blob` en base64, URI opaca `lumbre-attachment:<id>`), el mismo mecanismo
  que `hebra-mcp`, para que el cliente lo reciba como documento. Topes:
  imagen y PDF 3,5 MiB (`MAX_READABLE_ATTACHMENT_BYTES`, un base64 mayor no
  cabe en el contexto) y TEXTO 256 KiB (`MAX_READABLE_TEXT_BYTES`: un `.json`
  de 3,5 MiB son cerca de un millón de tokens). Por encima, devuelve solo
  metadata con el motivo y NUNCA un recorte a medias. Un texto que declara un
  `charset` distinto de UTF-8 (p. ej. `iso-8859-1`), o cuyos bytes no son UTF-8
  válido, también da solo metadata (`not-utf8`), sin decodificarlo ni, en el
  primer caso, descargarlo. Cualquier otro tipo no se descarga: tipo y tamaño desde
  `content-length` (o «tamaño desconocido»). Funciona igual con
  `LUMBRE_MCP_TOOLSET=attachments`. El tipo se decide por el `Content-Type`
  que sirve la app, no por la extensión. El tope de 25 MiB es solo el de la
  SUBIDA.
- `add_attachment({ taskId, file_path?, content_base64?, filename? })` — sube
  un fichero y lo deja adjunto y **enlazado** a una tarea (vía
  `POST /api/attachments?taskId=`). `taskId` puede ser el de una
  **subtarea**: es una tarea de pleno derecho y la app la acepta como destino
  con ese mismo `taskId`, sin ningún campo más. Acepta **exactamente una** de dos vías,
  según DÓNDE corre este conector:
  - `file_path` — ruta LOCAL, absoluta o `~/…` (una relativa se rechaza), tope
    **25 MB**. Solo funciona si el conector corre en TU máquina (stdio local,
    ver "Configurar en Claude Code" más abajo): `resolveLocalPath`/`fs.stat`
    se resuelven contra el disco de quien ejecuta el proceso. Contra el
    **conector remoto** (`mcp.lumbre.pro`, ver más abajo) esta vía no funciona
    — el proceso corre en el VPS de Lumbre, no en tu Mac — y la tool lo dice
    con un error explícito (nunca un "no existe el fichero", que sonaría a
    error tuyo cuando el problema es de topología) que incluye el comando
    para enchufar el conector local dedicado a adjuntos.
  - `content_base64` — los bytes en base64, funciona en CUALQUIER conector
    (local o remoto). Pensado **solo para ficheros de unos KB** (un `.txt`
    corto, un `.log`): ese argumento lo emite el MODELO dentro de la tool
    call, y base64 infla ~33% — 480 KB de captura real son ~640 KB en base64,
    ~160k tokens, inviable. Tope **1 MB** decodificado (mucho más bajo que
    los 25 MB de `file_path`, a propósito). `filename` es OBLIGATORIO con
    esta vía (no hay ruta de la que sacar un basename).

  `filename` es opcional con `file_path` (por defecto su basename) y
  obligatorio con `content_base64`. Tope de tamaño comprobado en el cliente
  (mensaje con el tamaño real) y de forma AUTORITATIVA en el servidor. A
  diferencia de una escritura de tarea, el servidor escribe la metadata al CRDT
  antes de responder 200, así que el adjunto ya está enlazado y visible
  cuando la tool contesta — no hace falta esperar a ningún sync.

  El `Content-Type` que sale por el cable es SIEMPRE `application/octet-stream`
  (el mime real viaja aparte, en `x-lumbre-content-type`) — así que un
  `.txt`/`.log` conserva su mime real de cara al servidor sin arriesgarse al
  **403 mudo** que dispara `is_form_content_type` de SvelteKit cuando una
  petición sin `Origin` (el caso de este MCP, que corre fuera del navegador)
  trae uno de sus cuatro Content-Type de formulario.
- `prepare_attachment_upload({ taskId, filename })` — para subir un fichero
  **local o grande** (tope 25 MB) **sin pasar sus bytes por el modelo**. El
  conector remoto no ve tu disco: esta tool pide a Lumbre
  (`POST /api/attachments/upload-permits`, con la misma credencial OAuth que
  el resto de tools) un **permiso de subida de un solo uso, válido 10 min**, y
  devuelve `uploadUrl`, `permit`, `expiresAt`, `maxBytes`, las cabeceras y un
  comando `curl` listo (`--fail-with-body -sS --data-binary @"<ruta local>"`)
  en el que el agente sustituye `<ruta local>` y que ejecuta desde su
  terminal. El nombre va URL-encodeado en `x-lumbre-filename` y el mime se
  deduce de la extensión de `filename` (`application/octet-stream` si no se
  conoce) y viaja en `x-lumbre-content-type`, con `Content-Type:
  application/octet-stream` fijo. Flujo: **prepare → curl → `get_task`** para
  comprobar el adjunto. Códigos de la subida: 401 (permiso caducado o ya
  usado), 413 (tamaño o cuota) y 404 → pedir otro permiso; 403 → el `taskId`
  no es el del permiso; 429 → reintentar con el MISMO permiso mientras no
  caduque. Errores de la emisión: 400 (`taskId` inválido), 401 (autorización
  OAuth), 404 (tarea inexistente, ajena, borrada o archivada), 429 (máx. 30
  permisos/min). El permiso es un secreto: solo aparece en la respuesta de la
  tool, nunca en una URL, un log ni un mensaje de error (los errores del
  servidor no se reflejan). Usa `add_attachment` solo para ficheros pequeños
  (`content_base64`) o con el conector local (`file_path`); este último no
  expone `prepare_attachment_upload` (ya sube por `file_path`).
- `delete_attachment({ attachment_id })` — elimina de forma **destructiva y
  sin deshacer** un adjunto propio mediante `DELETE /api/attachments/:id`.
  Obtén antes el id desde `get_task`/`list_tasks` y confirma el objetivo con el
  usuario. Un 404 no distingue entre un id inexistente y uno ajeno, para no
  filtrar ownership; el éxito solo se devuelve cuando la API confirma
  `{ ok: true }`. Responde con texto, como el resto de las tools (sin
  `outputSchema` ni `structuredContent`).
- `refresh_sync()` — fuerza el flush del sync (vía `POST /api/sync/flush`),
  para que el servidor persista los cambios que recibió por WebSocket y que
  aún tiene en un pequeño rebote/debounce. Las lecturas del MCP van por la API
  REST, que lee lo ya persistido, así que sin ese flush un cambio recién
  llegado por WebSocket no se ve.
  **Cuándo hace falta y cuándo NO** (medido el 27 ago 2026, ver el JSDoc de la
  tool en `src/tools/sync.ts`): NO hace falta detrás de una mutación hecha con este
  mismo MCP. Cinco corridas contra el servidor real, por los dos caminos de
  escritura (`add_task` → `POST /api/ingest` y `mutate_tasks` →
  `POST /api/batch`), y en las cinco la tarea recién creada salía ya en el
  `list_tasks` inmediatamente siguiente sin ningún flush por medio. SÍ hace
  falta cuando el cambio lo hizo el usuario FUERA del MCP (su app, su móvil).
  **De qué depende eso**, que no es lo que parece: no de que las escrituras
  vayan por REST, sino de que los handlers de escritura del repo principal
  llamen a `runHeadlessDrain` de forma SÍNCRONA antes de responder. Si eso se
  mueve a segundo plano, esta sección pasa a mentir y ningún test de este repo
  se entera.
  **Límite**: solo garantiza lo que YA llegó al servidor por WebSocket — los
  cambios de un dispositivo offline que aún no los mandó no se pueden
  recuperar desde aquí.

### Referencias a otras tareas y a proyectos/áreas, resueltas EN VIVO

Una nota (o el texto de una tarea) puede llevar referencias
`[[task:ID|Etiqueta]]` / `[[list:ID|Etiqueta]]`, que la app pinta como chips
resolviéndolas contra el estado real en cada render. El MCP hacía lo contrario:
reenviaba la **etiqueta congelada** del momento en que se creó el enlace, así
que una tarea renombrada, completada o borrada seguía leyéndose con su texto
viejo — y una referencia rota era **indistinguible** de una viva. Desde
2026-07-26, `list_tasks` y `get_task` las resuelven:

```
→tarea[pendiente] "Título ACTUAL" ✎573 ↻24jul id:<uuid>
→tarea[hecha] "Título ACTUAL" id:<uuid>
→tarea[ROTA] id:<uuid>
→proyecto/área "Nombre ACTUAL" id:<uuid>
```

- Manda el **id**, no la etiqueta: si el título cambió, se enseña el ACTUAL (la
  etiqueta guardada es una copia caducada y no se pinta nunca).
- Una referencia cuyo destino ya no resuelve se **declara ROTA** con su id
  (borrada o archivada), en vez de enseñar un texto que ya no corresponde a
  nada. El id sigue visible siempre, para poder actuar sobre esa tarea sin una
  segunda llamada.
- El marcador `✎N ↻fecha` (el mismo de las notas sin leer) dice si la tarea
  referenciada **tiene nota** y de qué tamaño/fecha: una referencia es contexto
  que conviene ir a buscar, y así se decide con datos si toca un `get_task`. La
  nota referenciada **no** se vuelca en el listado (sería recursivo, dispara el
  tamaño de la respuesta y hay ciclos posibles: A→B y B→A).
- Coste: **cero** peticiones extra si el lote no tiene referencias; UNA
  (`GET /api/tasks?ids=…&notes=length`, con todos los ids de golpe, tope 200: solo
  hace falta el tamaño de la nota para el marcador) si las tiene; y una segunda
  (`?includeLists=1`) solo si además hay referencias a proyectos o áreas, en
  PARALELO con la primera. Nunca
  una petición por referencia. Si esa llamada falla, la referencia sale como
  `sin resolver` (nunca como rota) y el listado se devuelve igual.
- La cabecera del listado resume lo que hay (`refs: 2 vivas · 1 con nota ✎ …`).
- Una tarea CANCELADA viaja con `done: true`, igual que una hecha; la distingue
  `cancelledAt`, y se pinta `→tarea[cancelada]`.

**Cancelada, regla y serie** (desde el 2026-09-23). `list_tasks` pinta una
cancelada como `[-]` con la marca `cancelada` (antes salía `[x]`, como hecha)
y, solo en las tareas de una serie, la regla (`↻semanal L,J, hábito`) y su
papel: `semilla` si es la semilla, o `serie:<id de la semilla>` si es una
ocurrencia. `get_task` añade el estado con la fecha de cancelación, la regla
entera (`- repetición:`) y la línea `- serie:`. Apagar o cambiar una serie se
hace sobre la SEMILLA; el id que sale en `serie:` es el suyo.

**«Esperando» (MC6, 2026-09-24)**. Si el servidor manda `waitingUntil` (aún no
lo hace: escríbelo con `mutate_tasks({op:"set_waiting"})` y compruébalo con
`get_task` mientras tanto), `list_tasks` añade el tag `esperando:<fecha>
(<for>)` a la línea compacta y `get_task` la línea `- esperando: hasta
<fecha> (<for>)`; su ausencia se tolera sin romper nada (ni siquiera se pinta,
nunca se afirma "no está esperando").

## Qué hace (Fase 2 — mutar una tarea existente)

**Desde el 2026-09-19 no hay una tool por operación**: las nueve sueltas
(`complete_task`, `cancel_task`, `update_task`, `reschedule_task`,
`delete_task`, `set_section`, `remove_section`, `add_subtask`,
`complete_subtask`) se retiraron y su contenido son **ops** de las dos tools
de lote, que ya las cubrían entero:

- **`mutate_tasks`** — todo lo que opera sobre UNA TAREA: `add_task`,
  `complete`, `cancel`, `update`, `reschedule`, `set_section`, `add_subtask`,
  `complete_subtask`, `restore` (sacar de la Papelera, desde el 2026-09-24) y,
  desde MC6 (2026-09-24, paridad UI↔MCP), `set_waiting`/`clear_waiting`
  (estado «esperando») y `register_habit` (registra una ocurrencia de hábito;
  su objetivo NO es una tarea). Desde MC7 (mismo día, tarea 8eee8c72,
  decisión de David «solo el mínimo»): `archive`/`unarchive` (visibilidad, no
  ciclo de vida), `skip_occurrence` (salta una ocurrencia de una serie) y
  `archive_habit`/`unarchive_habit` (ciclo de vida de hábito; su objetivo
  tampoco es una tarea). Desde el 2026-09-25: `set_parent` (convierte una
  tarea en subtarea de otra, o la saca de la checklist).
- **`organize`** — lo destructivo y la reorganización: `delete`,
  `remove_section`, `create_list`, `nest_list`, `rename_list`, `remove_list`,
  `set_list_notes`, `move_to_list`, `set_list_kind` (desde MC6, tipo visible
  de un proyecto o área existente) y, desde MC7, `delete_habit` (borra un
  hábito, sin `restore`). Desde el 2026-10-08: `close_project`,
  `reopen_project`, `set_project_when` y `set_project_deadline` (cierre,
  reapertura y fechas de un proyecto). Desde el 2026-11-05: `create_section`
  en `organize` y `unregister_habit` (el deshacer de `register_habit`) en
  `mutate_tasks`.

Por qué se partió así: baja el coste fijo de `tools/list` (de 26.756 a 21.346
caracteres, -20%) y, sobre todo, deja la frontera de "puede borrar / no puede
borrar" en el SCHEMA. A un subagente al que solo se le da `mutate_tasks` no le
hace falta una regla en prosa que le prohíba borrar: la op `delete` no existe
en su tool. Una op mandada a la tool equivocada se rechaza por posición con el
puntero a la suya («la op "delete" no existe en mutate_tasks; está en
organize»), sin tumbar el resto del lote.

**El informe dice qué hizo la app con cada op** (desde el 2026-09-23). La app
encola el lote y lo materializa en el servidor en la misma petición, y
devuelve por op `materialization`: aplicada, sin efecto (ya estaba así, o el
objetivo no admite el cambio), fallida al aplicar (queda reabierta para un
drenaje posterior) o en cuarentena (la retuvo el cortacircuitos de borrado
masivo) o en conflicto (`update` con `expectedContent`/`expectedNotes` cuyo texto
ya no coincide con el de la app: no se aplica nada). El informe lo cuenta así:

```
Lumbre: 3/3 operación(es) aceptadas.
Resultado en la app: 1 aplicadas, 1 sin efecto, 1 fallidas al aplicar.
sin aplicar:
  [1] complete: sin efecto: la app no cambió nada (ya estaba así, o el objetivo no admite el cambio)
  [2] update: falló al aplicarse; la app la reintentará en un drenaje posterior
avisos de la app:
  - …
```

**Precondición de texto en `update` (`expectedContent`, `expectedNotes`).** Si
mandas el `content` (o las `notes`) que leíste, la app compara por bytes con el
que tiene al aplicar la op; si difiere, la op entera no aplica nada y se
informa como no aplicada, con el texto actual (que es de otro escritor), y
cuenta aparte en el resumen:

```
Resultado en la app: 0 aplicadas, 1 en conflicto.
sin aplicar:
  [0] update: en conflicto: el texto cambió desde que lo leíste, no se aplicó nada; content ahora: "…"
```

Sin los campos el comportamiento no cambia. Valen en subtareas, y en un mismo
lote la segunda op sobre el mismo texto da `conflict` si lleva el valor leído
antes de la primera. Un estado que el conector no conoce (servidor más nuevo)
se informa como «sin confirmar».

«aceptadas» cuenta las que la app aceptó; lo que se aplicó es la
segunda línea. Los `notices` del lote (por ejemplo, «la lista destino estaba
borrada y la tarea fue a la Bandeja») salen en `avisos de la app`. Contra un
servidor que aún no manda `materialization`, cada op sale «sin confirmar»,
nunca «aplicada». `mutate_brl` usa el mismo informe de `/api/batch`; un `noop`
puede significar que el objetivo desapareció entre la comprobación de existencia
y el drenaje, y se muestra como «sin efecto» sin atribuirle una causa concreta.
Antes de esta fecha las tres tools respondían solo «encoladas» y
un no-op o un fallo del drenaje se leía como éxito. Tus dispositivos ven el
cambio cuando sincronizan. Las que mutan una tarea necesitan su `taskId` — resuélvelo
antes con `list_tasks`. Diseño completo en `PHASE2.md` (ya implementado; el
documento se conserva como referencia del porqué, y nombra las tools sueltas
de entonces).

Todas VALIDAN antes de encolar que el `taskId` EXISTE entre las tareas
visibles del usuario (una llamada extra a `GET /api/tasks`, con `notes=none`
porque la existencia no lee la nota) y lo informan como
fallo de ESA op si no, sin llegar a encolarla (si se APLICÓ lo dice después
`materialization`, ver arriba). Antes de este chequeo, un `taskId` mal transcrito se encolaba igual
y la mutación se perdía en silencio al drenar (`/api/mutations` no valida
pertenencia server-side, ver ese endpoint).

Contrato de cada op (la forma exacta, campo a campo, está en «Ejecutar varias
operaciones a la vez» más abajo):

- `{ op: "complete", taskId, done? }` (`mutate_tasks`) — marca hecha (`done`
  default `true`) o la desmarca (`done: false`).
- `{ op: "cancel", taskId, cancelled? }` (`mutate_tasks`) — cancela la tarea
  (`cancelled` default `true`): equivalente a completarla, pero marcada como
  "no se hizo ni se hará" (distinto de `complete`). `cancelled: false` le
  quita la cancelación.
- `{ op: "restore", taskId }` (`mutate_tasks`) — saca de la Papelera una
  tarea BORRADA (le quita el tombstone que puso `delete`). Es la única op cuyo
  objetivo no es una tarea viva, así que el conector NO comprueba antes que
  exista (ninguna búsqueda devuelve una tarea borrada): viaja tal cual y
  decide la app. El informe dice «aplicada» si volvió, o «sin efecto» con el
  aviso de la app si ya no había nada que restaurar (la fila se purgó
  definitivamente).
- `{ op: "update", taskId, content?, notes?, tags?, priority?, time?, recurrence?, deadline?, reminders?, daypart?, expectedContent?, expectedNotes? }`
  (`mutate_tasks`) — edita texto, notas, tags propios, prioridad, hora, regla de
  repetición, fecha límite, avisos o franja; solo toca los campos que envíes.
  `daypart` (5 nov 2026) es `"later"` (la manda a «Más tarde» del Día) o `null`
  (la quita); otro valor lo rechaza el esquema. `get_task` lo enseña si la
  respuesta lo trae, cosa que `GET /api/tasks` no hace hoy (solo `/api/today`). `tags: []` quita todos los tags
  propios (un tag `acked`/`wip`/`done`/`not-done`, case-insensitive, se RECHAZA:
  ese estado va como marca `@estado` al final de `content`, nunca en `tags`
  — tarea 2db86c2d, 2026-09-24); omitirlo los conserva. `priority` es `'p1'..'p4'` (`p4` = quitar la
  prioridad). `deadline` (`YYYY-MM-DD`, o `null` para quitarla) y `reminders`
  (offsets en minutos-antes de `time`, `[]` los quita) son MC6 (2026-09-24);
  el conector no repite el tope `MAX_REMINDER_OFFSET` de la app (puede
  cambiar), solo valida forma — un offset fuera de rango lo descarta la app en
  silencio, igual que hoy. `recurrence` es un cambio PARCIAL de la regla: el conector lo
  fusiona con la regla vigente (la lee en la misma comprobación de
  existencia) y manda la regla entera, porque la app la sustituye completa.
  Así `{ interval: 2 }` sobre un hábito semanal de lunes y jueves conserva
  `byWeekday` y `streak`. Desde una OCURRENCIA la regla vigente es la de su
  SEMILLA (la app la escribe en toda la serie, y una ocurrencia cerrada guarda
  la copia de la regla que tenía al cerrarse): el conector lee la semilla,
  archivadas incluidas, y fusiona contra ella. Para quitar un campo: `null` en `byWeekday`,
  `until` o `count`, `streak: false` o `mode: "calendar"`. Sobre una tarea
  sin regla, el cambio tiene que traer `freq`. Hasta el 2026-09-23 el esquema
  solo tenía `freq` e `interval`, y retocar la regla de un hábito le quitaba
  la marca de hábito. `recurrence: null` apaga la regla, y es la ÚNICA op que vale
  sobre una tarea ARCHIVADA: una semilla archivada sigue generando
  ocurrencias, y así se para (la app le quita `recurrence` y le conserva
  `seriesId`, para no retirar del hábito los días que cumplió). Para esa op el
  conector repite la comprobación de existencia con `includeArchived`. Sobre
  una archivada, `recurrence: null` va A SOLAS: con otros campos la op se
  rechaza entera, porque la app solo aplicaría el apagado.
  **Acepta también el id de una SUBTAREA**, con todos sus campos
  (`content`, `notes`, `tags`, `priority`, `time`, `deadline`, `reminders` y
  `recurrence`): desde la enmienda del 23 oct 2026 de `docs/18-que-es-una-tarea.md`
  §2.5 una subtarea admite todo salvo lista, sección y subtareas propias. Si `notes` no es vacío, el informe por op avisa
  siempre («aplicada; si la nota de esa tarea estaba borrada, tu texto se
  escribió pero sigue oculto…», MC8 del audit de paridad): sobre una nota YA
  BORRADA la app escribe la celda igual (cambió algo de verdad, por eso
  `applied`) pero la lectura la sigue ocultando — una escritura de máquina
  nunca resucita una nota borrada. El conector no puede saber de antemano si
  ESA tarea concreta estaba en ese caso (la API nunca expone si una nota
  vacía es "sin nota" o "borrada"), así que el aviso viaja siempre que se
  escriben notas, sea o no el caso real; confírmalo con `get_task` si dudas.
- `{ op: "reschedule", taskId, date }` (`mutate_tasks`) — mueve la tarea a
  otro día (`YYYY-MM-DD`), o lo deja SIN fecha con `date: null`: la tarea se
  queda en su lista y, si está suelta, va a la Bandeja. `null` NO la deja en
  "Algún día" (el servidor escribe `someday: false`, `unscheduleTask`): para
  crearla en "Algún día" usa `someday: true` en `add_task`. **Acepta también el id de una SUBTAREA**, con fecha o con
  `date: null`: `date` es un accidental permitido en subtarea (§2.5). Ojo al
  efecto, que no es el mismo que en una tarea de primer nivel: una subtarea
  con `date: null` se queda SIN fecha en la checklist de su padre, no cae a la
  Bandeja. Para mandar a la Bandeja lo que la contiene, opera sobre la tarea
  PADRE.
- `{ op: "set_section", taskId, section }` (`mutate_tasks`) — mueve la tarea a
  una sección dentro de SU proyecto o área (se crea si no existe), o la saca
  con `section: null`. NO aplica a subtareas. Tampoco aplica a una tarea que
  no pertenece a ningún proyecto o área: una sección solo existe DENTRO de una
  lista, así que el conector la rechaza ANTES de encolarla (hasta el
  2026-09-24 la app la ignoraba en silencio y aun así confirmaba `applied` —
  MC2 del audit de paridad). Muévela primero con `move_to_list`, en una
  llamada de `organize` aparte: `move_to_list` y `set_section` viven en tools
  distintas, así que no comparten lote. Dentro de `mutate_tasks`, la validación
  tiene en cuenta las ops anteriores de la misma llamada: tras un `set_parent`
  con `parentId: null` el resultado (lista de la madre, o ninguna) lo decide la
  app, así que `set_section` no se rechaza de antemano y responde el servidor;
  tras un `set_parent` con madre la tarea queda sin lista y se rechaza.
- `{ op: "set_waiting", taskId, until, for? }` (`mutate_tasks`, MC6) — entra en
  «esperando»: `until` (`YYYY-MM-DD`) es la fecha de reconsulta y la app la
  RECHAZA si no es estrictamente futura (el conector solo valida el formato,
  no esa regla); `for` (opcional) es texto libre de a quién o qué se espera.
  Sale en `list_tasks`/`get_task` como `esperando:<until>` cuando el servidor
  lo manda (aún no lo hace: campo tolerado como "desconocido" hasta entonces).
  **Acepta también el id de una SUBTAREA** (§2.5, enmienda del 23 oct 2026).
- `{ op: "clear_waiting", taskId }` (`mutate_tasks`, MC6) — sale de
  «esperando». Sin campos, espejo de `restore`. Acepta una subtarea.
- `{ op: "register_habit", habitId, date? }` (`mutate_tasks`, MC6) — registra
  una ocurrencia del HÁBITO `habitId` (no de una tarea: es la única op de
  `mutate_tasks`, junto a `restore`, cuyo objetivo NO se comprueba contra
  `GET /api/tasks` antes de encolar). `date` es OPCIONAL: la app resolverá el
  HOY local del usuario cuando falte (pedido el 2026-09-24) — **hasta que lo
  despliegue, omitir `date` falla server-side**; mándala mientras tanto.
  Resuelve `habitId` con `list_habits`.
- `{ op: "unregister_habit", habitId, date, eventId? }` (`mutate_tasks`, 5 nov
  2026) — el deshacer de `register_habit`, `kind` `unregisterHabit`. `date`
  (`YYYY-MM-DD`) es obligatoria (el validador del servidor la exige);
  `eventId` (uuid de la mutación `registerHabit` que se deshace) es opcional y
  solo sirve para retirar ese evento de un hábito contador: sin él se desmarca
  el día de un hábito binario. Desmarcar un día sin marca es `noop`. Mismo
  criterio de existencia que `register_habit`.
- `{ op: "archive", taskId }` / `{ op: "unarchive", taskId }` (`mutate_tasks`,
  MC7, 2026-09-24) — archivan/desarchivan una tarea: es VISIBILIDAD, no ciclo
  de vida (no toca `done`/`cancelledAt`, cruza con todos los estados). Sobre
  una SUBTAREA, `archive` se rechaza: su archivado se hereda de la madre
  (§2.5, cascadas), así que se archiva la madre. `unarchive` sí la acepta,
  para arreglar una subtarea que ya esté archivada. Pedir el estado en el que ya está (archivar una
  archivada, desarchivar una viva) es «sin efecto» sin aviso; un `taskId`
  inexistente lo rechaza el conector ANTES de encolar, igual que el resto de
  ops de tarea — salvo que `unarchive` casi siempre targetea una YA
  archivada (y `archive` puede hacerlo), así que si la comprobación normal
  (que excluye archivadas) no la encuentra, el conector repite la búsqueda
  con `includeArchived` antes de darla por inexistente.
- `{ op: "skip_occurrence", seriesId, date, occurrenceId? }` (`mutate_tasks`,
  MC7) — salta la ocurrencia de `date` (`YYYY-MM-DD`) de la serie `seriesId`.
  `seriesId` tiene que ser la SEMILLA (`seriesId === id` en
  `list_tasks`/`get_task`, con regla, de primer nivel) — si no lo es, «sin
  efecto» con el aviso de la app citando `seriesId`. Sin comprobación de
  existencia en el cliente: el servidor decide si `seriesId` es una semilla
  válida. `occurrenceId` es el id de la FILA de la ocurrencia que devuelve
  `list_tasks`, y viaja como `taskId` del envelope (la app lo usa como id de la
  ocurrencia). Pásalo siempre que la ocurrencia esté materializada (aparece en
  `list_tasks`); es imprescindible si se movió de día. Sin él, el conector
  manda `seriesId` y el salto solo es correcto para una ocurrencia sin mover
  (una FANTASMA, sin fila propia, o una materializada en su día original).
  Con una ocurrencia movida y sin `occurrenceId`, la app
  excluye la fecha pedida pero la fila movida sigue abierta en su día nuevo, y
  la op vuelve igualmente «aplicada».
- `{ op: "archive_habit", habitId }` / `{ op: "unarchive_habit", habitId }`
  (`mutate_tasks`, MC7) — ciclo de vida de un HÁBITO (no de una tarea; mismo
  criterio que `register_habit`, sin comprobación de existencia contra
  `GET /api/tasks`). Resuelve `habitId` con `list_habits`.
- `{ op: "add_subtask", taskId, subtasks }` (`mutate_tasks`) — añade una o más
  subtareas (checklist, #17) a `taskId`. `subtasks` tiene tope 50 elementos de
  hasta 500 caracteres cada uno — MISMOS topes que la app aplica hoy en
  silencio (`MAX_SUBTASKS`/`MAX_SUBTASK_LEN`); el conector los rechaza en voz
  alta en vez de dejar que la app recorte sin avisar. Anidamiento de UN nivel: si `taskId`
  ya es una subtarea, el conector la rechaza ANTES de encolarla (hasta el
  2026-09-24 la app la descartaba en silencio y aun así confirmaba `applied` —
  MC2 del audit de paridad); añade la subtarea sobre la tarea PADRE. Para
  crear una tarea CON subtareas de una vez, usa `add_task` con `subtasks` en
  el payload.
- `{ op: "complete_subtask", subtaskId, done? }` (`mutate_tasks`) — marca
  hecha (`done` default `true`) o desmarca (`done: false`) una SUBTAREA
  existente, por su id (ver `get_task` de su tarea padre). Mismo mecanismo que
  `complete`: no cascada nada sobre la tarea padre.
- `{ op: "set_parent", taskId, parentId }` (`mutate_tasks`, 2026-09-25) —
  convierte `taskId` en subtarea de `parentId` (va al final de su checklist y
  pierde lista y sección), o la saca con `parentId: null` (queda en la lista
  de la que era su madre, sin sección; si la madre no tiene proyecto ni área y
  ella tiene fecha, se queda en su día sin proyecto ni área). Conserva id, notas, adjuntos, tags,
  prioridad, estado y fecha. `taskId` puede ser una subtarea (es el caso de
  sacarla); de `parentId` el conector solo comprueba que exista, en la misma
  petición agrupada que el resto de objetivos del lote (también si está
  archivada, para que el motivo lo dé la app). Las reglas las aplica la app:
  un payload mal formado vuelve `ok:false` con su motivo literal, y un rechazo
  por reglas llega como `noop` con el motivo en los avisos de la app. La
  madre tiene que ser una tarea viva de primer nivel, no archivada y distinta
  de `taskId`; el anidamiento es de un solo nivel (una tarea con subtareas
  propias no se anida); y una tarea con deadline, recordatorios, «esperando»
  o repetición (o de una serie) no se anida. Deadline y recordatorios se
  quitan antes con `update` (`deadline: null`, `reminders: []`) y «esperando»
  con `clear_waiting`; la repetición no:
  `recurrence: null` apaga la serie entera y conserva `seriesId`, así que
  el rechazo sigue. No lo hagas sin que el usuario lo pida.
  Requiere el kind `setParent` en la app (en construcción el 2026-09-25).
- `{ op: "delete", taskId }` (**`organize`**) — borra (soft-delete) la tarea.
  Desde MC7 (2026-09-24) acepta también una tarea ARCHIVADA: si la
  comprobación normal de existencia (que excluye archivadas) no la encuentra,
  el conector repite la búsqueda con `includeArchived` antes de darla por
  inexistente — mismo mecanismo que `unarchive`. **Acción delicada**: sin
  deshacer desde la tool; confírmalo con el usuario antes de llamarla.
- `{ op: "remove_section", sectionId }` (**`organize`**) — borra (tombstone)
  una sección/heading dentro de un proyecto o área. Sus tareas NUNCA se
  borran: solo pierden la sección (quedan sueltas, "sin sección", dentro de la
  MISMA residencia). Resuelve el `sectionId` con `get_list` (lista las
  secciones de la lista, también las vacías) o desde el campo `sectionId` de
  una tarea que ya viva ahí (`list_tasks`/`get_task`).
- `{ op: "create_section", listId, name, sectionId? }` (**`organize`**, 5 nov
  2026) — crea una sección en un proyecto o área, `kind` `createSection`.
  `listId` y `name` obligatorios; el servidor recorta `name` a 200 caracteres,
  y un nombre que solo sea un `#tag` queda vacío y da `noop`. `sectionId`
  (uuid v4) es opcional, como `listId` en `create_list`: es el id de la
  sección nueva. Con él, repetir la op NO duplica (el servidor da `noop` si ya
  existe una fila con ese id); SIN él el conector genera un id nuevo en cada
  llamada y repetir la op DUPLICA la sección. El informe devuelve el id en
  «ids asignados» (lo propio o el generado). Si `listId` no existe, el
  servidor responde `noop`. Las tareas se colocan en ella con `set_section`
  (por nombre).
- `{ op: "delete_habit", habitId }` (**`organize`**, MC7) — borra (tombstone)
  un HÁBITO. **Acción delicada**: sin deshacer (a diferencia de una tarea, no
  hay `restore` para un hábito borrado); confírmalo con el usuario antes de
  llamarla. Resuelve `habitId` con `list_habits`.

### Gestión de proyectos y áreas (paridad UI↔MCP)

Sin tool suelta desde el 2026-08-27 (podadas `create_list`/`nest_list`/
`rename_list`/`remove_list`/`move_to_list`: cero o casi cero uso real medido
—19 llamadas/mes en total, 12 de ellas `move_to_list`— y el lote ya
las cubría entero). Desde el 2026-09-19 viven en **`organize`**, la tool de
reorganización y borrado. Mueve una tarea a otro proyecto o área, y
crea/anida/renombra/borra contenedores con
`organize({ ops: [{ op: "move_to_list"|"create_list"|"nest_list"|
"rename_list"|"remove_list"|"set_list_notes"|"set_list_kind"|"close_project"|"reopen_project"|
"set_project_when"|"set_project_deadline", ... }] })` — un solo elemento en `ops` para una
operación suelta. Mismo informe por op que el resto de Fase 2.

- `move_to_list`: `taskId*`, uno de [`listId`, `list`]. `listId` (id ESTABLE,
  ver la leyenda de proyectos y áreas al principio de `list_tasks`) es preferente sobre
  `list` (nombre, se crea como proyecto si no existe); `listId: null` desvincula la tarea
  de su proyecto o área actual. Conserva la fecha de la tarea y limpia su sección.
- `create_list`: `name*` [`color`, `icon`, `listId`, `listKind`, `spaceId`, `parentId`] — crea un proyecto nuevo;
  `spaceId` (uuid) lo crea en ese espacio compartido (ausente = personal; nunca cae al
  personal si el espacio no es accesible: el servidor rechaza); `parentId` lo anida al
  crear y, sin `spaceId`, nace en el espacio de la madre. Las mutaciones posteriores del
  mismo lote con su `listId` van a ese espacio, pero un `add_task` en esa lista va en un
  lote POSTERIOR (el cliente ya parte la llamada);
  el resultado trae el `listId` generado (o el que tú le hayas dado,
  ver "Encadenar dentro del MISMO lote" más abajo). `color` acepta uno de
  `red|amber|green|blue|violet|pink` o un hex `#rrggbb`; sin color/icono por
  defecto. `listKind` (`'area'|'project'`, MC6 2026-09-24) fija el tipo visible
  del contenedor nuevo; sin indicarlo, el default del servidor (`'project'`).
- `nest_list`: `listId*`, `parentId*` — fija el padre de un proyecto EXISTENTE
  (lo anida), o lo deja de primer nivel con `parentId: null` (desanidar). Un
  anidado rechazado (área como hija, ciclo, auto-anidado, o la Bandeja de entrada, que nunca
  es anidable) se descarta en silencio.
- `rename_list`: `listId*`, `name*` — renombra un proyecto o área EXISTENTE; su
  identidad y sus tareas no cambian.
- `remove_list`: `listId*` — borra un proyecto o área EXISTENTE. Sus tareas NUNCA se
  pierden (las sin fecha se reasignan a otra residencia viva; las "prestadas" con
  fecha quedan como tarea de día normal); sus proyectos hijos pasan a primer
  nivel. No aplica al último contenedor vivo ni a la Bandeja de entrada canónica
  (se ignora en silencio en ambos casos).
- `set_list_notes`: `listId*`, `notes*` [`revive`] — reemplaza la nota del
  proyecto o área. `notes: null` o `""` la borra; `revive: true` explícito restaura una
  nota borrada previamente. Requiere un servidor compatible con el
  `kind: "setListNotes"` (Lumbre desde `8a46be41`). Un servidor anterior
  rechazará la operación y `organize` la informará como fallo parcial.
  El payload que recibe es
  `{ type: "mutate", taskId: listId, kind: "setListNotes", payload: { notes,
  revive? } }`.
- `set_list_kind`: `listId*`, `listKind*` (`'area'|'project'`) — cambia el tipo
  visible de un proyecto o área EXISTENTE (MC6, 2026-09-24); `create_list.listKind`
  es su equivalente al crear. Identidad y tareas no cambian.
- `close_project`: `listId*`, `as*` (`'done'|'cancelled'`) — cierra un proyecto
  (2026-10-08). **Cierra también todo su subárbol abierto**: sus subproyectos abiertos y
  todas sus tareas abiertas quedan hechos o cancelados con él, y `reopen_project` NO los
  reabre, así que por API es difícil de deshacer: confirma con el usuario antes.
- `reopen_project`: `listId*` — reabre SOLO el proyecto nombrado, no sus subproyectos ni
  sus tareas (2026-10-08).
- `set_project_when`: `listId*`, `when*` (`YYYY-MM-DD`, `'someday'` o `null`, que lo quita)
  (2026-10-08).
- `set_project_deadline`: `listId*`, `deadline*` (`YYYY-MM-DD` o `null`, que la quita)
  (2026-10-08).

  Las cuatro viajan como `{ type: "mutate", taskId: listId, kind: "closeProject"|
  "reopenProject"|"setProjectWhen"|"setProjectDeadline", payload }` y no comprueban
  existencia de tarea. Si la app las rechaza vuelve `noop`, y el motivo llega en
  `avisos de la app` con un prefijo estable (el resto del texto va localizado):
  `[project-rejected:<motivo>]`, con motivo `inbox`, `area`, `already-closed`,
  `invalid-date`, `invalid-closure` o `not-closed`. Un `close_project` aplicado devuelve
  `[project-closed:tasks=N,projects=M]` con cuántas tareas y proyectos cerró. Un `noop`
  SIN aviso significa que ese `listId` no existe (no sale como `not-found`). El conector
  pasa los avisos tal cual, sin parsearlos ni emparejarlos con la op (en un lote llegan
  sin índice); su línea de «sin aplicar» es un texto fijo que remite a ellos.

### Registro del día (BRL — add-on experimental)

El BRL es el diario del día, y **no son tareas**: una entrada es un apunte de lo
que pasó (`-` nota) o una reflexión (`=` pensamiento). No se completan, no se
reprograman y no salen en `list_tasks`. Requiere que el add-on esté encendido en
la cuenta (Ajustes de Lumbre); apagado, las dos tools fallan con un error
explícito y no se encola nada. Mismo informe por op que el resto de la
Fase 2.

- `list_brl_entries({ date })` — entradas de ese día con su **id** y su hora
  (`--:--` = sin hora: una entrada nace sin hora si se apunta en un día que no
  es hoy). Es la única forma de conseguir el id que pide `mutate_brl` (ops
  `update`/`delete`): la nota completa en Markdown que sirve
  `GET /api/brl/:date` NO lleva ids a propósito (es la nota que lee el
  usuario, no un formato de máquina).
- `mutate_brl({ ops })` — añade, reescribe o borra una o varias entradas de
  golpe (`ops`, máx. 200) en un `POST /api/batch` y un drenaje. Como
  `mutate_tasks`, su schema expuesto es laxo
  (`op` es un string y se admiten campos de más): una op inválida se reporta
  por posición y las demás se ejecutan.
  Cada elemento es `{ op: "add"|"update"|"delete", date, ... }`:
  - `add`: `date*`, `text*` [`kind`, `time`] — apunta una entrada nueva.
    `kind: "thought"` la marca como pensamiento (`=`); por defecto es nota
    (`-`). El `text` va SIN el marcador. `time` ("HH:MM", 24h) es para volcar
    apuntes tomados en papel a la hora que de verdad marcaban; sin ella, la
    pone el servidor.
  - `update`: `date*`, `entryId*`, `text*` [`kind`] — REEMPLAZA el texto
    entero de una entrada; `kind` cambia además su tipo (nota ↔ pensamiento).
  - `delete`: `date*`, `entryId*` — borra una entrada.

  `update`/`delete` piden `date` **además** del id, y no es redundante: una
  entrada solo se puede buscar por día (no hay lookup por id suelto como el
  `GET /api/tasks?id=` de las tareas), y con la fecha delante `mutate_brl`
  comprueba que la entrada EXISTE antes de encolar nada. Sin eso, un id mal
  transcrito se encola igual y se pierde en silencio mientras la tool
  contesta «Encolado…» — el mismo fallo que ya mordió con las tareas y que
  `requireTaskExists` cierra para ellas. La fecha viene en la misma llamada a
  `list_brl_entries` de la que sale el id. Éxito PARCIAL igual que
  `mutate_tasks`: una op inválida no bloquea las demás.

### Hábitos

Los hábitos v2 (`docs/36-habitos-v2.md` del repo principal) **no son tareas** y no
salen en `list_tasks`. Escritura: `register_habit` (registra una ocurrencia),
`archive_habit`/`unarchive_habit` (MC7) de `mutate_tasks`, y `delete_habit`
(MC7, destructiva) de `organize` — ver "Ejecutar varias operaciones a la vez"
más abajo. Lectura:

- `list_habits({ includeArchived? })` — enumera tus hábitos por `GET
  /api/habits` (R9: mismo token que `list_tasks` y su mismo límite, **120
  peticiones/min**; devuelve solo `habits` y `habitLog`). Contra una app
  anterior a R9 (404) da un error legible: actualiza la app o revisa
  `LUMBRE_BASE_URL`. Desde el 2026-10-08 (`6452fca`) ese 404 NO cae a
  `GET /api/export`: el volcado devolvería la cuenta entera, más de lo que
  declara la conexión.
  Por hábito: `id`, `nombre`, `clase` (`registro`|`cadencia`|`contador`) y si
  está `archivedAt` (epoch ms). Cuando existen, añade el objetivo: `cadencia`
  (veces por semana, solo en la clase `cadencia`, donde cuenta) como
  «objetivo: N por semana» y `dailyGoal` (clase `contador`; 0 o ausente =
  sin objetivo) como «objetivo diario: N». Por defecto solo los vivos; `includeArchived:
  true` incluye los archivados, con su fecha. Añade además las **últimas 3
  ocurrencias** (fecha) de cada hábito, a coste CERO: `habitLog` viaja en la
  MISMA respuesta, así que enseñarlas no cuesta una petición
  aparte.
  Un servidor que aún no manda `habitLog` no rompe: el listado sale igual,
  sin esa línea.

### Ejecutar varias operaciones a la vez (`mutate_tasks` y `organize`)

Las DOS tools de lote comparten motor, formato y tope: `ops` (máx. 200),
resuelven TODAS las existencias de tarea del lote en una sola comprobación y
las encolan en una sola petición, en vez de una tool call por operación. Desde
el 2026-09-19 **no hay tools individuales de mutación**: `mutate_tasks` es la
vía ÚNICA para mutar una tarea (con un solo elemento en `ops` para una
operación suelta) y `organize` lo es para borrar y reorganizar. Éxito
PARCIAL: una op inválida (`taskId` inexistente, subtarea donde no aplica,
forma equivocada para esa `op`, u op de la OTRA tool) no impide las demás — el
resultado detalla, por posición 0-indexada en `ops`, qué falló y por qué, y el
`id` de cada una que sí se encoló (el de un `create_list` es su `listId`; el
de un `add_task`, su `taskId` nuevo).

Cada elemento de `ops` es `{ op: "<nombre>", ...campos }`. El reparto de las
35 ops entre las dos tools, 20 en `mutate_tasks` y 15 en `organize` (MC7,
2026-09-24, añade `archive`…`unarchive_habit` en la primera fila y la última de
la segunda; `set_parent` llega el 2026-09-25; `unregister_habit` y
`create_section` el 2026-11-05). Con ellas, los 36 `kind` de
`POST /api/mutations` quedan cubiertos (`complete_subtask` y `complete`
comparten `complete`):

| tool | ops |
| --- | --- |
| `mutate_tasks` (una tarea, hábito, serie o «esperando») | `add_task`, `complete`, `cancel`, `update`, `reschedule`, `set_section`, `add_subtask`, `complete_subtask`, `restore`, `set_waiting`, `clear_waiting`, `register_habit`, `unregister_habit`, `archive`, `unarchive`, `skip_occurrence`, `archive_habit`, `unarchive_habit`, `set_parent`, `set_assignee` |
| `organize` (borrar y reorganizar) | `delete`, `remove_section`, `create_section`, `create_list`, `nest_list`, `rename_list`, `remove_list`, `set_list_notes`, `move_to_list`, `set_list_kind`, `delete_habit`, `close_project`, `reopen_project`, `set_project_when`, `set_project_deadline` |

`move_to_list` está en `organize`, y no con las ops de tarea, porque se
encadena con `create_list` por el `listId` generado en el mismo lote (ver
"Encadenar dentro del MISMO lote"). Las seis ops de proyecto y área no tienen
tool suelta desde el 2026-08-27 — el detalle campo a campo de cada una está en
"Gestión de proyectos y áreas", más arriba.

El schema que exponen las tools es deliberadamente laxo (los campos que usan
SUS ops, todos opcionales); el contrato real por-op (`*` = obligatorio) es:

```
# mutate_tasks
add_task: text* [list|listId, spaceId, assigneeId (accountId o "everyone"), section, priority, date, someday (no con date/time/recurrence), deadline, time, recurrence, subtasks, notes, tags]
complete: taskId* [done]
cancel: taskId* [cancelled]
update: taskId*, ≥1 de [content, notes, tags, priority, time, recurrence (parcial, conserva lo no enviado; null la apaga, también en una semilla archivada), deadline, reminders, daypart ("later"|null)] [expectedContent, expectedNotes]
reschedule: taskId*, date* (null = sin fecha; sigue en su lista, y si está suelta va a la Bandeja)
set_section: taskId*, section*
set_waiting: taskId*, until* (estrictamente futura) [for]
clear_waiting: taskId*
add_subtask: taskId*, subtasks*
complete_subtask: subtaskId* [done]
restore: taskId* (tarea borrada; sin comprobación de existencia en el cliente)
register_habit: habitId* [date] (habitId, NO taskId; sin comprobación de existencia de tarea)
unregister_habit: habitId*, date* [eventId] (deshace register_habit)
archive: taskId* (archiva; noop sin aviso si ya lo estaba; no en subtarea)
unarchive: taskId* (desarchiva; noop sin aviso si ya estaba viva)
skip_occurrence: seriesId*, date* (seriesId = SEMILLA; sin comprobación de existencia en el cliente)
archive_habit: habitId* (sin comprobación de existencia de tarea)
unarchive_habit: habitId* (sin comprobación de existencia de tarea)
set_assignee: taskId*, assigneeId* (accountId de miembro, "everyone" = Todos o ""; también en subtarea)
set_parent: taskId*, parentId* (uuid de la madre, o null para sacarla; taskId puede ser subtarea; el resto de reglas, en la app)

# organize
create_section: listId*, name* [sectionId] (con sectionId repetir no duplica)
delete: taskId*
remove_section: sectionId*
create_list: name* [color, icon, listId, listKind, spaceId, parentId]
nest_list: listId*, parentId*
rename_list: listId*, name*
remove_list: listId*
set_list_notes: listId*, notes* [revive]
move_to_list: taskId*, uno de [listId, list]
set_list_kind: listId*, listKind*
delete_habit: habitId* (sin comprobación de existencia de tarea)
close_project: listId*, as* ("done"|"cancelled") (cierra también subproyectos y tareas abiertas; reopen_project no los reabre)
reopen_project: listId*
set_project_when: listId*, when* (YYYY-MM-DD|"someday"|null)
set_project_deadline: listId*, deadline* (YYYY-MM-DD|null)
```

Un elemento que no encaja en la forma de SU `op` (campo obligatorio ausente,
o un campo válido en general pero ajeno a esa op — p. ej.
`{ op: "complete", date: "2026-01-01" }`) se rechaza dentro del informe de
éxito parcial, junto a un `taskId` inexistente, en vez de tumbar la llamada
entera.

**Una op mandada a la tool equivocada** entra por ese mismo camino, con el
puntero a la suya: `mutate_tasks({ ops: [{ op: "delete", taskId }] })`
contesta «la op "delete" no existe en mutate_tasks; está en organize — mándala
en una llamada a organize», y el resto del lote viaja igual. Es la frontera
que hace MECÁNICA la prohibición de borrar en un subagente al que solo se le
da `mutate_tasks` (ver `skills/lumbre/assets/subagents/contracts.json`).

**Qué ops aceptan el id de una SUBTAREA** (mismo criterio, MISMOS valores,
que tenían las tools individuales). Quién lo decide: `docs/18-que-es-una-tarea.md`
§2.5 del repo principal, no este conector — una op vale sobre una subtarea si
los campos que escribe están entre los ACCIDENTALES PERMITIDOS de esa sección:

- **Sí**: `set_assignee`, `complete`, `cancel`, `delete`, `complete_subtask`, `set_parent`,
  `update` (todos sus campos, también `deadline`, `reminders` y `recurrence`),
  `set_waiting`,
  `reschedule`, con fecha o con `date: null` (`date` también lo es),
  `clear_waiting` y `unarchive` (para arreglar una subtarea archivada). Fuera de `mutate_tasks`, también la tool
  `add_attachment`. Una subtarea con `date: null` se queda sin fecha en la
  checklist de su padre; no cae a la Bandeja.
- **No** (se descarta esa op, las demás del lote siguen): `set_section` y
  `move_to_list`, porque escriben `sectionId`/`somedayListId`, PROHIBIDOS en
  una subtarea (no tiene proyecto, área ni sección propios: vive en la checklist de su
  padre); `archive` (el archivado se hereda de la madre: se archiva la
  madre); y `add_subtask` (un solo nivel).

El rechazo es por-op y con el motivo REAL de esa op (no un error genérico):
entra en el mismo informe de éxito PARCIAL que un `taskId` inexistente,
conservando el índice original, y el resto del lote viaja igual.

**Encadenar dentro del MISMO lote**: la única op que crea algo cuyo id
puedas necesitar referenciar EN OTRA op del mismo lote es `create_list` —
dale tú mismo un `listId` (uuid v4) al crearla y úsalo en el
`move_to_list`/`nest_list`/`set_list_notes` que la targetee, en vez de esperar
a la respuesta. Las cuatro son ops de `organize`, así que ese encadenado sigue
cabiendo en UNA sola llamada. El id de un `add_task` no se puede encadenar en
ninguna forma: lo asigna el servidor y solo se conoce DESPUÉS.

**Un lote MIXTO ya no cabe en una llamada** (cambió el 2026-09-19): antes se
podía mandar `create_list` + `add_task` con ese `listId` prometido dentro del
mismo `mutate_tasks`, y el cliente partía la petición en dos fases para que el
proyecto existiera antes de las altas (fix del incidente 071553, 3 sep 2026:
el servidor materializa TODAS las altas antes que TODAS las mutaciones, sin
mirar el orden de `ops`). Ahora `create_list` vive en `organize` y `add_task`
en `mutate_tasks`, así que hay dos caminos, los dos de una sola llamada cada
uno:

1. `organize({ ops: [{ op: "create_list", name, listId }] })` y después
   `mutate_tasks({ ops: [{ op: "add_task", text, listId }, …] })`.
2. O directamente `add_task` con `list` por NOMBRE: si el proyecto no existe,
   se crea al materializar el alta.

La pareja alta→mutación (crear una tarea y tocarla en el mismo lote) sigue
siendo inexpresable, como siempre: un `add_task` no lleva id de cliente y las
14 ops que targetean una tarea (MC7 añade `archive`/`unarchive`; el
2026-09-25, `set_parent`, que comprueba también su `parentId` en la misma
petición) comprueban su existencia contra el servidor ANTES de mandar el
batch — salvo `restore` (su objetivo es una tarea BORRADA) y, desde MC7,
`archive`, `unarchive` y `delete` sobre una archivada (y la madre archivada de
un `set_parent`), que repiten esa comprobación con `includeArchived` en vez de
saltársela. Las ops cuyo objetivo NO es una tarea (`register_habit`,
`unregister_habit`, `create_section`, `skip_occurrence`, `archive_habit`, `unarchive_habit`, `delete_habit`) no
comprueban nada contra `GET /api/tasks`: decide el servidor. El encadenado
dentro de `organize` es SIEMPRE por
`listId` (el uuid que tú le diste al `create_list`), nunca por `list`
(nombre): la detección de la dependencia solo mira `listId` a propósito.

**Sesiones abiertas**: claude.ai y Claude Code cachean `tools/list` al
conectar, así que una sesión que ya estuviera abierta seguirá viendo las tools
viejas — reconecta el conector (o abre una sesión nueva) para ver
`organize` y el `mutate_tasks` acotado.

## Compilar

```bash
git clone git@github.com:fodaveg/lumbre-mcp.git
cd lumbre-mcp
npm install   # o pnpm install / yarn — es un paquete independiente
npm run build # → dist/index.js
```

Requiere **Node ≥ 22**. Con Node 24 el toolchain revienta
(`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`); si tienes varias versiones,
apunta el `command` de la config al binario de Node 22 en vez de al `node`
del PATH (ver más abajo).

### Actualizar sin toolchain

Desde este commit `dist/` va versionado en el repo, así que en una máquina
que ya tiene el clon (y ya apunta su config MCP a `dist/index.js`) actualizar
es solo:

```bash
git pull
```

sin `npm install` ni `npm run build` de por medio. Si en vez de apuntar la
config al `dist/` del clon lo instalaste global, actualiza con `npm i -g .`
después del `git pull` para que se recoja el `dist/` nuevo. Por eso quien
toque `src/` tiene que recompilar (`npm run build`) y commitear `dist/` en
el MISMO commit: si no, una máquina que solo hace `git pull` sigue corriendo
el código viejo sin enterarse. Eso ya no depende de acordarse —
`src/dist-al-dia.test.ts` (corre con `npm test`) compila `src/` en un
temporal con la misma configuración y lo compara fichero a fichero con
`dist/`; si no coinciden, falla nombrando las rutas que sobran, faltan o
difieren.

## Conector stdio local (compatibilidad y adjuntos)

Esta vía local es opcional. Úsala para desarrollo, compatibilidad o para adjuntar
ficheros grandes desde el disco local. Necesitas tu **token de la API**: en la
app de Lumbre, Ajustes → Captura → «Token de la API» (el mismo que usan los
Atajos y `/api/ingest`). Si aún no tienes uno, pulsa «Generar token»: se
muestra una sola vez, y generar otro invalida el anterior.

Añade el servidor a tu configuración de MCP de Claude Code (por ejemplo
`~/.claude.json` o la config de proyecto, según cómo gestiones tus MCP
servers), apuntando `command`/`args` al `dist/index.js` compilado arriba:

```json
{
	"mcpServers": {
		"lumbre": {
			"command": "node",
			"args": ["/ruta/absoluta/a/lumbre-mcp/dist/index.js"],
			"env": {
				"LUMBRE_TOKEN": "tu-token-de-la-api",
				"LUMBRE_BASE_URL": "https://app.lumbre.pro"
			}
		}
	}
}
```

- `LUMBRE_TOKEN` es **obligatorio** — sin él, el proceso falla al arrancar con
  un error explicativo (nunca lo pidas al modelo ni lo hardcodees en el
  código: va en tu config LOCAL, fuera de cualquier repo).
- `LUMBRE_BASE_URL` es opcional (default `https://app.lumbre.pro`). **No lo
  apuntes al viejo `lumbre.pro`**: desde la fase (c) del renombrado ese host
  responde 302 al nuevo, y `fetch` **descarta la cabecera `Authorization` al
  seguir una redirección cross-origin** — daría un 401 sin pista de la causa.
  Cámbialo solo si
  usas un self-host distinto (p. ej. `http://localhost:5173` en dev, aunque
  ahí necesitarás que `/api/ingest`/`/api/tasks` sean alcanzables sin TLS).

También puedes probarlo suelto por stdio para depurar:

```bash
LUMBRE_TOKEN=tu-token node dist/index.js
```

(no imprime nada por stdout salvo el protocolo MCP; los errores de arranque
van a stderr).

## Timeouts

Cada petición a la app espera como mucho 30 s, y la subida y la descarga de
adjuntos 120 s; pasado ese tiempo la tool devuelve «Lumbre no respondió en N
s.» en vez de colgarse.

## Transporte HTTP remoto (`mcp.lumbre.pro`)

Además del stdio de arriba (un proceso local por cliente, token fijo por
`env`), este repo también sirve un transporte Streamable HTTP compartido en
`https://mcp.lumbre.pro/mcp` (`src/http.ts`, desplegado — ver
`deploy/README-deploy.md`). El transporte MCP es **stateless** (un servidor y
un transporte nuevos por petición), pero la autorización OAuth sí conserva
los grants necesarios en el volumen de estado. El bearer OAuth nunca se manda
a Lumbre: el relé lo resuelve localmente al token upstream cifrado.

### Autenticación — OAuth 2.1 con consentimiento en Lumbre

El navegador no recibe ni solicita ningún token. Tras validar OAuth/CIMD/PKCE,
el relé abre por backchannel una autorización en `app.lumbre.pro`; Lumbre usa
la sesión web de la persona para login y consentimiento. El callback público
solo devuelve `request` y `decision`. La credencial dedicada se canjea de
servidor a servidor, se cifra antes de persistir y nunca aparece en HTML,
`Location`, query ni logs.

| Forma | Cómo | Para qué cliente |
|---|---|---|
| OAuth 2.1 | Añadir solo `https://mcp.lumbre.pro/mcp`; Authorization Code + PKCE S256 | Codex, claude.ai web/móvil, Mistral Vibe, Le Chat (web de Mistral) y VS Code (Copilot local) |
| Bearer directo (compatibilidad temporal) | `Authorization: Bearer <token-de-Lumbre>` contra `POST /mcp` | Clientes heredados |
| Path (compatibilidad temporal) | `POST /mcp/<token-de-Lumbre>` | Conectores antiguos de claude.ai; no usar en configuraciones nuevas |

En Codex y claude.ai se configura solo `https://mcp.lumbre.pro/mcp`. El relé cifra la
credencial upstream con AES-256-GCM y la asocia a access/refresh tokens opacos.
Antes de emitir o rotar refresh consulta `introspect`; revocación, replay y
límites de tombstones eliminan la familia local, borran su huella de notas y
dejan una revocación cifrada
en un outbox durable hasta que Lumbre confirma el ACK idempotente. Los access
tokens duran una hora. Cada familia refresh tiene una vigencia absoluta de 30
días: rota en cada uso sin prolongar esa fecha; reutilizar uno antiguo revoca la
familia incluso tras reinicio. Cada familia guarda las 64 tombstones más
recientes y descarta la más antigua; si el store entero alcanza su límite de
tombstones, la rotación revoca fail-safe esa familia en vez de bloquearse.
El código de autorización es de un solo uso: presentar uno ya canjeado (también
un reintento de `/token` cuya primera respuesta se perdió) revoca la familia
emitida con él, por diseño (RFC 6749 §4.1.2, SHOULD), y obliga a reconectar.

El recurso y permiso son exactos: `https://mcp.lumbre.pro/mcp` y
`lumbre:mcp`. En `grant_type=refresh_token`, `resource` y `scope` son
opcionales (RFC 8707 §2.2, RFC 6749 §6): si faltan, valen los del grant; si
vienen, tienen que ser exactamente esos o la respuesta es `invalid_grant`. El
`client_id` sí es obligatorio y tiene que ser el de la familia. Mistral Vibe
refresca sin `resource` (el SDK `mcp` de Python solo lo añade cuando ha
descubierto la metadata en ese mismo proceso). Los callbacks se validan contra la identidad del cliente: el
callback oficial de claude.ai, el loopback efímero issuer-bound de Codex y,
para Claude Code (el CLI, `client_id`
`https://claude.ai/oauth/claude-code-client-metadata`), `http://localhost` o
`http://127.0.0.1` con puerto libre y path `/callback`, cada host solo consigo
mismo (la misma regla que hebra-mcp). Hay
tres clases de `client_id`, y las tres exigen cliente público con PKCE:
claude.ai, Claude Code y Codex traen un documento de metadata de cliente (CIMD alojado en
su propio dominio, sin registro dinámico); Mistral Vibe se registra por DCR
(RFC 7591, `POST /register`) restringido a la forma loopback y a su
`client_name`, con alta caducable y tope de clientes (cada registro rechazado
deja una línea en el log con el nombre del cliente, sus redirects y su
`application_type`, sin secretos); Le Chat (el conector personalizado de la
web de Mistral) usa ese mismo DCR con una segunda forma cerrada: `client_name`
exactamente `mistral-mcp-client` y todos sus `redirect_uris` exactamente
`https://callback.mistral.ai/v1/integrations_auth/oauth2_callback`
(comparación exacta de string, sin prefijos, comodines, query ni fragmento),
`application_type` ausente, `web` o `native` (Le Chat manda `native`), y en el consentimiento de Lumbre se
muestra como «Le Chat»; ese nombre nunca se registra con loopback, tampoco se
admite un `Mistral Vibe` con redirect `https`, y esta forma no depende de
`LUMBRE_MCP_DCR_CLIENT_NAMES`; y VS Code (Copilot
local) cae a su client id público cuando su DCR confidencial se rechaza, con
redirect loopback de puerto y path libres. La caché CIMD respeta
`Cache-Control: no-store` y `no-cache` y no reutiliza esas respuestas.

El callback Lumbre es one-shot: se consume durablemente antes de `/exchange`,
de modo que dos callbacks concurrentes nunca canjean dos veces. Si la respuesta
del canje se pierde por un timeout ambiguo, no se reintenta a ciegas porque el
contrato de Lumbre no ofrece una respuesta idempotente recuperable; la persona
debe iniciar otra autorización y puede revocar desde Lumbre cualquier
credencial huérfana. Los tests fijan esta única llamada aun tras repetir el
callback.

Si una petición trae **las dos** (cabecera Y path), **gana la cabecera**: es
la forma menos expuesta de las dos (no queda guardada en ningún sitio salvo
la config del cliente), así que ante ambigüedad se prefiere la buena en vez
de fallar o mezclar. El token del path se valida de FORMA antes de usarse
(32 caracteres hexadecimales **en minúsculas**, la forma del token de
la API): un segmento que no case — vacío, con más de un tramo, con
caracteres fuera de `[0-9a-f]`, o los mismos 32 dígitos en mayúsculas — se
trata exactamente como "sin credencial" y responde 401, sin recortes ni
normalizaciones. Las mayúsculas se rechazan porque el matcher del borde solo
casa minúsculas: un token en mayúsculas no se saca del path en Caddy y entraría
entero en su pipeline de logs, que es justo lo que ese bloque evita.

**El 401 de una tool, distinto del 401 de la puerta**: lo de arriba es el 401
que responde el relé ANTES de llamar a ninguna tool, cuando la petición no
trae ninguna credencial utilizable. Hay un 401 distinto, más tarde en el
camino: la credencial SÍ resolvió aquí (el access token OAuth es válido, o el
Bearer directo/path tiene forma correcta) pero `app.lumbre.pro` la rechaza al
llamar a la tool — p. ej. porque se revocó desde la propia Lumbre. Ese error lo
ve el modelo como el resultado de la tool, no como un fallo de transporte, y el
texto cambia según de dónde salió la credencial: con OAuth dice que la
autorización no es válida o fue revocada e invita a reconectar, sin mencionar
`LUMBRE_TOKEN` en ningún momento (el proceso remoto no lo lee); con Bearer
directo o token en el path — el mismo tipo de credencial estática que
`LUMBRE_TOKEN` — conserva el mensaje de siempre. Un solo sitio decide ese
texto (`unauthorizedApiError` en `src/lumbre-client.ts`), reutilizado por
todas las tools.

**Límites de la puerta** (todos por debajo de cualquier uso legítimo, y todos
con su cuenta escrita en el código):

| Límite | Valor | Por qué ese número |
|---|---|---|
| Cuerpo de `POST /mcp` | 2 MiB (413) | El cuerpo legítimo mayor es un `add_attachment` con `content_base64`: 1 MiB decodificado ≈ 1,33 MiB en base64 más el sobre JSON-RPC. El borde corta antes, en 2 MB (`deploy/mcp-lumbre-pro.caddy`) |
| Intentos FALLIDOS de `/mcp` | 30 por minuto e IP (429) | Solo cuentan los que acaban en 401. Un cliente real recibe UNO, el de descubrimiento; las ráfagas de decenas de llamadas autenticadas no gastan nada |
| `/authorize` | 30/min por IP, 10/min por `client_id`, 60/min global (429) | Cada `/authorize` válido crea un registro real en `app.lumbre.pro`. El uso real son unas pocas autorizaciones a la hora |
| Formulario de `/token` y `/revoke` | 16 KiB (413) | Un `grant_type=refresh_token` completo no llega a 1 KiB |
| Back-channel logout de Sumego | 60/min por IP, 8 a la vez, 16 KiB (429, 413) | Lo llama solo el servidor de Sumego, uno por app y sesión; un `logout_token` mide unos cientos de bytes |
| Lectura de un adjunto | 3,5 MiB (imagen, PDF); 256 KiB (texto) | `read_attachment` devuelve imágenes y PDF íntegros hasta 3,5 MiB (un base64 mayor no cabe en el contexto) y texto UTF-8 hasta 256 KiB (más ocuparía demasiado contexto); por encima, solo metadata, nunca un recorte; el de 25 MiB es solo el de la SUBIDA |

Al pasarse del tope de cuerpo la conexión se corta, pero no de golpe: se deja
de procesar y se drena unos segundos para que el 413 llegue entero (si se
destruye el socket con el cliente a medio subir, lo que recibe es un reset y no
sabe por qué falló).

El presupuesto de intentos fallidos es **por IP** y se mira **después** de
intentar resolver la credencial, solo en la rama en la que no hay ninguna
utilizable: una petición que autentica no lo toca ni para leerlo, así que un
cliente con el token recién refrescado nunca recibe un 429 por los 401 que esa
misma IP acumulase antes. Lo que acota, entonces, es el ritmo de 401
provocables, no el trabajo de resolver —que es barato desde que el store se
cachea en memoria—. La contrapartida conocida: varios dispositivos tras el mismo
NAT comparten presupuesto, y se recupera solo en menos de un minuto.

El presupuesto global de `/authorize` vive en su propio estado, aparte de las
ventanas por IP: esas se expulsan por tamaño cuando pasan de 2.048, y si el
contador global compartiera ese mapa bastaría con rotar IPs para reiniciar justo
el límite que debe resistirlo.

**Hosts de loopback solo desde loopback**: `Host`/`Origin` con `localhost`,
`127.0.0.1` o `::1` se aceptan únicamente si la conexión llega por la interfaz
de loopback (el healthcheck del contenedor, los tests, el desarrollo local).
Desde la red `edge` de producción, donde el único cliente legítimo es Caddy con
`Host: mcp.lumbre.pro`, ya no valen. `LUMBRE_MCP_ALLOW_LOOPBACK_HOST=1` los
reabre para un entorno de desarrollo que lo necesite; no se enciende sola.

**El callback de Lumbre y una decisión sin validar**: `decision=denied` NO
consume la autorización pendiente. Ese callback es un GET público cuyo único
secreto es el UUID `request`, y consumirla antes de contrastar nada con Lumbre
permitía que quien conociera ese UUID abortara la autorización de otra persona.
Una denegación legítima tampoco necesita borrar: la entrada caduca sola en diez
minutos. `decision=approved` sí conserva el consumo atómico ANTES de
`/exchange`, que es lo que garantiza una sola llamada de canje con dos
callbacks concurrentes.

**Login con Sumego (`LUMBRE_MCP_LOGIN_PROVIDER=sumego`).** El relé sigue siendo
su propio servidor OAuth para claude.ai y Codex: Sumego (`https://id.sumego.es`)
no tiene registro dinámico ni emite tokens para resource servers. Lo que cambia
es CÓMO se identifica la persona en `/authorize`: con `lumbre` (por defecto) todo
es exactamente lo de arriba; con `sumego`, el relé es un cliente OIDC propio
(`lumbre-mcp`, confidencial, `client_secret_basic`) y el flujo es este:

1. `/authorize` valida lo de siempre (CIMD, redirect, PKCE, presupuesto) y pide el
   discovery de Sumego antes de crear nada. Abre la solicitud en Lumbre por el
   canal servidor de siempre, con `identityProvider: "sumego"` y
   `sumegoNonceSha256` (SHA-256 del `nonce`, base64url), guarda la transacción
   cifrada (`state`, `nonce` y `code_verifier` de un solo uso) y manda a la persona
   a Sumego (code + PKCE S256, scopes `openid email`) con una cookie
   `__Host-lumbre-mcp-sumego` (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`) que
   ata el flujo a ese navegador.
2. `/oauth/sumego/callback` exige `iss` igual al issuer (RFC 9207), también en las
   respuestas de error, y si no, responde 400 sin tocar nada. Después el `state`
   consume la transacción; sin la cookie, la transacción se quema. Un `error` de
   Sumego vuelve al cliente con `access_denied` e `iss`. Con `code`, el relé lo
   canjea en el token endpoint y valida el ID token: firma ES256 contra el JWKS
   (cualquier otro `alg`, también `none` y HS*, se rechaza antes de mirar la
   clave), `iss`, `aud` igual al client_id (y `azp` si viene, obligatorio con varias
   audiencias), `nonce`, `exp` e `iat` con 60 s de margen, y `sid` obligatorio. La
   persona se identifica por `sub`, nunca por email. Del canje con Sumego se usan el
   ID token (para Lumbre) y el refresh token, que es obligatorio y se guarda cifrado
   (ver «comprobación horaria» abajo); el access token de Sumego se tira. Una
   recarga de esta vuelta, ya consumida, dice «Esta página ya se usó» sin quemar nada.
   La cookie solo se borra cuando la transacción se quema: una respuesta con otro
   `iss` no deja sin cookie a la conexión buena.
3. Consentimiento propio del relé: una página HTML mínima con el nombre del cliente
   (el de su CIMD, escapado), el host de su `redirect_uri` y la cuenta (el email del
   ID token, que solo se enseña). «Permitir» y «Cancelar» hacen POST a
   `/oauth/sumego/consent` con un token CSRF atado a la transacción y la cookie. CSP
   estricta (`default-src 'none'`, `frame-ancestors 'none'` y `form-action` solo a sí
   mismo y al origen del cliente, porque Chrome aplica `form-action` también a la
   redirección que sigue al envío) y `no-store`. Sale con `Referrer-Policy:
   same-origin`, no con el `no-referrer` del resto de páginas: con `no-referrer` el
   navegador manda el POST con `Origin: null`, que el filtro de `Host`/`Origin`
   rechaza con 403. Así el POST lleva `Origin: https://mcp.lumbre.pro`, y el 302 al
   cliente (otro origen) sigue con `no-referrer`. La transacción y el consentimiento
   son de un solo uso. La transacción caduca a los 10 minutos. El consentimiento caduca
   antes, a los 4 min 30 s del `iat` del ID token: Lumbre no acepta ID tokens de más de
   5 minutos (con 60 s de margen), y así un «Permitir» tardío caduca aquí sin gastar el
   canje. La página avisa de que hay que confirmar en unos minutos. Un CSRF o una cookie que no casan
   no canjean nada (403) y tampoco queman la transacción, para que nadie pueda
   abortar la de otra persona. «Cancelar» vuelve al cliente con `access_denied` e
   `iss`.
4. «Permitir» canjea en Lumbre (`POST /api/integrations/lumbre-mcp/sumego/exchange`,
   el mismo prefijo que el resto del canal, con
   el secreto del canal y el cuerpo `{requestId, transactionId, idToken, clientId,
   resource, scope}`). Lumbre vuelve a validar el ID token y devuelve la misma
   credencial dedicada que `/exchange`. Desde ahí todo sigue como con Lumbre: código
   de autorización, `/token`, refresh y revocación. Si Lumbre rechaza, la persona ve
   una página con una frase cerrada según el `code` (cuenta pendiente, suspendida,
   rechazada, usuario sin cuenta, autorización caducada o ya usada, servicio de
   cuentas caído, o demasiados intentos con `rate_limited`, que es transitorio: Lumbre
   admite 10 por minuto y solicitud); `invalid_request`, `payload_too_large` y el 401 del secreto son
   fallos nuestros: frase genérica para la persona y una línea en el log del
   servidor. Todas las frases viven en `src/sumego-messages.ts`. Un rechazo termina
   el flujo; no se reintenta solo. El grant hereda el `sub`, el `sid` y el refresh de
   Sumego.

El grant guarda el `sub` y el `sid` de Sumego. **Back-channel logout**: Sumego hace
`POST /oauth/sumego/backchannel-logout` (formulario con `logout_token`) de servidor a
servidor, sin cookies ni CSRF, pero con el mismo límite de cuerpo y de tiempo que
`/token` y 60 por minuto e IP. El relé valida firma, `iss`, `aud`, `iat` (como mucho
5 minutos de antigüedad), `events` con
`http://schemas.openid.net/event/backchannel-logout`, que no lleve `nonce`, y `sub`
o `sid`. El `jti` es de un solo uso: se guarda en el almacén (sobrevive a un
reinicio) hasta que el token caducaría, con tope de 1.000. Con `sid` se revoca lo de
esa sesión; con solo `sub`, todos los grants, códigos sin canjear y consentimientos
abiertos de esa persona. La credencial de Lumbre de lo revocado se revoca allí con
el `revoke` de siempre, y si falla, se reintenta por la outbox. Responde 200, o 400
si el token no vale o ya se usó (503 si no pudo leer el JWKS), siempre con
`Cache-Control: no-store`. Buscar por `sub` o `sid` recorre los grants dentro de la
escritura del almacén. No compensa un índice, porque cada logout escribe el `jti` y
escribir ya cuesta lo mismo.

Un logout que llega con la conexión a medias también la alcanza. Puede llegar
mientras se canjea el code con Sumego o mientras se canjea con Lumbre, y en ese
momento todavía no hay grant ni código que revocar. Por eso el mismo mutador del
logout recuerda durante 10 minutos (con tope de 1.000, solo hashes) el `sid` o el
`sub` cerrado y el `iat` del logout. Al pasar al consentimiento y al guardar el
código, lo que acaba de nacer se mira contra esa lista. Si su sesión se cerró en el
mismo segundo que se emitió su ID token o después, no sigue: la persona ve «Se cerró
la sesión de tu cuenta» y, si Lumbre ya había emitido la credencial, se revoca por la
outbox.

**Comprobación horaria de la sesión de Sumego.** Es la red de seguridad del logout.
Si el aviso se pierde, el grant ya no vive 30 días: en un `/token` con
`grant_type=refresh_token`, si la última comprobación de un grant de Sumego tiene más
de una hora, el relé renueva antes su refresh en Sumego (SPEC de Sumego §4 y §7.7):
- **200:** guarda el refresh nuevo (Sumego rota siempre) y la hora.
- **`400` con `error=invalid_grant`:** cuenta suspendida, grant revocado o refresh ya
  usado. El relé revoca la familia y la credencial de Lumbre por la outbox, y
  responde `invalid_grant`.
- **Cualquier otro 4xx** (`invalid_client`, `unauthorized_client`,
  `invalid_request`, un 401, un 400 sin cuerpo legible): fallo de nuestra
  configuración. No corta nada, se trata como transitorio y deja en el log «Sumego
  rechaza al cliente lumbre-mcp: revisar LUMBRE_MCP_OIDC_CLIENT_SECRET». Esto se
  desvía de la SPEC de Sumego (§4.0.3, «cualquier 4xx salvo 429»), decidido el
  21 oct 2026: así un secreto mal rotado no revoca todos los grants de golpe. En
  el login no cambia nada: cualquier 4xx del canje del code lo hace fallar.
- **429, 5xx, timeout o Sumego caído:** no corta nada y reintenta en el siguiente
  `/token` (SPEC §8).

Hay una sola renovación en vuelo por grant: dos `/token` a la vez comparten la misma
y nunca presentan dos veces el mismo refresh de Sumego. Además, el refresh rotado
solo se guarda si el guardado sigue siendo el de partida. Si no lo es, se toma como
carrera y no se revoca nada.

Cuando un grant, un código o una solicitud en consentimiento de Sumego sale del
almacén (logout, `/revoke`, `invalid_grant`, replay, caducidad, redirect que ya no
se admite, registro DCR caducado o expulsado, barrido) o una conexión acaba sin
código («Cancelar», error), su refresh se revoca en Sumego si el discovery publica
`revocation_endpoint`. Es best-effort: un fallo no bloquea nada, y el apagado
ordenado espera a las que haya en vuelo.

Discovery y JWKS se leen como mucho una vez por minuto fuera de la caché, salga bien
o mal. Con Sumego fallando, un aluvión de logouts con `kid` inventados o de
`/authorize` no se convierte en un aluvión contra Sumego. Dentro de ese minuto se usa
la copia caducada si la hay; si no, la respuesta es «no disponible».

**Límite conocido (B4 de la revisión de seguridad de c4534bc):** el back-channel
logout tiene su límite por IP (60 por minuto), pero no un 429 específico para un
aluvión de logouts desde la IP de Sumego. Depende de qué IP de origen ve el relé
cuando Sumego lo llama desde el mismo VPS (SPEC de Sumego §4.0.6), y eso se medirá
en producción antes de ajustarlo.

Cambiar de proveedor no corta los grants vivos: los nacidos con uno siguen
refrescando y resolviendo con el otro, y el logout de Sumego se atiende también con
`lumbre`. Con Sumego caído solo fallan las conexiones nuevas. El contrato de Lumbre
para el canje con Sumego lo cerró la sesión de Lumbre el 21 oct 2026 (main de Lumbre
e0fdd69c7 + 6cfe83b25): hasta que eso esté en producción, `sumego` no conecta a
nadie. La configuración está en `deploy/README-deploy.md`.

**La outbox de revocación** tiene tope (256) y caducidad (30 días, la misma
vigencia absoluta que una familia de refresh). Descartar un elemento significa
que esa credencial upstream no se revoca desde aquí: es aceptable porque el
grant local ya no existe y Lumbre puede revocarla desde la sesión web, y es
preferible a que un fallo transitorio de Lumbre convierta el fichero de estado
en algo que ya no arranca. No se hace en silencio (queda una línea en el log,
sin credenciales), y deliberadamente no marca `/readyz` como no listo: esa
sonda es el healthcheck del contenedor y un 503 ahí lo reiniciaría.

**Qué guarda el relé de cada conexión y cuándo lo borra.** De una conexión
OAuth el relé guarda dos cosas en su volumen de estado: la credencial dedicada
de Lumbre, cifrada, dentro de `oauth-store.json`, y un fichero de huella de
notas `notes-seen-<id>.json` (identificadores de tarea con la fecha de la
última edición de su nota y su longitud; ni el texto de las notas ni la
credencial). Las dos se borran así:

- **Al salir la autorización del almacén.** Revocación desde el cliente
  (`/revoke`), reutilización de un refresh ya usado, credencial que Lumbre
  declara inactiva al refrescar, o caducidad de la familia a los 30 días: en
  la misma operación se retira la autorización y se borra su fichero de
  huella. Cuando la revocación nace en el relé, la credencial cifrada pasa a la
  outbox de arriba hasta que Lumbre confirma que la revocó (o caduca a los 30
  días): ahí ya no autoriza nada, solo espera ese acuse.
- **Barrido periódico.** Lumbre no avisa al relé cuando alguien revoca la
  conexión desde la app o borra su cuenta, así que el relé pregunta: al
  arrancar y cada 60 minutos introspecciona, de una en una, cada credencial
  que guarda. Si Lumbre responde exactamente `{ "active": false }` (credencial
  revocada, cuenta borrada o usuario no activo), se borran la autorización,
  sus tombstones y su fichero de huella, sin pasar por la outbox porque ya no
  queda nada que revocar. El resultado: como mucho unos 60 minutos después de
  revocar en la app o de borrar la cuenta, **mientras el relé esté en marcha y
  Lumbre responda**. El mismo barrido aplica la caducidad de las familias y
  reintenta la outbox, que antes dependían de que llegase otra petición.

Lo que el barrido **no** toma por una orden de borrar: un fallo de red, un
timeout, un 5xx, un 429, un 401 del canal (secreto mal configurado), una
respuesta fuera de contrato, o una respuesta activa que corresponde a otra
credencial. En ninguno de esos casos se borra nada; todos menos el último
cortan el barrido, que se reintenta en el ciclo siguiente. Con Lumbre caída no
se purga nada hasta que vuelve. Un barrido que purga o descarta algo deja una
línea en el log con los recuentos, sin tokens ni identificadores.

Límites que se quedan, y conviene conocer:

- **La conexión antigua por token de la API** (Bearer directo o token en la
  ruta) no deja ninguna credencial en el relé, así que el relé no puede saber
  que ese token se rotó o que la cuenta se borró. Su fichero de huella se
  borra a los 30 días sin escrituras. Eso sí lo garantiza ahora el barrido:
  antes solo ocurría si otra cuenta guardaba algo.
- **Un 401 de Lumbre durante una tool no borra nada.** No es una señal lo
  bastante fiable para destruir una autorización; lo cubre el barrido.
- **El fichero de huella se borra después de confirmar la escritura del
  almacén.** Si ese borrado falla, o una tool que estaba en vuelo con esa
  credencial vuelve a escribirlo justo después, queda un fichero huérfano (sin
  credencial y sin texto de notas) que cae por la misma caducidad de 30 días.
- **El barrido vive en el transporte HTTP.** El conector stdio local no tiene
  almacén OAuth ni lo necesita: su `notes-seen.json` es de la máquina de quien
  lo usa y el relé nunca lo toca.

**Lo que el relé guarda solo en memoria.** Para no repetir la comprobación de
existencia antes de cada mutación, el proceso recuerda unos 5 segundos, por
credencial, de cada tarea que acaba de ver: su id, el id de su tarea madre y si
está archivada. No guarda título, notas ni ningún otro contenido. Las entradas
caducadas se podan en cada escritura de la caché, y la caché entera de una
credencial sin actividad durante 30 minutos se retira en el barrido horario. No
llega a disco y se pierde al reiniciar el proceso.

**El coste de la forma heredada del path**: el token queda guardado en la
configuración del conector del lado de Anthropic (claude.ai) y visible en
cualquier registro intermedio que guarde URLs (proxies, logs de acceso de
terceros por los que pase la conexión). Rotar el token de la API
obliga a **volver a pegar la URL entera** en la config del conector. Se
conserva para migrar conectores existentes; las configuraciones nuevas de
claude.ai deben usar OAuth con la URL limpia.

Los stores provisionales v1/v2 contenían tokens personales sin identidad de
credencial del broker. El servicio los rechaza en readiness, no los modifica y
no hace `introspect`/`revoke` con ellos. Para migrar: detener el servicio,
archivar juntos `oauth-store.json` y `oauth.key`, retirarlos del volumen y
volver a autorizar desde la sesión web de Lumbre.

### Adjuntos GRANDES con el conector remoto: un SEGUNDO conector stdio local

El conector remoto (`mcp.lumbre.pro`) corre en el VPS de Lumbre, no en tu
máquina — así que `add_attachment({ file_path })` no puede leer tu disco
desde ahí (ver la tool en "Qué hace" más arriba). Para un fichero grande
(una captura, un PDF) con el conector remoto ya enchufado, la vía es tener
**los dos a la vez**: el remoto para todo lo demás, y un segundo conector
stdio **acotado a adjuntos** para `file_path`.

`LUMBRE_MCP_TOOLSET=attachments` (env) hace que este segundo conector
registre SOLO `add_attachment`/`read_attachment`/`delete_attachment` en vez
de las 18 tools de siempre — así no duplicas la superficie de `tools/list` en
el contexto de cada sesión (pesa ~24 KB de JSON; dos copias son el doble, y el
modelo encima tendría que acertar cuál `add_task`/`list_tasks` de los dos usar).
Cualquier otro valor (o no ponerla) registra las 18, igual que siempre.

```bash
claude mcp add lumbre-adjuntos --env LUMBRE_TOKEN=tu-token --env LUMBRE_MCP_TOOLSET=attachments -- node /ruta/absoluta/a/lumbre-mcp/dist/index.js
```

Sustituye `tu-token` por tu token de la API (el mismo de siempre) y la
ruta por la de tu clon compilado (ver "Compilar" más arriba). Con este
conector enchufado, `add_attachment` en `lumbre-adjuntos` acepta `file_path`
con normalidad — el error explicativo de arriba solo sale al llamarla desde
el conector `mcp.lumbre.pro` sin este segundo conector a mano.

## Licencia

[MIT](LICENSE) © 2026 David Velasco.
