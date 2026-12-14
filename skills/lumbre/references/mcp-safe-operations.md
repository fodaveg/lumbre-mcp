# Operaciones seguras con el MCP

Lee esta referencia antes de escribir. Usa las tools que el cliente exponga; no
inventes operaciones ni supongas capacidades de otra versión del servidor.
Antes de concluir que una capacidad no existe, comprueba el esquema de las tools de
lote: una operación puede estar expuesta como `op` de una tool de batch y no como tool
independiente. Para adjuntos o para configurar la conexión, lee además
[attachments-and-connection.md](attachments-and-connection.md).

## Identidad y lectura íntegra

- Resuelve por id. Si partes de texto, lista y desambigua antes de mutar.
- Enumera proyectos y áreas antes de concluir que uno no existe.
- Recupera la tarea íntegra por id antes de reeditar su `content` o sus `notes` (se
  reemplazan enteros), antes de delegar trabajo sobre ella o cuando la decisión dependa
  de un campo que no has leído; la resolución contextual o un preview no sustituyen esa
  lectura. `reschedule`, `complete`, `cancel`, prioridad, sección y similares, con el id
  ya resuelto, no la necesitan.
- Recupera contenido, notas y adjuntos íntegros que puedan afectar la decisión.
- Una lectura íntegra vale para todo el encargo: reutilízala en vez de pedirla otra vez
  por rutina. Relee solo si pudo cambiar por otra vía (lo editó el usuario u otra
  sesión, un `refresh_sync` trajo cambios), si una op tuya no salió «aplicada» o si lo
  que tienes es un preview o un marcador de nota.
- Resuelve referencias por id vivo; una etiqueta incrustada puede estar caducada.

## Preservación y orden

- Una actualización parcial cambia solo los campos enviados. No reconstruyas el
  contenido desde un display con prioridad, fechas, marcadores o previews.
- Prefiere batch para operaciones relacionadas. El servidor conserva el orden de
  envío, pero cada operación reporta su propio resultado y el lote puede quedar
  aplicado a medias: no asumas atomicidad ni éxito global. Cambiar de proyecto o área limpia la
  sección; mueve primero y reasigna después si debe conservarla.
- **Subtareas** (definición única). Un solo nivel: viven dentro de su principal, sin
  lista ni sección propias, y su archivado lo hereda. Son tareas completas (id, notas,
  adjuntos, tags, prioridad, fecha, deadline, recordatorios, repetición y «esperando»);
  solo les falta lista, sección y subtareas propias. Una subtarea nace solo con texto; el
  resto se pone después (`update`, `reschedule`, `set_waiting`, `add_attachment`).
  `set_parent` anida o saca una tarea existente, y la app lo rechaza si la tarea tiene
  subtareas, deadline, recordatorios, "esperando" o es de una serie. Para anidarla, quita
  antes deadline y recordatorios con `update` y el "esperando" con `clear_waiting`; la
  repetición no se quita para anidar (apagar la serie solo si el usuario lo pide).
- Leerlas: `list_tasks` no las lista, ni siquiera con fecha. `get_task` de la principal
  trae de cada una su id, su `content`, si está hecha y sus tags (basta para conocer y
  cambiar el `content` de todas), pero no su fecha, prioridad, notas ni adjuntos. Abre
  `get_task` de una subtarea solo cuando necesites uno de esos campos o cuando su línea
  muestre una referencia renderizada (`→tarea…`, `→proyecto/área…`) en vez del texto
  crudo.
- Completarlas: completar o cancelar la principal cierra sus subtareas pendientes, y
  descompletarla no las reabre; completar la última subtarea no completa la principal.
  Antes de completar una principal con subtareas abiertas, dilo o pregunta.
- Completar significa «hecha» y cancelar «no se hará»; no confundas los resultados.
  Una cancelada se lee `[-]`/«cancelada», nunca como hecha.
- Un cambio de `recurrence` en `update` es parcial: conserva lo no enviado. Para quitar
  un campo, `null` (`byWeekday`, `until`, `count`) o `streak: false`. Una serie se
  apaga o se cambia en su SEMILLA (`semilla` en el listado; una ocurrencia muestra
  `serie:<id de la semilla>`).
- Antes de borrar, conoce los efectos y confirma el objetivo. Si se elimina una
  sección, verifica que sus tareas se conserven cuando ese sea el contrato.
- `close_project` (en `organize`) arrastra todo el subárbol abierto. Antes de cerrar un
  proyecto, lee "Ciclo de vida" en [backlog.md](backlog.md): qué cierra, qué no reabre
  `reopen_project` y cómo confirmarlo.

## Consistencia

