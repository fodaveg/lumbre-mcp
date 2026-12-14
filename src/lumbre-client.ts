import { randomUUID } from 'node:crypto';
// El tope de bajada es el MISMO que el de subida y vive en un solo sitio
// (`attachments.ts`), que no importa nada de aquí: no hay ciclo.

/**
 * Cliente HTTP mínimo contra la API de Lumbre. Fase 1: `POST /api/ingest`
 * (crea) y `GET /api/tasks` (lee). Fase 2: `POST /api/mutations` (encola
 * completar/editar/reprogramar/borrar/mover-de-sección/cancelar/añadir-
 * subtareas sobre una tarea EXISTENTE, o crear/anidar-desanidar/renombrar/
 * borrar una LISTA de "Algún día" — ver
 * `src/routes/api/mutations/+server.ts` en el repo principal y `PHASE2.md`).
 * Feature batch (`plan-batch.md`): `POST /api/batch` (N ops de golpe) y
 * `GET /api/tasks?ids=` (existencia en lote) — ver el final de este fichero.
 * `POST /api/attachments?taskId=` (`uploadAttachment`) sube un fichero y lo
 * enlaza a una tarea — a diferencia de todo lo anterior, es SÍNCRONO: escribe
 * la metadata al CRDT antes de responder, sin esperar a que el cliente
 * sincronice (ver su JSDoc, más abajo). `DELETE /api/attachments/:id`
 * (`deleteAttachment`) retira un adjunto propio por el mismo canal autenticado.
 * Todos se autentican con el MISMO token personal de email-to-task
 * (Ajustes → email entrante en la app), enviado como `Authorization: Bearer`.
 */

export interface LumbreConfig {
	baseUrl: string;
	token: string;
	/** Cómo llegó `token` a este proceso — decide el mensaje de un 401 (ver
	 *  `unauthorizedApiError`). `'token'` (default si se omite): credencial
	 *  ESTÁTICA — el `LUMBRE_TOKEN` de env del conector stdio (`index.ts`,
	 *  `loadConfig`), o el mismo tipo de token pasado por HTTP en modo
	 *  compatibilidad (Bearer directo/path, ver `http.ts`). `'oauth'`: el
	 *  transporte HTTP remoto resolvió un access token OAuth 2.1 a la
	 *  credencial dedicada (`oauth.ts`, `resolveAccessToken`) — nombrar
	 *  `LUMBRE_TOKEN` ahí sería falso (este proceso nunca lo lee) y no le dice
	 *  a quien lo usa cómo arreglarlo de verdad. Tarea 0a717ae9. */
	authMode?: 'token' | 'oauth';
	/** Se llama cuando la API de Lumbre responde 401 a `token` (ver
	 *  `unauthorizedApiError`). Lo usa el relé HTTP para contar ese rechazo
	 *  en su limitador y no reenviar la misma credencial durante unos
	 *  segundos (`http.ts`, `recordUpstreamRejection` en `oauth.ts`). */
	onUnauthorized?: () => void;
	/** Se llama cuando la API de Lumbre responde 2xx a `token`: Lumbre la
	 *  aceptó. El relé HTTP la recuerda un rato para no cortarla aunque la
	 *  IP haya agotado su cupo de fallos (`recordUpstreamAcceptance` en
	 *  `oauth.ts`). */
	onAuthorized?: () => void;
}

/** Frecuencia de una regla de repetición (`Freq` de `$lib/recurrence` en el
 *  repo principal). */
export type RecurrenceFreq = 'daily' | 'weekly' | 'monthly' | 'yearly';

/**
 * Regla de repetición COMPLETA, la misma forma que `Recurrence` de
 * `$lib/recurrence` en el repo principal: es lo que aceptan `/api/ingest` y el
 * `update` de `/api/batch` (los dos pasan por `normalizeRecurrence`) y lo que
 * devuelve `GET /api/tasks` en `recurrence`, ya parseada.
 *
 * Hasta el 23 sep 2026 aquí solo había `freq` e `interval` (MC3 del audit de
 * paridad del MCP): Zod descartaba en silencio el resto, así que «semanal
 * lunes y jueves» se creaba en el día del ancla y retocar la regla de un
 * hábito le quitaba `streak`, que es lo que lo hace hábito.
 *
 * `mode: 'afterCompletion'` viaja con `freq` como UNIDAD (la app la
 * reescribe a su forma serializada en `normalizeRecurrence`); en ese modo la
 * app ignora `byWeekday`, igual que en cualquier `freq` que no sea `weekly`.
 */
export interface IngestRecurrence {
	mode?: 'calendar' | 'afterCompletion';
	freq: RecurrenceFreq;
	interval?: number;
	/** Solo semanal: días en los que repite, 0 = lunes … 6 = domingo. */
	byWeekday?: number[];
	/** Último día de la serie, inclusive (`YYYY-MM-DD`). */
	until?: string;
	/** Número máximo de ocurrencias (>= 1). */
	count?: number;
	/** Hábito: la serie cuenta racha. */
	streak?: boolean;
}

/**
 * Cambio PARCIAL de la regla que pide `mutate_tasks` en un `update`: solo los
 * campos enviados cambian, el resto se conserva de la regla actual (ver
 * `mergeRecurrencePatch`). `null` en `byWeekday`/`until`/`count` quita ese
 * campo, `streak: false` quita la marca de hábito y `mode: 'calendar'`
 * vuelve al modo por defecto.
 */
export interface RecurrencePatch {
	mode?: 'calendar' | 'afterCompletion';
	freq?: RecurrenceFreq;
	interval?: number;
	byWeekday?: number[] | null;
	until?: string | null;
	count?: number | null;
	streak?: boolean;
}

/** Espacio autorizado por el servidor para esta credencial. Nunca se filtra aquí
 * por role/agentAccess: la puerta del servidor es la única autoridad. */
export interface LumbreSpace {
	spaceId: string;
	name: string;
	members?: { accountId: string; name: string | null }[];
	storeId?: string;
	role?: string;
	agentAccess?: boolean;
}

/** Procedencia añadida por C5; ausente con servidores personales anteriores. */
export interface StoreMetadata {
	storeId?: string | null;
	spaceId?: string | null;
	spaceName?: string | null;
	/** Catálogo autorizado de /api/tasks?includeLists=1, solo para presentación. */
	space?: LumbreSpace;
}

export interface AssignmentMetadata {
	assigneeId?: string | null;
	assignedToMe?: boolean;
	inViewerToday?: boolean;
	crossStoreDuplicate?: boolean;
}

export interface AddTaskInput {
	text: string;
	/** accountId de spaces[].members; el servidor valida listId y membresía. */
	assigneeId?: string;
	/** Tags propios explícitos; `[]` declara deliberadamente que la tarea no
	 *  tiene ninguno. */
	tags?: string[];
	list?: string;
	/** Espacio compartido destino (uuid); el servidor decide si es accesible y
	 *  exige `list` o `listId`. Ausente = biblioteca personal. */
	spaceId?: string;
	/** Id ESTABLE de la lista de "Algún día" destino (lote 2 — identidad de
	 *  listas), alternativa a `list` (por nombre) inmune a renames. Preferente
	 *  sobre `list` si se indican ambos — ver `/api/ingest` en el repo principal. */
	listId?: string;
	/** Nombre de la sección/heading dentro de `list` (se crea si no existe);
	 *  se ignora si no se indica `list`. */
	section?: string;
	notes?: string;
	priority?: 'p1' | 'p2' | 'p3' | 'p4';
	date?: string;
	/** `true` = la deja en "Algún día" (sin fecha; en su lista si la hay, si no
	 *  en la Bandeja). Una fecha, hora o regla prevalecen en el servidor
	 *  (`ingest-enqueue.ts`), así que `somedayConflictError` rechaza la
	 *  combinación. `false` equivale a omitirlo: no se manda (en el servidor
	 *  `false` es "Anytime explícito" y cambiaría el destino del solo texto de
	 *  "hoy" a la Bandeja). */
	someday?: boolean;
	deadline?: string;
	/** Hora "HH:MM" (24h); sin `date`, el servidor agenda la tarea hoy. Mismo formato que el chip de hora
	 *  de la app (ver `/api/ingest` en el repo principal). Sin sentido sin
	 *  `date`, pero el servidor no lo impone. */
	time?: string;
	recurrence?: IngestRecurrence;
	subtasks?: string[];
	/** `true` = el texto es el título TAL CUAL (sin parseo *smart*: ni fecha,
	 *  hora, prioridad, `!`/`!!`, «cada …», `$Lista` ni `#tags`); la
	 *  COLOCACIÓN es EXACTAMENTE la misma que sin `literal` (tarea `cd39f028`
	 *  del repo principal, docs/21 §3 obligación 7 — ver `literalOverrides` en
	 *  `$lib/server/ingest-enqueue.ts`): texto solo sin lista → hoy; con
	 *  metadata estructurada (tags/prioridad/fecha límite/subtareas) y sin
	 *  fecha ni lista → Bandeja; con lista (nombre o `listId` vivo) → esa
	 *  lista; con `date` → ese día. Una REGLA sin `date` aterriza HOY, no en
	 *  la Bandeja (con lista, hoy dentro de ella): `materializeStructuredTask`
	 *  hace `item.date ?? (item.recurrence ? today : null)`
	 *  (`$lib/sync/inbound-materialize.ts`, `4eda45d`). NO es un campo que el
	 *  modelo controle:
	 *  `addTask`/`translateOp` (op `add_task` de `mutate_tasks`) lo fuerzan a
	 *  `true` SIEMPRE (tarea cd39f028, 2026-09-24) — el MCP ya manda fecha,
	 *  hora, prioridad, lista y tags como campos estructurados, así que
	 *  interpretar el texto solo puede desviar lo que el modelo quiso decir
	 *  literalmente. */
	literal?: true;
}

/** Alcances que acepta `GET /api/tasks`. `upcoming` (2026-07-26) es la ventana
 *  RODANTE de N días CONTANDO hoy — existe porque `week` es la semana de
 *  CALENDARIO y en domingo (o en viernes) apenas tiene nada por delante: son
 *  dos preguntas distintas ("qué queda de esta semana" vs "qué viene"). Ver el
 *  JSDoc de ese endpoint en el repo principal. */
export type TaskScope = 'today' | 'week' | 'upcoming' | 'inbox' | 'someday' | 'overdue' | 'all';

export interface ListTasksInput {
	/** Identidad exacta de la lista; preferente sobre el nombre. */
	listId?: string;
	/** Filtro evaluado por el servidor sobre los stores autorizados. Con `spaceId`
	 *  se resuelve dentro de ESE espacio: el servidor usa el accountId de la persona
	 *  en ese store, el cliente no supone uno global. */
	assignee?: 'me';
	/** Espacio (uuid) cuyo contenido se lee. Ausente = Personal (con organizaciones
	 *  un agente sin destino solo ve Personal, `docs/81` §4.7). */
	spaceId?: string;
	scope?: TaskScope;
	/** Nº de días de la ventana de `scope: 'upcoming'`, CONTANDO hoy (default 7
	 *  server-side, tope 14). Con cualquier otro scope el servidor responde 400
	 *  a propósito (un parámetro que no hace nada es un bug esperando): se
	 *  reenvía tal cual, sin filtrarlo aquí, para no tener DOS versiones de esa
	 *  regla — la del endpoint es la única. */
	days?: number;
	/** Nombre (case-insensitive) de una lista de "Algún día"; filtra las tareas
	 *  que pertenecen a ella. Sin `scope` explícito, el servidor amplía el
	 *  alcance temporal a "all" (ver `GET /api/tasks` en el repo principal). */
	list?: string;
	/** Nombre (case-insensitive) de una sección (Fase B, listas=proyectos)
	 *  dentro de `list`; combinada con `list`, solo casa una sección de ESA
	 *  lista. Sin `list`, casa la primera sección con ese nombre en cualquiera. */
	section?: string;
	includeDone?: boolean;
	/** Incluye tareas archivadas. El servidor exige el literal
	 *  `includeArchived=true`; omitido conserva el comportamiento histórico. */
	includeArchived?: boolean;
	/** Tope de tareas a traer (la API lo capa a 500); NO expuesto como parámetro
	 *  de la tool `list_tasks`. */
	limit?: number;
	/** Parámetro HTTP `notes=` de `GET /api/tasks` (feature "notas en dos
	 *  fases", 2026-08-25): `'full'` (comportamiento de siempre, notas
	 *  enteras), `'length'` (solo `LumbreTask.notesLength`, sin texto) o
	 *  `'none'` (ni texto ni longitud). Deliberadamente DISTINTO del `notes`
	 *  (`NotesMode`) que recibe la tool `list_tasks` de cara al modelo
	 *  (`auto`/`none`/`preview`/`full`, ver `notes.ts`) — `index.ts` pasa el
	 *  objeto de entrada de la tool tal cual a `listTasks` para el resto de
	 *  campos, y un `input.notes` del modelo NUNCA debe colarse aquí sin
	 *  traducir. Sin indicar, el servidor sirve notas completas (igual que
	 *  antes de esta feature); un servidor VIEJO que no conoce el parámetro lo
	 *  ignora y devuelve las notas enteras igual — ver `listTasks`, que es
	 *  quien detecta esa situación. */
	notesQuery?: 'full' | 'length' | 'none';
}

/** Metadata de un adjunto (sin bytes ni `storageKey`); los bytes se piden aparte con `getAttachment`. */
export interface LumbreAttachment {
	id: string;
	filename: string;
	mime: string;
	size: number;
}

/** Una subtarea (checklist, #17) tal como la devuelve `GET /api/tasks?id=`
 *  dentro de `subtasks` de su tarea padre. El orden del array YA es el orden
 *  de la checklist; sus tags efectivos coinciden con los propios. */
export interface LumbreSubtask extends AssignmentMetadata {
	id: string;
	content: string;
	done: boolean;
	tags?: string[];
	effectiveTags?: string[];
}

export interface LumbreTask extends StoreMetadata, AssignmentMetadata {
	id: string;
	content: string;
	/** Tags propios de la tarea. Opcional para tolerar servidores anteriores. */
	tags?: string[];
	/** Tags propios más los heredados de sección/proyecto/área. */
	effectiveTags?: string[];
	/** Notas/descripción larga de la tarea, o null si no tiene. */
	notes: string | null;
	/** ISO 8601 de la última edición de la NOTA (derivada del HLC de su celda
	 *  CRDT), o `null` si la nota nunca se tocó — verificado en prod 2026-07-25:
	 *  125/125 notas con marca poblada, 0 tareas sin nota con marca. Es lo que
	 *  cierra el hueco de la capa 2 de `notes: 'auto'` (`src/notes.ts`): antes
	 *  se aproximaba con un hash local sin fecha, ahora la marca decide exacta,
	 *  sin ventana, en cuanto hay huella previa que comparar. Puede venir
	 *  ausente/`null` en tareas viejas o si la API cambia — trátalo siempre
	 *  como "desconocido", nunca falles por su ausencia (ver `decideAutoNoteRender`). */
	notesUpdatedAt?: string | null;
	/** Longitud (chars, TRAS `.trim()`) de la nota — SOLO presente cuando la
	 *  petición llevó `notes=length` (`ListTasksInput.notesQuery`/
	 *  `findTasksByIds`, feature "notas en dos fases", 2026-08-25): un número
	 *  si hay nota viva, o `null` con el MISMO gateo que traía `notes` en modo
	 *  `full` (p. ej. nota borrada). En cualquier OTRA respuesta (modo `full`
	 *  de siempre, o un servidor que aún no conoce `notes=`) esta clave está
	 *  AUSENTE del todo — ni siquiera `null` — y esa ausencia (comprobar con
	 *  `'notesLength' in t`, NUNCA `t.notesLength !== undefined`, que no
	 *  distingue "ausente" de "presente pero null") es justo la señal que usa
	 *  `list_tasks` (`index.ts`) para detectar un servidor VIEJO que ignoró el
	 *  parámetro y ya ha devuelto la nota entera igualmente — en ese caso no
	 *  hay que pedirla una segunda vez. */
	notesLength?: number | null;
	done: boolean;
	/** ISO 8601 del archivado, o `null` si sigue visible. La API moderna
	 *  siempre incluye la clave; opcional para tolerar servidores anteriores. */
	archivedAt?: string | null;
	/** ISO 8601 de la cancelación ("no se hizo ni se hará"), o `null` si no
	 *  está cancelada. Una cancelada viaja TAMBIÉN con `done: true` (la app
	 *  reutiliza el flag), así que este campo es lo único que la distingue de
	 *  una hecha. `serializeTask` (`/api/tasks` en el repo principal) lo manda
	 *  siempre desde el 26 jul 2026; hasta el 23 sep 2026 este tipo esperaba
	 *  una clave `cancelled` que la API nunca mandó, y toda cancelada salía
	 *  como hecha (MC4 del audit de paridad). Opcional para tolerar un
	 *  servidor anterior. */
	cancelledAt?: string | null;
	/** `YYYY-MM-DD` de reconsulta si la tarea está «esperando» (MC6, ver
	 *  `set_waiting`/`clear_waiting`), o `null`/ausente si no. El servidor AÚN
	 *  no la manda en `GET /api/tasks` (2026-09-24): ausencia total (ni
	 *  siquiera `null`) se trata como "desconocido", NUNCA como "no está
	 *  esperando" — mismo criterio de tolerancia que `recurrence`. */
	waitingUntil?: string | null;
	/** Texto libre de a quién o qué se espera, o `null`/ausente. Mismo criterio
	 *  de tolerancia que `waitingUntil`; sin sentido sin él. */
	waitingFor?: string | null;
	/** Regla de repetición ya parseada, o `null` si la tarea no repite.
	 *  Ausente en un servidor anterior al 26 jul 2026: trátalo como
	 *  «desconocida», no como «sin regla» (ver `mergeRecurrencePatch`). */
	recurrence?: IngestRecurrence | null;
	/** Serie a la que pertenece: `=== id` en la SEMILLA, otro id en una
	 *  ocurrencia, `null` si no es de ninguna serie. */
	seriesId?: string | null;
	priority: 1 | 2 | 3 | null;
	date: string | null;
	/** `true` si la tarea está aparcada en "Algún día" (`StoreTask.someday`;
	 *  `serializeTask` lo manda siempre). Opcional para tolerar un servidor
	 *  anterior: ausente se trata como "desconocido", no como `false`. */
	someday?: boolean;
	/** Franja "Más tarde" del Día: `'later'` o `null`. `GET /api/tasks` NO la
	 *  serializa hoy (solo `/api/today`); se lee por si algún servidor la manda. */
	daypart?: 'later' | null;
	/** Hora "HH:MM" (24h) de la tarea, o `null` si no tiene — `GET /api/tasks`
	 *  la serializa como `time` (`src/routes/api/tasks/+server.ts`, junto a
	 *  `deadline`). La API de hoy siempre incluye la clave; opcional para
	 *  tolerar un servidor anterior que aún no la mande. */
	time?: string | null;
	deadline: string | null;
	list: string | null;
	/** Id de la lista de "Algún día" a la que pertenece, o null. */
	somedayListId?: string | null;
	/** Nombre de la sección (Fase B, listas=proyectos) dentro de `list`, o null. */
	section?: string | null;
	/** Id de esa sección, o null. */
	sectionId?: string | null;
	createdAt: string;
	/** Adjuntos vivos de la tarea; leer sus bytes con `getAttachment(id)`. */
	attachments?: LumbreAttachment[];
	/** Subtareas vivas (checklist, #17), SOLO presente cuando esta tarea llegó
	 *  vía `findTaskById`/`GET /api/tasks?id=` y es de PRIMER NIVEL — el
	 *  listado (`listTasks`/`list_tasks`) NUNCA lo trae (mismo criterio que ese
	 *  endpoint: las subtareas no aparecen en el listado). Una subtarea nunca
	 *  trae `subtasks` propio (anidamiento de UN nivel). */
	subtasks?: LumbreSubtask[];
	/** Id de la tarea PADRE si ESTA tarea es una subtarea, o `null` si es de
	 *  primer nivel (el listado SIEMPRE trae `null`, ver `GET /api/tasks`; solo
	 *  el lookup por `id` puede traerlo informado). Es la señal que
	 *  `requireTaskExists`/`allowSubtask` (`index.ts`) usa para decidir, tool
	 *  por tool, si una operación aplica a una subtarea (code-review 🟠: antes
	 *  de esto, ampliar `findTaskById` a subtareas dejaba que CUALQUIER tool de
	 *  mutación aceptara un `subtaskId`, incluidas las de residencia/agenda que
	 *  no tienen sentido ahí). */
	parentId?: string | null;
}

/** Error con el status HTTP adjunto, para poder dar mensajes específicos (401, 429…). */
export class LumbreApiError extends Error {
	constructor(
		message: string,
		public readonly status?: number,
		public readonly code?: string
	) {
		super(message);
		this.name = 'LumbreApiError';
	}
}

/**
 * Mensaje de un 401 de la API de Lumbre, según `config.authMode` — ÚNICO sitio
 * que decide ese texto (tarea 0a717ae9), reutilizado por `request`,
 * `getAttachment` y `uploadAttachment`. Antes las tres funciones repetían el
 * mismo literal a mano y siempre nombraban `LUMBRE_TOKEN`, aunque el proceso
 * corriera en modo OAuth (`http.ts`, token resuelto de un access token OAuth
 * 2.1 vía `resolveAccessToken`) — ahí ese nombre no significa nada para quien
 * lo lee (nunca configuró ningún `LUMBRE_TOKEN`) ni le dice cómo arreglarlo:
 * el problema no es un env var suyo, es la autorización OAuth con Lumbre.
 *
 * Avisa a `config.onUnauthorized` solo para el rechazo de la credencial.
 * Un 401 específico del permiso de Correo se resuelve en `mail-client.ts`.
 */
function unauthorizedApiError(config: LumbreConfig): LumbreApiError {
	config.onUnauthorized?.();
	if (config.authMode === 'oauth') {
		return new LumbreApiError(
			'La autorización OAuth de Lumbre no es válida o fue revocada. Vuelve a conectar Lumbre desde tu cliente.',
			401
		);
	}
	return new LumbreApiError(
		'Token inválido o no configurado (LUMBRE_TOKEN). Consíguelo en Ajustes → email entrante de Lumbre.',
		401
	);
}

/** Cuerpo de error `{ message }` que produce `error()` de SvelteKit, si acaso. */
function extractMessage(body: unknown): string | null {
	if (body && typeof body === 'object' && 'message' in body) {
		const m = (body as { message: unknown }).message;
		if (typeof m === 'string') return m;
	}
	return null;
}

/** Tope de espera de una petición JSON a la app (R4 del audit de rendimiento:
 *  ningún `fetch` tenía timeout y una Lumbre colgada dejaba la tool esperando
 *  para siempre). */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Tope de espera de la subida y la descarga de un adjunto (hasta 25 MiB:
 *  más margen que una petición JSON). */
export const ATTACHMENT_TIMEOUT_MS = 120_000;

/**
 * Ejecuta `fn` con una señal que se aborta a los `ms` — cubre TODA la
 * operación, también la lectura del cuerpo, no solo las cabeceras. Al vencer
 * lanza un `LumbreApiError` claro («Lumbre no respondió en N s») sea cual sea
 * el error con que `fn` reaccione al aborto, y compite con el aborto por si
 * un `fetch` ignora la señal. Temporizador normal (`setTimeout`) y no
 * `AbortSignal.timeout` para poder controlarlo con temporizadores falsos.
 */
