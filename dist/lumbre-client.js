import { randomUUID } from 'node:crypto';
/** Error con el status HTTP adjunto, para poder dar mensajes específicos (401, 429…). */
export class LumbreApiError extends Error {
    status;
    code;
    constructor(message, status, code) {
        super(message);
        this.status = status;
        this.code = code;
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
function unauthorizedApiError(config) {
    config.onUnauthorized?.();
    if (config.authMode === 'oauth') {
        return new LumbreApiError('La autorización OAuth de Lumbre no es válida o fue revocada. Vuelve a conectar Lumbre desde tu cliente.', 401);
    }
    return new LumbreApiError('Token inválido o no configurado (LUMBRE_TOKEN). Consíguelo en Ajustes → email entrante de Lumbre.', 401);
}
/** Cuerpo de error `{ message }` que produce `error()` de SvelteKit, si acaso. */
function extractMessage(body) {
    if (body && typeof body === 'object' && 'message' in body) {
        const m = body.message;
        if (typeof m === 'string')
            return m;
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
async function withTimeout(ms, fn, isWrite = false) {
    const controller = new AbortController();
    let timedOut = false;
    let timer;
    const timeoutError = () => new LumbreApiError(`Lumbre no respondió en ${Math.round(ms / 1000)} s.` +
        (isWrite ? ' La escritura pudo aplicarse: compruébalo antes de reintentar.' : ''));
    const expired = new Promise((_, reject) => {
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
    }
    catch (err) {
        if (timedOut)
            throw timeoutError();
        throw err;
    }
    finally {
        clearTimeout(timer);
    }
}
async function request(config, path, init = {}) {
    const isWrite = init.method !== undefined && init.method.toUpperCase() !== 'GET';
    return withTimeout(REQUEST_TIMEOUT_MS, (signal) => requestOnce(config, path, init, signal), isWrite);
}
async function requestOnce(config, path, init, signal) {
    const url = `${config.baseUrl.replace(/\/$/, '')}${path}`;
    // `init.headers` puede ser objeto plano, `Headers` o array de pares: `Headers`
    // los normaliza (claves en minúscula, sin distinguir mayúsculas) y gana lo
    // que traiga el llamador.
    const headers = {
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
    let res;
    try {
        res = await fetch(url, { ...init, signal, headers });
    }
    catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new LumbreApiError(`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`);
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
        throw new LumbreApiError(`Lumbre respondió ${res.status}: ${detail}`, res.status, body?.code === 'not_found' ? 'not_found' : undefined);
    }
    config.onAuthorized?.();
    return body;
}
/** `notices` de una respuesta de la app: solo las cadenas, `[]` si no hay o
 *  si la forma no encaja (un servidor anterior no manda la clave). */
function readNotices(body) {
    const raw = body.notices;
    return Array.isArray(raw) ? raw.filter((n) => typeof n === 'string') : [];
}
/** Quita `someday: false` del alta: solo `true` viaja (ver `AddTaskInput.someday`). */
function withoutFalseSomeday(input) {
    if (input.someday !== false)
        return input;
    const { someday: _discard, ...rest } = input;
    return rest;
}
/** `someday: true` junto con `date`, `time` o `recurrence`: en el servidor
 *  prevalece la fecha/hora/regla (`ingest-enqueue.ts` fuerza `someday: false`
 *  con fecha y `parseIngestBodyObject` igual) y el "Algún día" se perdería en
 *  silencio. Se rechaza antes de mandar nada. `null` si no hay conflicto. */
export function somedayConflictError(input) {
    if (input.someday !== true)
        return null;
    const clash = [
        input.date !== undefined ? 'date' : null,
        input.time !== undefined ? 'time' : null,
        input.recurrence !== undefined ? 'recurrence' : null
    ].filter((f) => f !== null);
    if (clash.length === 0)
        return null;
    return (`someday: true no admite ${clash.join(', ')}: una fecha, hora o repetición sacan la tarea de ` +
        '"Algún día" y el servidor la ignoraría. Quita uno de los dos.');
}
/** `POST /api/ingest`: crea una tarea. La app la encola y la materializa en
 *  el servidor en la misma petición; los dispositivos la reciben al
 *  sincronizar. Devuelve los `notices` para que la tool se los cuente al
 *  modelo (MC1 del audit de paridad: antes se tiraban). `literal: true`
 *  SIEMPRE (tarea cd39f028, 2026-09-24, ver el JSDoc de `AddTaskInput.literal`):
 *  el llamante no lo controla, se fuerza aquí sin mirar `input`. Manda
 *  siempre un `clientTaskId` (el del llamante o `randomUUID()`) y lo devuelve
 *  como `taskId`: así reintentar con el mismo id no duplica la tarea. */
export async function addTask(config, input) {
    const taskId = input.clientTaskId ?? randomUUID();
    const body = await request(config, '/api/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...withoutFalseSomeday(input), clientTaskId: taskId, literal: true })
    });
    if (!body || typeof body !== 'object' || body.ok !== true) {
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
export async function listTasks(config, input) {
    const params = new URLSearchParams();
    const scope = input.scope ?? (input.listId ? 'all' : undefined);
    if (scope)
        params.set('scope', scope);
    if (input.days !== undefined)
        params.set('days', String(input.days));
    if (input.list && !input.listId)
        params.set('list', input.list);
    if (input.listId)
        params.set('listId', input.listId);
    if (input.spaceId)
        params.set('spaceId', input.spaceId);
    if (input.assignee)
        params.set('assignee', input.assignee);
    if (input.section)
        params.set('section', input.section);
    if (input.includeDone)
        params.set('includeDone', 'true');
    if (input.includeArchived)
        params.set('includeArchived', 'true');
    if (input.limit)
        params.set('limit', String(input.limit));
    if (input.notesQuery)
        params.set('notes', input.notesQuery);
    const qs = params.toString();
    let body;
    try {
        body = await request(config, `/api/tasks${qs ? `?${qs}` : ''}`);
    }
    catch (err) {
        // `?listId=` sin `includeLists` (servidor C5): una lista inexistente, borrada,
        // mal formada o de un espacio que esta credencial no ve responde el MISMO 404
        // «Lista no encontrada», nunca el listado general. Se traduce a «no existe»
        // sin distinguir los casos; cualquier otro 404 (URL base equivocada) sigue
        // siendo el error original.
        // `?assignee=` solo admite `me`: cualquier otro valor es 400 del servidor
        // («assignee inválido: "x" (usa: me)»). Se traduce a un mensaje claro.
        if (input.assignee && err instanceof LumbreApiError && err.status === 400 && /assignee/i.test(err.message)) {
            throw new LumbreApiError(`El servidor de Lumbre rechazó el filtro assignee="${String(input.assignee)}": solo admite "me" ` +
                '(las asignadas a quien consulta). Para otra persona no hay filtro: lista el espacio y mira asignado.', 400);
        }
        if (input.spaceId && isSpaceNotAccessible(err))
            throw spaceNotAccessibleError(input.spaceId, err);
        if (input.listId && isListNotFound(err)) {
            throw new LumbreApiError(`El listId ${input.listId} no está entre los proyectos/áreas que el servidor deja ver a esta ` +
                'credencial: no existe, se borró o es de un espacio sin acceso para agentes. Resuélvelo de ' +
                'nuevo con list_lists.', 404);
        }
        throw err;
    }
    if (!Array.isArray(body)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks.');
    }
    const tasks = body;
    // Falla cerrado con destino por espacio: una fila de otro destino (o sin
    // procedencia, que es lo que manda un servidor que ignoró `spaceId`) nunca se
    // presenta como de este espacio.
    if (input.spaceId)
        assertRowsInSpace(tasks, input.spaceId, 'tareas');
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
        throw new LumbreApiError('El servidor de Lumbre no confirmó el filtro assignee=me: sus tareas no traen assignedToMe ' +
            '(versión anterior a Lumbre fase 3 candidato 5, que no aplica ese filtro) o llegaron tareas no asignadas a ti. No se presenta el ' +
            'listado general como «asignadas a mí»; repite sin assignee.');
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
        let lists;
        try {
            ({ lists } = await getListCatalog(config, { notes: 'length' }));
        }
        catch {
            return tasks;
        }
        const named = lists.filter((l) => l.name.trim().toLowerCase() === wanted);
        const matches = named.filter((l) => l.spaceId);
        const personal = named.length - matches.length;
        if (personal === 0 && matches.length >= 2) {
            const where = (l) => (l.space?.name ?? l.spaceName ?? '').trim() || '(sin nombre)';
            const candidates = matches.map((l) => `"${l.name}" (listId: ${l.id}, espacio: ${where(l)})`).join('; ');
            throw new LumbreApiError(`El nombre de lista "${input.list}" es ambiguo entre espacios: coincide con ${matches.length} listas. ` +
                `Usa listId con una de ellas: ${candidates}.`);
        }
    }
    if (input.spaceId && tasks.length === 0) {
        // Vacío no distingue «espacio sin tareas» de «servidor que ignoró spaceId»:
        // solo se acepta si el catálogo autorizado confirma ese espacio.
        const { spaces } = await getListCatalog(config, { notes: 'length', spaceId: input.spaceId });
        if (!spaces?.some((space) => space.spaceId === input.spaceId)) {
            throw spaceNotConfirmedError(input.spaceId);
        }
    }
    else if ((input.listId || input.assignee) && tasks.length === 0 && (await getListCatalog(config, { notes: 'length' })).spaces === undefined) {
        throw new LumbreApiError('La API no confirmó soporte de espacios para el filtro pedido: respuesta vacía sin catálogo spaces. Actualiza Lumbre.');
    }
    if (input.spaceId && input.assignee && tasks.length > 0) {
        // `assignee=me` lo resuelve el servidor con el accountId de esta persona en ESTE
        // store. Se contrasta con los miembros que el catálogo da para el espacio.
        const { spaces } = await getListCatalog(config, { notes: 'length', spaceId: input.spaceId });
        const members = spaces?.find((space) => space.spaceId === input.spaceId)?.members;
        if (members && tasks.some((t) => !t.assigneeId || (t.assigneeId !== 'everyone' && !members.some((m) => m.accountId === t.assigneeId)))) {
            throw new LumbreApiError(`El servidor devolvió tareas asignadas a alguien que no es miembro del espacio ${input.spaceId}: ` +
                'no se presentan como «asignadas a mí».');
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
function withoutDuplicatedSubtasks(tasks) {
    const nested = new Set(tasks.flatMap((t) => (t.subtasks ?? []).map((s) => s.id)));
    return tasks.filter((t) => !(t.parentId && nested.has(t.id)));
}
/** UUID RFC 4122/9562 de una nota de Hebra (versiones 1 a 8, variante RFC),
 *  igual que `HEBRA_NOTE_ID_PATTERN` en `src/lib/links/hebra-note-id.ts` del
 *  repo `lumbre`. Las notas importadas del vault llevan UUID v5. */
const HEBRA_NOTE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Fuente del UUID de una nota de Hebra (sin anclas ni grupos), igual que `HEBRA_NOTE_ID_PATTERN`. */
const HEBRA_NOTE_ID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}';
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
export function parseListNoteUrl(raw) {
    if (raw.length > 2_048 || new TextEncoder().encode(raw).length > 2_048)
        return null;
    if (URL_LINE_BREAKS.test(raw))
        return null;
    // Postgres no admite un NUL en un `text`: el servidor lo rechaza en Hebra.
    if (raw.includes('\u0000'))
        return null;
    const https = HEBRA_LIST_NOTE_URL.exec(raw);
    if (https) {
        const noteId = https[1].toLowerCase();
        return { kind: 'hebra', noteId, targetKey: noteId };
    }
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        return null;
    }
    if (url.username || url.password)
        return null;
    if (url.protocol === 'obsidian:' && raw.length > 'obsidian://'.length) {
        return { kind: 'obsidian', targetKey: raw };
    }
    if (url.protocol === 'hebra:') {
        // Host de esquema no especial: `URL` conserva la caja; el servidor compara sin ella.
        if (url.hostname.toLowerCase() !== 'note' || url.port !== '' || url.hash !== '')
            return null;
        const match = HEBRA_LIST_NOTE_PATH.exec(url.pathname);
        if (!match)
            return null;
        const noteId = match[1].toLowerCase();
        const params = [...url.searchParams.entries()];
        if (params.length > 1 || (params.length === 1 && params[0][0] !== 'target'))
            return null;
        if (params.length === 1) {
            const targetMatch = HEBRA_NOTE_TARGET.exec(params[0][1]);
            if (!targetMatch || targetMatch[1].toLowerCase() !== noteId)
                return null;
        }
        return { kind: 'hebra', noteId, targetKey: noteId };
    }
    return null;
}
export async function getListCatalog(config, opts = {}) {
    const params = new URLSearchParams({ includeLists: '1' });
    if (opts.notes === 'length')
        params.set('notes', 'length');
    if (opts.spaceId)
        params.set('spaceId', opts.spaceId);
    const path = `/api/tasks?${params.toString()}`;
    let body;
    try {
        body = await request(config, path);
    }
    catch (err) {
        if (opts.spaceId && isSpaceNotAccessible(err))
            throw spaceNotAccessibleError(opts.spaceId, err);
        throw err;
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.lists)) {
        throw new LumbreApiError(`Lumbre devolvió una respuesta inesperada para ${path}.`);
    }
    const catalog = body;
    const spaces = catalog.spaces;
    if (opts.spaceId)
        assertRowsInSpace(catalog.lists, opts.spaceId, 'listas');
    const lists = catalog.lists.map((l) => {
        const space = spaces?.find((space) => space.spaceId === l.spaceId);
        const withSpace = space ? { ...l, space } : l;
        if (opts.notes !== 'length' || 'notesLength' in l)
            return withSpace;
        // App anterior a R6: calcula longitud sin mostrar el texto en el listado.
        const { notes, ...rest } = withSpace;
        return { ...rest, notes: null, ...(typeof notes === 'string' ? { notesLength: notes.trim().length } : {}) };
    });
    return { lists, spaces };
}
/** Mensaje de la app para un `spaceId` que esta credencial no puede leer
 *  (`SPACE_NOT_ACCESSIBLE_ERROR`): mal formado, inexistente, sin membresía o sin permiso de agente. */
function isSpaceNotAccessible(err) {
    return err instanceof LumbreApiError && err.status === 404 && /espacio no accesible/i.test(err.message);
}
function spaceNotAccessibleError(spaceId, cause) {
    const detail = cause instanceof LumbreApiError ? ` (${cause.message})` : '';
    return new LumbreApiError(`El espacio ${spaceId} no es legible para esta credencial: no existe, no eres miembro o su permiso ` +
        'para agentes está apagado (cada persona lo enciende espacio por espacio). Consulta los espacios ' +
        `con list_organizations o list_lists.${detail}`, 404);
}
function spaceNotConfirmedError(spaceId) {
    return new LumbreApiError(`La API no confirmó el espacio ${spaceId}: respuesta vacía y el catálogo autorizado no lo incluye ` +
        '(servidor anterior a las organizaciones, que ignora spaceId). No se presenta como un espacio vacío.');
}
/** Falla cerrado si alguna fila no trae el `spaceId` pedido (otro destino, Personal o sin procedencia). */
function assertRowsInSpace(rows, spaceId, what) {
    const bad = rows.filter((r) => r.spaceId?.toLowerCase() !== spaceId.toLowerCase());
    if (bad.length === 0)
        return;
    throw new LumbreApiError(`La API devolvió ${bad.length} de ${rows.length} ${what} que no son del espacio ${spaceId} ` +
        '(otro destino, o sin procedencia porque el servidor ignoró spaceId). No se muestran como de este espacio.');
}
/** Mantiene el contrato de array usado por existencia y resolución de referencias. */
export async function listLists(config, opts = {}) {
    return (await getListCatalog(config, opts)).lists;
}
/** Añade nombres y miembros solo a tareas compartidas. Personal no añade peticiones.
 * No recupera credenciales alternativas ni oculta un rechazo del catálogo. */
export async function describeTaskSpaces(config, tasks) {
    if (!tasks.some((t) => t.spaceId))
        return tasks;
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
function isListNotFound(err) {
    return (err instanceof LumbreApiError &&
        err.status === 404 &&
        (err.message.includes(LIST_NOT_FOUND_MESSAGE) || err.code === 'not_found'));
}
/**
 * Un solo proyecto o área con su nota ÍNTEGRA (R6: `GET /api/tasks?includeLists=1&listId=`),
 * o `null` si no existe. App nueva: 404 «Lista no encontrada» o code `not_found` → `null`;
 * cualquier otro 404 (URL base equivocada, app sin la ruta) es un error. App
 * anterior a R6: ignora `listId` y manda todas las listas; se filtra por id en
 * cliente. En ambos casos el llamador ve lo mismo.
 */
export async function getListById(config, listId) {
    const path = `/api/tasks?includeLists=1&listId=${encodeURIComponent(listId)}`;
    let body;
    try {
        body = await request(config, path);
    }
    catch (err) {
        if (err instanceof LumbreApiError && err.status === 404) {
            // Solo el 404 de «Lista no encontrada» significa «no existe» (`isListNotFound`).
            if (isListNotFound(err))
                return null;
            throw new LumbreApiError('La ruta /api/tasks respondió 404 sin el mensaje «Lista no encontrada»: ' +
                'puede ser un LUMBRE_BASE_URL equivocado o una app sin esa ruta. ' +
                'No se sabe si el listId existe.', 404);
        }
        throw err;
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.lists)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?includeLists=1&listId=.');
    }
    const lists = body.lists;
    const list = lists.find((l) => l.id === listId);
    if (!list)
        return null;
    const space = body.spaces?.find((space) => space.spaceId === list.spaceId);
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
export async function getListSections(config, listId, spaceId) {
    const params = new URLSearchParams({ listId, includeSections: '1' });
    if (spaceId)
        params.set('spaceId', spaceId);
    const path = `/api/tasks?${params.toString()}`;
    const body = await request(config, path);
    const sections = body?.sections;
    if (!Array.isArray(sections)) {
        throw new LumbreApiError(`Lumbre devolvió una respuesta inesperada para ${path}.`);
    }
    // Una fila sin id o nombre no se descarta en silencio (el listado quedaría
    // corto sin avisar): rompe la lectura entera y la tool dice "no disponibles".
    return sections.map((s) => {
        const row = s;
        if (!row || typeof row.id !== 'string' || typeof row.name !== 'string') {
            throw new LumbreApiError(`Lumbre devolvió una sección sin id o nombre para ${path}.`);
        }
        return { id: row.id, name: row.name, taskCount: typeof row.taskCount === 'number' ? row.taskCount : 0 };
    });
}
function parseDirectorySpaces(raw) {
    if (!Array.isArray(raw))
        return null;
    const out = [];
    for (const s of raw) {
        const o = s;
        if (!o || typeof o.spaceId !== 'string' || typeof o.granted !== 'boolean')
            return null;
        if (o.name !== null && typeof o.name !== 'string')
            return null;
        out.push({ spaceId: o.spaceId, name: o.name, granted: o.granted });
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
export async function getOrganizationsDirectory(config) {
    let body;
    try {
        body = await request(config, '/api/organizations/directory');
    }
    catch (err) {
        if (err instanceof LumbreApiError && err.status === 404) {
            throw new LumbreApiError('Este servidor de Lumbre no ofrece el directorio de organizaciones (/api/organizations/directory): ' +
                'las organizaciones están apagadas o es una versión anterior. Sin ellas solo hay Personal y los ' +
                'espacios de list_lists.', 404);
        }
        if (err instanceof LumbreApiError && err.status === 503) {
            throw new LumbreApiError('El directorio de organizaciones no está disponible ahora: Sumego no responde y no se conoce la ' +
                'pertenencia. Reintenta en un minuto; no se usa ninguna copia local.', 503);
        }
        throw err;
    }
    const unexpected = () => new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/organizations/directory.');
    const raw = body;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.organizations))
        throw unexpected();
    const spaces = parseDirectorySpaces(raw.spaces);
    if (!spaces)
        throw unexpected();
    const organizations = [];
    for (const o of raw.organizations) {
        const org = o;
        if (!org || typeof org.orgId !== 'string' || typeof org.name !== 'string' || !Array.isArray(org.members))
            throw unexpected();
        const orgSpaces = parseDirectorySpaces(org.spaces);
        if (!orgSpaces)
            throw unexpected();
        const members = [];
        for (const m of org.members) {
            const mem = m;
            if (!mem || typeof mem.accountId !== 'string' || typeof mem.role !== 'string')
                throw unexpected();
            if (mem.name !== null && mem.name !== undefined && typeof mem.name !== 'string')
                throw unexpected();
            members.push({ accountId: mem.accountId, role: mem.role, name: mem.name ?? null });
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
export async function getListLinks(config, listId) {
    return (await getListLinksResult(config, listId)).links;
}
/** Como `getListLinks`, con el `spaceId` del store de la lista (ausente o null = personal / servidor viejo). */
export async function getListLinksResult(config, listId) {
    const params = new URLSearchParams({ listId });
    const body = await request(config, `/api/list-links?${params.toString()}`);
    if (!body || typeof body !== 'object' || !Array.isArray(body.links)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/list-links?listId=.');
    }
    const spaceId = body.spaceId;
    return {
        spaceId: typeof spaceId === 'string' ? spaceId : null,
        links: body.links
    };
}
function isListLink(value, listId, url, label, target) {
    if (!value || typeof value !== 'object')
        return false;
    const link = value;
    return (typeof link.id === 'string' &&
        link.listId === listId &&
        link.kind === target.kind &&
        link.targetKey === target.targetKey &&
        // PostgreSQL normaliza la columna UUID a minúsculas; targetKey conserva el texto enviado.
        (target.kind === 'obsidian' ||
            (typeof link.noteId === 'string' && link.noteId.toLowerCase() === target.noteId.toLowerCase())) &&
        link.url === url &&
        link.label === label &&
        typeof link.updatedAt === 'string');
}
/** Escritura síncrona e idempotente de un vínculo de nota de Obsidian o Hebra. */
export async function linkListNote(config, input) {
    const url = input.url.trim();
    const label = input.label.trim();
    const target = parseListNoteUrl(url);
    if (!target)
        throw new LumbreApiError('URL de Obsidian o Hebra inválida.');
    const body = await request(config, '/api/list-links', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            type: 'link',
            listId: input.listId,
            target: { kind: target.kind, ...(target.kind === 'hebra' ? { noteId: target.noteId } : {}), url, label }
        })
    });
    if (!body ||
        typeof body !== 'object' ||
        body.ok !== true ||
        body.type !== 'link' ||
        body.listId !== input.listId ||
        typeof body.deleted !== 'boolean' ||
        !isListLink(body.link, input.listId, url, label, target)) {
        throw new LumbreApiError('Lumbre no confirmó el vínculo de lista (respuesta inesperada).');
    }
    return body;
}
/** Retirada síncrona e idempotente de un vínculo de nota de Obsidian o Hebra. */
export async function unlinkListNote(config, input) {
    const url = input.url.trim();
    const label = input.label.trim();
    const target = parseListNoteUrl(url);
    if (!target)
        throw new LumbreApiError('URL de Obsidian o Hebra inválida.');
    const body = await request(config, '/api/list-links', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            type: 'unlink',
            listId: input.listId,
            target: { kind: target.kind, ...(target.kind === 'hebra' ? { noteId: target.noteId } : {}), url, label }
        })
    });
    if (!body ||
        typeof body !== 'object' ||
        body.ok !== true ||
        body.type !== 'unlink' ||
        body.listId !== input.listId ||
        typeof body.deleted !== 'boolean' ||
        typeof body.removed !== 'boolean') {
        throw new LumbreApiError('Lumbre no confirmó la retirada del vínculo de lista (respuesta inesperada).');
    }
    return body;
}
/** Tope de `targetKey` de Hebra en el servidor (`isValidHebraNoteTargetKey`). */
const MAX_TASK_TARGET_KEY_LENGTH = 300;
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
function parseNoteTaskLinkTarget(raw) {
    // `parseListNoteUrl` ya rechaza saltos de línea, NUL y las formas https/hebra que el servidor no admite.
    const base = parseListNoteUrl(raw);
    if (!base)
        return null;
    if (base.kind === 'obsidian')
        return { kind: 'obsidian', targetKey: raw };
    const noteId = base.noteId;
    if (HEBRA_LIST_NOTE_URL.test(raw))
        return { kind: 'hebra', noteId, targetKey: `note:${noteId}` };
    const url = new URL(raw);
    if (url.protocol !== 'hebra:')
        return null;
    const target = url.searchParams.get('target');
    if (target === null)
        return { kind: 'hebra', noteId, targetKey: `note:${noteId}` };
    if (!HEBRA_NOTE_TARGET.test(target) || target.length > MAX_TASK_TARGET_KEY_LENGTH)
        return null;
    return { kind: 'hebra', noteId, targetKey: target.replace(/^note:[^:]+/i, (prefix) => prefix.toLowerCase()) };
}
/** Clave de tarea de Fragua, la misma regla que `fraguaIssueKey` de la app de Lumbre. */
const FRAGUA_ISSUE_URL = /^https:\/\/app\.fragua\.pro\/i\/([A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8})$/;
/** `https://app.fragua.pro/i/<clave>` EXACTA (sin query, fragmento, barra final ni minúsculas). */
function parseFraguaTaskLinkTarget(raw) {
    const key = FRAGUA_ISSUE_URL.exec(raw)?.[1];
    return key ? { kind: 'fragua', targetKey: key } : null;
}
/** Reconocedores de destino, por orden; añadir un destino nuevo es añadir uno aquí. */
const TASK_LINK_RECOGNIZERS = [
    parseNoteTaskLinkTarget,
    parseFraguaTaskLinkTarget
];
/** Formas de URL que admite el vínculo de tarea; lo comparten el esquema de la tool y el error del cliente. */
export const TASK_LINK_URL_HELP = 'URL inválida para una tarea: usa obsidian://…, https://app.hebra.pro/note/<uuid> exacta ' +
    '(sin query ni fragmento), hebra://note/<uuid>[?target=note:<uuid>[:heading:…|:block:…]] ' +
    'o https://app.fragua.pro/i/<clave> exacta (clave en mayúsculas, p. ej. LAC-324).';
export function parseTaskLinkTarget(raw) {
    for (const recognize of TASK_LINK_RECOGNIZERS) {
        const target = recognize(raw);
        if (target)
            return target;
    }
    return null;
}
/** ¿Es un uuid de nota de Hebra (versión 1 a 8, variante RFC)? */
export function isHebraNoteId(raw) {
    return HEBRA_NOTE_UUID.test(raw);
}
function taskNoteBody(type, input, url, label) {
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
function isTaskLink(value, taskId, url, label, target) {
    if (!value || typeof value !== 'object')
        return false;
    const link = value;
    return (typeof link.id === 'string' &&
        link.taskId === taskId &&
        link.kind === target.kind &&
        link.targetKey === target.targetKey &&
        (!('noteId' in target) ||
            (typeof link.noteId === 'string' && link.noteId.toLowerCase() === target.noteId)) &&
        link.url === url &&
        link.label === label &&
        typeof link.updatedAt === 'string');
}
/** Vínculo síncrono e idempotente de una tarea con una nota. Con la concesión OAuth `mcp` vale también
 *  una tarea de un espacio con `agentAccess`; con token personal (stdio) solo las del espacio personal
 *  (`findLinkableTask`) y una de espacio da 404. */
export async function linkTaskNote(config, input) {
    const url = input.url.trim();
    const label = input.label.trim();
    const { target, body: payload } = taskNoteBody('link', input, url, label);
    const body = await request(config, '/api/task-links', { method: 'POST', body: payload });
    const o = body;
    if (!o ||
        typeof o !== 'object' ||
        o.ok !== true ||
        o.type !== 'link' ||
        o.taskId !== input.taskId ||
        typeof o.archived !== 'boolean' ||
        !isTaskLink(o.link, input.taskId, url, label, target)) {
        throw new LumbreApiError('Lumbre no confirmó el vínculo de tarea (respuesta inesperada).');
    }
    return o;
}
/** Retirada síncrona e idempotente de un vínculo de tarea; `removed:false` es un 200. */
export async function unlinkTaskNote(config, input) {
    const url = input.url.trim();
    const label = input.label.trim();
    const { body: payload } = taskNoteBody('unlink', input, url, label);
    const body = await request(config, '/api/task-links', { method: 'POST', body: payload });
    const o = body;
    if (!o ||
        typeof o !== 'object' ||
        o.ok !== true ||
        o.type !== 'unlink' ||
        o.taskId !== input.taskId ||
        typeof o.archived !== 'boolean' ||
        typeof o.removed !== 'boolean') {
        throw new LumbreApiError('Lumbre no confirmó la retirada del vínculo de tarea (respuesta inesperada).');
    }
    return o;
}
async function readTaskLinks(config, params) {
    const body = await request(config, `/api/task-links?${params.toString()}`);
    const links = body?.links;
    if (!body || typeof body !== 'object' || !Array.isArray(links)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/task-links.');
    }
    return links;
}
/** `GET /api/task-links?taskId=`: 404 (el mismo texto siempre) si la tarea no es propia ni de un espacio con acceso de agente. */
export async function getTaskLinks(config, taskId) {
    return readTaskLinks(config, new URLSearchParams({ taskId }));
}
/**
 * `GET /api/task-links?kind=hebra&targetKey=<uuid>`: las tareas del llamante vinculadas a una nota
 * de Hebra. Una nota sin vínculos y un espacio sin permiso dan lo mismo (`[]`). `taskId` no puede
 * ir junto a estos dos (400 del servidor); este cliente tampoco los combina.
 */
export async function getTaskLinksOfNote(config, noteId) {
    return readTaskLinks(config, new URLSearchParams({ kind: 'hebra', targetKey: noteId.toLowerCase() }));
}
/**
 * `GET /api/upcoming?days=N` (1..14) o `?week=1`. NO acepta `spaceId`, `from`, `to`,
 * `scope`, `date`, `week_of` ni `until` (400): la ventana empieza siempre en hoy.
 */
export async function getUpcoming(config, window) {
    const params = 'week' in window ? new URLSearchParams({ week: '1' }) : new URLSearchParams({ days: String(window.days) });
    const body = await request(config, `/api/upcoming?${params.toString()}`);
    const o = body;
    if (!o || typeof o !== 'object' || typeof o.from !== 'string' || !Array.isArray(o.days)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/upcoming.');
    }
    for (const day of o.days) {
        if (!day || typeof day !== 'object' || typeof day.date !== 'string') {
            throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/upcoming.');
        }
    }
    return body;
}
/** `GET /api/today?blocks=1`: los bloques de HOY que aún no han terminado (agenda «Ahora»). */
export async function getBlockAgenda(config) {
    const body = await request(config, '/api/today?blocks=1');
    const o = body;
    if (!o ||
        typeof o !== 'object' ||
        typeof o.enabled !== 'boolean' ||
        typeof o.timezone !== 'string' ||
        !Array.isArray(o.blocks) ||
        o.blocks.some((b) => !b || typeof b !== 'object' || typeof b.startMs !== 'number' || typeof b.endMs !== 'number')) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/today?blocks=1.');
    }
    return body;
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
export async function findTaskById(config, taskId, opts = {}) {
    const params = new URLSearchParams({ id: taskId });
    if (opts.notesQuery)
        params.set('notes', opts.notesQuery);
    if (opts.includeArchived)
        params.set('includeArchived', 'true');
    const body = await request(config, `/api/tasks?${params.toString()}`);
    if (!Array.isArray(body)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?id=.');
    }
    return body[0];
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
export async function findTasksByIds(config, ids, opts = {}) {
    if (ids.length === 0)
        return new Map();
    const map = new Map();
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_REQUEST) {
        const chunk = ids.slice(i, i + MAX_IDS_PER_REQUEST);
        const params = new URLSearchParams({ ids: chunk.join(',') });
        if (opts.notesQuery)
            params.set('notes', opts.notesQuery);
        if (opts.includeArchived)
            params.set('includeArchived', 'true');
        const body = await request(config, `/api/tasks?${params.toString()}`);
        if (!Array.isArray(body)) {
            throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/tasks?ids=.');
        }
        for (const t of body)
            map.set(t.id, t);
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
export function taskNotFoundError(taskId) {
    return new Error(`El id ${taskId} no está entre las tareas (ni subtareas) que devuelve el servidor para este ` +
        'usuario. Puede que se transcribiera mal (resuélvelo de nuevo con list_tasks), que sea una ' +
        'subtarea (usa get_task sobre la tarea padre) o que esté ARCHIVADA: reintenta list_tasks/' +
        'get_task con includeArchived:true. No se ha encolado ninguna mutación.');
}
/**
 * Error uniforme para un `listId` que no aparece entre los proyectos/áreas
 * vivos del usuario (`get_list`) — mismo criterio que `taskNotFoundError`:
 * dice SOLO lo que este chequeo sabe (no salió en `GET /api/tasks?includeLists=1`),
 * sin afirmar que "no existe" a secas, y propone el siguiente paso.
 */
export function listNotFoundError(listId) {
    return new Error(`El id ${listId} no está entre los proyectos/áreas que devuelve el servidor para este usuario. ` +
        'Puede que se transcribiera mal (resuélvelo de nuevo con list_lists) o que se haya borrado. ' +
        'No se ha encolado ninguna mutación.');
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
export function subtaskNotAllowedError(taskId, op) {
    return new Error(`El id ${taskId} es de una SUBTAREA y esta operación no aplica ahí: ${subtaskRejectionReason(op)} ` +
        'Sobre la SUBTAREA sí valen las ops update (texto, notas, tags, prioridad, hora, deadline, ' +
        'reminders y recurrence), reschedule (darle fecha o quitársela con date:null), ' +
        'complete/complete_subtask, cancel, set_waiting, clear_waiting, unarchive, set_assignee y set_parent de ' +
        'mutate_tasks, delete de organize y la tool add_attachment. No valen move_to_list, ' +
        'set_section ni archive. No se ha encolado ninguna mutación.');
}
/** Motivo de `subtaskNotAllowedError` según la op rechazada (docs/18 §2.5). */
function subtaskRejectionReason(op) {
    if (op === 'archive') {
        return ('el archivado de una subtarea se hereda de su madre (docs/18-que-es-una-tarea.md §2.5, ' +
            'cascadas): archiva su tarea madre, cuyo id da get_task de la subtarea. unarchive sí vale, ' +
            'para arreglar una subtarea que ya esté archivada.');
    }
    return ('una subtarea no tiene lista ni sección propias — vive en la checklist de su padre ' +
        '(docs/18-que-es-una-tarea.md §2.5, prohibidos en subtarea: `somedayListId`, `sectionId`). Si ' +
        'querías cambiar de lista o de sección lo que la contiene, resuelve el id de la tarea PADRE con ' +
        'get_task y opera sobre él; para sacarla de la checklist, set_parent con parentId:null ' +
        '(mutate_tasks).');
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
export function nestedSubtaskNotAllowedError(taskId) {
    return new Error(`El id ${taskId} es de una SUBTAREA: no se le pueden añadir subtareas propias — el anidamiento ` +
        'es de UN solo nivel (docs/18-que-es-una-tarea.md §2.5, «subtarea → padre, nunca subcadena»). ' +
        'Añade la subtarea nueva sobre la tarea PADRE (resuélvela con list_tasks/get_task). No se ha ' +
        'encolado ninguna mutación.');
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
export function taskWithoutListNotAllowedError(taskId) {
    return new Error(`La tarea ${taskId} no pertenece a ningún proyecto o área, así que no puede tener sección. ` +
        'Muévela primero con move_to_list (organize) y repite set_section. No se ha encolado ninguna ' +
        'mutación.');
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
export function assertTaskUsable(task, taskId, opts = {}) {
    if (!task)
        throw taskNotFoundError(taskId);
    if (!opts.allowSubtask && task.parentId)
        throw subtaskNotAllowedError(taskId, opts.op);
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
function declaredCharset(contentType) {
    const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
    return match ? match[1].toLowerCase() : null;
}
/** Clasifica un `Content-Type` (con o sin parámetros) o `null` si no se lee.
 *  Texto: `text/*` (incluye csv y markdown), JSON, XML, YAML, TOML, NDJSON,
 *  JavaScript y cualquier sufijo `+json`/`+xml`. */
export function attachmentKindOf(contentType) {
    const type = contentType.split(';')[0].trim().toLowerCase();
    if (type.startsWith('image/'))
        return 'image';
    if (type === 'application/pdf')
        return 'pdf';
    if (type.startsWith('text/'))
        return 'text';
    if (/\+(json|xml)$/.test(type) ||
        [
            'application/json',
            'application/xml',
            'application/yaml',
            'application/x-yaml',
            'application/toml',
            'application/x-ndjson',
            'application/javascript'
        ].includes(type)) {
        return 'text';
    }
    return null;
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
export async function getAttachment(config, id) {
    return withTimeout(ATTACHMENT_TIMEOUT_MS, (signal) => getAttachmentOnce(config, id, signal));
}
async function getAttachmentOnce(config, id, signal) {
    const url = `${config.baseUrl.replace(/\/$/, '')}/api/attachments/${id}`;
    let res;
    try {
        res = await fetch(url, { signal, headers: { authorization: `Bearer ${config.token}` } });
    }
    catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new LumbreApiError(`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`);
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
    if (bytes === undefined)
        return { contentType, size: declared, kind, skipped: 'too-large' };
    if (kind === 'text') {
        try {
            // UTF-8 estricto: un byte inválido es "no decodifica", nunca U+FFFD.
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return { contentType, size: bytes.length, kind, text };
        }
        catch {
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
async function readBoundedBody(res, maxBytes) {
    if (!res.body)
        return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done)
            break;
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
export async function deleteAttachment(config, id) {
    let body;
    try {
        body = await request(config, `/api/attachments/${id}`, {
            method: 'DELETE',
            body: '{}'
        });
    }
    catch (err) {
        if (err instanceof LumbreApiError && err.status === 404) {
            throw new LumbreApiError(`Adjunto ${id} no encontrado (o no pertenece al dueño del token).`, 404);
        }
        throw err;
    }
    if (!body || typeof body !== 'object' || body.ok !== true) {
        throw new LumbreApiError('Lumbre no confirmó el borrado del adjunto (respuesta inesperada).');
    }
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
export async function uploadAttachment(config, input) {
    return withTimeout(ATTACHMENT_TIMEOUT_MS, (signal) => uploadAttachmentOnce(config, input, signal), true);
}
async function uploadAttachmentOnce(config, input, signal) {
    const params = new URLSearchParams({ taskId: input.taskId });
    if (input.store)
        params.set('store', input.store);
    const url = `${config.baseUrl.replace(/\/$/, '')}/api/attachments?${params.toString()}`;
    let res;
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
            body: input.bytes
        });
    }
    catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new LumbreApiError(`No se pudo conectar con Lumbre en ${config.baseUrl} (${cause}). ¿Es correcto LUMBRE_BASE_URL?`);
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
            throw new LumbreApiError(extractMessage(body) ?? 'Lumbre rechazó el adjunto (413): demasiado grande, o cuota agotada.', 413);
        }
        if (res.status === 429) {
            throw new LumbreApiError('Demasiadas peticiones a Lumbre; espera un momento y reintenta.', 429);
        }
        const detail = extractMessage(body) ?? (typeof body === 'string' ? body : JSON.stringify(body));
        throw new LumbreApiError(`Lumbre respondió ${res.status} al subir el adjunto: ${detail}`, res.status);
    }
    config.onAuthorized?.();
    if (!body || typeof body !== 'object' || typeof body.id !== 'string') {
        throw new LumbreApiError('Lumbre no confirmó la subida del adjunto (respuesta inesperada).');
    }
    return body;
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
export async function requestUploadPermit(config, taskId, store) {
    let body;
    try {
        body = await request(config, `/api/attachments/upload-permits${store ? `?store=${encodeURIComponent(store)}` : ''}`, {
            method: 'POST',
            body: JSON.stringify({ taskId })
        });
    }
    catch (err) {
        if (err instanceof LumbreApiError && err.status === 400) {
            throw new LumbreApiError('Lumbre rechazó la petición del permiso: el taskId no es un uuid válido.', 400);
        }
        if (err instanceof LumbreApiError && err.status === 404) {
            throw new LumbreApiError(`La tarea ${taskId} no existe, no es tuya o está borrada o archivada: no se puede pedir permiso de subida.`, 404);
        }
        throw err;
    }
    const b = body;
    if (!b ||
        typeof b !== 'object' ||
        typeof b.permit !== 'string' ||
        !b.permit ||
        typeof b.uploadUrl !== 'string' ||
        !b.uploadUrl ||
        typeof b.expiresAt !== 'string' ||
        typeof b.maxBytes !== 'number') {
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
export async function refreshSync(config) {
    const body = await request(config, '/api/sync/flush', { method: 'POST', body: '{}' });
    if (!body || typeof body !== 'object' || body.ok !== true) {
        throw new LumbreApiError('Lumbre no confirmó el flush del sync (respuesta inesperada).');
    }
}
const MUTATION_OUTCOMES = ['applied', 'noop', 'not-found', 'quarantined', 'queued'];
/**
 * `POST /api/mutations`: encola UNA mutación y la app la drena en el servidor
 * en la misma petición. Devuelve el `outcome` real y los `notices` (MC1 del
 * audit de paridad: hasta el 23 sep 2026 se miraba solo `ok`, que significa
 * «validada y encolada», y un `not-found` salía como éxito).
 */
export async function mutateTask(config, input) {
    const body = await request(config, '/api/mutations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input)
    });
    if (!body || typeof body !== 'object' || body.ok !== true) {
        throw new LumbreApiError('Lumbre no confirmó la mutación (respuesta inesperada).');
    }
    const outcome = body.outcome;
    return {
        ...(typeof outcome === 'string' && MUTATION_OUTCOMES.includes(outcome)
            ? { outcome: outcome }
            : {}),
        notices: readNotices(body)
    };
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
export async function listBrlEntries(config, date) {
    const body = await request(config, `/api/brl/${date}?format=json`);
    if (!body || typeof body !== 'object' || !Array.isArray(body.entries)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/brl/:date.');
    }
    return body.entries;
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
export async function listHabits(config) {
    let body;
    try {
        body = await request(config, '/api/habits');
    }
    catch (err) {
        if (err instanceof LumbreApiError && err.status === 404) {
            throw new LumbreApiError('Esta app de Lumbre no tiene la ruta de hábitos (/api/habits): actualízala o revisa LUMBRE_BASE_URL.', 404);
        }
        throw err;
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.habits)) {
        throw new LumbreApiError('Lumbre devolvió una respuesta inesperada para /api/habits.');
    }
    const habitLogRaw = body.habitLog;
    return {
        habits: body.habits,
        habitLog: Array.isArray(habitLogRaw) ? habitLogRaw : []
    };
}
/** Traduce `'p1'..'p4'` (de cara al modelo) al nivel numérico que espera
 *  `/api/mutations`/`/api/batch` para `kind: 'update'`: `p4` = quitar la
 *  prioridad (`null`). Vive aquí (no en `index.ts`) porque `translateOp`
 *  (más abajo) también la necesita, y `lumbre-client.ts` no depende de
 *  `index.ts` (evita el ciclo). */
export function priorityToLevel(p) {
    return p === 'p4' ? null : Number(p[1]);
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
export async function runBatch(config, ops) {
    const body = await request(config, '/api/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ops })
    });
    if (!body ||
        typeof body !== 'object' ||
        body.ok !== true ||
        !Array.isArray(body.results)) {
        throw new LumbreApiError('Lumbre no confirmó el batch (respuesta inesperada).');
    }
    return { results: body.results, notices: readNotices(body) };
}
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
const TASK_TARGET_ALLOW_SUBTASK = {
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
function targetIdOf(op) {
    if ('taskId' in op)
        return op.taskId;
    if ('subtaskId' in op)
        return op.subtaskId;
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
export function collectExistenceCheckIds(ops) {
    const ids = new Set();
    for (const op of ops) {
        if (TASK_TARGET_ALLOW_SUBTASK[op.op] === undefined)
            continue;
        const id = targetIdOf(op);
        if (id !== undefined)
            ids.add(id);
        if (op.op === 'set_parent' && op.parentId !== null)
            ids.add(op.parentId);
    }
    return [...ids];
}
/**
 * Error de `set_parent` cuando la tarea madre no sale en la comprobación de
 * existencia (ni viva ni archivada, ver `runOpsBatch`). Solo cubre la
 * existencia: si la madre existe pero no vale como madre (subtarea,
 * archivada, la propia tarea…), la op viaja y el motivo lo da la app.
 */
export function parentNotFoundError(parentId) {
    return new Error(`set_parent: la tarea madre ${parentId} no está entre las tareas del usuario (mal transcrita o ` +
        'borrada; resuélvela con list_tasks). No se ha encolado ninguna mutación.');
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
export function reservedStatusTagsIn(tags) {
    if (!tags)
        return [];
    return tags.filter((t) => RESERVED_STATUS_TAGS.includes(t.toLowerCase()));
}
/** Mensaje de rechazo para `reservedStatusTagsIn`, con los tags concretos que
 *  colisionaron (preservando cómo los escribió el llamante, no la forma
 *  normalizada). */
export function reservedStatusTagsError(tags) {
    return (`tags: ${tags.join(', ')} no vale${tags.length > 1 ? 'n' : ''} ahí — el estado de desarrollo va como ` +
        '@marca al final de content, nunca en tags (crearía una etiqueta, no un estado).');
}
/** Validación local (sin red) de una op, previa a la comprobación de
 *  existencia — mismos guards que hacían `update_task`/`move_to_list`
 *  ANTES de llamar a `requireTaskExists` en `index.ts` (ver esas tools):
 *  `update` necesita al menos un campo a cambiar; `move_to_list` necesita
 *  `listId` o `list`; `add_task`/`update` rechazan un tag de desarrollo en
 *  `tags` (tarea 2db86c2d). `null` si la op pasa (nada que reportar aquí). */
function localValidationError(op) {
    if (op.op === 'add_task' || op.op === 'update') {
        const reserved = reservedStatusTagsIn(op.tags);
        if (reserved.length > 0)
            return `${op.op}: ${reservedStatusTagsError(reserved)}`;
    }
    if (op.op === 'add_task') {
        const clash = somedayConflictError(op);
        if (clash !== null)
            return `add_task: ${clash}`;
    }
    if (op.op === 'update') {
        if (op.content === undefined &&
            op.notes === undefined &&
            op.tags === undefined &&
            op.priority === undefined &&
            op.time === undefined &&
            op.recurrence === undefined &&
            op.deadline === undefined &&
            op.reminders === undefined &&
            op.daypart === undefined) {
            return ('update: indica al menos un campo a cambiar (content, notes, tags, priority, time, ' +
                'recurrence, deadline, reminders o daypart).');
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
function translateOp(op) {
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
                    ...(op.recurrence !== undefined ? { recurrence: op.recurrence } : {}),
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
                payload: op.listId !== undefined ? { listId: op.listId } : { list: op.list }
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
export function mergeRecurrencePatch(patch, current) {
    const base = current ?? {};
    const merged = { ...base, ...patch };
    const freq = merged.freq;
    if (freq === undefined) {
        return {
            error: current === undefined
                ? 'no se pudo leer la regla actual de la tarea; manda la regla completa, con freq.'
                : 'la tarea no repite; para ponerle regla indica al menos freq.'
        };
    }
    const rule = { freq };
    if (merged.mode === 'afterCompletion')
        rule.mode = 'afterCompletion';
    if (merged.interval !== undefined)
        rule.interval = merged.interval;
    if (merged.byWeekday !== undefined &&
        merged.byWeekday !== null &&
        merged.byWeekday.length > 0 &&
        freq === 'weekly' &&
        rule.mode !== 'afterCompletion') {
        rule.byWeekday = merged.byWeekday;
    }
    if (merged.until !== undefined && merged.until !== null)
        rule.until = merged.until;
    if (merged.count !== undefined && merged.count !== null)
        rule.count = merged.count;
    if (merged.streak === true)
        rule.streak = true;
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
];
/** Id de la semilla si `task` es una OCURRENCIA de una serie (su `seriesId`
 *  apunta a otra fila); `null` si es la semilla o no es de ninguna serie.
 *  Mismo criterio que `isSeriesOccurrence` en el repo principal. */
function seriesSeedIdOf(task) {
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
function currentSeriesRule(existing, taskId) {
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
export function collectSeriesSeedIds(ops, existing) {
    const ids = new Set();
    for (const op of ops) {
        if (op.op !== 'update' || op.recurrence === undefined || op.recurrence === null)
            continue;
        const seedId = seriesSeedIdOf(existing.get(op.taskId));
        if (seedId !== null && !existing.has(seedId))
            ids.add(seedId);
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
export function buildBatchFromOps(ops, existing) {
    const batchOps = [];
    const originalIndexes = [];
    const skipped = [];
    // Lo que una op ANTERIOR (aceptada) de esta misma llamada ya cambió sobre la
    // residencia de una tarea, para que `set_section` no se valide contra el
    // estado previo al lote: `set_parent` con madre la deja SIN lista
    // (`'none'`); `set_parent` con `null` la deja en lo que decida la app
    // (`'unknown'`: lista de la madre, o ninguna si la madre no tiene y la hija
    // tiene fecha), y en ese caso el servidor decide, no se rechaza de antemano.
    const residence = new Map();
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
        if (op.op === 'set_section' && residence.get(op.taskId) === 'unknown')
            allowSubtask = true;
        if (allowSubtask !== undefined) {
            const targetId = targetIdOf(op);
            try {
                assertTaskUsable(existing.get(targetId), targetId, { allowSubtask, op: op.op });
            }
            catch (err) {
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
                    error: `update: la tarea ${op.taskId} está archivada y sobre ella solo se aplica ` +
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
        if (op.op === 'set_parent')
            residence.set(op.taskId, op.parentId === null ? 'unknown' : 'none');
        batchOps.push(translateOp(op));
        originalIndexes.push(index);
    });
    return { batchOps, originalIndexes, skipped };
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
export function planBatchPhases(batchOps, originalIndexes) {
    // `taskId` de cada `create_list` del lote — la lista que "nace" en esta
    // misma llamada.
    const createdListIds = new Set();
    for (const op of batchOps) {
        if (op.type === 'mutate' && op.kind === 'createList')
            createdListIds.add(op.taskId);
    }
    const dependents = [];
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
    const mutatePhase = { ops: [], originalIndexes: [] };
    const ingestPhase = { ops: [], originalIndexes: [] };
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
export function filterPhase2AfterPhase1(plan, phase1Results) {
    if (!plan.split || plan.phases.length < 2) {
        return { ops: [], originalIndexes: [], skipped: [] };
    }
    const [phase1, phase2] = plan.phases;
    // `listId` → TODAS las entradas {índice ORIGINAL, ok} de los `create_list`
    // de la fase 1 que la prometen (normalmente una sola).
    const entriesByListId = new Map();
    phase1.ops.forEach((op, i) => {
        if (op.type === 'mutate' && op.kind === 'createList') {
            const entries = entriesByListId.get(op.taskId) ?? [];
            entries.push({ originalIndex: phase1.originalIndexes[i], ok: phase1Results[i]?.ok === true });
            entriesByListId.set(op.taskId, entries);
        }
    });
    const dependentListIdByIndex = new Map(plan.dependents.map((d) => [d.index, d.listId]));
    const ops = [];
    const originalIndexes = [];
    const skipped = [];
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
                    error: `la lista ${listId} no se pudo crear en este lote` +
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
export function excludeIngestForBrokenListPromises(batchOps, originalIndexes, brokenListIds) {
    if (brokenListIds.size === 0) {
        return { batchOps, originalIndexes, skipped: [] };
    }
    const filteredOps = [];
    const filteredIndexes = [];
    const skipped = [];
    batchOps.forEach((op, i) => {
        if (op.type === 'ingest' && op.task.listId) {
            const broken = brokenListIds.get(op.task.listId);
            if (broken !== undefined) {
                skipped.push({
                    index: originalIndexes[i],
                    error: `la lista ${op.task.listId} no se pudo crear en este lote ` +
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
//# sourceMappingURL=lumbre-client.js.map