`mutate_tasks`, `organize` y `mutate_brl` informan cuántas operaciones fueron
aceptadas («N/N operación(es) aceptadas») y, por cada una, qué hizo la app
con ella: aplicada, sin efecto, sin objetivo, fallida al aplicar, en cuarentena o sin
confirmar. Aceptada no es aplicada: solo «aplicada» cuenta como hecho; cualquier otra es
un resultado que se informa, no un éxito. Lee también los `avisos de la app`: dicen
cuándo una tarea acabó en otro sitio del pedido.
Espera la respuesta y lee el resultado de cada operación. Ese informe dice qué pasó
con cada op, pero no devuelve los campos finales de la tarea. Una op `aplicada`, sin
«aplicadas con aviso» ni `avisos de la app` que la afecten, acredita los campos que
enviaste con su valor final completo (un `update` de `notes` entero, una `priority`,
un `reschedule`, un `complete`) y preserva los que no enviaste: no releas para
confirmarlos.

**`content` y marcas de estado (`@acked`/`@wip`/`@done`) son la excepción.** «Aplicada»
solo dice que el servidor lo aplicó en ese momento, no que siga así: otra sesión,
dispositivo o integración puede reescribir el `content` después y nadie avisa. Tras un
`update` que cambia `content`, haz `get_task` de la principal (o de la propia tarea si es
de primer nivel; la principal trae el `content` de cada subtarea) y compara el `content`
de cada tarea escrita con el enviado. Solo esa relectura acredita la marca o el
`content`. Si difiere (marca ausente o texto cambiado), hay otro escritor: no reescribas a
ciegas ni en bucle; informa el `content` literal encontrado y repón una sola vez, y solo
si tu encargo lo cubre. Quien informe al usuario de una marca o `content` ya puesto, si
viene del informe de un subagente o de una escritura anterior del encargo, relee la
principal en ese momento. Un informe de escritura sin esa relectura no acredita nada.

Al escribir una marca o un `content`, manda además `expectedContent` con el `content` leído (y
`expectedNotes` con las `notes` leídas si las editas): si el texto cambió, la op sale `en
conflicto`, no se aplica nada, y no reescribas: informa el `content` actual que trae, que es
el texto de otro escritor.

Relee por id o filtro acotado, comparando los campos objetivo y los que debían
preservarse, cuando el informe no basta (y siempre para `content`, ver arriba):

- la op no salió `aplicada` (sin confirmar, pendiente de aplicar, sin efecto, sin
  objetivo, fallida o en cuarentena), o llega con aviso;
- el valor final lo decide la app y no lo enviaste tú (un `update` parcial de
  `recurrence`, un cambio de lista que limpia la sección, `set_parent`, un `add_task`
  sin destino);
- el siguiente paso depende de un campo que no enviaste y no tienes leído.

Para varias subtareas de una misma principal basta releer la principal. Una relectura
que solo confirma no bloquea el trabajo que no depende de ella: hazla junto a ese
trabajo o al cerrar el lote. Si aún aparece el estado anterior, ejecuta `refresh_sync`
y relee una segunda vez; solo después declara la limitación. Ese refresh fuerza el
flush de cambios ya recibidos y no autoriza nuevas escrituras.

Un dispositivo offline no puede forzarse a enviar cambios que aún no alcanzaron el
servidor. Declara esa limitación en vez de afirmar que el estado quedó aplicado.

## Espacios y asignación

Usa `listId` para destinos compartidos y comprueba el espacio: lo creado allí lo ven
TODOS sus miembros. `create_list` y `add_task` aceptan `spaceId`; si el servidor lo
rechaza (`espacio no accesible`), no reintentes en personal. Un proyecto se crea en un
espacio con `organize` `create_list` y `spaceId` (y `parentId` para anidarlo); un
`add_task` con `spaceId` exige `list` o `listId`. BRL y hábitos son personales.

`set_assignee` usa `assigneeId` como `accountId` de `spaces[].members` (64 hex
minúsculas, de `list_lists`/`get_list`) o `"everyone"` (Todos: una sola tarea, cada
miembro activo la ve como suya); `""` desasigna. No envíes `null`, email ni UUID.
Vale también sobre subtareas, con asignado propio: no uses el de su principal como
sustituto. En un alta, `assigneeId` va con `listId` compartida y miembro activo; si
no, la app rechaza el alta y la tarea NO se crea: dilo así.
La autorización y las ambigüedades de nombres se resuelven en el servidor, sin
fall back a otra credencial ni filtros de membresía en cliente. Las operaciones de
mover o anidar no trasladan entre stores. La subida de adjuntos y los permisos de
subida envían el store compartido de la tarea resuelta; sin store, son personales.
`refresh_sync` solo fuerza el personal; no lo uses para prometer frescura compartida.

## Correo personal (OAuth remoto)

Para organizar o preparar un borrador, una tarea o un evento desde un mensaje,
usa exclusivamente `mail_propose` a petición de la persona. Genera un UUID por
operación. Entrega el enlace privado sin abrirlo y explica que debe revisar la
propuesta en Lumbre antes de 15 minutos. No des por aplicado un cambio pendiente.
No envíes correo ni suplas la confirmación con otras herramientas. Si la
invitación ya existe o no se puede comprobar, remite al lector de Lumbre.
Ante un resultado incierto, comprueba antes de repetir con idénticos datos y
`operationId`. Respeta la espera de los errores 429.