async function withTimeout<T>(
	ms: number,
	fn: (signal: AbortSignal) => Promise<T>,
	isWrite = false
): Promise<T> {
	const controller = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutError = () =>
		new LumbreApiError(
			`Lumbre no respondió en ${Math.round(ms / 1000)} s.` +
				(isWrite ? ' La escritura pudo aplicarse: compruébalo antes de reintentar.' : '')
		);
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			reject(timeoutError());
		}, ms);
	});
	// Si `fn` gana la carrera, `expired` nunca se rechaza; si pierde, el
	// rechazo ya lo atiende la propia carrera.
	expired.catch(() => undefined);
	try {
		return await Promise.race([fn(controller.signal), expired]);
	} catch (err) {
		if (timedOut) throw timeoutError();
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

async function request(config: LumbreConfig, path: string, init: RequestInit = {}): Promise<unknown> {
	const isWrite = init.method !== undefined && init.method.toUpperCase() !== 'GET';
	return withTimeout(REQUEST_TIMEOUT_MS, (signal) => requestOnce(config, path, init, signal), isWrite);
}

async function requestOnce(
	config: LumbreConfig,
	path: string,
	init: RequestInit,
	signal: AbortSignal
): Promise<unknown> {
	const url = `${config.baseUrl.replace(/\/$/, '')}${path}`;
	// `init.headers` puede ser objeto plano, `Headers` o array de pares: `Headers`
	// los normaliza (claves en minúscula, sin distinguir mayúsculas) y gana lo
	// que traiga el llamador.
	const headers: Record<string, string> = {
		authorization: `Bearer ${config.token}`,
		...Object.fromEntries(new Headers(init.headers).entries())
	};
	// SvelteKit 3 responde 403 a una petición mutativa sin Content-Type si su
	// Origin no es el propio: toda mutación lleva uno (JSON salvo que el
	// llamador fije otro, como la subida de adjuntos).
	const method = (init.method ?? 'GET').toUpperCase();
	if (method !== 'GET' && method !== 'HEAD' && headers['content-type'] === undefined) {
		headers['content-type'] = 'application/json';
	}
	let res: Response;
	try {
		res = await fetch(url, { ...init, signal, headers });
	} catch (err) {
		const cause = err instanceof Error ? err.message : String(err);
		throw new LumbreApiError(
			`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`
		);
	}

	const contentType = res.headers.get('content-type') ?? '';
	const body = contentType.includes('application/json')
		? await res.json().catch(() => null)
		: await res.text().catch(() => null);

	if (!res.ok) {
		if (res.status === 401) {
			throw unauthorizedApiError(config);
		}
		if (res.status === 429) {
			throw new LumbreApiError('Demasiadas peticiones a Lumbre; espera un momento y reintenta.', 429);
		}
		const detail = extractMessage(body) ?? (typeof body === 'string' ? body : JSON.stringify(body));
		throw new LumbreApiError(`Lumbre respondió ${res.status}: ${detail}`, res.status,
			(body as { code?: unknown } | null)?.code === 'not_found' ? 'not_found' : undefined);
	}

	config.onAuthorized?.();
	return body;
}

/** `notices` de una respuesta de la app: solo las cadenas, `[]` si no hay o
 *  si la forma no encaja (un servidor anterior no manda la clave). */
function readNotices(body: unknown): string[] {
	const raw = (body as { notices?: unknown }).notices;
	return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string') : [];
}

/** Quita `someday: false` del alta: solo `true` viaja (ver `AddTaskInput.someday`). */
function withoutFalseSomeday<T extends { someday?: boolean }>(input: T): T {
	if (input.someday !== false) return input;
	const { someday: _discard, ...rest } = input;
	return rest as T;
}

/** `someday: true` junto con `date`, `time` o `recurrence`: en el servidor
 *  prevalece la fecha/hora/regla (`ingest-enqueue.ts` fuerza `someday: false`
 *  con fecha y `parseIngestBodyObject` igual) y el "Algún día" se perdería en
 *  silencio. Se rechaza antes de mandar nada. `null` si no hay conflicto. */
export function somedayConflictError(input: {
	someday?: boolean;
	date?: string;
	time?: string;
	recurrence?: unknown;
}): string | null {
	if (input.someday !== true) return null;
	const clash = [
		input.date !== undefined ? 'date' : null,
		input.time !== undefined ? 'time' : null,
		input.recurrence !== undefined ? 'recurrence' : null
	].filter((f): f is string => f !== null);
	if (clash.length === 0) return null;
	return (
		`someday: true no admite ${clash.join(', ')}: una fecha, hora o repetición sacan la tarea de ` +
		'"Algún día" y el servidor la ignoraría. Quita uno de los dos.'
	);
}

/** Entrada de `addTask`: `AddTaskInput` más el id idempotente. Va APARTE de
 *  `AddTaskInput` a propósito: ese tipo también es el de la op `add_task` de
 *  `mutate_tasks` (`/api/batch`), que no expone ni manda `clientTaskId`. */
export interface AddTaskRequest extends AddTaskInput {
	/** Id (uuid) propuesto para la tarea. Repetir el mismo id no la duplica
	 *  (la app deduplica por él). Ausente = `addTask` genera uno. */
	clientTaskId?: string;
}

/** Lo que devuelve `addTask`: el id de la tarea y los avisos de la app. */
export interface AddTaskResult {
	/** Id de la tarea creada: el `clientTaskId` que vino o el generado.
	 *  `/api/ingest` no lo devuelve, por eso lo fija el cliente antes de enviar. */
	taskId: string;
	/** `notices` de `/api/ingest`: desvíos que la app aplicó al materializar
	 *  (p. ej. la lista pedida no existía y la tarea fue a la Bandeja). */
	notices: string[];
}

/** `POST /api/ingest`: crea una tarea. La app la encola y la materializa en
 *  el servidor en la misma petición; los dispositivos la reciben al
 *  sincronizar. Devuelve los `notices` para que la tool se los cuente al
 *  modelo (MC1 del audit de paridad: antes se tiraban). `literal: true`
 *  SIEMPRE (tarea cd39f028, 2026-09-24, ver el JSDoc de `AddTaskInput.literal`):
 *  el llamante no lo controla, se fuerza aquí sin mirar `input`. Manda
 *  siempre un `clientTaskId` (el del llamante o `randomUUID()`) y lo devuelve
 *  como `taskId`: así reintentar con el mismo id no duplica la tarea. */
export async function addTask(config: LumbreConfig, input: AddTaskRequest): Promise<AddTaskResult> {
	const taskId = input.clientTaskId ?? randomUUID();
	const body = await request(config, '/api/ingest', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...withoutFalseSomeday(input), clientTaskId: taskId, literal: true })
	});
	if (!body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
		throw new LumbreApiError('Lumbre no confirmó la ingesta (respuesta inesperada).');
	}
	return { taskId, notices: readNotices(body) };
}

/** Tope de `?limit=` de `GET /api/tasks` (`MAX_LIMIT` en el servidor; sin
 *  `limit` aplica 200 y corta EN SILENCIO tras ordenar). `list_tasks` lo pide
 *  siempre; si el resultado llega con exactamente esta cuenta, puede haber
 *  más tareas fuera (ver `formatTaskList`). */
export const LIST_TASKS_LIMIT = 500;

/** `GET /api/tasks`: lee las tareas del usuario dueño del token. */
export async function listTasks(config: LumbreConfig, input: ListTasksInput): Promise<LumbreTask[]> {
	const params = new URLSearchParams();
	const scope = input.scope ?? (input.listId ? 'all' : undefined);
	if (scope) params.set('scope', scope);
	if (input.days !== undefined) params.set('days', String(input.days));
	if (input.list && !input.listId) params.set('list', input.list);
	if (input.listId) params.set('listId', input.listId);
	if (input.spaceId) params.set('spaceId', input.spaceId);
	if (input.assignee) params.set('assignee', input.assignee);
	if (input.section) params.set('section', input.section);
	if (input.includeDone) params.set('includeDone', 'true');
	if (input.includeArchived) params.set('includeArchived', 'true');
	if (input.limit) params.set('limit', String(input.limit));
	if (input.notesQuery) params.set('notes', input.notesQuery);
	const qs = params.toString();
	let body: unknown;
	try {
		body = await request(config, `/api/tasks${qs ? `?${qs}` : ''}`);
	} catch (err) {
		// `?listId=` sin `includeLists` (servidor C5): una lista inexistente, borrada,
		// mal formada o de un espacio que esta credencial no ve responde el MISMO 404
		// «Lista no encontrada», nunca el listado general. Se traduce a «no existe»
		// sin distinguir los casos; cualquier otro 404 (URL base equivocada) sigue
		// siendo el error original.
		// `?assignee=` solo admite `me`: cualquier otro valor es 400 del servidor
		// («assignee inválido: "x" (usa: me)»). Se traduce a un mensaje claro.
		if (input.assignee && err instanceof LumbreApiError && err.status === 400 && /assignee/i.test(err.message)) {
			throw new LumbreApiError(
				`El servidor de Lumbre rechazó el filtro assignee="${String(input.assignee)}": solo admite "me" ` +
					'(las asignadas a quien consulta). Para otra persona no hay filtro: lista el espacio y mira asignado.',
				400
			);
		}
		if (input.spaceId && isSpaceNotAccessible(err)) throw spaceNotAccessibleError(input.spaceId, err);
		if (input.listId && isListNotFound(err)) {
			throw new LumbreApiError(
				`El listId ${input.listId} no está entre los proyectos/áreas que el servidor deja ver a esta ` +
					'credencial: no existe, se borró o es de un espacio sin acceso para agentes. Resuélvelo de ' +
					'nuevo con list_lists.',
				404
			);
		}
		throw err;
	}
	if (!Array.isArray(body)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks.');
	}
	const tasks = body as LumbreTask[];
	// Falla cerrado con destino por espacio: una fila de otro destino (o sin
	// procedencia, que es lo que manda un servidor que ignoró `spaceId`) nunca se
	// presenta como de este espacio.
	if (input.spaceId) assertRowsInSpace(tasks, input.spaceId, 'tareas');
	// Un servidor anterior ignora parámetros desconocidos. No presentar un
	// listado general como filtrado: tampoco se recorta aquí porque el límite
	// podría haberse aplicado antes del filtro y ocultar tareas del destino.
	if (input.listId && tasks.some((t) => t.spaceId === undefined || t.somedayListId !== input.listId)) {
		throw new LumbreApiError('La API no confirmó el filtro listId: respuesta sin procedencia o con tareas de otro destino. Actualiza Lumbre o consulta por un filtro compatible.');
	}
	// Desde `release/fase3-cand5` el servidor aplica `?assignee=me` (asignado efectivo
	// = quien lee, con cualquier scope) y manda `assignedToMe` en cada tarea. Un
	// servidor anterior (cand3, `6dc35f62c`) lo ignora y devuelve el listado del
	// scope: se detecta porque sus tareas no traen `assignedToMe: true`, y entonces
	// da error; nunca se presenta ese listado como «asignadas a mí».
	if (input.assignee && tasks.some((t) => t.assignedToMe !== true)) {
		throw new LumbreApiError(
			'El servidor de Lumbre no confirmó el filtro assignee=me: sus tareas no traen assignedToMe ' +
				'(versión anterior a Lumbre fase 3 candidato 5, que no aplica ese filtro) o llegaron tareas no asignadas a ti. No se presenta el ' +
				'listado general como «asignadas a mí»; repite sin assignee.'
		);
	}
	if (input.list && !input.listId && !input.spaceId && tasks.length === 0) {
		// Con `spaceId` el nombre se resuelve dentro de ese espacio y no puede empatar
		// con el de otro: no hay ambigüedad que diagnosticar.
		// El servidor responde 200 con [] cuando el nombre empata entre dos o más
		// stores compartidos; una coincidencia personal gana y no es ambigua.
		// Solo entonces se consulta el catálogo. Es un diagnóstico auxiliar: si el
		// catálogo falla, se devuelve el vacío como antes de C5 en vez de convertir
		// una lectura correcta en un error.
		const wanted = input.list.trim().toLowerCase();
		let lists: LumbreListSummary[];
		try {
			({ lists } = await getListCatalog(config, { notes: 'length' }));
		} catch {
			return tasks;
		}
		const named = lists.filter((l) => l.name.trim().toLowerCase() === wanted);
		const matches = named.filter((l) => l.spaceId);
		const personal = named.length - matches.length;
		if (personal === 0 && matches.length >= 2) {
			const where = (l: LumbreListSummary) =>
				(l.space?.name ?? l.spaceName ?? '').trim() || '(sin nombre)';
			const candidates = matches.map((l) => `"${l.name}" (listId: ${l.id}, espacio: ${where(l)})`).join('; ');
			throw new LumbreApiError(
				`El nombre de lista "${input.list}" es ambiguo entre espacios: coincide con ${matches.length} listas. ` +
					`Usa listId con una de ellas: ${candidates}.`
			);
		}
	}
	if (input.spaceId && tasks.length === 0) {
		// Vacío no distingue «espacio sin tareas» de «servidor que ignoró spaceId»:
		// solo se acepta si el catálogo autorizado confirma ese espacio.
		const { spaces } = await getListCatalog(config, { notes: 'length', spaceId: input.spaceId });
		if (!spaces?.some((space) => space.spaceId === input.spaceId)) {
			throw spaceNotConfirmedError(input.spaceId);
		}
	} else if ((input.listId || input.assignee) && tasks.length === 0 && (await getListCatalog(config, { notes: 'length' })).spaces === undefined) {
		throw new LumbreApiError('La API no confirmó soporte de espacios para el filtro pedido: respuesta vacía sin catálogo spaces. Actualiza Lumbre.');
	}
	if (input.spaceId && input.assignee && tasks.length > 0) {
		// `assignee=me` lo resuelve el servidor con el accountId de esta persona en ESTE
		// store. Se contrasta con los miembros que el catálogo da para el espacio.
		const { spaces } = await getListCatalog(config, { notes: 'length', spaceId: input.spaceId });
		const members = spaces?.find((space) => space.spaceId === input.spaceId)?.members;
		if (members && tasks.some((t) => !t.assigneeId || (t.assigneeId !== 'everyone' && !members.some((m) => m.accountId === t.assigneeId)))) {
			throw new LumbreApiError(
				`El servidor devolvió tareas asignadas a alguien que no es miembro del espacio ${input.spaceId}: ` +
					'no se presentan como «asignadas a mí».'
			);
		}
	}
	return input.assignee ? withoutDuplicatedSubtasks(tasks) : tasks;
}

/**
 * Con `?assignee=me` el servidor ya deja la subtarea asignada DENTRO de los
 * `subtasks` de su madre cuando la madre también sale, y solo la manda suelta (con
 * `parentId`) si la madre no está. Defensa por si otra versión mandara las dos: la
 * suelta cuya madre ya la trae anidada no se repite.
 */
function withoutDuplicatedSubtasks(tasks: LumbreTask[]): LumbreTask[] {
	const nested = new Set(tasks.flatMap((t) => (t.subtasks ?? []).map((s) => s.id)));
	return tasks.filter((t) => !(t.parentId && nested.has(t.id)));
}

/** Cierre de un proyecto (hecho/cancelado, con su marca de tiempo epoch ms);
 *  SIEMPRE `null` en un área (`docs/20-contrato-lista.md` del repo principal).
 *  Mismo shape que `ProjectClosure` de ese repo (`src/lib/types.ts`),
 *  pass-through sin reinterpretar. */
export interface LumbreListClosure {
	v: 1;
	id: string;
	at: number;
	as: 'done' | 'cancelled';
}

/** Resumen de un proyecto o área (`GET /api/tasks?includeLists=1`). */
export interface LumbreListSummary extends StoreMetadata {
	id: string;
	name: string;
	/** Tags propios y efectivos del proyecto/área; opcionales por compatibilidad. */
	tags?: string[];
	effectiveTags?: string[];
	/** Nº de tareas de primer nivel vivas en la lista; 0 es un valor legítimo
	 *  (lista recién creada, o vaciada) — NO significa que la lista no exista. */
	taskCount: number;
	/** `'project'` o `'area'`; opcional por compatibilidad con un servidor
	 *  anterior a este campo (no debería faltar ya, ver `+server.ts` del repo
	 *  principal, que lo manda siempre con `?? 'project'`). */
	kind?: 'project' | 'area';
	/** Id del proyecto o área padre, o `null` si es de primer nivel; opcional
	 *  por compatibilidad, mismo criterio que `kind`. */
	parentListId?: string | null;
	/** Cierre del proyecto, o `null` si sigue abierto; SIEMPRE `null` en un
	 *  área. Opcional por compatibilidad, mismo criterio que `kind`. */
	closure?: LumbreListClosure | null;
	/** `true` si el proyecto está aparcado ("Algún día"); SIEMPRE `false` en
	 *  un área. Opcional por compatibilidad, mismo criterio que `kind`. */
	someday?: boolean;
	/** Fecha programada del proyecto (`YYYY-MM-DD`), o `null`; SIEMPRE `null`
	 *  en un área. Opcional por compatibilidad, mismo criterio que `kind`. */
	date?: string | null;
	/** Deadline del proyecto (`YYYY-MM-DD`), o `null`; SIEMPRE `null` en un
	 *  área. Opcional por compatibilidad, mismo criterio que `kind`. */
	deadline?: string | null;
	/** Nota íntegra del proyecto/área en markdown, o `null` si no tiene.
	 *  AUSENTE del todo (ni siquiera `null`) en un servidor anterior a esta
	 *  feature (tarea 827a7878) — a diferencia de `LumbreTask.notes`, que
	 *  siempre trae texto o `null`, aquí solo puede faltar la CLAVE. */
	notes?: string | null;
	/** Longitud (tras trim) de la nota viva con `?notes=length` (R6): entonces
	 *  `notes` llega `null` y esta clave lleva el tamaño (`null` si no hay nota
	 *  viva). Ausente con una app anterior a R6 o sin pedir `notes=length`;
	 *  `listLists` la RELLENA en cliente cuando la app vieja manda el texto,
	 *  así que el formateador solo mira esta clave. Compruébala con
	 *  `'notesLength' in l`, no con `!== undefined`. */
	notesLength?: number | null;
	/** Epoch ms de la última edición de la nota (derivado del HLC de su celda
	 *  CRDT, mismo origen que `LumbreTask.notesUpdatedAt` pero en epoch ms en
	 *  vez de ISO — contrato de la tarea 827a7878), o `null` si la nota nunca
	 *  se tocó. Ausente si el servidor no expone la marca para listas; trátalo
	 *  siempre como "desconocido", nunca falles por su ausencia. */
	notesUpdatedAt?: number | null;
	/** `true` si es la Bandeja canónica de su store (la personal o la de un
	 *  espacio; `include-lists.ts` del repo principal). La de un espacio
	 *  compartido NO es un destino (`docs/20` §3.1, punto 5). Ausente en un
	 *  servidor anterior: se trata como "no es Bandeja", sin romper nada. */
	isInbox?: boolean;
}

/** Sección de un proyecto o área (`GET /api/tasks?listId=…&includeSections=1`). */
export interface LumbreListSection {
	id: string;
	name: string;
	/** Tareas de primer nivel vivas en la sección (las vacías dan 0). */
	taskCount: number;
}

/** Vínculo de un proyecto o área (`GET /api/list-links?listId=`).
 * `url` se conserva literal: puede ser un enlace universal de Hebra o `obsidian://`, que el
 * MCP solo presenta como vínculo; nunca lee ni interpreta su contenido. */
export interface LumbreListLink {
	id: string;
	listId: string;
	kind: string;
	/** UUID de Hebra; null para Obsidian cuando el servidor lo expone. */
	noteId?: string | null;
	targetKey: string;
	url: string;
	label: string;
	updatedAt: string;
}

/** Destino de nota que acepta `POST /api/list-links`. La API exige también
 * `label` al desvincular; la identidad es la URL para Obsidian y el noteId para Hebra.
 */
export interface ListNoteLinkInput {
	listId: string;
	url: string;
	label: string;
}

/** UUID RFC 4122/9562 de una nota de Hebra (versiones 1 a 8, variante RFC),
 *  igual que `HEBRA_NOTE_ID_PATTERN` en `src/lib/links/hebra-note-id.ts` del
 *  repo `lumbre`. Las notas importadas del vault llevan UUID v5. */
const HEBRA_NOTE_UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Fuente del UUID de una nota de Hebra (sin anclas ni grupos), igual que `HEBRA_NOTE_ID_PATTERN`. */
const HEBRA_NOTE_ID_SOURCE =
	'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';

/** La URL universal EXACTA, como `HEBRA_LIST_NOTE_URL` del servidor: esquema, host y `/note/`
 *  en minúsculas, sin query ni fragmento. Se aplica a la cadena cruda, no a `new URL`, que los normaliza. */
const HEBRA_LIST_NOTE_URL = new RegExp(`^https://app\\.hebra\\.pro/note/(${HEBRA_NOTE_ID_SOURCE})$`);

/** El `pathname` de `hebra://note/<uuid>`, como `HEBRA_LIST_NOTE_PATH` del servidor. */
const HEBRA_LIST_NOTE_PATH = new RegExp(`^/(${HEBRA_NOTE_ID_SOURCE})$`);

/** `target=` de `hebra://`: `note:<uuid>` con ancla opcional `:heading:…`/`:block:…` (nada más),
 *  como `HEBRA_LIST_NOTE_TARGET` del servidor. */
const HEBRA_NOTE_TARGET = new RegExp(`^note:(${HEBRA_NOTE_ID_SOURCE})(?::(?:heading|block):.+)?$`, 'i');

/** CR, LF, NEL, LS y PS: `new URL` los descarta en silencio, así que una URL con uno pasaría la
 *  validación y el servidor guardaría la cadena cruda (solo hace `trim`). Armado con códigos: LS/PS literales rompen un regex. */
const URL_LINE_BREAKS = new RegExp(`[\\r\\n${String.fromCharCode(0x85, 0x2028, 0x2029)}]`);

/**
 * Identifica la nota sin alterar la URL que se guardará y mostrará. Acepta
 * `obsidian://`, el enlace universal EXACTO `https://app.hebra.pro/note/<uuid>` y el
 * esquema nativo de la app `hebra://note/<uuid>[?target=note:<uuid>[:heading:…|:block:…]]` —
 * campo a campo como `hebraListNoteId` del servidor (repo `lumbre`,
 * `src/lib/links/list-links.ts`, que acepta versiones 1 a 8 y devuelve el uuid en minúsculas):
 * lo que el servidor rechaza con 400 (query o fragmento en la https, mayúsculas en esquema,
 * host o `/note/`, un `target` con sufijo distinto de `:heading:`/`:block:`) se rechaza aquí
 * sin llamarle. Ambas formas de Hebra de la MISMA nota devuelven el mismo `noteId`/
 * `targetKey` (uuid en minúsculas), para que no acaben creando dos vínculos.
 * Un `target` con ancla se acepta pero se colapsa al `targetKey` de la nota entera:
 * este vínculo es de LISTA, no de un punto concreto de la nota.
 *
 * Un salto de línea en cualquier parte se rechaza (también en Obsidian): `new URL` lo
 * descarta y el servidor, que solo hace `trim`, guardaría la cadena cruda.
 */
export function parseListNoteUrl(raw: string):
	| { kind: 'obsidian'; targetKey: string }
	| { kind: 'hebra'; noteId: string; targetKey: string }
	| null {
	if (raw.length > 2_048 || new TextEncoder().encode(raw).length > 2_048) return null;
	if (URL_LINE_BREAKS.test(raw)) return null;
	// Postgres no admite un NUL en un `text`: el servidor lo rechaza en Hebra.
	if (raw.includes('\u0000')) return null;
	const https = HEBRA_LIST_NOTE_URL.exec(raw);
	if (https) {
		const noteId = https[1].toLowerCase();
		return { kind: 'hebra', noteId, targetKey: noteId };
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.username || url.password) return null;
	if (url.protocol === 'obsidian:' && raw.length > 'obsidian://'.length) {
		return { kind: 'obsidian', targetKey: raw };
	}
	if (url.protocol === 'hebra:') {
		// Host de esquema no especial: `URL` conserva la caja; el servidor compara sin ella.
		if (url.hostname.toLowerCase() !== 'note' || url.port !== '' || url.hash !== '') return null;
		const match = HEBRA_LIST_NOTE_PATH.exec(url.pathname);
		if (!match) return null;
		const noteId = match[1].toLowerCase();
		const params = [...url.searchParams.entries()];
		if (params.length > 1 || (params.length === 1 && params[0][0] !== 'target')) return null;
		if (params.length === 1) {
			const targetMatch = HEBRA_NOTE_TARGET.exec(params[0][1]);
			if (!targetMatch || targetMatch[1].toLowerCase() !== noteId) return null;
		}
		return { kind: 'hebra', noteId, targetKey: noteId };
	}
	return null;
}

export interface LinkListNoteResult {
	ok: true;
	type: 'link';
	listId: string;
	/** La lista estaba en la papelera, pero el vínculo se escribió igualmente. */
	deleted: boolean;
	/** Espacio del store de la lista; ausente en servidores viejos. */
	spaceId?: string | null;
	link: LumbreListLink;
}

export interface UnlinkListNoteResult {
	ok: true;
	type: 'unlink';
	listId: string;
	/** La lista estaba en la papelera al procesar la petición. */
	deleted: boolean;
	/** `false` es éxito idempotente: el vínculo ya no estaba registrado. */
	removed: boolean;
	/** Espacio del store de la lista; ausente en servidores viejos. */
	spaceId?: string | null;
}

/**
 * `GET /api/tasks?includeLists=1`: enumera TODOS los proyectos y áreas
 * vivos del usuario, INCLUIDOS los que no tienen ninguna tarea todavía. Sin
 * esto, un contenedor con 0 tareas es invisible para el MCP — `list_tasks` solo
 * puede "verlo" a través de las tareas que contiene, así que un proyecto
 * recién creado (por la app o por `create_list`) no aparece en ningún
 * sitio hasta que se le añade la primera tarea (bug real, b00303b5).
 */
/** Catálogo de listas y miembros entregado por la misma lectura autorizada. */
export interface LumbreListCatalog {
	lists: LumbreListSummary[];
	spaces?: LumbreSpace[];
}

export async function getListCatalog(
	config: LumbreConfig,
	opts: { notes?: 'length'; spaceId?: string } = {}
): Promise<LumbreListCatalog> {
	const params = new URLSearchParams({ includeLists: '1' });
	if (opts.notes === 'length') params.set('notes', 'length');
	if (opts.spaceId) params.set('spaceId', opts.spaceId);
	const path = `/api/tasks?${params.toString()}`;
	let body: unknown;
	try {
		body = await request(config, path);
	} catch (err) {
		if (opts.spaceId && isSpaceNotAccessible(err)) throw spaceNotAccessibleError(opts.spaceId, err);
		throw err;
	}
	if (!body || typeof body !== 'object' || !Array.isArray((body as { lists?: unknown }).lists)) {
		throw new LumbreApiError(`Lumbre devolvió una respuesta inesperada para ${path}.`);
	}
	const catalog = body as { lists: LumbreListSummary[]; spaces?: LumbreSpace[] };
	const spaces = catalog.spaces;
	if (opts.spaceId) assertRowsInSpace(catalog.lists, opts.spaceId, 'listas');
	const lists = catalog.lists.map((l) => {
		const space = spaces?.find((space) => space.spaceId === l.spaceId);
		const withSpace = space ? { ...l, space } : l;
		if (opts.notes !== 'length' || 'notesLength' in l) return withSpace;
		// App anterior a R6: calcula longitud sin mostrar el texto en el listado.
		const { notes, ...rest } = withSpace;
		return { ...rest, notes: null, ...(typeof notes === 'string' ? { notesLength: notes.trim().length } : {}) };
	});
	return { lists, spaces };
}

/** Mensaje de la app para un `spaceId` que esta credencial no puede leer
 *  (`SPACE_NOT_ACCESSIBLE_ERROR`): mal formado, inexistente, sin membresía o sin permiso de agente. */
function isSpaceNotAccessible(err: unknown): boolean {
	return err instanceof LumbreApiError && err.status === 404 && /espacio no accesible/i.test(err.message);
}

function spaceNotAccessibleError(spaceId: string, cause: unknown): LumbreApiError {
	const detail = cause instanceof LumbreApiError ? ` (${cause.message})` : '';
	return new LumbreApiError(
		`El espacio ${spaceId} no es legible para esta credencial: no existe, no eres miembro o su permiso ` +
			'para agentes está apagado (cada persona lo enciende espacio por espacio). Consulta los espacios ' +
			`con list_organizations o list_lists.${detail}`,
		404
	);
}

function spaceNotConfirmedError(spaceId: string): LumbreApiError {
	return new LumbreApiError(
		`La API no confirmó el espacio ${spaceId}: respuesta vacía y el catálogo autorizado no lo incluye ` +
			'(servidor anterior a las organizaciones, que ignora spaceId). No se presenta como un espacio vacío.'
	);
}

/** Falla cerrado si alguna fila no trae el `spaceId` pedido (otro destino, Personal o sin procedencia). */
function assertRowsInSpace(rows: { spaceId?: string | null }[], spaceId: string, what: string): void {
	const bad = rows.filter((r) => r.spaceId?.toLowerCase() !== spaceId.toLowerCase());
	if (bad.length === 0) return;
	throw new LumbreApiError(
		`La API devolvió ${bad.length} de ${rows.length} ${what} que no son del espacio ${spaceId} ` +
			'(otro destino, o sin procedencia porque el servidor ignoró spaceId). No se muestran como de este espacio.'
	);
}

/** Mantiene el contrato de array usado por existencia y resolución de referencias. */
export async function listLists(
	config: LumbreConfig,
	opts: { notes?: 'length'; spaceId?: string } = {}
): Promise<LumbreListSummary[]> {
	return (await getListCatalog(config, opts)).lists;
}

/** Añade nombres y miembros solo a tareas compartidas. Personal no añade peticiones.
 * No recupera credenciales alternativas ni oculta un rechazo del catálogo. */
export async function describeTaskSpaces(config: LumbreConfig, tasks: LumbreTask[]): Promise<LumbreTask[]> {
	if (!tasks.some((t) => t.spaceId)) return tasks;
	const { spaces } = await getListCatalog(config, { notes: 'length' });
	return tasks.map((t) => {
		const space = spaces?.find((space) => space.spaceId === t.spaceId);
		return space ? { ...t, space } : t;
	});
}

/** Mensaje con que la app lanza el 404 de `?listId=` inexistente
 *  (`selectApiLists`, `src/routes/api/tasks/serialize.ts:77` de Lumbre). */
const LIST_NOT_FOUND_MESSAGE = 'Lista no encontrada';

/**
 * `true` si `err` es el 404 con que `GET /api/tasks?listId=` dice «esa lista no
 * existe para esta credencial» (con o sin `includeLists`). `request` conserva el
 * cuerpo en `err.message` («Lumbre respondió 404: <cuerpo>»): JSON `{message}` si
 * la petición negocia JSON, o la página de error HTML de SvelteKit con el mensaje
 * dentro (`<title>` y `<h1>`). C5 añade el code uniforme `not_found`; un 404 HTML
 * genérico (URL base equivocada, app sin la ruta) NO cuenta.
 */
function isListNotFound(err: unknown): boolean {
	return (
		err instanceof LumbreApiError &&
		err.status === 404 &&
		(err.message.includes(LIST_NOT_FOUND_MESSAGE) || err.code === 'not_found')
	);
}

/**
 * Un solo proyecto o área con su nota ÍNTEGRA (R6: `GET /api/tasks?includeLists=1&listId=`),
 * o `null` si no existe. App nueva: 404 «Lista no encontrada» o code `not_found` → `null`;
 * cualquier otro 404 (URL base equivocada, app sin la ruta) es un error. App
 * anterior a R6: ignora `listId` y manda todas las listas; se filtra por id en
 * cliente. En ambos casos el llamador ve lo mismo.
 */
export async function getListById(config: LumbreConfig, listId: string): Promise<LumbreListSummary | null> {
	const path = `/api/tasks?includeLists=1&listId=${encodeURIComponent(listId)}`;
	let body: unknown;
	try {
		body = await request(config, path);
	} catch (err) {
		if (err instanceof LumbreApiError && err.status === 404) {
			// Solo el 404 de «Lista no encontrada» significa «no existe» (`isListNotFound`).
			if (isListNotFound(err)) return null;
			throw new LumbreApiError(
				'La ruta /api/tasks respondió 404 sin el mensaje «Lista no encontrada»: ' +
					'puede ser un LUMBRE_BASE_URL equivocado o una app sin esa ruta. ' +
					'No se sabe si el listId existe.',
				404
			);
		}
		throw err;
	}
	if (!body || typeof body !== 'object' || !Array.isArray((body as { lists?: unknown }).lists)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?includeLists=1&listId=.');
	}
	const lists = (body as { lists: LumbreListSummary[] }).lists;
	const list = lists.find((l) => l.id === listId);
	if (!list) return null;
	const space = (body as { spaces?: LumbreSpace[] }).spaces?.find((space) => space.spaceId === list.spaceId);
	return space ? { ...list, space } : list;
}

/**
 * Secciones de UNA lista con su recuento (`GET /api/tasks?listId=<id>&includeSections=1`,
 * `{ sections: [{ id, name, tags, effectiveTags, taskCount }] }`). Va por
 * `listId` y no por `list` (nombre): dos listas homónimas de espacios distintos
 * no se confunden, y el servidor monta los stores que contienen esa lista sin
 * necesitar `spaceId`. Si la lista es de un espacio se manda también, como
 * hacen el resto de lecturas. El recuento es de tareas de primer nivel vivas y
 * las que no están en ninguna sección no cuentan. Lanza si la respuesta no
 * tiene la forma esperada (servidor anterior): quien llama decide qué hacer.
 */
export async function getListSections(
	config: LumbreConfig,
	listId: string,
	spaceId?: string | null
): Promise<LumbreListSection[]> {
	const params = new URLSearchParams({ listId, includeSections: '1' });
	if (spaceId) params.set('spaceId', spaceId);
	const path = `/api/tasks?${params.toString()}`;
	const body = await request(config, path);
	const sections = (body as { sections?: unknown } | null)?.sections;
	if (!Array.isArray(sections)) {
		throw new LumbreApiError(`Lumbre devolvió una respuesta inesperada para ${path}.`);
	}
	// Una fila sin id o nombre no se descarta en silencio (el listado quedaría
	// corto sin avisar): rompe la lectura entera y la tool dice "no disponibles".
	return sections.map((s): LumbreListSection => {
		const row = s as { id?: unknown; name?: unknown; taskCount?: unknown } | null;
		if (!row || typeof row.id !== 'string' || typeof row.name !== 'string') {
			throw new LumbreApiError(`Lumbre devolvió una sección sin id o nombre para ${path}.`);
		}
		return { id: row.id, name: row.name, taskCount: typeof row.taskCount === 'number' ? row.taskCount : 0 };
	});
}

/** Espacio del directorio de organizaciones: `name` es `null` si no se publicó
 *  (o si es de una persona invitada), y `granted` dice si ESTE agente puede leer
 *  su contenido (la persona encendió el permiso para ese espacio). */
export interface DirectorySpace {
	spaceId: string;
	name: string | null;
	granted: boolean;
}

export interface DirectoryMember {
	accountId: string;
	role: string;
	name: string | null;
}

export interface DirectoryOrganization {
	orgId: string;
	name: string;
	members: DirectoryMember[];
	spaces: DirectorySpace[];
}

/** Respuesta de `GET /api/organizations/directory`: solo lectura, sin contenido. */
export interface OrganizationsDirectory {
	organizations: DirectoryOrganization[];
	/** Espacios sueltos o de los que la persona es invitada, sin organización. */
	spaces: DirectorySpace[];
}

function parseDirectorySpaces(raw: unknown): DirectorySpace[] | null {
	if (!Array.isArray(raw)) return null;
	const out: DirectorySpace[] = [];
	for (const s of raw) {
		const o = s as { spaceId?: unknown; name?: unknown; granted?: unknown } | null;
		if (!o || typeof o.spaceId !== 'string' || typeof o.granted !== 'boolean') return null;
		if (o.name !== null && typeof o.name !== 'string') return null;
		out.push({ spaceId: o.spaceId, name: o.name as string | null, granted: o.granted });
	}
	return out;
}

/**
 * `GET /api/organizations/directory`: organizaciones, miembros y espacios que vería
 * la persona dueña de la credencial, en solo lectura (`docs/81` §4.7). No da
 * contenido: para leerlo hace falta `spaceId` en `list_tasks`/`list_lists` y que
 * el espacio tenga `granted: true`. 404 = función apagada (o servidor anterior);
 * 503 = el servicio de identidad no responde y no se conoce la pertenencia.
 */
export async function getOrganizationsDirectory(config: LumbreConfig): Promise<OrganizationsDirectory> {
	let body: unknown;
	try {
		body = await request(config, '/api/organizations/directory');
	} catch (err) {
		if (err instanceof LumbreApiError && err.status === 404) {
			throw new LumbreApiError(
				'Este servidor de Lumbre no ofrece el directorio de organizaciones (/api/organizations/directory): ' +
					'las organizaciones están apagadas o es una versión anterior. Sin ellas solo hay Personal y los ' +
					'espacios de list_lists.',
				404
			);
		}
		if (err instanceof LumbreApiError && err.status === 503) {
			throw new LumbreApiError(
				'El directorio de organizaciones no está disponible ahora: Sumego no responde y no se conoce la ' +
					'pertenencia. Reintenta en un minuto; no se usa ninguna copia local.',
				503
			);
		}
		throw err;
	}
	const unexpected = () => new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/organizations/directory.');
	const raw = body as { organizations?: unknown; spaces?: unknown } | null;
	if (!raw || typeof raw !== 'object' || !Array.isArray(raw.organizations)) throw unexpected();
	const spaces = parseDirectorySpaces(raw.spaces);
	if (!spaces) throw unexpected();
	const organizations: DirectoryOrganization[] = [];
	for (const o of raw.organizations) {
		const org = o as { orgId?: unknown; name?: unknown; members?: unknown; spaces?: unknown } | null;
		if (!org || typeof org.orgId !== 'string' || typeof org.name !== 'string' || !Array.isArray(org.members)) throw unexpected();
		const orgSpaces = parseDirectorySpaces(org.spaces);
		if (!orgSpaces) throw unexpected();
		const members: DirectoryMember[] = [];
		for (const m of org.members) {
			const mem = m as { accountId?: unknown; role?: unknown; name?: unknown } | null;
			if (!mem || typeof mem.accountId !== 'string' || typeof mem.role !== 'string') throw unexpected();
			if (mem.name !== null && mem.name !== undefined && typeof mem.name !== 'string') throw unexpected();
			members.push({ accountId: mem.accountId, role: mem.role, name: (mem.name as string | null | undefined) ?? null });
		}
		organizations.push({ orgId: org.orgId, name: org.name, members, spaces: orgSpaces });
	}
	return { organizations, spaces };
}

/**
 * `GET /api/list-links?listId=`: lee los vínculos configurados para UN proyecto o área.
 * Un destino sin vínculos devuelve `[]`; no se consulta ni se expone contenido
 * del destino, incluidos `obsidian://` y los enlaces universales de Hebra.
 */
export async function getListLinks(config: LumbreConfig, listId: string): Promise<LumbreListLink[]> {
	return (await getListLinksResult(config, listId)).links;
}

/** Como `getListLinks`, con el `spaceId` del store de la lista (ausente o null = personal / servidor viejo). */
export async function getListLinksResult(
	config: LumbreConfig,
	listId: string
): Promise<{ spaceId: string | null; links: LumbreListLink[] }> {
	const params = new URLSearchParams({ listId });
	const body = await request(config, `/api/list-links?${params.toString()}`);
	if (!body || typeof body !== 'object' || !Array.isArray((body as { links?: unknown }).links)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/list-links?listId=.');
	}
	const spaceId = (body as { spaceId?: unknown }).spaceId;
	return {
		spaceId: typeof spaceId === 'string' ? spaceId : null,
		links: (body as { links: LumbreListLink[] }).links
	};
}

function isListLink(
	value: unknown,
	listId: string,
	url: string,
	label: string,
	target: NonNullable<ReturnType<typeof parseListNoteUrl>>
): value is LumbreListLink {
	if (!value || typeof value !== 'object') return false;
	const link = value as Partial<LumbreListLink>;
	return (
		typeof link.id === 'string' &&
		link.listId === listId &&
		link.kind === target.kind &&
		link.targetKey === target.targetKey &&
		// PostgreSQL normaliza la columna UUID a minúsculas; targetKey conserva el texto enviado.
		(target.kind === 'obsidian' ||
			(typeof link.noteId === 'string' && link.noteId.toLowerCase() === target.noteId.toLowerCase())) &&
		link.url === url &&
		link.label === label &&
		typeof link.updatedAt === 'string'
	);
}

/** Escritura síncrona e idempotente de un vínculo de nota de Obsidian o Hebra. */
export async function linkListNote(config: LumbreConfig, input: ListNoteLinkInput): Promise<LinkListNoteResult> {
	const url = input.url.trim();
	const label = input.label.trim();
	const target = parseListNoteUrl(url);
	if (!target) throw new LumbreApiError('URL de Obsidian o Hebra inválida.');
	const body = await request(config, '/api/list-links', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			type: 'link',
			listId: input.listId,
			target: { kind: target.kind, ...(target.kind === 'hebra' ? { noteId: target.noteId } : {}), url, label }
		})
	});
	if (
		!body ||
		typeof body !== 'object' ||
		(body as { ok?: unknown }).ok !== true ||
		(body as { type?: unknown }).type !== 'link' ||
		(body as { listId?: unknown }).listId !== input.listId ||
		typeof (body as { deleted?: unknown }).deleted !== 'boolean' ||
		!isListLink((body as { link?: unknown }).link, input.listId, url, label, target)
	) {
		throw new LumbreApiError('Lumbre no confirmó el vínculo de lista (respuesta inesperada).');
	}
	return body as LinkListNoteResult;
}

/** Retirada síncrona e idempotente de un vínculo de nota de Obsidian o Hebra. */
export async function unlinkListNote(
	config: LumbreConfig,
	input: ListNoteLinkInput
): Promise<UnlinkListNoteResult> {
	const url = input.url.trim();
	const label = input.label.trim();
	const target = parseListNoteUrl(url);
	if (!target) throw new LumbreApiError('URL de Obsidian o Hebra inválida.');
	const body = await request(config, '/api/list-links', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			type: 'unlink',
			listId: input.listId,
			target: { kind: target.kind, ...(target.kind === 'hebra' ? { noteId: target.noteId } : {}), url, label }
		})
	});
	if (
		!body ||
		typeof body !== 'object' ||
		(body as { ok?: unknown }).ok !== true ||
		(body as { type?: unknown }).type !== 'unlink' ||
		(body as { listId?: unknown }).listId !== input.listId ||
		typeof (body as { deleted?: unknown }).deleted !== 'boolean' ||
		typeof (body as { removed?: unknown }).removed !== 'boolean'
	) {
		throw new LumbreApiError('Lumbre no confirmó la retirada del vínculo de lista (respuesta inesperada).');
	}
	return body as UnlinkListNoteResult;
}

/** Vínculo de una TAREA con una nota (`GET/POST /api/task-links`). `title` solo
 *  llega en la lectura por nota (`?kind=hebra&targetKey=`): es el de la tarea. */
export interface LumbreTaskLink {
	id: string;
	taskId: string;
	kind: string;
	/** UUID de Hebra; null para Obsidian. */
	noteId?: string | null;
	targetKey: string;
	url: string;
	label: string;
	updatedAt: string;
	title?: string;
}

/** Entrada de `link_task_note`/`unlink_task_note`. */
export interface TaskNoteLinkInput {
	taskId: string;
	url: string;
	label: string;
}

/** Tope de `targetKey` de Hebra en el servidor (`isValidHebraNoteTargetKey`). */
const MAX_TASK_TARGET_KEY_LENGTH = 300;

type NoteTaskLinkTarget =
	| { kind: 'obsidian'; targetKey: string }
	| { kind: 'hebra'; noteId: string; targetKey: string };
type FraguaTaskLinkTarget = { kind: 'fragua'; targetKey: string };
export type TaskLinkTarget = NoteTaskLinkTarget | FraguaTaskLinkTarget;

/**
 * Destino de un vínculo de TAREA a partir de la URL de la nota. Reutiliza la
 * validación de `parseListNoteUrl`, pero NO su `targetKey`: `/api/list-links`
 * identifica la nota por su uuid y `/api/task-links` por `note:<uuid>` (o por el
 * valor de `?target=` CON su ancla, porque una tarea puede enlazar a un punto
 * concreto de la nota). Contrato del servidor (repo `lumbre`, `be213282b`,
 * `routes/api/task-links/+server.ts` + `hebraListNoteId` + `isValidHebraNoteTargetKey`):
 *
 *  · `https://app.hebra.pro/note/<uuid>` EXACTA (sin query ni fragmento) →
 *    `targetKey = note:<uuid>`.
 *  · `hebra://note/<uuid>[?target=note:<uuid>[:heading:…|:block:…]]` → `targetKey`
 *    = el `target` (o `note:<uuid>`), con el prefijo `note:<uuid>` en minúsculas,
 *    como lo canoniza el servidor; el ancla se conserva tal cual.
 *  · `obsidian://…` → `targetKey` = la URL, sin `noteId`.
 *  · `https://app.fragua.pro/i/<clave>` → `kind: 'fragua'`, `targetKey` = la clave.
 *
 * Se envían SIEMPRE `noteId` y `targetKey` en Hebra: con la credencial de token
 * personal (la de este proceso stdio) el servidor los exige y no los deriva; con la
 * concesión OAuth los deriva de `url` y comprueba que cuadren. Estas formas valen
 * para las dos. Formas que SOLO valdrían con el token personal (una URL https con
 * `?target=`, o `hebra://` con otros parámetros) se rechazan aquí también, para que
 * el comportamiento no dependa de la credencial.
 */
function parseNoteTaskLinkTarget(raw: string): NoteTaskLinkTarget | null {
	// `parseListNoteUrl` ya rechaza saltos de línea, NUL y las formas https/hebra que el servidor no admite.
	const base = parseListNoteUrl(raw);
	if (!base) return null;
	if (base.kind === 'obsidian') return { kind: 'obsidian', targetKey: raw };
	const noteId = base.noteId;
	if (HEBRA_LIST_NOTE_URL.test(raw)) return { kind: 'hebra', noteId, targetKey: `note:${noteId}` };
	const url = new URL(raw);
	if (url.protocol !== 'hebra:') return null;
	const target = url.searchParams.get('target');
	if (target === null) return { kind: 'hebra', noteId, targetKey: `note:${noteId}` };
	if (!HEBRA_NOTE_TARGET.test(target) || target.length > MAX_TASK_TARGET_KEY_LENGTH) return null;
	return { kind: 'hebra', noteId, targetKey: target.replace(/^note:[^:]+/i, (prefix) => prefix.toLowerCase()) };
}

/** Clave de tarea de Fragua, la misma regla que `fraguaIssueKey` de la app de Lumbre. */
const FRAGUA_ISSUE_URL = /^https:\/\/app\.fragua\.pro\/i\/([A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8})$/;

/** `https://app.fragua.pro/i/<clave>` EXACTA (sin query, fragmento, barra final ni minúsculas). */
function parseFraguaTaskLinkTarget(raw: string): FraguaTaskLinkTarget | null {
	const key = FRAGUA_ISSUE_URL.exec(raw)?.[1];
	return key ? { kind: 'fragua', targetKey: key } : null;
}

/** Reconocedores de destino, por orden; añadir un destino nuevo es añadir uno aquí. */
const TASK_LINK_RECOGNIZERS: ReadonlyArray<(raw: string) => TaskLinkTarget | null> = [
	parseNoteTaskLinkTarget,
	parseFraguaTaskLinkTarget
];

/** Formas de URL que admite el vínculo de tarea; lo comparten el esquema de la tool y el error del cliente. */
export const TASK_LINK_URL_HELP =
	'URL inválida para una tarea: usa obsidian://…, https://app.hebra.pro/note/<uuid> exacta ' +
	'(sin query ni fragmento), hebra://note/<uuid>[?target=note:<uuid>[:heading:…|:block:…]] ' +
	'o https://app.fragua.pro/i/<clave> exacta (clave en mayúsculas, p. ej. LAC-324).';

export function parseTaskLinkTarget(raw: string): TaskLinkTarget | null {
	for (const recognize of TASK_LINK_RECOGNIZERS) {
		const target = recognize(raw);
		if (target) return target;
	}
	return null;
}

/** ¿Es un uuid de nota de Hebra (versión 1 a 8, variante RFC)? */
export function isHebraNoteId(raw: string): boolean {
	return HEBRA_NOTE_UUID.test(raw);
}

export interface LinkTaskNoteResult {
	ok: true;
	type: 'link';
	taskId: string;
	/** La tarea está archivada o cancelada; el vínculo se guardó igualmente. */
	archived: boolean;
	link: LumbreTaskLink;
}

export interface UnlinkTaskNoteResult {
	ok: true;
	type: 'unlink';
	taskId: string;
	archived: boolean;
	/** `false` es éxito idempotente: el vínculo ya no estaba registrado. */
	removed: boolean;
}

function taskNoteBody(type: 'link' | 'unlink', input: TaskNoteLinkInput, url: string, label: string) {
	const target = parseTaskLinkTarget(url);
	if (!target) {
		throw new LumbreApiError(TASK_LINK_URL_HELP);
	}
	return {
		target,
		body: JSON.stringify({
			type,
			taskId: input.taskId,
			target: { ...target, url, label }
		})
	};
}

function isTaskLink(
	value: unknown,
	taskId: string,
	url: string,
	label: string,
	target: TaskLinkTarget
): value is LumbreTaskLink {
	if (!value || typeof value !== 'object') return false;
	const link = value as Partial<LumbreTaskLink>;
	return (
		typeof link.id === 'string' &&
		link.taskId === taskId &&
		link.kind === target.kind &&
		link.targetKey === target.targetKey &&
		(!('noteId' in target) ||
			(typeof link.noteId === 'string' && link.noteId.toLowerCase() === target.noteId)) &&
		link.url === url &&
		link.label === label &&
		typeof link.updatedAt === 'string'
	);
}

/** Vínculo síncrono e idempotente de una tarea con una nota. Con la concesión OAuth `mcp` vale también
 *  una tarea de un espacio con `agentAccess`; con token personal (stdio) solo las del espacio personal
 *  (`findLinkableTask`) y una de espacio da 404. */
export async function linkTaskNote(config: LumbreConfig, input: TaskNoteLinkInput): Promise<LinkTaskNoteResult> {
	const url = input.url.trim();
	const label = input.label.trim();
	const { target, body: payload } = taskNoteBody('link', input, url, label);
	const body = await request(config, '/api/task-links', { method: 'POST', body: payload });
	const o = body as { ok?: unknown; type?: unknown; taskId?: unknown; archived?: unknown; link?: unknown } | null;
	if (
		!o ||
		typeof o !== 'object' ||
		o.ok !== true ||
		o.type !== 'link' ||
		o.taskId !== input.taskId ||
		typeof o.archived !== 'boolean' ||
		!isTaskLink(o.link, input.taskId, url, label, target)
	) {
		throw new LumbreApiError('Lumbre no confirmó el vínculo de tarea (respuesta inesperada).');
	}
	return o as unknown as LinkTaskNoteResult;
}

/** Retirada síncrona e idempotente de un vínculo de tarea; `removed:false` es un 200. */
export async function unlinkTaskNote(config: LumbreConfig, input: TaskNoteLinkInput): Promise<UnlinkTaskNoteResult> {
	const url = input.url.trim();
	const label = input.label.trim();
	const { body: payload } = taskNoteBody('unlink', input, url, label);
	const body = await request(config, '/api/task-links', { method: 'POST', body: payload });
	const o = body as { ok?: unknown; type?: unknown; taskId?: unknown; archived?: unknown; removed?: unknown } | null;
	if (
		!o ||
		typeof o !== 'object' ||
		o.ok !== true ||
		o.type !== 'unlink' ||
		o.taskId !== input.taskId ||
		typeof o.archived !== 'boolean' ||
		typeof o.removed !== 'boolean'
	) {
		throw new LumbreApiError('Lumbre no confirmó la retirada del vínculo de tarea (respuesta inesperada).');
	}
	return o as unknown as UnlinkTaskNoteResult;
}

async function readTaskLinks(config: LumbreConfig, params: URLSearchParams): Promise<LumbreTaskLink[]> {
	const body = await request(config, `/api/task-links?${params.toString()}`);
	const links = (body as { links?: unknown } | null)?.links;
	if (!body || typeof body !== 'object' || !Array.isArray(links)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/task-links.');
	}
	return links as LumbreTaskLink[];
}

/** `GET /api/task-links?taskId=`: 404 (el mismo texto siempre) si la tarea no es propia ni de un espacio con acceso de agente. */
export async function getTaskLinks(config: LumbreConfig, taskId: string): Promise<LumbreTaskLink[]> {
	return readTaskLinks(config, new URLSearchParams({ taskId }));
}

/**
 * `GET /api/task-links?kind=hebra&targetKey=<uuid>`: las tareas del llamante vinculadas a una nota
 * de Hebra. Una nota sin vínculos y un espacio sin permiso dan lo mismo (`[]`). `taskId` no puede
 * ir junto a estos dos (400 del servidor); este cliente tampoco los combina.
 */
export async function getTaskLinksOfNote(config: LumbreConfig, noteId: string): Promise<LumbreTaskLink[]> {
	return readTaskLinks(config, new URLSearchParams({ kind: 'hebra', targetKey: noteId.toLowerCase() }));
}

/** Evento de un calendario ICS suscrito (`events[]` de `/api/upcoming`). Título de TERCEROS. */
export interface UpcomingEvent {
	id: string;
	title: string;
	date: string;
	/** `HH:MM`, o `null` si es de día completo (o el trozo viene del día anterior). */
	time: string | null;
	allDay: boolean;
	continuedFromPrevDay?: boolean;
	continuesNextDay?: boolean;
	/** Solo con `continuedFromPrevDay`: hora de fin del evento original. */
	endTime?: string | null;
	color?: string | null;
}

/** Fila de tarea de `/api/upcoming` (`UpcomingTask` del servidor); `spaceId`/`spaceName` con varios stores o si es una tarea de espacio añadida al Hoy de un agente. */
export interface UpcomingTask {
	id: string;
	content: string;
	time: string | null;
	done: boolean;
	cancelled?: boolean;
	isHabit?: boolean;
	habitEmoji?: string | null;
	parentId?: string | null;
	parentContent?: string | null;
	spaceId?: string | null;
	spaceName?: string | null;
}

export interface UpcomingDay {
	date: string;
	tasks: UpcomingTask[];
	events: UpcomingEvent[];
}

/** Hábito de `?week=1` (`UpcomingHabit` del servidor): solo los campos que usa el formateador. */
export interface UpcomingHabit {
	id: string;
	name: string;
	done: number;
	planned: number;
	emoji?: string;
	kind?: 'registro' | 'cadencia' | 'contador';
	consistency?: { done: number; total: number };
	todayCount?: number;
	dailyGoal?: number;
	daysSince?: number | null;
	periodTotal?: number;
}

export interface UpcomingResponse {
	/** Hoy en la zona de la cuenta (`?days=`) o primer día de la semana (`?week=1`). */
	from: string;
	to?: string;
	week?: number;
	year?: number;
	days: UpcomingDay[];
	habits?: UpcomingHabit[];
	habitsSummary?: { total: number; doneToday: number };
}

/**
 * `GET /api/upcoming?days=N` (1..14) o `?week=1`. NO acepta `spaceId`, `from`, `to`,
 * `scope`, `date`, `week_of` ni `until` (400): la ventana empieza siempre en hoy.
 */
export async function getUpcoming(
	config: LumbreConfig,
	window: { days: number } | { week: true }
): Promise<UpcomingResponse> {
	const params = 'week' in window ? new URLSearchParams({ week: '1' }) : new URLSearchParams({ days: String(window.days) });
	const body = await request(config, `/api/upcoming?${params.toString()}`);
	const o = body as { from?: unknown; days?: unknown } | null;
	if (!o || typeof o !== 'object' || typeof o.from !== 'string' || !Array.isArray(o.days)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/upcoming.');
	}
	for (const day of o.days) {
		if (!day || typeof day !== 'object' || typeof (day as { date?: unknown }).date !== 'string') {
			throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/upcoming.');
		}
	}
	return body as UpcomingResponse;
}

/** Bloque de Horario de hoy (`blocks[]` de `/api/today?blocks=1`). */
export interface AgendaBlock {
	taskId: string;
	title: string;
	icon?: string | null;
	color?: string | null;
	startMs: number;
	endMs: number;
	/** Solo con varios stores. */
	spaceName?: string | null;
}

export interface BlockAgenda {
	/** `false` con el módulo Horario apagado. */
	enabled: boolean;
	/** Zona de la cuenta, IANA. */
	timezone: string;
	generatedAtMs: number;
	blocks: AgendaBlock[];
}

/** `GET /api/today?blocks=1`: los bloques de HOY que aún no han terminado (agenda «Ahora»). */
export async function getBlockAgenda(config: LumbreConfig): Promise<BlockAgenda> {
	const body = await request(config, '/api/today?blocks=1');
	const o = body as Partial<BlockAgenda> | null;
	if (
		!o ||
		typeof o !== 'object' ||
		typeof o.enabled !== 'boolean' ||
		typeof o.timezone !== 'string' ||
		!Array.isArray(o.blocks) ||
		o.blocks.some(
			(b) => !b || typeof b !== 'object' || typeof b.startMs !== 'number' || typeof b.endMs !== 'number'
		)
	) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/today?blocks=1.');
	}
	return body as BlockAgenda;
}

/**
 * Busca UNA tarea por `id` vía `GET /api/tasks?id=` (lookup directo, no
 * listado — ver ese endpoint en el repo principal) y la devuelve, o
 * `undefined` si no existe/no es del usuario del token. A diferencia del
 * viejo enfoque (barrer `scope=all` con `list_tasks` y filtrar aquí), este
 * endpoint busca entre TODAS las tareas vivas del usuario — de primer nivel
 * Y SUBTAREAS —, así que:
 *
 * - No hay tope de cuenta (antes una cuenta con más de 500 tareas vivas de
 *   primer nivel podía dar un falso "no existe" para un id real fuera de esa
 *   ventana; el lookup por `id` no pagina).
 * - Encuentra el id de una SUBTAREA, que `list_tasks`/`scope=all` nunca
 *   exponen — precondición para poder comprobar la existencia de una
 *   subtarea antes de completarla (ver `complete_subtask` en `index.ts`).
 *
 * `opts.includeArchived` reenvía `includeArchived=true`, la única excepción
 * a los filtros que normalmente ignora el lookup por id. Sin indicarlo, las
 * archivadas siguen sin aparecer (comportamiento histórico).
 *
 * La usan tanto `get_task` (para devolver la tarea completa, con sus
 * subtareas si las tiene) como el chequeo de existencia de las tools de
 * mutación (ver `requireTaskExists` en `index.ts`): un `taskId` mal
 * transcrito (bug real, ver la tarea que motiva este fichero) hoy se
 * encolaba igual y se perdía en silencio al drenar.
 */
export async function findTaskById(
	config: LumbreConfig,
	taskId: string,
	opts: { includeArchived?: boolean; notesQuery?: 'full' | 'length' | 'none' } = {}
): Promise<LumbreTask | undefined> {
	const params = new URLSearchParams({ id: taskId });
	if (opts.notesQuery) params.set('notes', opts.notesQuery);
	if (opts.includeArchived) params.set('includeArchived', 'true');
	const body = await request(config, `/api/tasks?${params.toString()}`);
	if (!Array.isArray(body)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?id=.');
	}
	return (body as LumbreTask[])[0];
}

/** Tope de ids por petición que impone `GET /api/tasks?ids=` en el servidor
 *  (ver su JSDoc en el repo principal) — `findTasksByIds` trocea por encima
 *  de esto en vez de mandar un `ids=` que el servidor rechazaría. */
const MAX_IDS_PER_REQUEST = 200;

/**
 * Busca VARIAS tareas de golpe vía `GET /api/tasks?ids=` (feature batch —
 * espejo de `findTaskById`, pero para un LOTE): UNA sola petición (o varias
 * en TROCEADO de `MAX_IDS_PER_REQUEST` si `ids` se pasa de ese tope, ver
 * abajo) → un `Map` por `id`, en vez de una `findTaskById` por cada
 * `taskId`/`subtaskId` a comprobar. Pensado tanto para `mutate_tasks`
 * (`index.ts`, existencia de todo el lote en una sola llamada de red — o
 * pocas, si se trocea) como para la FASE 2 de `list_tasks({notes:'auto'})`
 * (traer el texto íntegro solo de las notas que la fase 1 decidió íntegras,
 * ver `notesQuery`/el bloque de `list_tasks` en `index.ts`). Ids sin
 * coincidencia (no existen, ajenas al token, o repetidos) simplemente no
 * tienen entrada en el `Map` — el llamante lo distingue con `.get(id)` →
 * `undefined`, mismo criterio que `findTaskById` devolviendo `undefined`.
 * `ids: []` no llama a la red (`Map` vacío directo).
 *
 * `notesQuery` (mismo significado que `ListTasksInput.notesQuery`): sin
 * indicar, el servidor sirve notas completas (comportamiento de siempre) —
 * la fase 2 de `list_tasks` lo manda explícito (`'full'`) por claridad, pese
 * a que ya sea el default del servidor. `includeArchived` se usa en esa misma
 * fase cuando el listado inicial incluyó archivadas: sin propagarlo, una nota
 * de una tarea archivada desaparecería entre `notes=length` y `notes=full`.
 */
export async function findTasksByIds(
	config: LumbreConfig,
	ids: string[],
	opts: { notesQuery?: 'full' | 'length' | 'none'; includeArchived?: boolean } = {}
): Promise<Map<string, LumbreTask>> {
	if (ids.length === 0) return new Map();
	const map = new Map<string, LumbreTask>();
	for (let i = 0; i < ids.length; i += MAX_IDS_PER_REQUEST) {
		const chunk = ids.slice(i, i + MAX_IDS_PER_REQUEST);
		const params = new URLSearchParams({ ids: chunk.join(',') });
		if (opts.notesQuery) params.set('notes', opts.notesQuery);
		if (opts.includeArchived) params.set('includeArchived', 'true');
		const body = await request(config, `/api/tasks?${params.toString()}`);
		if (!Array.isArray(body)) {
			throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?ids=.');
		}
		for (const t of body as LumbreTask[]) map.set(t.id, t);
	}
	return map;
}

/**
 * Error uniforme para un `taskId`/`subtaskId` que no aparece entre las
 * tareas visibles del usuario — ver `assertTaskUsable`.
 *
 * El mensaje dice SOLO lo que este chequeo sabe de verdad: que el id no
 * salió en `GET /api/tasks?id=`. NO afirma que la tarea "no existe" a
 * secas — `findTaskById` (ver su JSDoc) filtra las tareas ARCHIVADAS
 * incluso pidiendo `includeDone=true`, así que un id de una tarea archivada
 * cae exactamente por esta misma rama, y "no existe" sería falso en ese
 * caso. Antes decía justo eso y empujaba a la hipótesis equivocada
 * ("¿se transcribió mal?"): dos sesiones dieron por hecho que unas tareas
 * NUNCA habían existido, cuando estaban archivadas. `includeArchived` ya se
 * puede pedir en `list_tasks`/`get_task`; el mensaje propone ese siguiente
 * paso sin afirmar que el id sea inexistente.
 */
export function taskNotFoundError(taskId: string): Error {
	return new Error(
		`El id ${taskId} no está entre las tareas (ni subtareas) que devuelve el servidor para este ` +
			'usuario. Puede que se transcribiera mal (resuélvelo de nuevo con list_tasks), que sea una ' +
			'subtarea (usa get_task sobre la tarea padre) o que esté ARCHIVADA: reintenta list_tasks/' +
			'get_task con includeArchived:true. No se ha encolado ninguna mutación.'
	);
}

/**
 * Error uniforme para un `listId` que no aparece entre los proyectos/áreas
 * vivos del usuario (`get_list`) — mismo criterio que `taskNotFoundError`:
 * dice SOLO lo que este chequeo sabe (no salió en `GET /api/tasks?includeLists=1`),
 * sin afirmar que "no existe" a secas, y propone el siguiente paso.
 */
export function listNotFoundError(listId: string): Error {
	return new Error(
		`El id ${listId} no está entre los proyectos/áreas que devuelve el servidor para este usuario. ` +
			'Puede que se transcribiera mal (resuélvelo de nuevo con list_lists) o que se haya borrado. ' +
			'No se ha encolado ninguna mutación.'
	);
}

/**
 * Error uniforme cuando `taskId` SÍ existe pero es una subtarea y la tool no
 * aplica ahí — ver `assertTaskUsable`.
 *
 * Solo lo ven ya las ops que siguen CERRADAS a una subtarea, así que el texto
 * nombra el motivo REAL de cada una (residencia) en vez del viejo «es de
 * residencia/agenda/edición»: desde que `op:"update"` acepta un `subtaskId`,
 * decir «edición» era falso y empujaba al modelo a rendirse en un caso que sí
 * funciona. Nombra OPS, no tools (2026-09-19): las nueve tools sueltas de
 * mutación individual ya no existen y citarlas mandaba al modelo a llamar
 * algo que no está en `tools/list`.
 *
 * `op` (25 sep 2026) elige el motivo: desde que `archive`
 * también se cierra a una subtarea (ver `TASK_TARGET_ALLOW_SUBTASK`), el
 * motivo de residencia ya no es el único. Sin `op`, o con `set_section`/
 * `move_to_list`, es el de residencia de siempre. La cola con lo que SÍ vale y
 * lo que NO es la misma para todas y tiene que coincidir con esa tabla y con
 * `add_attachment`.
 */
export function subtaskNotAllowedError(taskId: string, op?: string): Error {
	return new Error(
		`El id ${taskId} es de una SUBTAREA y esta operación no aplica ahí: ${subtaskRejectionReason(op)} ` +
			'Sobre la SUBTAREA sí valen las ops update (texto, notas, tags, prioridad, hora, deadline, ' +
			'reminders y recurrence), reschedule (darle fecha o quitársela con date:null), ' +
			'complete/complete_subtask, cancel, set_waiting, clear_waiting, unarchive, set_assignee y set_parent de ' +
			'mutate_tasks, delete de organize y la tool add_attachment. No valen move_to_list, ' +
			'set_section ni archive. No se ha encolado ninguna mutación.'
	);
}

/** Motivo de `subtaskNotAllowedError` según la op rechazada (docs/18 §2.5). */
function subtaskRejectionReason(op: string | undefined): string {
	if (op === 'archive') {
		return (
			'el archivado de una subtarea se hereda de su madre (docs/18-que-es-una-tarea.md §2.5, ' +
			'cascadas): archiva su tarea madre, cuyo id da get_task de la subtarea. unarchive sí vale, ' +
			'para arreglar una subtarea que ya esté archivada.'
		);
	}
	return (
		'una subtarea no tiene lista ni sección propias — vive en la checklist de su padre ' +
		'(docs/18-que-es-una-tarea.md §2.5, prohibidos en subtarea: `somedayListId`, `sectionId`). Si ' +
		'querías cambiar de lista o de sección lo que la contiene, resuelve el id de la tarea PADRE con ' +
		'get_task y opera sobre él; para sacarla de la checklist, set_parent con parentId:null ' +
		'(mutate_tasks).'
	);
}

/**
 * Error uniforme cuando `add_subtask` targetea una tarea que YA es una
 * subtarea (MC2 del audit de paridad, 23 sep 2026): el anidamiento es de UN
 * solo nivel («Naturaleza», docs/18-que-es-una-tarea.md §2.5: «subtarea →
 * padre, nunca subcadena»), una regla DISTINTA de la de residencia que
 * cierra `set_section`/`move_to_list` (por eso no reutiliza
 * `subtaskNotAllowedError`, que hablaría de lista/sección sin venir a
 * cuento). Hasta esa fecha el servidor la descartaba en SILENCIO (`break` en
 * el case `addSubtask` de `inbound-materialize.ts`) y aun así devolvía
 * `applied`; se corta aquí, ANTES de encolar, en vez de fiarse de ese
 * resultado — ver `buildBatchFromOps`.
 */
export function nestedSubtaskNotAllowedError(taskId: string): Error {
	return new Error(
		`El id ${taskId} es de una SUBTAREA: no se le pueden añadir subtareas propias — el anidamiento ` +
			'es de UN solo nivel (docs/18-que-es-una-tarea.md §2.5, «subtarea → padre, nunca subcadena»). ' +
			'Añade la subtarea nueva sobre la tarea PADRE (resuélvela con list_tasks/get_task). No se ha ' +
			'encolado ninguna mutación.'
	);
}

/**
 * Error uniforme cuando `set_section` targetea una tarea que no pertenece a
 * ningún proyecto o área (MC2 del audit de paridad, 23 sep 2026): una
 * sección solo existe DENTRO de una lista, así que asignarla —o quitarla— no
 * tiene destino. Hasta esa fecha el servidor la ignoraba en SILENCIO (`if
 * (!t.somedayListId) break` en el case `setSection` de
 * `inbound-materialize.ts`) y aun así devolvía `applied`; se corta aquí,
 * ANTES de encolar — ver `buildBatchFromOps`.
 */
export function taskWithoutListNotAllowedError(taskId: string): Error {
	return new Error(
		`La tarea ${taskId} no pertenece a ningún proyecto o área, así que no puede tener sección. ` +
			'Muévela primero con move_to_list (organize) y repite set_section. No se ha encolado ninguna ' +
			'mutación.'
	);
}

/**
 * Decide si una tool puede operar sobre `task` (YA resuelto por
 * `findTaskById`, o `undefined` si no existe): lanza `taskNotFoundError` si
 * no existe, o `subtaskNotAllowedError` si es una subtarea (`parentId`
 * informado) y `opts.allowSubtask` es `false` (default). Función PURA — sin
 * red — a propósito: separada de `requireTaskExists` (`index.ts`, el fino
 * wrapper que la conecta con `findTaskById`) para poder testear la matriz de
 * decisión (qué tool acepta/rechaza un `subtaskId`) sin mockear `fetch` — ver
 * `lumbre-client.test.ts`.
 *
 * `allowSubtask` (default `false`, code-review 🟠 — hallazgo tras la 1ª
 * versión de esta feature): ampliar `findTaskById` para que resuelva
 * subtareas (precondición de `complete_subtask`) dejaba, de rebote, que
 * CUALQUIER tool de mutación aceptara un `subtaskId`, incluidas las que
 * corromperían la ley de residencia escribiendo `somedayListId`/`sectionId`
 * en la fila de una subtarea.
 *
 * QUÉ CAMBIÓ (2026-09-04): aquella primera versión cerró las cuatro de golpe
 * («residencia/agenda/edición») apoyándose en que `task-ops.moveTask` no
 * tenía guard de `parentId`. Esa premisa YA NO ES CIERTA y el conjunto de
 * campos lo fija ahora un contrato normativo, no esta matriz:
 * `docs/18-que-es-una-tarea.md` §2.5 «Subtareas [DECIDIDO 2 sep 2026]»
 * PERMITE en una subtarea `content`, `notes`, `priority`, `time`, `date`,
 * `daypart`, `done`, `position`/`dayPosition` y tags, y PROHÍBE
 * `somedayListId`, `sectionId`, `reminders`, `deadline` y `recurrence`. Los
 * cinco campos de `update_task` son exactamente cinco de los permitidos, y
 * el guard de residencia vive HOY en la app (`src/lib/sync/task-ops.ts`:
 * `moveTask` solo adopta en la Bandeja si `src.parentId === undefined`,
 * `moveTaskToList` es no-op sobre una subtarea, `reconcileTaskInvariants`
 * solo repara primer nivel) — no aquí.
 *
 * La política, op por op (`TASK_TARGET_ALLOW_SUBTASK`, más abajo, es la tabla
 * viva; desde el 2026-09-19 no hay tools sueltas de mutación, solo ops de
 * `mutate_tasks`/`organize`, y `add_attachment` es la única tool que sigue
 * llamando a `requireTaskExists` por su cuenta):
 *  - `allowSubtask: true` — `complete`, `cancel`, `delete`,
 *    `complete_subtask`, `add_subtask` (no tocan residencia) y, desde
 *    2026-09-04, `update`: sus cinco campos son accidentales PERMITIDOS
 *    en subtarea (§2.5) y su camino en el servidor está medido como
 *    subtask-safe — `inbound-materialize.ts` case `'update'` solo escribe
 *    celdas (`editTaskContent`/`setTaskNotes`/`setTaskPriority`) y, para
 *    `time` sin día, llama a `moveTask` con `date !== null`, la rama que NO
 *    escribe `somedayListId`. También `reschedule`, SIN condición sobre el
 *    payload desde 2026-09-04 (ver más abajo).
 *    `get_task` ni siquiera pasa por aquí, pero acepta un `subtaskId` igual.
 *    Y, desde el 25 sep 2026, la tool `add_attachment` (ver
 *    `SUBTASK_ATTACHMENTS` en `tools/attachments.ts`): una subtarea es una
 *    tarea de pleno derecho y la app la acepta como destino de un adjunto.
 *  - `allowSubtask: false` (default) — `set_section` y `move_to_list`
 *    (escriben `sectionId`/`somedayListId`, PROHIBIDOS en subtarea por §2.5)
 *    y `archive` (ver `TASK_TARGET_ALLOW_SUBTASK`).
 *
 * `reschedule` estuvo CONDICIONADO al payload (sí con fecha, no con
 * `date: null`) mientras `task-ops.unscheduleTask` de la app no tuvo guard de
 * `parentId` y desagendar una subtarea le escribía `somedayListId` y le pisaba
 * `position`. Esa condición de salida se CUMPLIÓ: el guard entró en la app en
 * `a745235a` (desplegado; `unscheduleTask` abre con
 * `if (t.parentId !== undefined) { unscheduleSubtask(store, t); return; }`, y
 * `unscheduleSubtask` solo limpia fecha y hora). El guard vive en
 * `unscheduleTask` misma, que es la que llama el gemelo headless
 * `inbound-materialize.ts` —el camino que recorre una mutación del MCP—, no
 * solo la fachada cliente; por eso `reschedule` pasó a `true` a secas y se
 * retiraron `rescheduleSubtaskDecision`, `subtaskDecisionFor` y
 * `subtaskUnscheduleNotAllowedError`.
 *
 * Los dos cerrados por §2.5 lo están a propósito y en voz alta: hoy
 * `moveTaskToList` se los tragaría como no-op MUDO, así que este error es lo
 * único que le dice al modelo que no pasó nada.
 */
export function assertTaskUsable<T extends Pick<LumbreTask, 'parentId'>>(
	task: T | undefined,
	taskId: string,
	opts: SubtaskDecision = {}
): asserts task is T {
	if (!task) throw taskNotFoundError(taskId);
	if (!opts.allowSubtask && task.parentId) throw subtaskNotAllowedError(taskId, opts.op);
}

/**
 * Qué puede hacer una tool/op con un `subtaskId`: es lo que `assertTaskUsable`
 * recibe como `opts` y lo que pasa cada `requireTaskExists(...)` de
 * `index.ts`. Un objeto con nombre, y no un booleano suelto, porque
 * `{ allowSubtask: true }` en la llamada dice QUÉ decide ese flag y un `true`
 * pelado no.
 *
 * Tuvo también un `subtaskError` inyectable, que existía solo para el caso
 * condicional de `reschedule` (`date: null`); retirado el 2026-09-04 con él
 * — ver el JSDoc de `assertTaskUsable`. Hoy el rechazo es siempre
 * `subtaskNotAllowedError`.
 *
 * `op` (25 sep 2026) no decide nada: solo le dice a `subtaskNotAllowedError`
 * qué op se rechaza, para que nombre su motivo real (residencia, «esperando»
 * o archivado heredado de la madre).
 */
export interface SubtaskDecision {
	allowSubtask?: boolean;
	op?: string;
}

/** Tope de bytes crudos de un adjunto que `read_attachment` devuelve con su
 *  contenido (imagen, texto o PDF; 3,5 MiB): un base64 mayor no cabe en el
 *  contexto del modelo. Por encima NO hay recorte: solo metadata con el motivo. */
export const MAX_READABLE_ATTACHMENT_BYTES = Math.floor(3.5 * 1024 * 1024);

/** Tope de un adjunto de TEXTO (256 KiB), aparte del de imagen/PDF: un `.json`
 *  de 3,5 MiB son cerca de un millón de tokens de contexto. Por encima, solo
 *  metadata con el motivo, nunca un recorte. */
export const MAX_READABLE_TEXT_BYTES = 256 * 1024;

/** `charset` declarado en un `Content-Type` (minúsculas, sin comillas) o `null`. */
function declaredCharset(contentType: string): string | null {
	const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
	return match ? match[1]!.toLowerCase() : null;
}

/** Tipo que `read_attachment` sabe devolver: imagen, texto (UTF-8) o PDF. */
export type AttachmentKind = 'image' | 'text' | 'pdf';

/** Clasifica un `Content-Type` (con o sin parámetros) o `null` si no se lee.
 *  Texto: `text/*` (incluye csv y markdown), JSON, XML, YAML, TOML, NDJSON,
 *  JavaScript y cualquier sufijo `+json`/`+xml`. */
export function attachmentKindOf(contentType: string): AttachmentKind | null {
	const type = contentType.split(';')[0]!.trim().toLowerCase();
	if (type.startsWith('image/')) return 'image';
	if (type === 'application/pdf') return 'pdf';
	if (type.startsWith('text/')) return 'text';
	if (
		/\+(json|xml)$/.test(type) ||
		[
			'application/json',
			'application/xml',
			'application/yaml',
			'application/x-yaml',
			'application/toml',
			'application/x-ndjson',
			'application/javascript'
		].includes(type)
	) {
		return 'text';
	}
	return null;
}

/**
 * Adjunto consultado: tipo MIME (de la respuesta) + tamaño + `kind` si es
 * legible + contenido SOLO si cabe en `MAX_READABLE_ATTACHMENT_BYTES`
 * (imagen/PDF) o `MAX_READABLE_TEXT_BYTES` (texto).
 *
 * - `bytes` presente (imagen/PDF) o `text` (texto UTF-8 estricto): íntegro.
 * - `skipped: 'unsupported'`: tipo que no se lee; cuerpo NO descargado.
 * - `skipped: 'too-large'`: legible pero por encima del tope; cuerpo cancelado,
 *   `size` de `content-length` o `null` si no vino.
 * - `skipped: 'not-utf8'`: texto que declara un `charset` distinto de UTF-8
 *   (`charset`; cuerpo sin descargar) o que no decodifica como UTF-8.
 */
export interface DownloadedAttachment {
	contentType: string;
	size: number | null;
	kind?: AttachmentKind;
	charset?: string;
	bytes?: Buffer;
	text?: string;
	skipped?: 'unsupported' | 'too-large' | 'not-utf8';
}

/**
 * `GET /api/attachments/:id`: consulta un adjunto propio. Mismo token que el
 * resto (`Authorization: Bearer`); ese endpoint solo sirve el adjunto si
 * pertenece al dueño del token (anti-IDOR server-side, ver el endpoint en el
 * repo principal). No pasa por `request()` porque la respuesta no es JSON.
 * Solo se descarga el cuerpo si es imagen, texto o PDF dentro del tope (R7 del audit de
 * rendimiento: antes se bajaban hasta 25 MiB para devolver tipo y tamaño).
 * Timeout de `ATTACHMENT_TIMEOUT_MS` sobre toda la operación.
 */
export async function getAttachment(config: LumbreConfig, id: string): Promise<DownloadedAttachment> {
	return withTimeout(ATTACHMENT_TIMEOUT_MS, (signal) => getAttachmentOnce(config, id, signal));
}

async function getAttachmentOnce(
	config: LumbreConfig,
	id: string,
	signal: AbortSignal
): Promise<DownloadedAttachment> {
	const url = `${config.baseUrl.replace(/\/$/, '')}/api/attachments/${id}`;
	let res: Response;
	try {
		res = await fetch(url, { signal, headers: { authorization: `Bearer ${config.token}` } });
	} catch (err) {
		const cause = err instanceof Error ? err.message : String(err);
		throw new LumbreApiError(
			`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`
		);
	}
	if (!res.ok) {
		if (res.status === 401) {
			throw unauthorizedApiError(config);
		}
		if (res.status === 404) {
			throw new LumbreApiError(`Adjunto ${id} no encontrado (o no pertenece al dueño del token).`, 404);
		}
		if (res.status === 429) {
			throw new LumbreApiError('Demasiadas peticiones a Lumbre; espera un momento y reintenta.', 429);
		}
		throw new LumbreApiError(`Lumbre respondió ${res.status} al pedir el adjunto ${id}.`, res.status);
	}
	config.onAuthorized?.();
	const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
	const lengthHeader = res.headers.get('content-length');
	const declaredNumber = lengthHeader === null ? Number.NaN : Number(lengthHeader);
	const declared = Number.isFinite(declaredNumber) && declaredNumber >= 0 ? declaredNumber : null;

	const kind = attachmentKindOf(contentType);
	if (kind === null) {
		// No hay nada que mostrar: ni se lee el cuerpo.
		await res.body?.cancel().catch(() => undefined);
		return { contentType, size: declared, skipped: 'unsupported' };
	}
	// Un texto que declara otro `charset` no se decodifica ni se descarga: leerlo
	// como UTF-8 lo corrompería (o, peor, lo daría por bueno si los bytes casan).
	const charset = declaredCharset(contentType);
	if (kind === 'text' && charset !== null && !['utf-8', 'utf8'].includes(charset)) {
		await res.body?.cancel().catch(() => undefined);
		return { contentType, size: declared, kind, charset, skipped: 'not-utf8' };
	}
	const maxBytes = kind === 'text' ? MAX_READABLE_TEXT_BYTES : MAX_READABLE_ATTACHMENT_BYTES;
	if (declared !== null && declared > maxBytes) {
		await res.body?.cancel().catch(() => undefined);
		return { contentType, size: declared, kind, skipped: 'too-large' };
	}
	const bytes = await readBoundedBody(res, maxBytes);
	if (bytes === undefined) return { contentType, size: declared, kind, skipped: 'too-large' };
	if (kind === 'text') {
		try {
			// UTF-8 estricto: un byte inválido es "no decodifica", nunca U+FFFD.
			const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			return { contentType, size: bytes.length, kind, text };
		} catch {
			return { contentType, size: bytes.length, kind, skipped: 'not-utf8' };
		}
	}
	return { contentType, size: bytes.length, kind, bytes };
}

/**
 * Lee el cuerpo de una imagen con el tope `maxBytes`: la cuenta real mientras
 * llega (el `content-length` ya se miró antes, pero puede faltar o mentir).
 * Al pasarse se CANCELA el stream —no se sigue descargando algo que ya se ha
 * descartado— y devuelve `undefined`. Mantiene la defensa de memoria que tuvo
 * el tope de 25 MiB: con este conector en un VPS compartido (`http.ts`), el
 * tamaño de lo que se materializa no lo decide el otro lado de la conexión.
 */
async function readBoundedBody(res: Response, maxBytes: number): Promise<Buffer | undefined> {
	if (!res.body) return Buffer.alloc(0);
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

/**
 * `DELETE /api/attachments/:id`: retira un adjunto propio. El endpoint aplica
 * el borrado de metadata antes de responder y oculta por igual un id ajeno o
 * inexistente (404 anti-IDOR). Usa `request()` porque la respuesta sí es JSON
 * (`{ ok: true }`); solo especializa el 404 para que el modelo sepa que debe
 * volver a resolver el id desde `get_task`, sin afirmar si existía para otra
 * cuenta.
 */
export async function deleteAttachment(config: LumbreConfig, id: string): Promise<void> {
	let body: unknown;
	try {
		body = await request(config, `/api/attachments/${id}`, {
			method: 'DELETE',
			body: '{}'
		});
	} catch (err) {
		if (err instanceof LumbreApiError && err.status === 404) {
			throw new LumbreApiError(`Adjunto ${id} no encontrado (o no pertenece al dueño del token).`, 404);
		}
		throw err;
	}
	if (!body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
		throw new LumbreApiError('Lumbre no confirmó el borrado del adjunto (respuesta inesperada).');
	}
}

/** Metadata que devuelve `POST /api/attachments` al subir un adjunto —
 *  `createdAt` es epoch ms (a diferencia del resto de fechas del cliente,
 *  siempre ISO 8601: es lo que manda ESE endpoint, ver su JSDoc en el repo
 *  principal). */
export interface UploadedAttachment {
	id: string;
	taskId: string;
	filename: string;
	mime: string;
	size: number;
	storageKey: string;
	createdAt: number;
}

/**
 * Cabecera con el mime REAL del adjunto (`x-lumbre-content-type`) — MISMA
 * constante, mismo nombre, que `ATTACHMENT_CONTENT_TYPE_HEADER` en el repo
 * principal (`src/lib/attachment-upload-parse.ts:43`, leída en
 * `src/routes/api/attachments/+server.ts:177`; desplegado, comprobado contra
 * prod el 2026-08-27: `content-type: application/octet-stream` +
 * `x-lumbre-content-type: image/png` → 200 con `"mime":"image/png"`). Ver el
 * JSDoc de `uploadAttachment` para el porqué de mandar el mime aquí y no en
 * `Content-Type`.
 */
export const ATTACHMENT_CONTENT_TYPE_HEADER = 'x-lumbre-content-type';

/**
 * `POST /api/attachments?taskId=<uuid>`: sube los bytes de un fichero y lo
 * deja adjunto y ENLAZADO a esa tarea — a diferencia de `addTask`/`mutateTask`
 * (encolan, se aplican al sincronizar), este endpoint escribe la metadata al
 * CRDT él mismo antes de responder 200: cuando responde, el adjunto YA está
 * visible, sin esperar a ningún sync (ver `add_attachment` en `index.ts`).
 *
 * No pasa por `request()`: el cuerpo no es JSON (son los bytes crudos del
 * fichero) y la cabecera del nombre necesita ir URL-encodeada, nunca en la
 * query (acabaría en los access-logs). `Content-Type` viaja SIEMPRE fijo a
 * `application/octet-stream`, y el mime real de `input.mime` va aparte, en
 * `ATTACHMENT_CONTENT_TYPE_HEADER` — hasta 2026-08-26 `Content-Type` llevaba
 * el mime real (degradado a mano en `mimeForFilename` para los cuatro que
 * SvelteKit intercepta, ver abajo); desde que el servidor sabe leer
 * `x-lumbre-content-type` (comprobado contra prod, ver el JSDoc de la
 * constante) ya no hace falta esa degradación NI arriesgarse a que un mime
 * futuro que no esté en la lista cuele un 403 mudo: `application/octet-stream`
 * nunca es, por construcción, ninguno de los cuatro Content-Type que
 * `is_form_content_type` (`@sveltejs/kit` 2.66.0, `src/utils/http.js:93`,
 * llamada desde `src/runtime/server/respond.js:83`; el cuarto sale de
 * `src/runtime/form-utils.js:69`) intercepta ANTES de nuestro handler cuando
 * la petición no trae `Origin` (el caso de este MCP, que corre fuera del
 * navegador) — ese sigue siendo el guardarraíl real (ver el test que lo
 * comprueba en `lumbre-client.test.ts`), solo cambia DÓNDE viaja el mime.
 */
export async function uploadAttachment(
	config: LumbreConfig,
	input: { taskId: string; filename: string; mime: string; bytes: Buffer; store?: string }
): Promise<UploadedAttachment> {
	return withTimeout(ATTACHMENT_TIMEOUT_MS, (signal) => uploadAttachmentOnce(config, input, signal), true);
}

async function uploadAttachmentOnce(
	config: LumbreConfig,
	input: { taskId: string; filename: string; mime: string; bytes: Buffer; store?: string },
	signal: AbortSignal
): Promise<UploadedAttachment> {
	const params = new URLSearchParams({ taskId: input.taskId });
	if (input.store) params.set('store', input.store);
	const url = `${config.baseUrl.replace(/\/$/, '')}/api/attachments?${params.toString()}`;
	let res: Response;
	try {
		res = await fetch(url, {
			signal,
			method: 'POST',
			headers: {
				authorization: `Bearer ${config.token}`,
				'content-type': 'application/octet-stream',
				[ATTACHMENT_CONTENT_TYPE_HEADER]: input.mime,
				'x-lumbre-filename': encodeURIComponent(input.filename)
			},
			// `Buffer<ArrayBufferLike>` vs el `BodyInit` de los tipos DOM de fetch:
			// Buffer ES un Uint8Array en runtime (Node lo implementa así), el cast
			// es solo para el checker de tipos.
			body: input.bytes as unknown as BodyInit
		});
	} catch (err) {
		const cause = err instanceof Error ? err.message : String(err);
		throw new LumbreApiError(
			`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`
		);
	}

	const contentType = res.headers.get('content-type') ?? '';
	const body = contentType.includes('application/json')
		? await res.json().catch(() => null)
		: await res.text().catch(() => null);

	if (!res.ok) {
		if (res.status === 401) {
			throw unauthorizedApiError(config);
		}
		if (res.status === 404) {
			throw new LumbreApiError(extractMessage(body) ?? 'La tarea no existe, está borrada o archivada.', 404);
		}
		if (res.status === 413) {
			// DOS causas distintas (fichero > 25 MiB, o cuota agregada de la cuenta
			// agotada) — el servidor ya las distingue en su mensaje, así que se
			// propaga TAL CUAL en vez de generalizar a "demasiado grande".
			throw new LumbreApiError(
				extractMessage(body) ?? 'Lumbre rechazó el adjunto (413): demasiado grande, o cuota agotada.',
				413
			);
		}
		if (res.status === 429) {
			throw new LumbreApiError('Demasiadas peticiones a Lumbre; espera un momento y reintenta.', 429);
		}
		const detail = extractMessage(body) ?? (typeof body === 'string' ? body : JSON.stringify(body));
		throw new LumbreApiError(`Lumbre respondió ${res.status} al subir el adjunto: ${detail}`, res.status);
	}
	config.onAuthorized?.();

	if (!body || typeof body !== 'object' || typeof (body as { id?: unknown }).id !== 'string') {
		throw new LumbreApiError('Lumbre no confirmó la subida del adjunto (respuesta inesperada).');
	}
	return body as UploadedAttachment;
}

/** Permiso de subida de un solo uso que emite `POST /api/attachments/upload-permits`
 *  (contrato: `docs/82-permiso-subida-adjuntos.md` del repo principal). `permit`
 *  es un SECRETO: solo viaja en cabecera, nunca en URL, log ni error. */
export interface UploadPermit {
	permit: string;
	uploadUrl: string;
	method: string;
	expiresAt: string;
	maxBytes: number;
}

/**
 * `POST /api/attachments/upload-permits`: pide, con la credencial de la
 * concesión del MCP, un permiso de 10 min y un solo uso para que el AGENTE
 * suba un fichero local por `curl` sin pasar los bytes por el modelo (ver
 * `prepare_attachment_upload`). Pasa por `request()` (misma credencial que
 * `/api/tasks`, timeout y 401/429 ya mapeados). Los 400 y 404 se reescriben
 * aquí y NO se refleja el cuerpo del servidor en ningún error: la respuesta
 * 200 es la única que lleva el permiso, y ningún mensaje lo repite.
 */
export async function requestUploadPermit(config: LumbreConfig, taskId: string, store?: string): Promise<UploadPermit> {
	let body: unknown;
	try {
		body = await request(config, `/api/attachments/upload-permits${store ? `?store=${encodeURIComponent(store)}` : ''}`, {
			method: 'POST',
			body: JSON.stringify({ taskId })
		});
	} catch (err) {
		if (err instanceof LumbreApiError && err.status === 400) {
			throw new LumbreApiError('Lumbre rechazó la petición del permiso: el taskId no es un uuid válido.', 400);
		}
		if (err instanceof LumbreApiError && err.status === 404) {
			throw new LumbreApiError(
				`La tarea ${taskId} no existe, no es tuya o está borrada o archivada: no se puede pedir permiso de subida.`,
				404
			);
		}
		throw err;
	}
	const b = body as Partial<UploadPermit> | null;
	if (
		!b ||
		typeof b !== 'object' ||
		typeof b.permit !== 'string' ||
		!b.permit ||
		typeof b.uploadUrl !== 'string' ||
		!b.uploadUrl ||
		typeof b.expiresAt !== 'string' ||
		typeof b.maxBytes !== 'number'
	) {
		throw new LumbreApiError('Lumbre no devolvió un permiso de subida válido (respuesta inesperada).');
	}
	return {
		permit: b.permit,
		uploadUrl: b.uploadUrl,
		method: typeof b.method === 'string' ? b.method : 'POST',
		expiresAt: b.expiresAt,
		maxBytes: b.maxBytes
	};
}

/**
 * `POST /api/sync/flush`: fuerza el flush del sync ANTES de leer (bug:
 * ventana de debounce del persister — ver ese endpoint en el repo
 * principal). Cuerpo `{}` (la app exige Content-Type en mutaciones). Útil justo antes de un `listTasks` cuando importa
 * ver el estado más reciente posible; NO recupera cambios de un cliente que
 * esté offline y nunca los haya mandado por WS (límite server-side).
 */
export async function refreshSync(config: LumbreConfig): Promise<void> {
	const body = await request(config, '/api/sync/flush', { method: 'POST', body: '{}' });
	if (!body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
		throw new LumbreApiError('Lumbre no confirmó el flush del sync (respuesta inesperada).');
	}
}

// ── Fase 2: mutar una tarea existente (ver PHASE2.md) ──────────────────────

export type MutationKind =
	| 'complete'
	| 'update'
	| 'reschedule'
	| 'delete'
	| 'setSection'
	| 'moveToList'
	| 'cancel'
	| 'restore'
	| 'setWaiting'
	| 'clearWaiting'
	| 'addSubtask'
	| 'removeSection'
	| 'createSection'
	| 'createList'
	| 'setListKind'
	| 'nestList'
	| 'renameList'
	| 'removeList'
	| 'setListNotes'
	| 'closeProject'
	| 'reopenProject'
	| 'setProjectWhen'
	| 'setProjectDeadline'
	| 'registerHabit'
	| 'unregisterHabit'
	| 'createBrlEntry'
	| 'updateBrlEntry'
	| 'removeBrlEntry'
	// MC7 (2026-09-24, tarea 8eee8c72, decisión de David «solo el mínimo»):
	// visibilidad de tarea, saltar una ocurrencia de serie, y ciclo de vida de
	// hábito — ver `LifecycleMutationPayload`/`archiveTaskOp`/`materializeLifecycleMutation`
	// (`$lib/sync/lifecycle-inbound.ts` del repo principal).
	| 'archive'
	| 'unarchive'
	| 'skipOccurrence'
	| 'archiveHabit'
	| 'unarchiveHabit'
	| 'deleteHabit'
	// Anidar/desanidar una tarea (2026-09-25, encargo de David): ver
	// `SetParentMutationPayload`. Contrato descrito por la sesión de la app,
	// AÚN no en `main` de lumbre ni desplegado.
	| 'setParent'
	| 'setAssignee';

export interface CompleteMutationPayload {
	done: boolean;
}
export interface UpdateMutationPayload {
	content?: string;
	notes?: string;
	/** Reemplazo completo de tags propios. `[]` los quita; ausente no los toca. */
	tags?: string[];
	/** Nivel `1|2|3` (p1–p3), o `null` para quitar la prioridad (p4/ninguna).
	 *  El tool `update_task` traduce el `'p1'..'p4'` de cara al modelo a este
	 *  nivel antes de llamar aquí (ver `index.ts`). */
	priority?: 1 | 2 | 3 | null;
	/** Hora "HH:MM" (24h); si no hay día, se agenda hoy. `null` la quita. */
	time?: string | null;
	/** Regla ENTERA que sustituye a la actual (`setTaskRecurrence` de la app
	 *  reemplaza, no fusiona: la fusión con la regla vigente la hace
	 *  `mergeRecurrencePatch` antes de llegar aquí), o `null` para apagarla. */
	recurrence?: IngestRecurrence | null;
	/** Fecha límite (`YYYY-MM-DD`), independiente del día programado; `null` la
	 *  quita. Espejo, para una tarea existente, del `deadline` que ya admite
	 *  `add_task`/`/api/ingest` al crear (MC6, 2026-09-24). Vale también en una
	 *  SUBTAREA (`docs/18-que-es-una-tarea.md` §2.5, enmienda del 23 oct 2026). */
	deadline?: string | null;
	/** Offsets (minutos-antes de `time`) de los avisos de la tarea; `[]` los
	 *  quita, ausente no los toca. La app los normaliza (descarta lo que no
	 *  sea un entero ≥0, quita duplicados, ordena) con `normalizeReminders`
	 *  (`$lib/sync/mapping.ts` del repo principal) — este cliente NO repite esa
	 *  normalización, solo valida forma (`z.number().int().nonnegative()`),
	 *  para no copiar un tope (`MAX_REMINDER_OFFSET`) que puede cambiar sin
	 *  aviso en el otro repo. Valen también en una
	 *  SUBTAREA (§2.5, enmienda del 23 oct 2026). */
	reminders?: number[];
	/** Precondición: `content`/`notes` leídos. Si el texto de la app ya no coincide
	 *  (por bytes), la op no aplica nada y vuelve `conflict` (contrato de Lumbre, 14 oct 2026). */
	expectedContent?: string;
	expectedNotes?: string;
}
/** Entra en «esperando»: `until` (`YYYY-MM-DD`) OBLIGATORIA, es la fecha de
 *  reconsulta — el servidor la rechaza si no es estrictamente futura (compara
 *  en UTC, ver `validateMutationPayload` en el repo principal); este cliente
 *  solo valida el FORMATO, no esa regla de negocio. `for` (opcional) es texto
 *  libre de a quién o qué se espera; `null`/ausente no lo fija. */
export interface SetWaitingMutationPayload {
	until: string;
	for?: string | null;
}
/** Sale de «esperando». Sin campos, espejo de `RestoreMutationPayload`. */
export type ClearWaitingMutationPayload = Record<string, never>;
/** Cambia el tipo visible (`'area'|'project'`) de un proyecto o área
 *  EXISTENTE. `MutateTaskInput.taskId` transporta el `listId`, mismo criterio
 *  que `renameList`/`nestList`. */
export interface SetListKindMutationPayload {
	listKind: 'area' | 'project';
}
/** Registra una ocurrencia del hábito `MutateTaskInput.taskId` (el id del
 *  HÁBITO, no de una tarea) en `date`. `date` es OPCIONAL de cara al modelo
 *  (la app lo resolverá al HOY local del usuario cuando falte, pedido a la
 *  app el 2026-09-24 — hasta que lo despliegue, omitirlo falla server-side:
 *  `validateMutationPayload` rechaza un `date` ausente/inválido). */
export interface RegisterHabitMutationPayload {
	date?: string;
}
/** Deshace `registerHabit` (`MutateTaskInput.taskId` = id del hábito):
 *  `date` obligatoria; `eventId` (uuid de la mutación `registerHabit` que se
 *  deshace) retira solo ese evento de un hábito contador, y sin él se
 *  desmarca el día de un hábito binario (`validateLifecycleMutationPayload`,
 *  `lifecycle-mutation-validation.ts` del repo principal). */
export interface UnregisterHabitMutationPayload {
	date: string;
	eventId?: string;
}
/** Crea una sección en una lista (`MutateTaskInput.taskId` = id de la sección
 *  NUEVA, lo genera el llamante como en `createList`). Espejo de
 *  `validateMutationPayload` → `createSection` (`mutations.ts` del repo
 *  principal): `name` se recorta a 200 caracteres y no puede quedar vacío. */
export interface CreateSectionMutationPayload {
	listId: string;
	name: string;
}
export interface RescheduleMutationPayload {
	/** `YYYY-MM-DD`, o `null` para mandar la tarea a "Algún día"/Bandeja. */
	date: string | null;
}
export type DeleteMutationPayload = Record<string, never>;
/** Quita el tombstone de la tarea `MutateTaskInput.taskId` (la saca de la
 *  Papelera). Sin campos: `restore` del servidor valida el payload como `{}`. */
export type RestoreMutationPayload = Record<string, never>;
/** `section: "<nombre>"` mueve la tarea a esa sección (se crea si no existe)
 *  dentro de SU PROPIA lista/proyecto (resuelta client-side, no viaja aquí);
 *  `section: null` la saca de su sección. Espejo, para tareas existentes, del
 *  `section` que ya admite `addTask`/`/api/ingest` al crear una tarea. No
 *  aplica (se ignora en silencio) si la tarea no pertenece a ninguna lista. */
export interface SetSectionMutationPayload {
	section: string | null;
}
/** Mueve una tarea existente a otra lista de "Algún día" (lote 2 — identidad
 *  de listas): por `listId` ESTABLE (preferente, inmune a renames) o por
 *  `list` (nombre, se crea si no existe — mismo criterio que `list` en
 *  `add_task`/`/api/ingest`); `listId: null` explícito la desvincula de su
 *  lista actual. Manda solo uno de los dos campos (el tool `move_to_list`
 *  decide cuál según lo que reciba). */
export interface MoveToListMutationPayload {
	listId?: string | null;
	list?: string;
}
/** `cancelled: true` (default, ver `cancel_task` en `index.ts`) cancela la
 *  tarea; `false` la restaura (uncancel). Espejo de `CompleteMutationPayload`,
 *  pero para la marca `cancelledAt` (mutuamente excluyente con `completedAt`
 *  — la invariante la aplica la fachada del cliente de Lumbre al drenar, no
 *  este payload, que solo viaja tal cual hasta `/api/mutations`). */
export interface CancelMutationPayload {
	cancelled: boolean;
}
/** Subtareas a añadir a una tarea EXISTENTE (espejo, para tareas ya creadas,
 *  del `subtasks` que ya admite `addTask`/`/api/ingest` al crear). El
 *  servidor sanea cada texto (recorte a 500 caracteres, tope de 50 elementos —
 *  mismo criterio que `add_task.subtasks`). */
export interface AddSubtaskMutationPayload {
	subtasks: string[];
}
/** Borra (tombstone) una sección de lista — el ÚNICO `kind` cuyo objetivo NO
 *  es una tarea: `MutateTaskInput.taskId` transporta el `sectionId` (repetido
 *  aquí en el payload por forma; ver `remove_section` en `index.ts`). Sus
 *  tareas NUNCA se borran, solo pierden `sectionId` (quedan sueltas dentro de
 *  la misma lista). Espejo de `RemoveSectionPayload`
 *  (`$lib/server/repos/mutations.ts` en el repo principal). */
export interface RemoveSectionMutationPayload {
	sectionId: string;
}
/** Crea una lista de "Algún día" nueva (paridad UI↔MCP): `name` obligatorio,
 *  `color`/`icon` opcionales. El id REAL de la lista nueva viaja en
 *  `MutateTaskInput.taskId` (lo genera el llamante, ver `create_list` en
 *  `index.ts`), no aquí — mismo criterio que `removeSection` con
 *  `sectionId`, pero para una CREACIÓN en vez de un target existente. Espejo
 *  de `CreateListPayload` (`$lib/server/repos/mutations.ts` en el repo
 *  principal). */
export interface CreateListMutationPayload {
	name: string;
	color?: string | null;
	icon?: string | null;
	/** Tipo visible del contenedor nuevo (paridad UI↔MCP, 2026-09-24); ausente
	 *  = el default del servidor (`'project'`). Espejo de `SetListKindMutationPayload`. */
	listKind?: 'area' | 'project';
}
/** Fija (`parentId: uuid`) o quita (`parentId: null`) el padre de la lista
 *  `MutateTaskInput.taskId` — anida/desanida. Espejo de `NestListPayload`. */
export interface NestListMutationPayload {
	parentId: string | null;
}
/** Renombra la lista `MutateTaskInput.taskId`. Espejo de `RenameListPayload`. */
export interface RenameListMutationPayload {
	name: string;
}
/** Borra la lista `MutateTaskInput.taskId`. Sin campos — espejo de
 *  `RemoveListPayload`. */
export type RemoveListMutationPayload = Record<string, never>;
/** Contrato de `setListNotes` del servidor: reemplaza la nota de una
 * lista de "Algún día". `null` o una cadena vacía indican borrado; `revive:
 * true` restaura una nota borrada previamente. */
export interface SetListNotesMutationPayload {
	notes: string | null;
	revive?: boolean;
}
/** Ciclo de vida de proyecto (2026-10-08): el id de la lista viaja en
 *  `MutateTaskInput.taskId`. `closeProject` cierra todo el subárbol abierto;
 *  `reopenProject` (sin campos) reabre solo la lista nombrada. `null` quita el
 *  cuándo o la fecha límite. */
export interface CloseProjectMutationPayload {
	as: 'done' | 'cancelled';
}
export type ReopenProjectMutationPayload = Record<string, never>;
export interface SetProjectWhenMutationPayload {
	when: string | null;
}
export interface SetProjectDeadlineMutationPayload {
	deadline: string | null;
}
/** Crea una entrada de registro (BRL, add-on experimental): `date` el día al
 *  que pertenece y `entry` su texto —`- …` nota, `= …` pensamiento; sin
 *  marcador es una nota—. El id de la entrada nueva viaja en
 *  `MutateTaskInput.taskId` (lo genera el llamante, ver `add_brl_entry` en
 *  `index.ts`), no aquí — MISMO criterio que `createList`. `time` (`HH:MM`,
 *  24h) es OPCIONAL: para volcar apuntes tomados en papel a la hora que de
 *  verdad marcaban. Sin ella, el servidor la sella al encolar (hora del reloj
 *  si es el día en curso del usuario, sin hora si no). Espejo de
 *  `CreateBrlEntryPayload` (`$lib/server/repos/mutations.ts` en el repo
 *  principal). */
export interface CreateBrlEntryMutationPayload {
	date: string;
	entry: string;
	time?: string;
}
/** Reemplaza el texto de una entrada de registro existente. El símbolo forma
 *  parte del texto: mandar `= …` sobre una nota la convierte en pensamiento. */
export interface UpdateBrlEntryMutationPayload {
	entry: string;
}
/** Borra la entrada de registro `MutateTaskInput.taskId`. Sin campos. */
export type RemoveBrlEntryMutationPayload = Record<string, never>;

// ── MC7 (2026-09-24, tarea 8eee8c72): visibilidad, serie y ciclo de vida de
// hábito ─────────────────────────────────────────────────────────────────
//
// `archive`/`unarchive` (visibilidad, no ciclo de vida — docs/18 §4 del repo
// principal): `MutateTaskInput.taskId` es la TAREA. Un objetivo que no existe
// (o ya está borrado) es `noop` con el aviso `target-missing`; pedir el
// estado en el que ya está (archivar una archivada, desarchivar una viva) es
// `noop` SIN aviso — ver `materializeLifecycleMutation` en
// `$lib/sync/lifecycle-inbound.ts` del repo principal.
export type ArchiveMutationPayload = Record<string, never>;
export type UnarchiveMutationPayload = Record<string, never>;
/** Salta la ocurrencia de `date` (`YYYY-MM-DD`) de la serie `seriesId`, que
 *  tiene que ser la SEMILLA (`seriesId === id`, con regla, de primer nivel) —
 *  si no lo es, `noop` con el aviso `target-missing` citando `seriesId`.
 *  `MutateTaskInput.taskId` lleva la fila de la ocurrencia (`occurrenceId` de
 *  la op) o, sin ella, `seriesId`: esto último solo acierta con una ocurrencia
 *  sin mover de día (ver `translateOp` y el JSDoc de `MutateTasksOp`). */
export interface SkipOccurrenceMutationPayload {
	seriesId: string;
	date: string;
}
/** Ciclo de vida de un HÁBITO (`MutateTaskInput.taskId` = id del hábito, no
 *  de una tarea — mismo uso genérico de la columna que `registerHabit`). Sin
 *  campos, mismo criterio que `archive`/`unarchive`. */
export type ArchiveHabitMutationPayload = Record<string, never>;
export type UnarchiveHabitMutationPayload = Record<string, never>;
/** Borra (tombstone) el hábito `MutateTaskInput.taskId`. Sin campos — a
 *  diferencia de `delete` (tareas), no hay `restore` para un hábito borrado. */
export type DeleteHabitMutationPayload = Record<string, never>;

/**
 * Convierte la tarea `MutateTaskInput.taskId` en subtarea de `parentId`, o la
 * saca de su checklist con `parentId: null` (2026-09-25). Contrato tal como lo
 * describe la sesión de la app — todavía NO está en `main` de lumbre: las
 * reglas las aplica el SERVIDOR y este cliente no las repite (madre viva, de
 * primer nivel, no archivada ni borrada y distinta de la tarea; un solo nivel;
 * nada de deadline, recordatorios ni repetición en la tarea que se anida). Al
 * anidar pierde lista y sección y va al final de la checklist de la madre; al
 * desanidar queda en la lista de la madre, sin sección.
 */
export interface SetParentMutationPayload {
	parentId: string | null;
}

/** accountId de miembro activo o cadena vacía para desasignar. */
export interface SetAssigneeMutationPayload {
	assigneeId: string;
}

export interface MutateTaskInput {
	taskId: string;
	kind: MutationKind;
	payload:
		| CompleteMutationPayload
		| UpdateMutationPayload
		| RescheduleMutationPayload
		| DeleteMutationPayload
		| RestoreMutationPayload
		| SetSectionMutationPayload
		| MoveToListMutationPayload
		| CancelMutationPayload
		| SetWaitingMutationPayload
		| ClearWaitingMutationPayload
		| AddSubtaskMutationPayload
		| RemoveSectionMutationPayload
		| CreateListMutationPayload
		| SetListKindMutationPayload
		| NestListMutationPayload
		| RenameListMutationPayload
		| RemoveListMutationPayload
		| SetListNotesMutationPayload
		| CloseProjectMutationPayload
		| ReopenProjectMutationPayload
		| SetProjectWhenMutationPayload
		| SetProjectDeadlineMutationPayload
		| RegisterHabitMutationPayload
		| UnregisterHabitMutationPayload
		| CreateSectionMutationPayload
		| CreateBrlEntryMutationPayload
		| UpdateBrlEntryMutationPayload
		| RemoveBrlEntryMutationPayload
		| ArchiveMutationPayload
		| UnarchiveMutationPayload
		| SkipOccurrenceMutationPayload
		| ArchiveHabitMutationPayload
		| UnarchiveHabitMutationPayload
		| DeleteHabitMutationPayload
		| SetParentMutationPayload
		| SetAssigneeMutationPayload;
}

/**
 * `outcome` de `POST /api/mutations` (contrato del repo principal, ver el JSDoc
 * de esa ruta): `applied` cambió algo, `noop` se aplicó sin cambiar nada,
 * `not-found` el objetivo no existe en el store del usuario, `quarantined`
 * quedó RETENIDA por el cortacircuitos de borrado masivo (pendiente de
 * revisión en `/admin`, DR-F1 M3) y `queued` quedó aceptada pero sin
 * materializar por otro motivo (un fallo de ese ítem en el drenaje).
 *
 * `quarantined` es un valor NUEVO (commit `4e86db536`, 24 sep 2026): hasta
 * entonces `/api/mutations` la disfrazaba de `queued` y quien pedía borrar no
 * se enteraba de que su lote estaba retenido por seguridad, no simplemente
 * pendiente de un drenaje. `POST /api/batch` ya distinguía los dos casos en
 * su `materialization` (ver `DrainItemStatus`); esto alinea `/api/mutations`
 * (la vía de `mutateTask`, usada hoy por `mutate_brl`).
 */
export type MutationOutcome = 'applied' | 'noop' | 'not-found' | 'quarantined' | 'queued';

const MUTATION_OUTCOMES: readonly string[] = ['applied', 'noop', 'not-found', 'quarantined', 'queued'];

/** Lo que devuelve `mutateTask`. */
export interface MutateTaskResult {
	/** `undefined` solo si el servidor es anterior al campo (3 sep 2026) o
	 *  manda un valor que este cliente no conoce: la tool lo informa como
	 *  «encolada sin confirmar», nunca como aplicada. */
	outcome?: MutationOutcome;
	notices: string[];
}

/**
 * `POST /api/mutations`: encola UNA mutación y la app la drena en el servidor
 * en la misma petición. Devuelve el `outcome` real y los `notices` (MC1 del
 * audit de paridad: hasta el 23 sep 2026 se miraba solo `ok`, que significa
 * «validada y encolada», y un `not-found` salía como éxito).
 */
export async function mutateTask(config: LumbreConfig, input: MutateTaskInput): Promise<MutateTaskResult> {
	const body = await request(config, '/api/mutations', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(input)
	});
	if (!body || typeof body !== 'object' || (body as { ok?: unknown }).ok !== true) {
		throw new LumbreApiError('Lumbre no confirmó la mutación (respuesta inesperada).');
	}
	const outcome = (body as { outcome?: unknown }).outcome;
	return {
		...(typeof outcome === 'string' && MUTATION_OUTCOMES.includes(outcome)
			? { outcome: outcome as MutationOutcome }
			: {}),
		notices: readNotices(body)
	};
}

// ── BRL (add-on experimental): registro del día ────────────────────────────

/** Una entrada del registro tal y como la devuelve
 *  `GET /api/brl/:date?format=json`. `time` es `''` cuando la entrada nació sin
 *  hora (se captura para un día que no es hoy) — se pinta `--:--`. */
export interface LumbreBrlEntry {
	id: string;
	time: string;
	/** Texto CANÓNICO, con su marcador: `- …` nota, `= …` pensamiento. */
	entry: string;
}

/**
 * `GET /api/brl/:date?format=json`: entradas del registro de un día CON SU ID.
 *
 * Es la única forma de resolver el id que necesitan `update_brl_entry`/
 * `delete_brl_entry`: la representación por defecto de ese endpoint es la nota
 * completa en Markdown, que deliberadamente NO lleva ids (es la nota que lee el
 * usuario, no un formato de máquina). 403 si el add-on BRL está apagado en la
 * cuenta.
 */
export async function listBrlEntries(
	config: LumbreConfig,
	date: string
): Promise<LumbreBrlEntry[]> {
	const body = await request(config, `/api/brl/${date}?format=json`);
	if (!body || typeof body !== 'object' || !Array.isArray((body as { entries?: unknown }).entries)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/brl/:date.');
	}
	return (body as { entries: LumbreBrlEntry[] }).entries;
}

// ── Hábitos v2 (`GET /api/habits`, lectura) ─────────────────────────────────

/** Clase de un hábito (`docs/36-habitos-v2.md` del repo principal): `registro`
 *  (sí/no), `cadencia` (cada N días) o `contador` (N veces al día). */
export type LumbreHabitClass = 'registro' | 'cadencia' | 'contador';

/** Un hábito tal como viene en `GET /api/habits` (`StoreHabit` del repo
 *  principal, recortado a los campos que expone `list_habits`): id, nombre,
 *  clase y `archivedAt` (epoch ms, o ausente si sigue vivo). La ruta ya
 *  excluye los BORRADOS (`deletedAt`, tombstone real) — solo distingue
 *  vivo/archivado, que es lo que decide `includeArchived`. */
export interface LumbreHabit {
	id: string;
	nombre: string;
	clase: LumbreHabitClass;
	/** Objetivo semanal (veces por semana) de la clase `cadencia`; inerte en las demás. */
	cadencia?: number;
	/** Objetivo diario de la clase `contador`; `0`/ausente = sin objetivo. */
	dailyGoal?: number;
	archivedAt?: number;
}

/** Una ocurrencia de hábito (`StoreHabitLog` del repo principal, recortada):
 *  `date` (`YYYY-MM-DD`) y `habitId` para agrupar por hábito. Clase
 *  `contador`: cada incremento es SU PROPIA fila (mismo `habitId`+`date` se
 *  repite); `list_habits` no agrega, solo enseña las últimas por fecha. */
export interface LumbreHabitLogEntry {
	id: string;
	habitId: string;
	date: string;
}

/**
 * `GET /api/habits` (R9): `{ habits, habitLog }`; misma credencial que
 * `GET /api/tasks` y límite 120/min. `habitLog` ausente (servidor que no lo
 * manda) cae a `[]`, nunca un error: el listado sigue siendo útil sin las
 * últimas ocurrencias. Un 404 (app anterior a R9) da un error propio, sin
 * ruta alternativa.
 *
 * El conector NO llama a `/api/export` a propósito (2026-10-08): vuelca la
 * cuenta entera, más de lo que la conexión declara en su consentimiento.
 */
export async function listHabits(
	config: LumbreConfig
): Promise<{ habits: LumbreHabit[]; habitLog: LumbreHabitLogEntry[] }> {
	let body: unknown;
	try {
		body = await request(config, '/api/habits');
	} catch (err) {
		if (err instanceof LumbreApiError && err.status === 404) {
			throw new LumbreApiError(
				'Esta app de Lumbre no tiene la ruta de hábitos (/api/habits): actualízala o revisa LUMBRE_BASE_URL.',
				404
			);
		}
		throw err;
	}
	if (!body || typeof body !== 'object' || !Array.isArray((body as { habits?: unknown }).habits)) {
		throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/habits.');
	}
	const habitLogRaw = (body as { habitLog?: unknown }).habitLog;
	return {
		habits: (body as { habits: LumbreHabit[] }).habits,
		habitLog: Array.isArray(habitLogRaw) ? (habitLogRaw as LumbreHabitLogEntry[]) : []
	};
}

/** Traduce `'p1'..'p4'` (de cara al modelo) al nivel numérico que espera
 *  `/api/mutations`/`/api/batch` para `kind: 'update'`: `p4` = quitar la
 *  prioridad (`null`). Vive aquí (no en `index.ts`) porque `translateOp`
 *  (más abajo) también la necesita, y `lumbre-client.ts` no depende de
 *  `index.ts` (evita el ciclo). */
export function priorityToLevel(p: 'p1' | 'p2' | 'p3' | 'p4'): 1 | 2 | 3 | null {
	return p === 'p4' ? null : (Number(p[1]) as 1 | 2 | 3);
}

// ── Feature batch (`plan-batch.md`): N operaciones en UNA petición ─────────

/** Una op del `POST /api/batch` del servidor — espejo EXACTO de lo que acepta
 *  ese endpoint (ver su JSDoc en `src/routes/api/batch/+server.ts` del repo
 *  principal): `ingest` (crear, mismo shape que `AddTaskInput`) o `mutate`
 *  (mismo shape que `MutateTaskInput`). `runBatch` manda un array de estas. */
export type BatchOp =
	| { type: 'ingest'; task: AddTaskInput }
	| { type: 'mutate'; taskId: string; kind: MutationKind; payload: MutateTaskInput['payload'] };

/** Una entrada del informe que devuelve `POST /api/batch` — `index` es la
 *  posición DENTRO del array de `BatchOp` mandado (no del `ops` original de
 *  `mutate_tasks`: ver `originalIndexes` en `buildBatchFromOps`, que hace esa
 *  traducción). `id` es el `clientTaskId` (ingest) o el `taskId` (mutate). */
export interface BatchResultItem {
	index: number;
	type: 'ingest' | 'mutate' | 'unknown';
	/** «Validada y encolada», nada más: que se APLICÓ lo dice `materialization`. */
	ok: boolean;
	error?: string;
	id?: string;
	/** Qué pasó al drenarla en el servidor, solo en las `ok` (ver
	 *  `DrainItemStatus`). Ausente en un servidor anterior al campo. */
	materialization?: DrainItemStatus;
	/** Solo con `materialization: 'conflict'`: el texto que tiene la app ahora. */
	currentContent?: string;
	currentNotes?: string;
}

/**
 * Resultado del drenaje de una op de `/api/batch` (`DrainItemStatus` de
 * `$lib/server/sync/drain-report.ts` en el repo principal): `applied` cambió
 * algo, `noop` se aplicó sin cambiar nada, `failed` falló al aplicarse y la
 * fila queda reabierta para un drenaje posterior, `quarantined` la retuvo el
 * cortacircuitos de borrado masivo para revisión, `conflict` no aplicó nada
 * porque `expectedContent`/`expectedNotes` ya no coincidían con el texto de la app.
 */
export type DrainItemStatus = 'applied' | 'noop' | 'failed' | 'quarantined' | 'conflict';

/** Respuesta completa de `POST /api/batch`. */
export interface BatchResponse {
	results: BatchResultItem[];
	/** Avisos de la app para TODO el lote (un solo drenaje, ya deduplicados). */
	notices: string[];
}

/**
 * `POST /api/batch`: encola TODAS las `ops` de golpe (el servidor las valida
 * y encola una por una, éxito PARCIAL — una op inválida no tumba las demás,
 * ver el JSDoc del endpoint) y drena UNA sola vez. Espejo de `addTask`/
 * `mutateTask`, pero para un LOTE entero en vez de una operación suelta — es
 * la vía PREFERENTE para `mutate_tasks` (`index.ts`) cuando hay varias
 * operaciones seguidas: 1 petición + 1 drenaje en vez de N.
 *
 * Devuelve también los `notices` (MC1 del audit de paridad, 23 sep 2026:
 * hasta entonces se devolvía solo `results` y los avisos se perdían).
 */
export async function runBatch(config: LumbreConfig, ops: BatchOp[]): Promise<BatchResponse> {
	const body = await request(config, '/api/batch', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ops })
	});
	if (
		!body ||
		typeof body !== 'object' ||
		(body as { ok?: unknown }).ok !== true ||
		!Array.isArray((body as { results?: unknown }).results)
	) {
		throw new LumbreApiError('Lumbre no confirmó el batch (respuesta inesperada).');
	}
	return { results: (body as { results: BatchResultItem[] }).results, notices: readNotices(body) };
}

/**
 * Una operación de las tools de lote `mutate_tasks`/`organize`
 * (`tools/batch.ts`): discriminada por `op`, con las 16 variantes de
 * siempre — el reparto en dos tools (2026-09-19) no cambió ninguna forma, solo
 * quién las acepta (`TASK_OP_TOOL` en `tools/shared.ts`), más `restore`
 * (2026-09-24, sacar de la Papelera) y, MC6 (2026-09-24, paridad UI↔MCP):
 * `set_waiting`/`clear_waiting` (estado «esperando»), `register_habit`
 * (ocurrencia de un hábito) y `set_list_kind` (tipo visible de un proyecto o
 * área). Separado en un tipo
 * TS plano (sin
 * zod) para poder testear `buildBatchFromOps` sin depender del SDK de MCP —
 * los zod `discriminatedUnion` de `tools/batch.ts` producen valores
 * estructuralmente iguales a este tipo.
 */
export type MutateTasksOp =
	| ({ op: 'add_task' } & AddTaskInput)
	| { op: 'set_assignee'; taskId: string; assigneeId: string }
	| { op: 'complete'; taskId: string; done?: boolean }
	| { op: 'cancel'; taskId: string; cancelled?: boolean }
	/** Saca de la Papelera una tarea borrada (quita su tombstone). Su objetivo
	 *  NO es una tarea viva, así que no entra en la comprobación de existencia
	 *  (ver `TASK_TARGET_ALLOW_SUBTASK`): decide el servidor, `applied` o `noop`
	 *  con el aviso `restore-purged` si el GC ya purgó la fila. */
	| { op: 'restore'; taskId: string }
	| {
			op: 'update';
			taskId: string;
			content?: string;
			notes?: string;
			tags?: string[];
			priority?: 'p1' | 'p2' | 'p3' | 'p4';
			time?: string | null;
			/** `null` apaga la regla, también en una semilla ARCHIVADA (la app lo
			 *  resuelve antes de su guard de tarea viva). Un objeto es un cambio
			 *  PARCIAL: se fusiona con la regla actual (`mergeRecurrencePatch`). */
			recurrence?: RecurrencePatch | null;
			/** `null` la quita. Vale también en una SUBTAREA (`docs/18-que-es-una-
			 *  tarea.md` §2.5, enmienda del 23 oct 2026). */
			deadline?: string | null;
			/** `[]` los quita, ausente no los toca. Vale también en subtarea. */
			reminders?: number[];
			/** Franja "Más tarde" del Día: `'later'` la pone, `null` la quita
			 *  (`update-mutation-validation.ts` del repo principal). */
			daypart?: 'later' | null;
			/** Precondición de texto: ver `UpdateMutationPayload.expectedContent`. */
			expectedContent?: string;
			expectedNotes?: string;
	  }
	| { op: 'reschedule'; taskId: string; date: string | null }
	| { op: 'delete'; taskId: string }
	| { op: 'set_section'; taskId: string; section: string | null }
	| { op: 'move_to_list'; taskId: string; listId?: string | null; list?: string }
	/** Entra en «esperando» (MC6): `until` obligatoria (`YYYY-MM-DD`), el
	 *  servidor exige que sea estrictamente futura. `for` opcional. */
	| { op: 'set_waiting'; taskId: string; until: string; for?: string | null }
	/** Sale de «esperando» (MC6). Espejo de `restore`: sin más campos. */
	| { op: 'clear_waiting'; taskId: string }
	| { op: 'add_subtask'; taskId: string; subtasks: string[] }
	| { op: 'complete_subtask'; subtaskId: string; done?: boolean }
	| { op: 'remove_section'; sectionId: string }
	| {
			op: 'create_list';
			name: string;
			color?: string | null;
			icon?: string | null;
			/** Id (uuid) PRE-GENERADO por el llamante, opcional (code-review 🟠 #3b
			 *  — encadenado intra-lote): si viene, `translateOp` lo usa TAL CUAL
			 *  en vez de generar uno con `randomUUID()`, así el modelo puede
			 *  targetear ESA MISMA lista desde otra op del MISMO `mutate_tasks`
			 *  (p. ej. `move_to_list`/`nest_list` con ese `listId`, sin depender
			 *  de una llamada previa para conocerlo). Ausente → se genera como
			 *  hasta ahora (mismo criterio que la tool individual `create_list`).
			 *  Desde el fix del incidente 071553 (lote con `create_list` + N
			 *  `add_task` con ese `listId`, ver `planBatchPhases` más abajo), esto
			 *  TAMBIÉN habilita encadenar con un `add_task` del mismo lote: el
			 *  servidor materializa TODAS las ingestas antes que TODAS las
			 *  mutaciones (`src/routes/api/batch/+server.ts` en el repo principal),
			 *  así que un `add_task` con este `listId` en el MISMO array llegaría
			 *  con la lista aún inexistente si viajaran juntos en una sola petición;
			 *  el cliente lo detecta y parte la llamada en dos (mutaciones primero,
			 *  altas después) — transparente para quien escribe `ops`. */
			listId?: string;
			/** Tipo visible del contenedor nuevo (MC6); ausente = default del
			 *  servidor (`'project'`). */
			listKind?: 'area' | 'project';
			/** Espacio compartido donde nace (uuid); ausente = personal. */
			spaceId?: string;
			/** Madre; sin `spaceId` la lista nace en el espacio de la madre. */
			parentId?: string | null;
	  }
	| { op: 'nest_list'; listId: string; parentId: string | null }
	| { op: 'rename_list'; listId: string; name: string }
	| { op: 'remove_list'; listId: string }
	| { op: 'set_list_notes'; listId: string; notes: string | null; revive?: boolean }
	/** Ciclo de vida de un PROYECTO (2026-10-08). `close_project` cierra todo
	 *  el subárbol ABIERTO (subproyectos y tareas, `closeProjectOp` en la app);
	 *  `reopen_project` reabre SOLO el nombrado. El rechazo (Bandeja, área,
	 *  ya cerrado, fecha inválida…) vuelve como `noop` + aviso. `when`/
	 *  `deadline` `null` lo quitan. */
	| { op: 'close_project'; listId: string; as: 'done' | 'cancelled' }
	| { op: 'reopen_project'; listId: string }
	| { op: 'set_project_when'; listId: string; when: string | null }
	| { op: 'set_project_deadline'; listId: string; deadline: string | null }
	/** Cambia el tipo visible de un proyecto o área EXISTENTE (MC6);
	 *  `create_list.listKind` es su equivalente al CREAR. */
	| { op: 'set_list_kind'; listId: string; listKind: 'area' | 'project' }
	/** Registra una ocurrencia del hábito `habitId` en `date` (MC6). Su
	 *  objetivo NO es una tarea (es un hábito), así que no entra en la
	 *  comprobación de existencia — mismo criterio que `restore`, ver
	 *  `TASK_TARGET_ALLOW_SUBTASK`. `date` opcional: ver el JSDoc de
	 *  `RegisterHabitMutationPayload`. */
	| { op: 'register_habit'; habitId: string; date?: string }
	/** Deshace `register_habit` (mismo criterio de existencia: el objetivo es
	 *  un hábito). `date` obligatoria; `eventId` solo para un hábito contador. */
	| { op: 'unregister_habit'; habitId: string; date: string; eventId?: string }
	/** Crea una sección `name` en la lista `listId` (op de `organize`). `sectionId`
	 *  opcional (como `create_list.listId`): el id de la sección nueva; con él,
	 *  repetir la op no duplica. Sin él lo genera `translateOp`. */
	| { op: 'create_section'; listId: string; name: string; sectionId?: string }
	/** Archiva/desarchiva una TAREA (MC7, tarea 8eee8c72): visibilidad, no
	 *  ciclo de vida — cruza con todos los estados (`done`/`cancelledAt` no se
	 *  tocan). Acepta el id de una SUBTAREA (`archivedAt` no es un campo
	 *  PROHIBIDO por `docs/18-que-es-una-tarea.md` §2.5; `archiveTaskOp`
	 *  archiva también sus subtareas cuando `taskId` es de primer nivel, sin
	 *  invariante que romper si `taskId` ya es una subtarea) — ver
	 *  `TASK_TARGET_ALLOW_SUBTASK`. Sin comprobación de existencia contra el
	 *  `GET /api/tasks` NORMAL (que excluye archivadas): `unarchive` casi
	 *  siempre targetea una archivada, y `archive` puede targetear una que ya
	 *  lo está, así que `runOpsBatch` repite la comprobación con
	 *  `includeArchived` cuando la primera no la encuentra (mismo mecanismo que
	 *  ya usaba `update` con `recurrence: null` sobre una semilla archivada,
	 *  CX7). Un objetivo inexistente (o ya en el estado
	 *  pedido) es `noop` — con aviso `target-missing` si no existe, sin aviso
	 *  si ya estaba así. */
	| { op: 'archive'; taskId: string }
	| { op: 'unarchive'; taskId: string }
	/** Salta la ocurrencia de `date` de la serie `seriesId` (MC7). `seriesId`
	 *  tiene que ser la SEMILLA (`seriesId === id`, con regla, de primer
	 *  nivel); si no lo es, `noop` con el aviso `target-missing` citando
	 *  `seriesId` — el servidor lo decide, este cliente NO comprueba de
	 *  antemano que `seriesId` sea una semilla válida (mismo criterio que
	 *  `register_habit`/`restore`: el objetivo no es una tarea de primer nivel
	 *  comprobable con `findTasksByIds`, ver `TASK_TARGET_ALLOW_SUBTASK`).
	 *
	 *  `occurrenceId` (opcional) = id de la FILA de la ocurrencia tal como la
	 *  devuelve `list_tasks`; `translateOp` lo manda como
	 *  `MutateTaskInput.taskId`, que la app pasa a `skipOccurrence` como
	 *  `occurrenceId` (`lifecycle-inbound.ts` del repo principal, `4eda45d`).
	 *  Es un UUID incluso en una ocurrencia generada (`deterministicUuid` de
	 *  `recur:<serie>:<fecha>`), y `/api/batch` rechaza un `taskId` que no lo
	 *  sea, así que se valida como `guid` igual que el resto de ids.
	 *
	 *  Sin `occurrenceId`, `translateOp` manda `taskId: seriesId`: la app lo
	 *  trata como ocurrencia "no movida" (`movedOccurrence` sale por
	 *  `occurrenceId === seed.id`), excluye `date` en la semilla y retira por su
	 *  cuenta la fila determinista de ESA fecha. Vale para una ocurrencia
	 *  FANTASMA o materializada en su día original. NO vale si la ocurrencia se
	 *  MOVIÓ de día: medido con `materializeLifecycleMutation`, excluye la
	 *  fecha pedida, la fila movida sigue ABIERTA en su día nuevo y la op
	 *  vuelve igualmente `applied` (la celda `recurrenceExcluded` de la semilla
	 *  sí cambió), así que el `applied` no delata el fallo. Con el id de esa
	 *  fila en `occurrenceId`, la app la localiza y la retira. */
	| { op: 'skip_occurrence'; seriesId: string; date: string; occurrenceId?: string }
	/** Ciclo de vida de un HÁBITO (MC7), mismo criterio que `register_habit`:
	 *  su objetivo NO es una tarea, así que no entra en la comprobación de
	 *  existencia. */
	| { op: 'archive_habit'; habitId: string }
	| { op: 'unarchive_habit'; habitId: string }
	/** Borra (tombstone) el hábito `habitId` (MC7, vive en `organize` junto al
	 *  resto de lo destructivo — a diferencia de `delete` sobre una tarea, no
	 *  hay `restore` para un hábito borrado). Mismo criterio de existencia que
	 *  `archive_habit`/`unarchive_habit`. */
	| { op: 'delete_habit'; habitId: string }
	/** Anida `taskId` bajo la tarea `parentId`, o la desanida con `null`
	 *  (2026-09-25, ver `SetParentMutationPayload`). `taskId` puede ser ya una
	 *  subtarea (es el caso de desanidar), así que entra en
	 *  `TASK_TARGET_ALLOW_SUBTASK` a `true`. De `parentId` el cliente solo
	 *  comprueba que exista, en la MISMA petición agrupada que los `taskId`
	 *  (`collectExistenceCheckIds`); el resto de reglas las decide el servidor. */
	| { op: 'set_parent'; taskId: string; parentId: string | null };

/**
 * `allowSubtask` por `op`, SOLO para las 11 variantes cuyo target es una
 * TAREA (`taskId`/`subtaskId`) — mismo criterio, MISMOS valores, que la
 * matriz que aplica `requireTaskExists` (ver el JSDoc de
 * `assertTaskUsable` para el porqué completo). Las ops de PROYECTO/ÁREA/SECCIÓN
 * (`remove_section`/`create_list`/`nest_list`/`rename_list`/`remove_list`/
 * `set_list_notes`, y desde 2026-10-08 `close_project`/`reopen_project`/
 * `set_project_when`/`set_project_deadline`) y
 * `add_task` NO están aquí: no targetean una tarea, así que no comprueban
 * existencia. La PRESENCIA de una clave es la señal de "esta op
 * necesita comprobación de existencia" (ver `collectExistenceCheckIds`/
 * `buildBatchFromOps`).
 *
 * Quién decide cada valor: el contrato `docs/18-que-es-una-tarea.md` §2.5
 * («Subtareas [DECIDIDO 2 sep 2026]»), no esta tabla — una op vale sobre una
 * subtarea si los campos que escribe están entre los ACCIDENTALES PERMITIDOS
 * ahí. `update` pasó a `true` el 2026-09-04 porque sus cinco campos
 * (`content`/`notes`/`tags`/`priority`/`time`) son cinco de los permitidos, y
 * `reschedule` ese mismo día (`date` también es de los permitidos) en cuanto
 * la app cerró su único agujero, el desagendar sin guard de `parentId` —
 * `task-ops.unscheduleTask`, arreglado en `a745235a`, ver `assertTaskUsable`.
 * `set_section` y `move_to_list` siguen en `false` porque escriben
 * `sectionId`/`somedayListId`, PROHIBIDOS. El porqué completo, con el camino
 * de servidor medido de cada una, en el JSDoc de `assertTaskUsable`.
 *
 * `restore` targetea una tarea y aun así NO está aquí, a propósito: su
 * objetivo es una tarea BORRADA, que `findTasksByIds` nunca devuelve, así que
 * la comprobación de existencia la rechazaría siempre. Viaja sin comprobar y
 * el servidor decide (`applied`, o `noop` + aviso `restore-purged`).
 *
 * MC6 (2026-09-24): `set_waiting`/`clear_waiting` entran a `true` — «esperando»
 * (`waitingUntil`/`waitingFor`) es un estado de tarea sin guard de `parentId`
 * en `waiting-ops.ts` (repo principal), ni prohibido por §2.5. `register_habit`
 * NO está aquí: su objetivo es un HÁBITO, no una tarea (mismo motivo que
 * `restore` para la comprobación de existencia, pero aquí porque el id ni
 * siquiera es de la tabla de tareas). `set_list_kind` tampoco: targetea un
 * proyecto/área, como `nest_list`/`rename_list`/`remove_list`.
 *
 * MC7 (2026-09-24, tarea 8eee8c72): `archive`/`unarchive` entran a `true` —
 * solo tocan `archivedAt` (visibilidad, docs/18 §4), que no está entre los
 * campos PROHIBIDOS en subtarea de §2.5, y `archiveTaskOp` no asume que
 * `taskId` sea de primer nivel (cascada a subtareas propias si las tiene, no
 * pasa nada si ella misma ya lo es). A diferencia de `restore`, SÍ comprueban
 * existencia — pero no basta con `findTasksByIds` normal, que excluye
 * archivadas: `archive`/`unarchive` (y `delete` sobre una archivada, MC7
 * también) la repiten con `includeArchived` cuando la primera búsqueda no la
 * encuentra —
 * ver `runOpsBatch` en `tools/batch.ts`. `skip_occurrence`/`archive_habit`/
 * `unarchive_habit`/`delete_habit` NO están aquí: la primera targetea una
 * SERIE (`seriesId`, no `taskId`/`subtaskId` — el servidor decide si es una
 * semilla válida), y las otras tres targetean un HÁBITO, mismo motivo que
 * `register_habit`.
 *
 * 25 sep 2026 (contrato de subtareas de pleno derecho, docs/18 §2.5): `archive`
 * pasa a `false`: su archivado se hereda de la madre (cascada de §2.5), no es
 * propio. `unarchive` sigue a `true`: es la vía para arreglar una subtarea ya
 * archivada. `set_waiting` pasó a `false` ese día y vuelve a `true` el 23 oct
 * 2026 (enmienda de §2.5: una subtarea admite todo salvo lista, sección y
 * subtareas propias). El rechazo nombra el motivo de cada op
 * (`subtaskNotAllowedError(taskId, op)`).
 *
 * `set_parent` (2026-09-25) entra a `true`: desanidar exige targetear una
 * subtarea. Anidar una que ya lo es (moverla a otra madre) lo decide el
 * servidor, no esta tabla. Su `parentId` no-null también se comprueba, pero
 * fuera de esta tabla (no es el objetivo de la op): lo añade
 * `collectExistenceCheckIds` y lo rechaza `buildBatchFromOps`.
 *
 * La tabla es la ÚNICA fuente de la decisión: la leen `buildBatchFromOps`
 * (para el `allowSubtask` que pasa a `assertTaskUsable`) y
 * `collectExistenceCheckIds` (solo por la PRESENCIA de la clave: qué ops
 * necesitan comprobación de existencia). Ninguna op depende ya del PAYLOAD;
 * si alguna volviera a depender, no se refina aquí a mano en cada consumidor
 * —eso es justo lo que abre un agujero por una superficie y no por la otra—
 * sino en una función compartida por las dos, como fue
 * `rescheduleSubtaskDecision` hasta el 2026-09-04.
 */
const TASK_TARGET_ALLOW_SUBTASK: Partial<Record<MutateTasksOp['op'], boolean>> = {
	complete: true,
	cancel: true,
	delete: true,
	add_subtask: true,
	complete_subtask: true,
	update: true,
	reschedule: true,
	set_section: false,
	move_to_list: false,
	set_waiting: true,
	clear_waiting: true,
	archive: false,
	unarchive: true,
	set_parent: true,
	set_assignee: true
};

/** `taskId`/`subtaskId` de una op que targetea una tarea, o `undefined` si es
 *  de lista/sección/creación (ver `TASK_TARGET_ALLOW_SUBTASK`). */
function targetIdOf(op: MutateTasksOp): string | undefined {
	if ('taskId' in op) return op.taskId;
	if ('subtaskId' in op) return op.subtaskId;
	return undefined;
}

/**
 * Ids que `mutate_tasks` debe resolver con `findTasksByIds` ANTES de mandar
 * el lote — deduplicados (varias ops pueden targetear la misma tarea). Pura,
 * sin red: separada de la llamada real para poder testearla sola.
 *
 * Incluye el `parentId` no-null de `set_parent`: así la madre se resuelve en
 * la MISMA petición agrupada que los objetivos, sin una petición por op.
 */
export function collectExistenceCheckIds(ops: MutateTasksOp[]): string[] {
	const ids = new Set<string>();
	for (const op of ops) {
		if (TASK_TARGET_ALLOW_SUBTASK[op.op] === undefined) continue;
		const id = targetIdOf(op);
		if (id !== undefined) ids.add(id);
		if (op.op === 'set_parent' && op.parentId !== null) ids.add(op.parentId);
	}
	return [...ids];
}

/**
 * Error de `set_parent` cuando la tarea madre no sale en la comprobación de
 * existencia (ni viva ni archivada, ver `runOpsBatch`). Solo cubre la
 * existencia: si la madre existe pero no vale como madre (subtarea,
 * archivada, la propia tarea…), la op viaja y el motivo lo da la app.
 */
export function parentNotFoundError(parentId: string): Error {
	return new Error(
		`set_parent: la tarea madre ${parentId} no está entre las tareas del usuario (mal transcrita o ` +
			'borrada; resuélvela con list_tasks). No se ha encolado ninguna mutación.'
	);
}

/** Tags de desarrollo (tarea 2db86c2d, 2026-09-24): el estado va como marca
 *  `@estado` al final de `content` (`skills/lumbre/references/
 *  development.md`), NUNCA como tag estructurado — un `#wip` en `tags` crea
 *  una ETIQUETA, no un estado, y el mecánico de este flujo (`lumbre-tagger`)
 *  lee la marca en `content`, no `tags`. Case-insensitive. */
const RESERVED_STATUS_TAGS = ['acked', 'wip', 'done', 'not-done'];

/** Tags de `tags` que colisionan con `RESERVED_STATUS_TAGS`, o `[]` si
 *  `tags` es `undefined` o ninguno colisiona. Pura — compartida por `add_task`
 *  (tool suelta, `tools/tasks.ts`) y las ops `add_task`/`update` de
 *  `mutate_tasks` (`localValidationError`, más abajo). */
export function reservedStatusTagsIn(tags: string[] | undefined): string[] {
	if (!tags) return [];
	return tags.filter((t) => RESERVED_STATUS_TAGS.includes(t.toLowerCase()));
}

/** Mensaje de rechazo para `reservedStatusTagsIn`, con los tags concretos que
 *  colisionaron (preservando cómo los escribió el llamante, no la forma
 *  normalizada). */
export function reservedStatusTagsError(tags: string[]): string {
	return (
		`tags: ${tags.join(', ')} no vale${tags.length > 1 ? 'n' : ''} ahí — el estado de desarrollo va como ` +
		'@marca al final de content, nunca en tags (crearía una etiqueta, no un estado).'
	);
}

/** Validación local (sin red) de una op, previa a la comprobación de
 *  existencia — mismos guards que hacían `update_task`/`move_to_list`
 *  ANTES de llamar a `requireTaskExists` en `index.ts` (ver esas tools):
 *  `update` necesita al menos un campo a cambiar; `move_to_list` necesita
 *  `listId` o `list`; `add_task`/`update` rechazan un tag de desarrollo en
 *  `tags` (tarea 2db86c2d). `null` si la op pasa (nada que reportar aquí). */
function localValidationError(op: MutateTasksOp): string | null {
	if (op.op === 'add_task' || op.op === 'update') {
		const reserved = reservedStatusTagsIn(op.tags);
		if (reserved.length > 0) return `${op.op}: ${reservedStatusTagsError(reserved)}`;
	}
	if (op.op === 'add_task') {
		const clash = somedayConflictError(op);
		if (clash !== null) return `add_task: ${clash}`;
	}
	if (op.op === 'update') {
		if (
			op.content === undefined &&
			op.notes === undefined &&
			op.tags === undefined &&
			op.priority === undefined &&
			op.time === undefined &&
			op.recurrence === undefined &&
			op.deadline === undefined &&
			op.reminders === undefined &&
			op.daypart === undefined
		) {
			return (
				'update: indica al menos un campo a cambiar (content, notes, tags, priority, time, ' +
				'recurrence, deadline, reminders o daypart).'
			);
		}
	}
	if (op.op === 'move_to_list' && op.listId === undefined && op.list === undefined) {
		return 'move_to_list: indica `listId` o `list` (la lista destino).';
	}
	return null;
}

/** `MutateTasksOp` → `BatchOp` — MISMA traducción, campo a campo, que
 *  construían las tools individuales para su `mutateTask`/`addTask` antes de
 *  retirarse (2026-09-19): cada rama de este `switch` es el equivalente de
 *  una de ellas. `create_list` usa el `listId` PRE-GENERADO
 *  por el llamante si vino (encadenado intra-lote), o genera uno con
 *  `randomUUID()` si no — ver el JSDoc de `MutateTasksOp['create_list']`. */
function translateOp(op: MutateTasksOp): BatchOp {
	switch (op.op) {
		case 'add_task': {
			const { op: _discard, ...task } = op;
			// `literal: true` SIEMPRE (tarea cd39f028, 2026-09-24, ver el JSDoc de
			// `AddTaskInput.literal`) — mismo forzado que `addTask` aplica a
			// `POST /api/ingest`, aquí para la vía `POST /api/batch`.
			return { type: 'ingest', task: { ...withoutFalseSomeday(task), literal: true } };
		}
		case 'set_assignee':
			return { type: 'mutate', taskId: op.taskId, kind: 'setAssignee', payload: { assigneeId: op.assigneeId } };
		case 'complete':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'complete',
				payload: { done: op.done ?? true }
			};
		case 'cancel':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'cancel',
				payload: { cancelled: op.cancelled ?? true }
			};
		case 'restore':
			return { type: 'mutate', taskId: op.taskId, kind: 'restore', payload: {} };
		case 'update':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'update',
				payload: {
					...(op.content !== undefined ? { content: op.content } : {}),
					...(op.notes !== undefined ? { notes: op.notes } : {}),
					...(op.tags !== undefined ? { tags: op.tags } : {}),
					...(op.priority !== undefined ? { priority: priorityToLevel(op.priority) } : {}),
					...(op.time !== undefined ? { time: op.time } : {}),
					// Ya fusionada con la regla vigente en `buildBatchFromOps`
					// (`mergeRecurrencePatch`), así que aquí es una regla entera o `null`.
					...(op.recurrence !== undefined ? { recurrence: op.recurrence as IngestRecurrence | null } : {}),
					...(op.deadline !== undefined ? { deadline: op.deadline } : {}),
					...(op.reminders !== undefined ? { reminders: op.reminders } : {}),
					...(op.daypart !== undefined ? { daypart: op.daypart } : {}),
					...(op.expectedContent !== undefined ? { expectedContent: op.expectedContent } : {}),
					...(op.expectedNotes !== undefined ? { expectedNotes: op.expectedNotes } : {})
				}
			};
		case 'reschedule':
			return { type: 'mutate', taskId: op.taskId, kind: 'reschedule', payload: { date: op.date } };
		case 'delete':
			return { type: 'mutate', taskId: op.taskId, kind: 'delete', payload: {} };
		case 'set_section':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'setSection',
				payload: { section: op.section }
			};
		case 'move_to_list':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'moveToList',
				payload: op.listId !== undefined ? { listId: op.listId } : { list: op.list! }
			};
		case 'set_waiting':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'setWaiting',
				payload: { until: op.until, ...(op.for !== undefined ? { for: op.for } : {}) }
			};
		case 'clear_waiting':
			return { type: 'mutate', taskId: op.taskId, kind: 'clearWaiting', payload: {} };
		case 'add_subtask':
			return {
				type: 'mutate',
				taskId: op.taskId,
				kind: 'addSubtask',
				payload: { subtasks: op.subtasks }
			};
		case 'complete_subtask':
			return {
				type: 'mutate',
				taskId: op.subtaskId,
				kind: 'complete',
				payload: { done: op.done ?? true }
			};
		case 'remove_section':
			return {
				type: 'mutate',
				taskId: op.sectionId,
				kind: 'removeSection',
				payload: { sectionId: op.sectionId }
			};
		case 'create_list':
			// `listId` PRE-GENERADO por el llamante (encadenado intra-lote, ver el
			// JSDoc de `MutateTasksOp['create_list']`) si vino; si no, uno nuevo —
			// MISMO criterio que la tool individual `create_list`.
			return {
				type: 'mutate',
				taskId: op.listId ?? randomUUID(),
				kind: 'createList',
				payload: {
					name: op.name,
					...(op.color !== undefined ? { color: op.color } : {}),
					...(op.icon !== undefined ? { icon: op.icon } : {}),
					...(op.listKind !== undefined ? { listKind: op.listKind } : {}),
					...(op.spaceId !== undefined ? { spaceId: op.spaceId } : {}),
					...(op.parentId !== undefined ? { parentId: op.parentId } : {})
				}
			};
		case 'nest_list':
			return {
				type: 'mutate',
				taskId: op.listId,
				kind: 'nestList',
				payload: { parentId: op.parentId }
			};
		case 'rename_list':
			return {
				type: 'mutate',
				taskId: op.listId,
				kind: 'renameList',
				payload: { name: op.name }
			};
		case 'remove_list':
			return { type: 'mutate', taskId: op.listId, kind: 'removeList', payload: {} };
		case 'set_list_notes':
			return {
				type: 'mutate',
				taskId: op.listId,
				kind: 'setListNotes',
				payload: {
					notes: op.notes,
					...(op.revive !== undefined ? { revive: op.revive } : {})
				}
			};
		case 'close_project':
			return { type: 'mutate', taskId: op.listId, kind: 'closeProject', payload: { as: op.as } };
		case 'reopen_project':
			return { type: 'mutate', taskId: op.listId, kind: 'reopenProject', payload: {} };
		case 'set_project_when':
			return { type: 'mutate', taskId: op.listId, kind: 'setProjectWhen', payload: { when: op.when } };
		case 'set_project_deadline':
			return {
				type: 'mutate',
				taskId: op.listId,
				kind: 'setProjectDeadline',
				payload: { deadline: op.deadline }
			};
		case 'set_list_kind':
			return {
				type: 'mutate',
				taskId: op.listId,
				kind: 'setListKind',
				payload: { listKind: op.listKind }
			};
		case 'register_habit':
			return {
				type: 'mutate',
				taskId: op.habitId,
				kind: 'registerHabit',
				payload: op.date !== undefined ? { date: op.date } : {}
			};
		case 'unregister_habit':
			return {
				type: 'mutate',
				taskId: op.habitId,
				kind: 'unregisterHabit',
				payload: { date: op.date, ...(op.eventId !== undefined ? { eventId: op.eventId } : {}) }
			};
		case 'create_section':
			// `taskId` = id de la sección nueva. Con `sectionId` del llamante, repetir
			// la op es idempotente (el servidor da `noop` si ya hay una fila con ese
			// id, `inbound-materialize.ts`); sin él se genera uno NUEVO en cada
			// traducción y repetir la op DUPLICA la sección.
			return {
				type: 'mutate',
				taskId: op.sectionId ?? randomUUID(),
				kind: 'createSection',
				payload: { listId: op.listId, name: op.name }
			};
		case 'archive':
			return { type: 'mutate', taskId: op.taskId, kind: 'archive', payload: {} };
		case 'unarchive':
			return { type: 'mutate', taskId: op.taskId, kind: 'unarchive', payload: {} };
		case 'skip_occurrence':
			// `taskId` envelope = fila de la ocurrencia si el modelo la da; si
			// no, `seriesId` (solo correcto para una ocurrencia sin mover, ver
			// el JSDoc del tipo `MutateTasksOp`).
			return {
				type: 'mutate',
				taskId: op.occurrenceId ?? op.seriesId,
				kind: 'skipOccurrence',
				payload: { seriesId: op.seriesId, date: op.date }
			};
		case 'archive_habit':
			return { type: 'mutate', taskId: op.habitId, kind: 'archiveHabit', payload: {} };
		case 'unarchive_habit':
			return { type: 'mutate', taskId: op.habitId, kind: 'unarchiveHabit', payload: {} };
		case 'delete_habit':
			return { type: 'mutate', taskId: op.habitId, kind: 'deleteHabit', payload: {} };
		case 'set_parent':
			return { type: 'mutate', taskId: op.taskId, kind: 'setParent', payload: { parentId: op.parentId } };
	}
}

/** Resultado de `buildBatchFromOps` — ver su JSDoc. */
export interface BuildBatchResult {
	/** Ops YA traducidas a `BatchOp`, listas para `runBatch`, en el MISMO
	 *  orden en que se mandan (índice de este array = índice que devolverá
	 *  `results` del servidor). */
	batchOps: BatchOp[];
	/** `originalIndexes[i]` = índice en el `ops` ORIGINAL (el que pasó el
	 *  modelo) del elemento `batchOps[i]` — la traducción entre el índice que
	 *  ve el servidor y el que tiene sentido reportar de vuelta al modelo. */
	originalIndexes: number[];
	/** Ops descartadas ANTES de mandar el batch (validación local o
	 *  existencia), con su índice en el `ops` ORIGINAL y el motivo — NUNCA
	 *  viajan en `batchOps` (no gastan cupo de rate-limit ni round-trip). */
	skipped: { index: number; error: string }[];
}

/**
 * Fusiona el cambio PARCIAL de regla que pide el modelo con la regla VIGENTE
 * de la tarea y devuelve la regla ENTERA que hay que mandar (la app la
 * sustituye completa: `setTaskRecurrence` no fusiona). Pura, sin red.
 *
 * Por qué existe (MC3 del audit de paridad, 23 sep 2026): mandar solo lo que
 * el modelo cambió borraba el resto, y sin `streak` la app desengancha el
 * hábito. Ahora un campo no enviado se conserva; se quita solo si el parche lo
 * pide de forma explícita (`null` en `byWeekday`/`until`/`count`,
 * `streak: false`, `mode: 'calendar'`).
 *
 * `current` distingue dos ausencias: `null` = la tarea no tiene regla (el
 * parche tiene que traer `freq`, y se usa tal cual) y `undefined` = no se sabe
 * (servidor anterior a exponer `recurrence`): ahí solo se acepta un parche con
 * `freq`, sabiendo que lo no enviado no se puede conservar.
 *
 * `byWeekday` se descarta si la regla resultante no es semanal de calendario:
 * la app lo ignora en ese caso, y dejarlo haría creer que sigue vigente.
 */
export function mergeRecurrencePatch(
	patch: RecurrencePatch,
	current: IngestRecurrence | null | undefined
): { rule: IngestRecurrence } | { error: string } {
	const base: RecurrencePatch = current ?? {};
	const merged: RecurrencePatch = { ...base, ...patch };
	const freq = merged.freq;
	if (freq === undefined) {
		return {
			error:
				current === undefined
					? 'no se pudo leer la regla actual de la tarea; manda la regla completa, con freq.'
					: 'la tarea no repite; para ponerle regla indica al menos freq.'
		};
	}
	const rule: IngestRecurrence = { freq };
	if (merged.mode === 'afterCompletion') rule.mode = 'afterCompletion';
	if (merged.interval !== undefined) rule.interval = merged.interval;
	if (
		merged.byWeekday !== undefined &&
		merged.byWeekday !== null &&
		merged.byWeekday.length > 0 &&
		freq === 'weekly' &&
		rule.mode !== 'afterCompletion'
	) {
		rule.byWeekday = merged.byWeekday;
	}
	if (merged.until !== undefined && merged.until !== null) rule.until = merged.until;
	if (merged.count !== undefined && merged.count !== null) rule.count = merged.count;
	if (merged.streak === true) rule.streak = true;
	return { rule };
}

/** Campos de `update` distintos de `recurrence` (ver CX7 en `buildBatchFromOps`). */
const UPDATE_EXTRA_FIELDS = [
	'content',
	'notes',
	'tags',
	'priority',
	'time',
	'deadline',
	'reminders',
	'daypart'
] as const;

/** Id de la semilla si `task` es una OCURRENCIA de una serie (su `seriesId`
 *  apunta a otra fila); `null` si es la semilla o no es de ninguna serie.
 *  Mismo criterio que `isSeriesOccurrence` en el repo principal. */
function seriesSeedIdOf(task: LumbreTask | undefined): string | null {
	const seriesId = task?.seriesId;
	return seriesId && seriesId !== task.id ? seriesId : null;
}

/**
 * Regla contra la que fusionar un parche parcial de `recurrence` sobre
 * `taskId` (CX6): la de su SEMILLA si es una ocurrencia y la semilla está en
 * `existing`, la de la propia fila en otro caso. Sin semilla legible (borrada)
 * se usa la de la fila: la app no escribe una regla nueva en una serie sin
 * semilla viva, así que el resultado no puede pisar nada.
 */
function currentSeriesRule(
	existing: Map<string, LumbreTask>,
	taskId: string
): IngestRecurrence | null | undefined {
	const row = existing.get(taskId);
	const seedId = seriesSeedIdOf(row);
	const seed = seedId === null ? undefined : existing.get(seedId);
	return seed !== undefined ? seed.recurrence : row?.recurrence;
}

/**
 * Ids de SEMILLA que `mutate_tasks` debe leer (con archivadas incluidas) antes
 * de `buildBatchFromOps` (CX6): los de las ocurrencias con un parche parcial
 * de `recurrence` cuya semilla no está ya en `existing`. Deduplicados.
 */
export function collectSeriesSeedIds(
	ops: MutateTasksOp[],
	existing: Map<string, LumbreTask>
): string[] {
	const ids = new Set<string>();
	for (const op of ops) {
		if (op.op !== 'update' || op.recurrence === undefined || op.recurrence === null) continue;
		const seedId = seriesSeedIdOf(existing.get(op.taskId));
		if (seedId !== null && !existing.has(seedId)) ids.add(seedId);
	}
	return [...ids];
}

/**
 * Núcleo PURO (sin red) de `mutate_tasks`: valida localmente cada op
 * (`localValidationError`) y, si targetea una tarea, comprueba su existencia
 * contra `existing` (`assertTaskUsable`, con el `allowSubtask` que le toque —
 * ver `TASK_TARGET_ALLOW_SUBTASK`); lo que pasa ambos filtros se traduce a
 * `BatchOp` (`translateOp`). Separado de la llamada real (`findTasksByIds` +
 * `runBatch`, en `index.ts`) para poder testearlo sin mockear `fetch` — mismo
 * patrón que `assertTaskUsable`/`lumbre-client.test.ts`.
 */
export function buildBatchFromOps(
	ops: MutateTasksOp[],
	existing: Map<string, LumbreTask>
): BuildBatchResult {
	const batchOps: BatchOp[] = [];
	const originalIndexes: number[] = [];
	const skipped: { index: number; error: string }[] = [];
	// Lo que una op ANTERIOR (aceptada) de esta misma llamada ya cambió sobre la
	// residencia de una tarea, para que `set_section` no se valide contra el
	// estado previo al lote: `set_parent` con madre la deja SIN lista
	// (`'none'`); `set_parent` con `null` la deja en lo que decida la app
	// (`'unknown'`: lista de la madre, o ninguna si la madre no tiene y la hija
	// tiene fecha), y en ese caso el servidor decide, no se rechaza de antemano.
	const residence = new Map<string, 'none' | 'unknown'>();

	ops.forEach((op, index) => {
		const localError = localValidationError(op);
		if (localError !== null) {
			skipped.push({ index, error: localError });
			return;
		}
		// `undefined` = la op no targetea una tarea (lista/sección/`add_task`):
		// no comprueba existencia. Mismo criterio, MISMA tabla, que
		// `collectExistenceCheckIds`.
		let allowSubtask = TASK_TARGET_ALLOW_SUBTASK[op.op];
		// Una subtarea que un `set_parent: null` anterior del lote saca a primer
		// nivel ya no lo es cuando llega su `set_section`.
		if (op.op === 'set_section' && residence.get(op.taskId) === 'unknown') allowSubtask = true;
		if (allowSubtask !== undefined) {
			const targetId = targetIdOf(op)!;
			try {
				assertTaskUsable(existing.get(targetId), targetId, { allowSubtask, op: op.op });
			} catch (err) {
				skipped.push({ index, error: err instanceof Error ? err.message : String(err) });
				return;
			}
		}
		// MC2 del audit de paridad (23 sep 2026): dos ramas del materializador de
		// la app descartan la op en SILENCIO y aun así devuelven `applied`
		// (`inbound-materialize.ts`, cases `setSection`/`addSubtask`) — se
		// rechaza aquí, ANTES de encolar, en los dos casos que el cliente ya
		// puede saber de antemano que no van a aplicarse (ver los JSDoc de
		// `taskWithoutListNotAllowedError`/`nestedSubtaskNotAllowedError`). No
		// toca la cola ni el drenaje: los sigue tratando tal como responden hoy.
		if (op.op === 'set_section') {
			const known = residence.get(op.taskId);
			const hasList = known === undefined ? !!existing.get(op.taskId)?.somedayListId : known === 'unknown';
			if (!hasList) {
				skipped.push({ index, error: taskWithoutListNotAllowedError(op.taskId).message });
				return;
			}
		}
		if (op.op === 'add_subtask' && existing.get(op.taskId)?.parentId) {
			skipped.push({ index, error: nestedSubtaskNotAllowedError(op.taskId).message });
			return;
		}
		// `set_parent`: de la madre solo se comprueba que exista (resuelta en la
		// misma petición que el objetivo, ver `collectExistenceCheckIds`). Que
		// valga como madre lo decide el servidor, con su motivo.
		if (op.op === 'set_parent' && op.parentId !== null && !existing.has(op.parentId)) {
			skipped.push({ index, error: parentNotFoundError(op.parentId).message });
			return;
		}
		// 23 oct 2026 (docs/18 §2.5, enmienda): una subtarea admite deadline, reminders,
		// recurrence y esperando; ya no hay guard de campos en `update`.
		// CX7: sobre una tarea ARCHIVADA la app solo aplica el apagado de la
		// regla (`clearArchivedSeedRecurrence`, antes de su guard de tarea
		// viva); el resto de campos del mismo `update` nunca se aplicaba y el
		// informe los daba por hechos. Se rechaza la op entera, nombrando los
		// campos, para que el modelo los mande aparte si la desarchiva.
		if (op.op === 'update' && op.recurrence === null) {
			const target = existing.get(op.taskId);
			const extra = UPDATE_EXTRA_FIELDS.filter((field) => op[field] !== undefined);
			if (target?.archivedAt && extra.length > 0) {
				skipped.push({
					index,
					error:
						`update: la tarea ${op.taskId} está archivada y sobre ella solo se aplica ` +
						`recurrence:null; manda recurrence:null a solas (sobran: ${extra.join(', ')}).`
				});
				return;
			}
		}
		// La app SUSTITUYE la regla entera en un `update`; el modelo manda un
		// cambio parcial. Se fusiona aquí con la regla VIGENTE, para que un
		// campo no enviado (`streak`, `byWeekday`…) no se pierda por omisión.
		// La vigente es la de la SEMILLA (CX6): la app escribe la regla de una
		// ocurrencia en toda su serie (`setSeriesRuleFromOccurrence`), y una
		// ocurrencia CERRADA conserva la copia de la regla que tenía al cerrarse.
		if (op.op === 'update' && op.recurrence !== undefined && op.recurrence !== null) {
			const merged = mergeRecurrencePatch(op.recurrence, currentSeriesRule(existing, op.taskId));
			if ('error' in merged) {
				skipped.push({ index, error: `update: ${merged.error}` });
				return;
			}
			batchOps.push(translateOp({ ...op, recurrence: merged.rule }));
			originalIndexes.push(index);
			return;
		}
		if (op.op === 'set_parent') residence.set(op.taskId, op.parentId === null ? 'unknown' : 'none');
		batchOps.push(translateOp(op));
		originalIndexes.push(index);
	});

	return { batchOps, originalIndexes, skipped };
}

// ── Reparto en dos fases (incidente 071553, 3 sep 2026) ─────────────────────
//
// `POST /api/batch` del repo principal mete las ops `ingest` y `mutate` en
// DOS colas separadas y drena SIEMPRE todas las `ingest` antes que TODAS las
// `mutate` (`materializeBatch`, `src/lib/server/sync/drain.ts` en ese repo;
// documentado en `src/routes/api/batch/+server.ts:69-76`). NO es un descuido:
// es una garantía DELIBERADA, en la dirección contraria — así una tarea creada
// y mutada en el MISMO lote funciona (la mutación siempre encuentra la tarea
// ya materializada). Esa misma garantía deja sin cubrir la pareja opuesta: un
// `create_list` seguido de un alta que depende de él. Con un solo
// `mutate_tasks` `[{op:'create_list',...}, ...N×{op:'add_task', listId: <esa
// lista>}]`, las altas se materializan con la lista TODAVÍA inexistente:
// `resolveInboundListId` devuelve `''` y la tarea nace SIN lista y con fecha
// de HOY (le ensucia el Día al usuario). Reordenar el array en el MCP no
// arregla nada — el servidor no mira ese orden, mira el TIPO de op — así que
// el arreglo va aquí: partir la llamada en DOS peticiones cuando (y SOLO
// cuando) hay esa dependencia.
//
// La pareja alta→mutación (la que SÍ cubre el servidor) no hace falta
// partirla porque hoy es INEXPRESABLE en `mutate_tasks`: un `add_task` no
// lleva id de cliente (`translateOp` manda `{type:'ingest', task}`; el id lo
// asigna el servidor y solo se conoce en la respuesta), y las 11 ops que
// targetean una tarea (`TASK_TARGET_ALLOW_SUBTASK`) comprueban su existencia
// contra el servidor ANTES de mandar el batch (`collectExistenceCheckIds` +
// `assertTaskUsable`, en `index.ts`) — una mutación sobre una tarea creada en
// el mismo lote ya se descarta ahí, con o sin este fix.

/** Una fase del reparto: sus `BatchOp` ya traducidas y, paralelo a ellas, el
 *  índice ORIGINAL (en el `ops` que pasó el modelo) de cada una — mismo
 *  criterio que `BuildBatchResult.originalIndexes`. */
export interface BatchPhase {
	ops: BatchOp[];
	originalIndexes: number[];
}

/** Resultado de `planBatchPhases` — ver su JSDoc. */
export interface BatchPhasePlan {
	/** `true` si hubo que partir (hay dependencia intra-lote por `listId`:
	 *  alguna op `ingest` referencia el `taskId` de un `create_list` del MISMO
	 *  array). `false` → una sola fase, comportamiento de siempre. */
	split: boolean;
	/** Fases en el orden en que hay que mandarlas. Sin partir, un único
	 *  elemento con TODAS las `batchOps` (mismas referencias que se pasaron). */
	phases: BatchPhase[];
	/** Por cada op `ingest` dependiente de un `create_list` del lote: su índice
	 *  ORIGINAL y el `listId` (= `taskId` del `createList`) del que depende.
	 *  Vacío si `split` es `false`. La usa `filterPhase2AfterPhase1` para
	 *  decidir, YA con el resultado real de la fase 1, qué altas se descartan. */
	dependents: { index: number; listId: string }[];
}

/**
 * Detecta si `batchOps` (YA traducidas, ver `buildBatchFromOps`) tiene
 * dependencia intra-lote — una op `ingest` cuyo `task.listId` coincide con el
 * `taskId` de una op `mutate`/`createList` del MISMO array — y, si la hay,
 * reparte `batchOps` en DOS fases (`mutate` primero, `ingest` después) en vez
 * de una. Pura, sin red: separada de la llamada real (`runBatch` × 1 o 2, en
 * `index.ts`) para poder testearla sin mockear `fetch`.
 *
 * Sin dependencia (incluida una op `ingest` con un `listId` de una lista YA
 * EXISTENTE, que no se crea en este lote): `split: false`, una sola fase con
 * `batchOps` tal cual — CERO cambio de comportamiento ni coste extra de red
 * frente a antes de este fix.
 *
 * Con dependencia: fase 1 = TODAS las ops `mutate` del lote (no solo los
 * `createList` de los que depende alguna alta: el resto de mutaciones viaja
 * igual, no hay motivo para retrasarlas), en su orden original; fase 2 = TODAS
 * las ops `ingest` del lote, en su orden original. Qué altas de la fase 2
 * sobreviven de verdad (una vez se sabe si su `createList` salió `ok`) lo
 * decide `filterPhase2AfterPhase1`, DESPUÉS de mandar la fase 1 — este
 * planificador no toca red, así que no puede saberlo todavía.
 */
export function planBatchPhases(batchOps: BatchOp[], originalIndexes: number[]): BatchPhasePlan {
	// `taskId` de cada `create_list` del lote — la lista que "nace" en esta
	// misma llamada.
	const createdListIds = new Set<string>();
	for (const op of batchOps) {
		if (op.type === 'mutate' && op.kind === 'createList') createdListIds.add(op.taskId);
	}

	const dependents: { index: number; listId: string }[] = [];
	if (createdListIds.size > 0) {
		batchOps.forEach((op, i) => {
			if (op.type === 'ingest' && op.task.listId && createdListIds.has(op.task.listId)) {
				dependents.push({ index: originalIndexes[i], listId: op.task.listId });
			}
		});
	}

	if (dependents.length === 0) {
		return { split: false, phases: [{ ops: batchOps, originalIndexes }], dependents: [] };
	}

	const mutatePhase: BatchPhase = { ops: [], originalIndexes: [] };
	const ingestPhase: BatchPhase = { ops: [], originalIndexes: [] };
	batchOps.forEach((op, i) => {
		const phase = op.type === 'mutate' ? mutatePhase : ingestPhase;
		phase.ops.push(op);
		phase.originalIndexes.push(originalIndexes[i]);
	});

	return { split: true, phases: [mutatePhase, ingestPhase], dependents };
}

/**
 * Segundo paso del reparto, YA con el resultado real de la fase 1 (`runBatch`
 * de `plan.phases[0].ops`): decide qué ops de la fase 2 (`plan.phases[1]`) se
 * mandan de verdad y cuáles se descartan por depender de un `create_list` que
 * NO salió `ok` — nunca se manda una alta huérfana con fecha de HOY (el
 * síntoma del incidente 071553). Pura, sin red: separada de `mutate_tasks`
 * para poder testearla sin mockear `fetch`. Con `plan.split` en `false`
 * devuelve todo vacío — no hay fase 2 que filtrar.
 *
 * El mensaje de cada descarte cita el índice ORIGINAL de la op `create_list`
 * causante (`ver el fallo de la op [N]`), para que el modelo pueda leer su
 * error concreto en el mismo informe sin tener que adivinar cuál era. Si DOS
 * `create_list` del lote comparten el mismo `listId` (raro, pero el schema no
 * lo impide), la promesa solo se da por cumplida si TODAS salieron `ok`; el
 * mensaje cita la que falló con el índice ORIGINAL más bajo — antes (code
 * review 🔴) un `Map` simple se quedaba con la ÚLTIMA, y podía citar una op
 * equivocada o dar la lista por creada con una hermana rota.
 */
export function filterPhase2AfterPhase1(
	plan: BatchPhasePlan,
	phase1Results: BatchResultItem[]
): { ops: BatchOp[]; originalIndexes: number[]; skipped: { index: number; error: string }[] } {
	if (!plan.split || plan.phases.length < 2) {
		return { ops: [], originalIndexes: [], skipped: [] };
	}
	const [phase1, phase2] = plan.phases;

	// `listId` → TODAS las entradas {índice ORIGINAL, ok} de los `create_list`
	// de la fase 1 que la prometen (normalmente una sola).
	const entriesByListId = new Map<string, { originalIndex: number; ok: boolean }[]>();
	phase1.ops.forEach((op, i) => {
		if (op.type === 'mutate' && op.kind === 'createList') {
			const entries = entriesByListId.get(op.taskId) ?? [];
			entries.push({ originalIndex: phase1.originalIndexes[i], ok: phase1Results[i]?.ok === true });
			entriesByListId.set(op.taskId, entries);
		}
	});

	const dependentListIdByIndex = new Map(plan.dependents.map((d) => [d.index, d.listId]));

	const ops: BatchOp[] = [];
	const originalIndexes: number[] = [];
	const skipped: { index: number; error: string }[] = [];
	phase2.ops.forEach((op, i) => {
		const origIndex = phase2.originalIndexes[i];
		const listId = dependentListIdByIndex.get(origIndex);
		if (listId !== undefined) {
			const entries = entriesByListId.get(listId) ?? [];
			const allOk = entries.length > 0 && entries.every((e) => e.ok);
			if (!allOk) {
				const firstFailing = entries
					.filter((e) => !e.ok)
					.sort((a, b) => a.originalIndex - b.originalIndex)[0];
				skipped.push({
					index: origIndex,
					error:
						`la lista ${listId} no se pudo crear en este lote` +
						(firstFailing !== undefined ? ` (ver el fallo de la op [${firstFailing.originalIndex}])` : '') +
						'; la tarea no se ha creado'
				});
				return;
			}
		}
		ops.push(op);
		originalIndexes.push(origIndex);
	});

	return { ops, originalIndexes, skipped };
}

/** El `create_list` que prometía un `listId` (agujero 🔴, code review sobre
 *  este mismo commit): índice ORIGINAL de la op y su error, cuando esa
 *  promesa se rompió ANTES de tocar red — forma inválida (`.strict()` la
 *  rechaza, p. ej. sin `name`) o validación local — así que ese `create_list`
 *  NUNCA llegó a `batchOps`/`planBatchPhases`, que solo ven lo que SOBREVIVIÓ
 *  al filtro. Ver `excludeIngestForBrokenListPromises`. */
export interface BrokenListPromise {
	index: number;
	error: string;
}

/**
 * Filtra de `batchOps` (recién traducidas por `buildBatchFromOps`, ANTES de
 * `planBatchPhases`) las ops `ingest` cuyo `task.listId` referencia un
 * `create_list` del MISMO lote que YA falló sin llegar a mandarse
 * (`brokenListIds`, ver `BrokenListPromise`) — nunca las manda, en NINGUNA
 * fase, y las reporta como fallo con su índice ORIGINAL, citando la op
 * `create_list` causante.
 *
 * El agujero que esto cierra (🔴, revisión sobre el commit que introdujo
 * `planBatchPhases`): ese planificador solo ve `batchOps`, que es la SALIDA
 * de `buildBatchFromOps` — un `create_list` descartado por forma inválida
 * (p. ej. `{op:'create_list', listId:'L'}` sin `name`) nunca entra ahí, así
 * que `planBatchPhases` no encontraba ninguna dependencia y el `add_task`
 * dependiente viajaba SOLO, en una única petición, con la lista inexistente
 * — exactamente el síntoma del incidente 071553, solo que disparado por un
 * `create_list` mal formado en vez de uno bien formado que aún no se ha
 * mandado. La promesa de un `listId` (que el lote pretende crear ESA lista)
 * la hace la FORMA de la op (`op:'create_list'`, con ese `listId`), no que
 * haya sobrevivido a la validación — así que este filtro corre ANTES,
 * sobre `batchOps`+`brokenListIds` (que el llamante construye a partir de
 * los descartes por forma y por validación local, ANTES de traducir), y dejar
 * a `planBatchPhases` la parte que SÍ puede resolver por red (fase 1).
 *
 * Pura, sin red: separada de `mutate_tasks` (`index.ts`, que construye
 * `brokenListIds`) para poder testearla sin mockear `fetch`.
 */
export function excludeIngestForBrokenListPromises(
	batchOps: BatchOp[],
	originalIndexes: number[],
	brokenListIds: Map<string, BrokenListPromise>
): { batchOps: BatchOp[]; originalIndexes: number[]; skipped: { index: number; error: string }[] } {
	if (brokenListIds.size === 0) {
		return { batchOps, originalIndexes, skipped: [] };
	}
	const filteredOps: BatchOp[] = [];
	const filteredIndexes: number[] = [];
	const skipped: { index: number; error: string }[] = [];
	batchOps.forEach((op, i) => {
		if (op.type === 'ingest' && op.task.listId) {
			const broken = brokenListIds.get(op.task.listId);
			if (broken !== undefined) {
				skipped.push({
					index: originalIndexes[i],
					error:
						`la lista ${op.task.listId} no se pudo crear en este lote ` +
						`(ver el fallo de la op [${broken.index}]); la tarea no se ha creado`
				});
				return;
			}
		}
		filteredOps.push(op);
		filteredIndexes.push(originalIndexes[i]);
	});
	return { batchOps: filteredOps, originalIndexes: filteredIndexes, skipped };
}
