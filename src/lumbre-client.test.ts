import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	addTask,
	assertTaskUsable,
	ATTACHMENT_CONTENT_TYPE_HEADER,
	buildBatchFromOps,
	collectExistenceCheckIds,
	collectSeriesSeedIds,
	deleteAttachment,
	excludeIngestForBrokenListPromises,
	filterPhase2AfterPhase1,
	findTaskById,
	getAttachment,
	findTasksByIds,
	getListLinks,
	linkListNote,
	listHabits,
	listLists,
	listTasks,
	LumbreApiError,
	mergeRecurrencePatch,
	mutateTask,
	refreshSync,
	nestedSubtaskNotAllowedError,
	parseListNoteUrl,
	planBatchPhases,
	runBatch,
	subtaskNotAllowedError,
	taskNotFoundError,
	taskWithoutListNotAllowedError,
	uploadAttachment,
	unlinkListNote,
	type BatchOp,
	type BatchResultItem,
	type IngestRecurrence,
	type LumbreConfig,
	type LumbreTask,
	type MutateTasksOp
} from './lumbre-client.js';

/**
 * `assertTaskUsable` es la comprobación PURA (sin red) que decide si una
 * tool puede operar sobre un `taskId` ya resuelto — la reutiliza
 * `requireTaskExists` (`index.ts`) para las 7 tools de mutación existentes,
 * y `add_subtask`/`complete_subtask`. Se testea aquí, aislada de `fetch` y
 * de `McpServer` (importar `index.ts` directamente no es seguro en test:
 * conecta un `StdioServerTransport` y exige `LUMBRE_TOKEN` en el arranque
 * del módulo), con la MISMA matriz de decisión que usa cada tool — ver el
 * JSDoc de `assertTaskUsable`.
 */

function topLevelTask(overrides: Partial<LumbreTask> = {}): LumbreTask {
	return {
		id: 'top-1',
		content: 'tarea de primer nivel',
		notes: null,
		done: false,
		priority: null,
		date: null,
		deadline: null,
		list: null,
		createdAt: new Date().toISOString(),
		parentId: null,
		...overrides
	};
}

function subtask(overrides: Partial<LumbreTask> = {}): LumbreTask {
	return topLevelTask({ id: 'sub-1', content: 'subtarea', parentId: 'top-1', ...overrides });
}

describe('assertTaskUsable', () => {
	it('taskId inexistente (`task` undefined): lanza SIEMPRE, con o sin allowSubtask', () => {
		expect(() => assertTaskUsable(undefined, 'no-existe')).toThrow(/no está entre/i);
		expect(() => assertTaskUsable(undefined, 'no-existe', { allowSubtask: true })).toThrow(/no está entre/i);
	});

	it('tarea de primer nivel: SIEMPRE se acepta, con o sin allowSubtask', () => {
		expect(() => assertTaskUsable(topLevelTask(), 'top-1')).not.toThrow();
		expect(() => assertTaskUsable(topLevelTask(), 'top-1', { allowSubtask: false })).not.toThrow();
		expect(() => assertTaskUsable(topLevelTask(), 'top-1', { allowSubtask: true })).not.toThrow();
	});

	it('subtarea SIN allowSubtask (default): se RECHAZA con un error claro (no un 500 genérico)', () => {
		expect(() => assertTaskUsable(subtask(), 'sub-1')).toThrow(/SUBTAREA/);
		expect(() => assertTaskUsable(subtask(), 'sub-1', { allowSubtask: false })).toThrow(/SUBTAREA/);
	});

	it('subtarea CON allowSubtask:true: se acepta', () => {
		expect(() => assertTaskUsable(subtask(), 'sub-1', { allowSubtask: true })).not.toThrow();
	});

	/**
	 * Matriz exacta que usa cada tool de `index.ts` (ver el JSDoc de
	 * `assertTaskUsable` y de `requireTaskExists`): fija aquí para que un
	 * cambio accidental del flag en una tool rompa este test, no solo el
	 * comportamiento en producción.
	 */
	const ACCEPT_SUBTASK = [
		'complete',
		'cancel',
		'delete',
		'complete_subtask',
		'add_subtask',
		'update',
		'reschedule',
		'set_waiting',
		'clear_waiting',
		'unarchive',
		'set_parent',
		'set_assignee'
	];
	const REJECT_SUBTASK = ['set_section', 'move_to_list', 'archive'];

	/** Op mínima VÁLIDA de cada tipo sobre `sub-1`, para que la matriz pase por
	 *  `buildBatchFromOps` entero y no se quede en la validación local. */
	const MINIMAL_OP: Record<string, MutateTasksOp> = {
		complete: { op: 'complete', taskId: 'sub-1' },
		cancel: { op: 'cancel', taskId: 'sub-1' },
		delete: { op: 'delete', taskId: 'sub-1' },
		complete_subtask: { op: 'complete_subtask', subtaskId: 'sub-1' },
		add_subtask: { op: 'add_subtask', taskId: 'sub-1', subtasks: ['x'] },
		update: { op: 'update', taskId: 'sub-1', content: 'x' },
		reschedule: { op: 'reschedule', taskId: 'sub-1', date: '2026-10-01' },
		clear_waiting: { op: 'clear_waiting', taskId: 'sub-1' },
		unarchive: { op: 'unarchive', taskId: 'sub-1' },
		set_assignee: { op: 'set_assignee', taskId: 'sub-1', assigneeId: '' },
		set_parent: { op: 'set_parent', taskId: 'sub-1', parentId: null },
		set_section: { op: 'set_section', taskId: 'sub-1', section: 'Bugs' },
		move_to_list: { op: 'move_to_list', taskId: 'sub-1', listId: 'top-1' },
		set_waiting: { op: 'set_waiting', taskId: 'sub-1', until: '2099-01-01' },
		archive: { op: 'archive', taskId: 'sub-1' }
	};

	it.each(ACCEPT_SUBTASK)('op %s: acepta un subtaskId', (op) => {
		const built = buildBatchFromOps([MINIMAL_OP[op]!], new Map([['sub-1', subtask()]]));
		// `add_subtask` sobre una subtarea cae por OTRA regla (un solo nivel,
		// `nestedSubtaskNotAllowedError`), no por la tabla.
		expect(built.skipped.map((s) => s.error)).not.toContainEqual(expect.stringMatching(/SUBTAREA y esta operación/));
		if (op !== 'add_subtask') expect(built.skipped).toEqual([]);
	});

	it.each(REJECT_SUBTASK)('op %s: RECHAZA un subtaskId, con el motivo de esa op', (op) => {
		expect(() => assertTaskUsable(subtask(), 'sub-1', { allowSubtask: false, op })).toThrow(
			subtaskNotAllowedError('sub-1', op).message
		);
		const built = buildBatchFromOps([MINIMAL_OP[op]!], new Map([['sub-1', subtask()]]));
		expect(built.skipped[0]?.error).toBe(subtaskNotAllowedError('sub-1', op).message);
	});

	it('subtaskNotAllowedError: la lista de lo que vale y no vale coincide con TASK_TARGET_ALLOW_SUBTASK', () => {
		const message = subtaskNotAllowedError('x').message;
		const [valid, invalid] = message.split('No valen');
		for (const op of ['update', 'reschedule', 'complete_subtask', 'cancel', 'set_waiting', 'clear_waiting', 'unarchive', 'set_parent', 'delete', 'add_attachment']) {
			expect(valid).toContain(op);
		}
		for (const op of REJECT_SUBTASK) expect(invalid).toContain(op);
		expect(valid).toMatch(/deadline,\s+reminders y recurrence/);
	});

	it('los mensajes de error mencionan explícitamente cómo seguir (list_tasks/get_task/complete_subtask)', () => {
		expect(taskNotFoundError('x').message).toMatch(/list_tasks/);
		expect(subtaskNotAllowedError('x').message).toMatch(/complete_subtask/);
	});

	it('subtaskNotAllowedError NO afirma que editar una subtarea esté prohibido — la op update sí vale', () => {
		// Regresión del texto viejo («es de residencia/agenda/edición»): desde
		// que la op `update` acepta un `subtaskId`, decir "edición" mandaba al
		// modelo a rendirse en un caso que funciona. El mensaje debe nombrar el
		// motivo REAL (lista/sección) y apuntar a `update` como vía viva.
		const message = subtaskNotAllowedError('x').message;
		expect(message).toMatch(/ops update/);
		expect(message).not.toMatch(/residencia\/agenda\/edición/);
		expect(message).toMatch(/lista ni sección/i);
	});

	it('subtaskNotAllowedError nombra OPS, no las nueve tools sueltas que ya no existen', () => {
		// Retiradas el 2026-09-19 (tarea 6f62c877): citarlas mandaba al modelo a
		// llamar algo que no está en `tools/list`. El mensaje nombra las ops y
		// su tool (`mutate_tasks`/`organize`).
		const message = subtaskNotAllowedError('x').message;
		expect(message).not.toMatch(/update_task|reschedule_task|complete_task|cancel_task|delete_task/);
		expect(message).toMatch(/mutate_tasks/);
		expect(message).toMatch(/organize/);
	});

	it('subtaskNotAllowedError NO condiciona la op reschedule a llevar fecha — date:null también vale', () => {
		// Regresión del texto que acompañaba al refinamiento condicional
		// («reschedule_task con una fecha»): desde que el guard de `parentId`
		// está en `task-ops.unscheduleTask` (app, a745235a), desagendar una
		// subtarea es legal y decir lo contrario manda al modelo a operar sobre
		// el padre, que es OTRA tarea.
		const message = subtaskNotAllowedError('x').message;
		expect(message).not.toMatch(/reschedule.{0,4} con una fecha/);
		expect(message).toMatch(/reschedule/);
		expect(message).toMatch(/date:null/);
	});

	it('taskNotFoundError NO afirma que la tarea no existe — nombra la posibilidad de que esté archivada', () => {
		// Regresión: `findTaskById` filtra las ARCHIVADAS incluso con
		// `includeDone=true` (ver su JSDoc en lumbre-client.ts), así que "no
		// existe" es falso en ese caso — dos sesiones dieron por buenas tareas
		// que en realidad estaban archivadas por culpa de este mensaje.
		const message = taskNotFoundError('x').message;
		expect(message).not.toMatch(/no existe ninguna tarea/i);
		expect(message).toMatch(/archivad/i);
	});
});

/**
 * Superficie 1 de las DOS que aceptan un `subtaskId` en un `reschedule`: la
 * tool individual `reschedule_task` (`index.ts`), que hace exactamente
 * `requireTaskExists(taskId, { allowSubtask: true })` →
 * `assertTaskUsable(task, taskId, { allowSubtask: true })`. Se prueba esa
 * composición y no la tool: importar `index.ts` en un test no es seguro
 * (conecta un `StdioServerTransport` y exige `LUMBRE_TOKEN` al cargar el
 * módulo), mismo motivo por el que `assertTaskUsable` se testea aislada más
 * arriba. La superficie 2 (`op:"reschedule"` de `mutate_tasks`) está en
 * `describe('buildBatchFromOps')` — si divergieran, uno de los dos bloques cae.
 *
 * Hasta el 2026-09-04 esto era CONDICIONAL (`rescheduleSubtaskDecision`):
 * pasaba con fecha y se rechazaba con `date: null`, porque el
 * `task-ops.unscheduleTask` de la app no tenía guard de `parentId` y le habría
 * escrito `somedayListId` a la subtarea. El guard entró en `a745235a` y está
 * desplegado, así que la decisión ya NO mira el payload: aquí solo queda lo
 * que esta capa pura puede aseverar (el flag), y quien prueba los DOS payloads
 * llamando a la tool de verdad es `index.test.ts` — un test aquí «con fecha» y
 * otro «con date:null» ejecutarían exactamente la misma línea.
 */
describe('reschedule_task sobre una subtarea (tool individual)', () => {
	it('subtarea: PASA, mire lo que mire el payload (date es un accidental permitido, §2.5)', () => {
		expect(() => assertTaskUsable(subtask(), 'sub-1', { allowSubtask: true })).not.toThrow();
	});

	it('CONTROL — tarea RAÍZ: sigue pasando (esto nunca cambió para primer nivel)', () => {
		expect(() => assertTaskUsable(topLevelTask(), 'top-1', { allowSubtask: true })).not.toThrow();
	});
});

// ── Feature batch (`plan-batch.md`) ─────────────────────────────────────────

const config: LumbreConfig = { baseUrl: 'https://lumbre.test', token: 'tok-123' };

/** `fetch` mockeado — response JSON con status 200 por defecto (ajustable). */
function mockFetchJson(body: unknown, status = 200): void {
	vi.stubGlobal(
		'fetch',
		vi.fn().mockResolvedValue(
			new Response(JSON.stringify(body), {
				status,
				headers: { 'content-type': 'application/json' }
			})
		)
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('findTasksByIds', () => {
	it('ids: [] no llama a la red — Map vacío directo', async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		const map = await findTasksByIds(config, []);
		expect(map.size).toBe(0);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('manda GET /api/tasks?ids=a,b,c y parsea el array de respuesta a un Map por id', async () => {
		const taskA: LumbreTask = {
			id: 'a',
			content: 'tarea A',
			notes: null,
			done: false,
			priority: null,
			date: null,
			deadline: null,
			list: null,
			createdAt: new Date().toISOString()
		};
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify([taskA]), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		const map = await findTasksByIds(config, ['a', 'b']);
		expect(map.size).toBe(1);
		expect(map.get('a')).toEqual(taskA);
		expect(map.get('b')).toBeUndefined();

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://lumbre.test/api/tasks?ids=a%2Cb');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
	});

	it('respuesta que no es un array lanza LumbreApiError', async () => {
		mockFetchJson({ not: 'an-array' });
		await expect(findTasksByIds(config, ['a'])).rejects.toThrow(/inesperada/);
	});

	it('manda `notes=` cuando se indica (fase 2 de list_tasks: notesQuery: "full")', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		await findTasksByIds(config, ['a'], { notesQuery: 'full' });
		const [url] = fetchSpy.mock.calls[0] as [string];
		expect(url).toBe('https://lumbre.test/api/tasks?ids=a&notes=full');
	});

	it('reenvía includeArchived=true (no 1) junto a `notes=` en la fase 2', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		await findTasksByIds(config, ['a'], { notesQuery: 'full', includeArchived: true });
		const [url] = fetchSpy.mock.calls[0] as [string];
		expect(url).toBe('https://lumbre.test/api/tasks?ids=a&notes=full&includeArchived=true');
		expect(url).not.toContain('includeArchived=1');
	});

	it('trocea por encima de MAX_IDS_PER_REQUEST (200): dos peticiones, resultado fusionado', async () => {
		const ids = Array.from({ length: 250 }, (_, i) => `id-${i}`);
		const fetchSpy = vi.fn(async (url: string | URL) => {
			const u = new URL(String(url));
			const reqIds = (u.searchParams.get('ids') ?? '').split(',');
			const tasks = reqIds.map((id) => ({
				id,
				content: `tarea ${id}`,
				notes: null,
				done: false,
				priority: null,
				date: null,
				deadline: null,
				list: null,
				createdAt: new Date().toISOString()
			}));
			return new Response(JSON.stringify(tasks), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		vi.stubGlobal('fetch', fetchSpy);

		const map = await findTasksByIds(config, ids);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const firstIds = new URL(String(fetchSpy.mock.calls[0][0])).searchParams.get('ids')!.split(',');
		const secondIds = new URL(String(fetchSpy.mock.calls[1][0])).searchParams.get('ids')!.split(',');
		expect(firstIds).toHaveLength(200);
		expect(secondIds).toHaveLength(50);
		expect(map.size).toBe(250);
		for (const id of ids) expect(map.get(id)?.id).toBe(id);
	});
});

// b00303b5: `list_lists` — lee TODAS las listas, incluidas las de recuento 0
// (una lista vacía es invisible en `list_tasks`, que solo "ve" listas a
// través de sus tareas).
describe('listLists', () => {
	it('manda GET /api/tasks?includeLists=1 y devuelve `lists` tal cual, INCLUIDAS las de taskCount 0', async () => {
		const lists = [
			{ id: 'l1', name: 'Con tareas', taskCount: 3 },
			{ id: 'l2', name: 'Recién creada', taskCount: 0 }
		];
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ lists }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		const result = await listLists(config);
		expect(result).toEqual(lists);
		expect(result.find((l) => l.name === 'Recién creada')?.taskCount).toBe(0);

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://lumbre.test/api/tasks?includeLists=1');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
	});

	it('respuesta sin `lists` (array) lanza LumbreApiError', async () => {
		mockFetchJson({ not: 'lists' });
		await expect(listLists(config)).rejects.toThrow(/inesperada/);
	});
});

describe('listHabits (MC6)', () => {
	it('un 404 de /api/habits lanza LumbreApiError propio (404) y no pide otra ruta', async () => {
		const fetchSpy = vi.fn().mockImplementation(
			async () =>
				new Response(JSON.stringify({ message: 'Not found' }), {
					status: 404,
					headers: { 'content-type': 'application/json' }
				})
		);
		vi.stubGlobal('fetch', fetchSpy);

		const err = await listHabits(config).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LumbreApiError);
		expect((err as LumbreApiError).status).toBe(404);
		expect((err as LumbreApiError).message).toContain('/api/habits');
		expect((err as LumbreApiError).message).toContain('LUMBRE_BASE_URL');
		expect((err as LumbreApiError).message).not.toContain('export');
		expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual(['https://lumbre.test/api/habits']);
	});

	it('un 500 de /api/habits se propaga con su estado', async () => {
		mockFetchJson({ message: 'boom' }, 500);
		const err = await listHabits(config).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(LumbreApiError);
		expect((err as LumbreApiError).status).toBe(500);
	});

	it('manda GET /api/habits con el mismo Bearer y devuelve habits/habitLog', async () => {
		const habits = [{ id: 'h1', nombre: 'Ejercicio', clase: 'cadencia' as const }];
		const habitLog = [{ id: 'l1', habitId: 'h1', date: '2026-09-24' }];
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ habits, habitLog, tasks: [] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		const result = await listHabits(config);
		expect(result).toEqual({ habits, habitLog });

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://lumbre.test/api/habits');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
	});

	it('sin `habitLog` en la respuesta: cae a [] en vez de fallar', async () => {
		mockFetchJson({ habits: [] });
		const result = await listHabits(config);
		expect(result).toEqual({ habits: [], habitLog: [] });
	});

	it('respuesta sin `habits` (array) lanza LumbreApiError', async () => {
		mockFetchJson({ not: 'habits' });
		await expect(listHabits(config)).rejects.toThrow(/inesperada/);
	});
});

describe('getListLinks', () => {
	const LIST_ID = '11111111-1111-4111-8111-111111111111';
	const links = [
		{
			id: '22222222-2222-4222-8222-222222222222',
			listId: LIST_ID,
			kind: 'obsidian-note',
			targetKey: 'projects/lumbre.md',
			url: 'obsidian://open?vault=fodaveg&file=projects%2Flumbre.md',
			label: 'Proyecto Lumbre',
			updatedAt: '2026-09-08T09:00:00.000Z'
		}
	];

	it('manda GET /api/list-links?listId= con Bearer y conserva metadata y URL obsidian://', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ links }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		expect(await getListLinks(config, LIST_ID)).toEqual(links);
		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`https://lumbre.test/api/list-links?listId=${LIST_ID}`);
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
	});

	it('una respuesta sin links no se confunde con una lista vacía', async () => {
		mockFetchJson({ not: 'links' });
		await expect(getListLinks(config, LIST_ID)).rejects.toThrow(/inesperada/);
	});

	it('401 conserva el error de credencial común del cliente', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'unauthorized' }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		await expect(getListLinks(config, LIST_ID)).rejects.toThrow(/Token inválido/);
	});

	// Tarea 0a717ae9: `unauthorizedApiError` (único sitio que decide el texto
	// de un 401, ver su JSDoc) según `config.authMode` — un caso por modo.
	it('401 en modo `authMode: "token"` (o sin indicar, el default): mismo mensaje de siempre, nombra LUMBRE_TOKEN', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'unauthorized' }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		const tokenConfig: LumbreConfig = { ...config, authMode: 'token' };
		await expect(getListLinks(tokenConfig, LIST_ID)).rejects.toThrow(/Token inválido.*LUMBRE_TOKEN/);
	});

	it('401 en modo `authMode: "oauth"`: NO nombra LUMBRE_TOKEN, invita a reconectar sin exponer el token', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'unauthorized' }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		const oauthConfig: LumbreConfig = { ...config, authMode: 'oauth' };
		let message = '';
		try {
			await getListLinks(oauthConfig, LIST_ID);
			throw new Error('debía lanzar LumbreApiError');
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/autorización OAuth.*no es válida o fue revocada/);
		expect(message).not.toMatch(/LUMBRE_TOKEN/);
		expect(message).not.toContain(oauthConfig.token);
	});

	it('propaga un 5xx de la API en vez de devolver una lista vacía', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'índice de vínculos no disponible' }), {
				status: 503,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		await expect(getListLinks(config, LIST_ID)).rejects.toThrow(
			/Lumbre respondió 503: índice de vínculos no disponible/
		);
	});
});

describe('linkListNote / unlinkListNote', () => {
	const LIST_ID = '11111111-1111-4111-8111-111111111111';
	const URL = 'obsidian://open?vault=fodaveg&file=projects%2Flumbre.md';
	const NOTE_ID = '33333333-3333-4333-8333-333333333333';
	const HEBRA_URL = `https://app.hebra.pro/note/${NOTE_ID}`;
	const LINK = {
		id: '22222222-2222-4222-8222-222222222222',
		listId: LIST_ID,
		kind: 'obsidian',
		targetKey: URL,
		url: URL,
		label: 'Proyecto Lumbre',
		updatedAt: '2026-09-15T09:00:00.000Z'
	};

	it('manda link por POST con Bearer, JSON y valores recortados; devuelve el tombstone y metadata', async () => {
		const response = { ok: true, type: 'link', listId: LIST_ID, deleted: true, link: LINK };
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		expect(
			await linkListNote(config, { listId: LIST_ID, url: `  ${URL}  `, label: '  Proyecto Lumbre  ' })
		).toEqual(response);
		const [requestUrl, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(requestUrl).toBe('https://lumbre.test/api/list-links');
		expect(init.method).toBe('POST');
		expect(init.headers).toEqual({
			authorization: 'Bearer tok-123',
			'content-type': 'application/json'
		});
		expect(JSON.parse(String(init.body))).toEqual({
			type: 'link',
			listId: LIST_ID,
			target: { kind: 'obsidian', url: URL, label: 'Proyecto Lumbre' }
		});
	});

	it('manda unlink con label requerido y conserva removed=false como éxito idempotente', async () => {
		const response = { ok: true, type: 'unlink', listId: LIST_ID, deleted: false, removed: false };
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		expect(await unlinkListNote(config, { listId: LIST_ID, url: URL, label: 'Proyecto Lumbre' })).toEqual(
			response
		);
		const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(String(init.body))).toEqual({
			type: 'unlink',
			listId: LIST_ID,
			target: { kind: 'obsidian', url: URL, label: 'Proyecto Lumbre' }
		});
	});

	it('envía noteId para Hebra en link y unlink, y comprueba la identidad confirmada', async () => {
		const hebraLink = { ...LINK, kind: 'hebra', noteId: NOTE_ID, targetKey: NOTE_ID, url: HEBRA_URL };
		const fetchSpy = vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, type: 'link', listId: LIST_ID, deleted: false, link: hebraLink }), { status: 200, headers: { 'content-type': 'application/json' } }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, type: 'unlink', listId: LIST_ID, deleted: false, removed: true }), { status: 200, headers: { 'content-type': 'application/json' } }));
		vi.stubGlobal('fetch', fetchSpy);

		expect((await linkListNote(config, { listId: LIST_ID, url: HEBRA_URL, label: 'Proyecto Lumbre' })).link).toEqual(hebraLink);
		expect(await unlinkListNote(config, { listId: LIST_ID, url: HEBRA_URL, label: 'Proyecto Lumbre' })).toMatchObject({ removed: true });
		for (const [index, type] of ['link', 'unlink'].entries()) {
			const [, init] = fetchSpy.mock.calls[index] as [string, RequestInit];
			expect(JSON.parse(String(init.body))).toEqual({
				type,
				listId: LIST_ID,
				target: { kind: 'hebra', noteId: NOTE_ID, url: HEBRA_URL, label: 'Proyecto Lumbre' }
			});
		}
	});

	it('acepta noteId normalizado por PostgreSQL para una URL con UUID en mayúsculas', async () => {
		const upperId = 'ABCDEF12-3456-4ABC-8DEF-ABCDEF123456';
		const url = `https://app.hebra.pro/note/${upperId}`;
		// El parser normaliza noteId Y targetKey a minúsculas (mismo criterio que
		// `hebraListNoteId` del servidor), así que la confirmación esperada también
		// llega en minúsculas.
		const link = { ...LINK, kind: 'hebra', noteId: upperId.toLowerCase(), targetKey: upperId.toLowerCase(), url };
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, type: 'link', listId: LIST_ID, deleted: false, link }), { status: 200, headers: { 'content-type': 'application/json' } })));
		expect((await linkListNote(config, { listId: LIST_ID, url, label: 'Proyecto Lumbre' })).link).toEqual(link);
	});

	it.each(['https', 'hebra', 'hebra con target'])('vincula y desvincula una nota importada UUID v5 por %s', async (form) => {
		const noteId = 'ea4cc2ed-ebc8-5863-a569-ded9c1bbdcca';
		const upperId = noteId.toUpperCase();
		const url = form === 'https'
			? `https://app.hebra.pro/note/${upperId}`
			: `hebra://note/${upperId}${form === 'hebra con target' ? `?target=note%3A${upperId}%3Aheading%3AResumen` : ''}`;
		const link = { ...LINK, kind: 'hebra', noteId, targetKey: noteId, url };
		const fetchSpy = vi.fn()
			.mockResolvedValueOnce(Response.json({ ok: true, type: 'link', listId: LIST_ID, deleted: false, link }))
			.mockResolvedValueOnce(Response.json({ ok: true, type: 'unlink', listId: LIST_ID, deleted: false, removed: true }));
		vi.stubGlobal('fetch', fetchSpy);

		expect((await linkListNote(config, { listId: LIST_ID, url, label: LINK.label })).link).toEqual(link);
		expect(await unlinkListNote(config, { listId: LIST_ID, url, label: LINK.label })).toMatchObject({ removed: true });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		for (const [index, type] of ['link', 'unlink'].entries()) {
			const [requestUrl, init] = fetchSpy.mock.calls[index] as [string, RequestInit];
			expect(requestUrl).toBe('https://lumbre.test/api/list-links');
			expect(init.method).toBe('POST');
			expect(JSON.parse(String(init.body))).toEqual({
				type,
				listId: LIST_ID,
				target: { kind: 'hebra', noteId, url, label: LINK.label }
			});
		}
	});

	it('acepta el deep link nativo hebra://note/<uuid>, con y sin ?target=, y lo envía literal', async () => {
		const nativeUrl = `hebra://note/${NOTE_ID}`;
		const nativeUrlWithTarget = `hebra://note/${NOTE_ID}?target=note%3A${NOTE_ID}`;
		for (const url of [nativeUrl, nativeUrlWithTarget]) {
			const hebraLink = { ...LINK, kind: 'hebra', noteId: NOTE_ID, targetKey: NOTE_ID, url };
			const fetchSpy = vi.fn().mockResolvedValue(
				new Response(
					JSON.stringify({ ok: true, type: 'link', listId: LIST_ID, deleted: false, link: hebraLink }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
			);
			vi.stubGlobal('fetch', fetchSpy);
			const result = await linkListNote(config, { listId: LIST_ID, url, label: 'Proyecto Lumbre' });
			expect(result.link).toEqual(hebraLink);
			const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
			expect(JSON.parse(String(init.body))).toEqual({
				type: 'link',
				listId: LIST_ID,
				target: { kind: 'hebra', noteId: NOTE_ID, url, label: 'Proyecto Lumbre' }
			});
		}
	});

	it.each([
		['noteId distinto', { ...LINK, kind: 'hebra', noteId: '44444444-4444-4444-8444-444444444444', targetKey: NOTE_ID, url: HEBRA_URL }],
		['targetKey URL', { ...LINK, kind: 'hebra', noteId: NOTE_ID, targetKey: HEBRA_URL, url: HEBRA_URL }],
		['kind distinto', { ...LINK, kind: 'obsidian', noteId: NOTE_ID, targetKey: NOTE_ID, url: HEBRA_URL }]
	])('rechaza confirmación Hebra con %s', async (_name, link) => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, type: 'link', listId: LIST_ID, deleted: false, link }), { status: 200, headers: { 'content-type': 'application/json' } })));
		await expect(linkListNote(config, { listId: LIST_ID, url: HEBRA_URL, label: 'Proyecto Lumbre' })).rejects.toThrow(/respuesta inesperada/);
	});

	it.each([
		['link sin ok', linkListNote, { type: 'link', listId: LIST_ID, deleted: false, link: LINK }],
		['link sin deleted', linkListNote, { ok: true, type: 'link', listId: LIST_ID, link: LINK }],
		['link sin metadata', linkListNote, { ok: true, type: 'link', listId: LIST_ID, deleted: false }],
		[
			'unlink sin removed',
			unlinkListNote,
			{ ok: true, type: 'unlink', listId: LIST_ID, deleted: false }
		],
		[
			'respuesta para otra lista',
			unlinkListNote,
			{ ok: true, type: 'unlink', listId: '33333333-3333-4333-8333-333333333333', deleted: false, removed: true }
		]
	] as const)('rechaza una respuesta malformada: %s', async (_name, operation, response) => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		await expect(operation(config, { listId: LIST_ID, url: URL, label: 'Proyecto Lumbre' })).rejects.toThrow(
			/respuesta inesperada/
		);
	});

	it('propaga los errores HTTP con el helper común', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ message: 'Lista no encontrada en esta cuenta' }), {
				status: 404,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);
		await expect(linkListNote(config, { listId: LIST_ID, url: URL, label: 'Proyecto Lumbre' })).rejects.toThrow(
			/Lumbre respondió 404: Lista no encontrada/
		);
	});
});

describe('parseListNoteUrl', () => {
	const UUID = 'ea4cc2ed-ebc8-4863-8569-ded9c1bbdcca';
	const UUID_UPPER = UUID.toUpperCase();

	it.each([1, 2, 3, 4, 5, 6, 7, 8])('acepta UUID v%i con todas las variantes RFC, igual que Lumbre', (version) => {
		for (const variant of ['8', '9', 'a', 'b']) {
			const noteId = `ea4cc2ed-ebc8-${version}863-${variant}569-ded9c1bbdcca`;
			for (const url of [`https://app.hebra.pro/note/${noteId.toUpperCase()}`, `hebra://note/${noteId.toUpperCase()}`]) {
				expect(parseListNoteUrl(url)).toEqual({ kind: 'hebra', noteId, targetKey: noteId });
			}
		}
	});

	it.each([
		'ea4cc2ed-ebc8-0863-8569-ded9c1bbdcca',
		'ea4cc2ed-ebc8-9863-8569-ded9c1bbdcca',
		'ea4cc2ed-ebc8-f863-8569-ded9c1bbdcca',
		'ea4cc2ed-ebc8-5863-7569-ded9c1bbdcca',
		'ea4cc2ed-ebc8-5863-c569-ded9c1bbdcca',
		'ea4cc2ed-ebc8-5863-8569-ded9c1bbdcc'
	])('rechaza el id fuera del contrato RFC %s en ambas formas de URL', (noteId) => {
		for (const url of [`https://app.hebra.pro/note/${noteId}`, `hebra://note/${noteId}`]) {
			expect(parseListNoteUrl(url)).toBeNull();
		}
	});

	it.each([
		['obsidian://', 'obsidian://open?vault=fodaveg&file=nota.md', { kind: 'obsidian', targetKey: 'obsidian://open?vault=fodaveg&file=nota.md' }],
		['https://', `https://app.hebra.pro/note/${UUID}`, { kind: 'hebra', noteId: UUID, targetKey: UUID }],
		['https:// en mayúsculas', `https://app.hebra.pro/note/${UUID_UPPER}`, { kind: 'hebra', noteId: UUID, targetKey: UUID }],
		['hebra:// sin target', `hebra://note/${UUID}`, { kind: 'hebra', noteId: UUID, targetKey: UUID }],
		['hebra:// en mayúsculas', `hebra://note/${UUID_UPPER}`, { kind: 'hebra', noteId: UUID, targetKey: UUID }],
		// URL real generada por la app de Hebra: `:` codificado como `%3A`.
		[
			'hebra:// con ?target= codificado (%3A)',
			`hebra://note/${UUID}?target=note%3A${UUID}`,
			{ kind: 'hebra', noteId: UUID, targetKey: UUID }
		],
		[
			'hebra:// con ?target= sin codificar',
			`hebra://note/${UUID}?target=note:${UUID}`,
			{ kind: 'hebra', noteId: UUID, targetKey: UUID }
		],
		[
			'hebra:// con ?target= de un heading (colapsa al targetKey de la nota)',
			`hebra://note/${UUID}?target=note:${UUID}:heading:Resumen`,
			{ kind: 'hebra', noteId: UUID, targetKey: UUID }
		],
		[
			'hebra:// con ?target= de un bloque (colapsa al targetKey de la nota)',
			`hebra://note/${UUID}?target=note:${UUID}:block:abc123`,
			{ kind: 'hebra', noteId: UUID, targetKey: UUID }
		]
	])('acepta %s', (_name, raw, expected) => {
		expect(parseListNoteUrl(raw)).toEqual(expected);
	});

	it.each([
		['hebra con host distinto', `hebra://tag/${UUID}`],
		['hebra sin path', 'hebra://note/'],
		['hebra con path extra', `hebra://note/${UUID}/extra`],
		['hebra con uuid inválido', 'hebra://note/no-es-un-uuid'],
		['hebra con variante uuid inválida', 'hebra://note/ea4cc2ed-ebc8-1863-1569-ded9c1bbdcca'],
		['hebra con credenciales', `hebra://user:pass@note/${UUID}`],
		['hebra con puerto', `hebra://note:8443/${UUID}`],
		['hebra con fragmento', `hebra://note/${UUID}#heading`],
		['hebra con query ajena a target', `hebra://note/${UUID}?from=lumbre`],
		['hebra con target de otro uuid', `hebra://note/${UUID}?target=note:44444444-4444-4444-8444-444444444444`],
		['hebra con target que no empieza por note:', `hebra://note/${UUID}?target=${UUID}`],
		['hebra con target duplicado', `hebra://note/${UUID}?target=note:${UUID}&target=note:${UUID}`],
		['https con host distinto', `https://app.hebra.pro.evil.test/note/${UUID}`],
		['https con query', `https://app.hebra.pro/note/${UUID}?x=1`],
		['https con fragmento', `https://app.hebra.pro/note/${UUID}#frag`],
		['https con esquema en mayúsculas', `HTTPS://app.hebra.pro/note/${UUID}`],
		['https con host en mayúsculas', `https://APP.hebra.pro/note/${UUID}`],
		['https con /Note/ en mayúsculas', `https://app.hebra.pro/Note/${UUID}`],
		['https con barra final', `https://app.hebra.pro/note/${UUID}/`],
		['hebra con target de sufijo inválido', `hebra://note/${UUID}?target=note:${UUID}:cualquier-cosa`],
		['hebra con ancla vacía', `hebra://note/${UUID}?target=note:${UUID}:heading:`],
		['hebra con salto de línea', `hebra://note/${UUID.slice(0, 20)}\n${UUID.slice(20)}`],
		['hebra con CR', `hebra://note/${UUID}\r?target=note:${UUID}`],
		['https con salto de línea', `https://app.hebra.pro/note/${UUID}\n`],
		['obsidian con salto de línea', 'obsidian://open?vault=a\nb&file=n.md'],
		['obsidian con U+2028', 'obsidian://open?vault=a b&file=n.md'],
		['hebra con NUL', `hebra://note/${UUID}?target=note:${UUID}:heading:a\u0000`],
		['https con variante uuid inválida', 'https://app.hebra.pro/note/ea4cc2ed-ebc8-1863-1569-ded9c1bbdcca'],
		['más de 2048 caracteres', `obsidian://open?file=${'a'.repeat(2_049)}`],
		['más de 2048 bytes UTF-8', `obsidian://open?file=${'á'.repeat(1_025)}`],
		['no es una URL', 'no-es-una-url']
	])('rechaza %s', (_name, raw) => {
		expect(parseListNoteUrl(raw)).toBeNull();
	});
});

// `scope=upcoming` + `days` (2026-07-26): ventana RODANTE de N días contando
// hoy — `week` es la semana de CALENDARIO y en domingo no tiene nada delante.
describe('listTasks — scope upcoming', () => {
	it('reenvía `scope=upcoming` y `days` tal cual en la query', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);

		await listTasks(config, { scope: 'upcoming', days: 3 });
		expect(fetchSpy.mock.calls[0][0]).toBe('https://lumbre.test/api/tasks?scope=upcoming&days=3');
	});

	it('sin `days` no manda el parámetro (el default 7 lo pone el servidor)', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);

		await listTasks(config, { scope: 'upcoming' });
		expect(fetchSpy.mock.calls[0][0]).toBe('https://lumbre.test/api/tasks?scope=upcoming');
	});
});

describe('includeArchived — contrato GET /api/tasks', () => {
	it('listTasks reenvía el literal includeArchived=true (no 1) y conserva los demás filtros', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);

		await listTasks(config, { scope: 'all', includeDone: true, includeArchived: true });
		const [url] = fetchSpy.mock.calls[0] as [string];
		expect(url).toBe(
			'https://lumbre.test/api/tasks?scope=all&includeDone=true&includeArchived=true'
		);
		expect(url).not.toContain('includeArchived=1');
	});

	it('findTaskById permite recuperar una archivada solo cuando se solicita y usa `true`', async () => {
		const fetchSpy = vi.fn().mockImplementation(() =>
			Promise.resolve(
				new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
			)
		);
		vi.stubGlobal('fetch', fetchSpy);

		await findTaskById(config, 'task-1');
		await findTaskById(config, 'task-1', { includeArchived: true });

		expect(fetchSpy.mock.calls[0][0]).toBe('https://lumbre.test/api/tasks?id=task-1');
		expect(fetchSpy.mock.calls[1][0]).toBe(
			'https://lumbre.test/api/tasks?id=task-1&includeArchived=true'
		);
	});

	it('findTaskById reenvía `notes=` cuando se pide (la existencia no necesita la nota)', async () => {
		const fetchSpy = vi.fn().mockImplementation(() =>
			Promise.resolve(
				new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
			)
		);
		vi.stubGlobal('fetch', fetchSpy);

		await findTaskById(config, 'task-1', { notesQuery: 'none' });

		expect(fetchSpy.mock.calls[0][0]).toBe('https://lumbre.test/api/tasks?id=task-1&notes=none');
	});
});

describe('runBatch', () => {
	it('manda POST /api/batch con {ops} y devuelve `results` tal cual, con notices [] si no vienen', async () => {
		const results: BatchResultItem[] = [{ index: 0, type: 'mutate', ok: true, id: 'x' }];
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ ok: true, results }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchSpy);

		const ops = [{ type: 'mutate' as const, taskId: 'x', kind: 'complete' as const, payload: { done: true } }];
		const got = await runBatch(config, ops);
		expect(got).toEqual({ results, notices: [] });

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://lumbre.test/api/batch');
		expect(init.method).toBe('POST');
		expect(JSON.parse(init.body as string)).toEqual({ ops });
	});

	it('respuesta sin `results` array lanza LumbreApiError', async () => {
		mockFetchJson({ ok: true });
		await expect(runBatch(config, [])).rejects.toThrow(/no confirmó el batch/);
	});

	it('MC1: conserva `materialization` por op y devuelve los `notices` del lote', async () => {
		const results: BatchResultItem[] = [
			{ index: 0, type: 'mutate', ok: true, id: 'x', materialization: 'noop' },
			{ index: 1, type: 'mutate', ok: true, id: 'y', materialization: 'quarantined' }
		];
		mockFetchJson({ ok: true, results, notices: ['La lista destino estaba borrada', 42] });
		const got = await runBatch(config, []);
		expect(got.results).toEqual(results);
		// Lo que no es cadena se descarta en vez de romper el informe.
		expect(got.notices).toEqual(['La lista destino estaba borrada']);
	});
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('addTask / mutateTask — resultado real (MC1)', () => {
	it('addTask devuelve los notices de /api/ingest', async () => {
		mockFetchJson({ ok: true, notices: ['Fue a la Bandeja'] });
		await expect(addTask(config, { text: 'a' })).resolves.toEqual({
			taskId: expect.stringMatching(UUID_PATTERN),
			notices: ['Fue a la Bandeja']
		});
	});

	it('addTask sin notices (servidor que no los manda) devuelve []', async () => {
		mockFetchJson({ ok: true });
		await expect(addTask(config, { text: 'a' })).resolves.toMatchObject({ notices: [] });
	});

	it('addTask manda SIEMPRE `literal: true` a /api/ingest, aunque el llamante no lo pida (tarea cd39f028)', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		await addTask(config, { text: 'a', list: 'Casa' });
		const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
		expect(body).toMatchObject({ text: 'a', list: 'Casa', literal: true });
	});

	it('addTask sin `clientTaskId` genera un uuid, lo manda a /api/ingest y lo devuelve como `taskId`', async () => {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		const { taskId } = await addTask(config, { text: 'a' });
		const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
		expect(taskId).toMatch(UUID_PATTERN);
		expect(body.clientTaskId).toBe(taskId);
	});

	it('addTask con `clientTaskId` manda y devuelve ESE id; dos llamadas con el mismo id mandan el mismo', async () => {
		const clientTaskId = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
		const fetchSpy = vi.fn().mockImplementation(async () =>
			new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		const first = await addTask(config, { text: 'a', clientTaskId });
		const second = await addTask(config, { text: 'a', clientTaskId });
		const sentIds = fetchSpy.mock.calls.map(
			([, init]) => (JSON.parse(String((init as RequestInit).body)) as { clientTaskId: string }).clientTaskId
		);
		expect([first.taskId, second.taskId]).toEqual([clientTaskId, clientTaskId]);
		expect(sentIds).toEqual([clientTaskId, clientTaskId]);
	});

	it('mutateTask devuelve el outcome y los notices de /api/mutations', async () => {
		mockFetchJson({ ok: true, outcome: 'not-found', outcomes: ['not-found'], notices: ['n1'] });
		await expect(
			mutateTask(config, { taskId: 'x', kind: 'removeBrlEntry', payload: {} })
		).resolves.toEqual({ outcome: 'not-found', notices: ['n1'] });
	});

	it('mutateTask con un outcome desconocido o ausente no lo inventa', async () => {
		mockFetchJson({ ok: true, outcome: 'algo-nuevo' });
		await expect(
			mutateTask(config, { taskId: 'x', kind: 'removeBrlEntry', payload: {} })
		).resolves.toEqual({ notices: [] });
	});

	/**
	 * SY6 (commit `4e86db536` de lumbre, 24 sep 2026): `/api/mutations` ganó un
	 * quinto `outcome`, `'quarantined'` — antes de ese fix salía disfrazado de
	 * `'queued'`. Sin este valor en `MUTATION_OUTCOMES`, `mutateTask` lo habría
	 * tratado como "desconocido" y lo habría tirado (mismo camino que el test
	 * de arriba), dejando la op «sin confirmar» en vez de en cuarentena.
	 */
	it('mutateTask reconoce el outcome `quarantined` (SY6)', async () => {
		mockFetchJson({ ok: true, outcome: 'quarantined', outcomes: ['quarantined'] });
		await expect(
			mutateTask(config, { taskId: 'x', kind: 'removeBrlEntry', payload: {} })
		).resolves.toEqual({ outcome: 'quarantined', notices: [] });
	});
});

describe('mergeRecurrencePatch (MC3)', () => {
	const habit: IngestRecurrence = { freq: 'weekly', interval: 1, byWeekday: [0, 3], streak: true };

	it('un campo no enviado se conserva: cambiar interval no le quita streak ni byWeekday', () => {
		expect(mergeRecurrencePatch({ interval: 2 }, habit)).toEqual({
			rule: { freq: 'weekly', interval: 2, byWeekday: [0, 3], streak: true }
		});
	});

	it('null quita byWeekday/until/count y streak:false quita el hábito', () => {
		const current: IngestRecurrence = { ...habit, until: '2026-12-31', count: 10 };
		expect(
			mergeRecurrencePatch({ byWeekday: null, until: null, count: null, streak: false }, current)
		).toEqual({ rule: { freq: 'weekly', interval: 1 } });
	});

	it('byWeekday se descarta si la regla deja de ser semanal de calendario', () => {
		expect(mergeRecurrencePatch({ freq: 'daily' }, habit)).toEqual({
			rule: { freq: 'daily', interval: 1, streak: true }
		});
		expect(mergeRecurrencePatch({ mode: 'afterCompletion' }, habit)).toEqual({
			rule: { freq: 'weekly', interval: 1, mode: 'afterCompletion', streak: true }
		});
	});

	it('mode:calendar vuelve al modo por defecto (sin clave mode)', () => {
		const after: IngestRecurrence = { freq: 'monthly', interval: 1, mode: 'afterCompletion' };
		expect(mergeRecurrencePatch({ mode: 'calendar' }, after)).toEqual({ rule: { freq: 'monthly', interval: 1 } });
	});

	it('tarea sin regla: el parche necesita freq; con freq es la regla nueva', () => {
		expect(mergeRecurrencePatch({ interval: 2 }, null)).toEqual({ error: expect.stringMatching(/no repite/) });
		expect(mergeRecurrencePatch({ freq: 'weekly', byWeekday: [0, 3] }, null)).toEqual({
			rule: { freq: 'weekly', byWeekday: [0, 3] }
		});
	});

	it('regla desconocida (servidor sin `recurrence`): sin freq se rechaza en vez de adivinar', () => {
		expect(mergeRecurrencePatch({ streak: true }, undefined)).toEqual({
			error: expect.stringMatching(/no se pudo leer la regla actual/)
		});
	});
});

describe('collectExistenceCheckIds', () => {
	it('recoge taskId/subtaskId SOLO de las 13 ops que targetean una tarea (MC7 añade archive/unarchive), deduplicados', () => {
		const ops: MutateTasksOp[] = [
			{ op: 'complete', taskId: 't1' },
			{ op: 'cancel', taskId: 't1' }, // repetido: una sola entrada
			{ op: 'complete_subtask', subtaskId: 's1' },
			{ op: 'add_task', text: 'nueva' }, // NO targetea tarea existente
			{ op: 'create_list', name: 'Lista' }, // NO targetea tarea
			{ op: 'remove_section', sectionId: 'sec1' } // NO targetea tarea
		];
		expect(collectExistenceCheckIds(ops).sort()).toEqual(['s1', 't1']);
	});

	it('lote vacío → []', () => {
		expect(collectExistenceCheckIds([])).toEqual([]);
	});

	it('restore NO pide existencia: su tarea está borrada y la búsqueda nunca la vería', () => {
		expect(collectExistenceCheckIds([{ op: 'restore', taskId: 't-borrada' }])).toEqual([]);
	});

	it('register_habit NO pide existencia de tarea: su objetivo es un HÁBITO (MC6)', () => {
		expect(collectExistenceCheckIds([{ op: 'register_habit', habitId: 'h1' }])).toEqual([]);
	});

	it('set_waiting/clear_waiting SÍ piden existencia (targetean una tarea, MC6)', () => {
		expect(
			collectExistenceCheckIds([
				{ op: 'set_waiting', taskId: 't1', until: '2099-01-01' },
				{ op: 'clear_waiting', taskId: 't1' }
			])
		).toEqual(['t1']);
	});

	it('archive/unarchive SÍ piden existencia (targetean una tarea, MC7)', () => {
		expect(
			collectExistenceCheckIds([
				{ op: 'archive', taskId: 't1' },
				{ op: 'unarchive', taskId: 't1' }
			])
		).toEqual(['t1']);
	});

	it('skip_occurrence NO pide existencia: su objetivo es una SERIE, no una tarea/subtarea (MC7)', () => {
		expect(collectExistenceCheckIds([{ op: 'skip_occurrence', seriesId: 's1', date: '2026-10-01' }])).toEqual(
			[]
		);
	});

	it('archive_habit/unarchive_habit/delete_habit NO piden existencia de tarea: su objetivo es un HÁBITO (MC7)', () => {
		expect(
			collectExistenceCheckIds([
				{ op: 'archive_habit', habitId: 'h1' },
				{ op: 'unarchive_habit', habitId: 'h1' },
				{ op: 'delete_habit', habitId: 'h1' }
			])
		).toEqual([]);
	});

	it('set_parent pide existencia del objetivo y de su madre no-null en el mismo lote; null no añade madre', () => {
		expect(
			collectExistenceCheckIds([
				{ op: 'set_parent', taskId: 't1', parentId: 'p1' },
				{ op: 'set_parent', taskId: 't2', parentId: null },
				{ op: 'set_parent', taskId: 't3', parentId: 'p1' } // madre repetida: una sola entrada
			]).sort()
		).toEqual(['p1', 't1', 't2', 't3']);
	});
});

describe('collectSeriesSeedIds (CX6)', () => {
	const row = (id: string, seriesId: string | null): LumbreTask => ({
		id,
		content: id,
		notes: null,
		done: false,
		priority: null,
		date: null,
		deadline: null,
		list: null,
		createdAt: new Date().toISOString(),
		parentId: null,
		seriesId
	});

	it('pide solo las semillas de ocurrencias con parche parcial que aún no están leídas', () => {
		const existing = new Map([
			['o1', row('o1', 's1')],
			['o2', row('o2', 's2')],
			['o3', row('o3', 's1')],
			['s2', row('s2', 's2')],
			['seed', row('seed', 'seed')],
			['t1', row('t1', null)]
		]);
		const ops: MutateTasksOp[] = [
			{ op: 'update', taskId: 'o1', recurrence: { interval: 2 } },
			{ op: 'update', taskId: 'o3', recurrence: { interval: 3 } }, // misma semilla: una vez
			{ op: 'update', taskId: 'o2', recurrence: { interval: 2 } }, // semilla ya leída
			{ op: 'update', taskId: 'seed', recurrence: { interval: 2 } }, // es la semilla
			{ op: 'update', taskId: 't1', recurrence: { freq: 'daily' } }, // sin serie
			{ op: 'update', taskId: 'o1', recurrence: null }, // apagar: no fusiona
			{ op: 'update', taskId: 'o1', content: 'x' } // sin regla
		];
		expect(collectSeriesSeedIds(ops, existing)).toEqual(['s1']);
	});
});

describe('buildBatchFromOps', () => {
	function topLevel(id: string, overrides: Partial<LumbreTask> = {}): LumbreTask {
		return {
			id,
			content: `tarea ${id}`,
			notes: null,
			done: false,
			priority: null,
			date: null,
			deadline: null,
			list: null,
			createdAt: new Date().toISOString(),
			parentId: null,
			...overrides
		};
	}

	it('op mutate-sobre-tarea con id EXISTENTE se traduce a BatchOp y viaja', () => {
		const ops: MutateTasksOp[] = [{ op: 'complete', taskId: 't1', done: true }];
		const existing = new Map([['t1', topLevel('t1')]]);
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(originalIndexes).toEqual([0]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'complete', payload: { done: true } }
		]);
	});

	it('restore sobre un id que NO está en `existing` viaja igual, como kind:restore sin payload', () => {
		const ops: MutateTasksOp[] = [{ op: 'restore', taskId: 't-borrada' }];
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped).toEqual([]);
		expect(originalIndexes).toEqual([0]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 't-borrada', kind: 'restore', payload: {} }]);
	});

	it('MC3: update.recurrence parcial sobre un hábito viaja FUSIONADO con la regla vigente', () => {
		const habit = topLevel('h1', {
			recurrence: { freq: 'weekly', interval: 1, byWeekday: [0, 3], streak: true },
			seriesId: 'h1'
		});
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 'h1', recurrence: { interval: 2 } }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['h1', habit]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 'h1',
				kind: 'update',
				payload: { recurrence: { freq: 'weekly', interval: 2, byWeekday: [0, 3], streak: true } }
			}
		]);
	});

	it('MC3: update.recurrence sin freq sobre una tarea que no repite se descarta con el motivo', () => {
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 't1', recurrence: { streak: true } }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', topLevel('t1', { recurrence: null })]]));
		expect(batchOps).toEqual([]);
		expect(skipped).toEqual([{ index: 0, error: expect.stringMatching(/^update: la tarea no repite/) }]);
	});

	it('CX6: parche parcial desde una ocurrencia CERRADA con regla vieja se fusiona contra la regla de la SEMILLA', () => {
		// La serie pasó de lunes (0) a jueves (3): la semilla (archivada) ya dice
		// jueves, pero la ocurrencia cerrada conserva su copia vieja de lunes. La
		// app escribe la regla fusionada en TODA la serie, así que fusionar contra
		// la copia de la ocurrencia devolvería la serie a los lunes.
		const seed = topLevel('s1', {
			seriesId: 's1',
			archivedAt: '2026-09-20T10:00:00.000Z',
			recurrence: { freq: 'weekly', interval: 1, byWeekday: [3] }
		});
		const closed = topLevel('o1', {
			seriesId: 's1',
			done: true,
			recurrence: { freq: 'weekly', interval: 1, byWeekday: [0] }
		});
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 'o1', recurrence: { interval: 2 } }];
		const { batchOps, skipped } = buildBatchFromOps(
			ops,
			new Map([
				['o1', closed],
				['s1', seed]
			])
		);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 'o1',
				kind: 'update',
				payload: { recurrence: { freq: 'weekly', interval: 2, byWeekday: [3] } }
			}
		]);
	});

	it('CX6: ocurrencia sin semilla legible (borrada) fusiona contra su propia regla, como antes', () => {
		const orphan = topLevel('o1', {
			seriesId: 's-borrada',
			recurrence: { freq: 'weekly', interval: 1, byWeekday: [0] }
		});
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 'o1', recurrence: { interval: 2 } }];
		const { batchOps } = buildBatchFromOps(ops, new Map([['o1', orphan]]));
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 'o1',
				kind: 'update',
				payload: { recurrence: { freq: 'weekly', interval: 2, byWeekday: [0] } }
			}
		]);
	});

	it('CX7: recurrence:null sobre una tarea ARCHIVADA con otros campos se rechaza con el motivo', () => {
		const archived = topLevel('s1', { seriesId: 's1', archivedAt: '2026-09-20T10:00:00.000Z' });
		const ops: MutateTasksOp[] = [
			{ op: 'update', taskId: 's1', recurrence: null, content: 'otro título', priority: 'p1' }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', archived]]));
		expect(batchOps).toEqual([]);
		expect(skipped).toEqual([
			{ index: 0, error: expect.stringMatching(/^update: .*archivada.*content, priority/) }
		]);
	});

	it('CX7: recurrence:null a solas sobre una tarea ARCHIVADA sigue viajando', () => {
		const archived = topLevel('s1', { seriesId: 's1', archivedAt: '2026-09-20T10:00:00.000Z' });
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 's1', recurrence: null }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', archived]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 's1', kind: 'update', payload: { recurrence: null } }]);
	});

	it('update.recurrence:null sigue viajando tal cual (apagar la serie)', () => {
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 't1', recurrence: null }];
		const { batchOps } = buildBatchFromOps(ops, new Map([['t1', topLevel('t1')]]));
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 't1', kind: 'update', payload: { recurrence: null } }]);
	});

	it('op mutate-sobre-tarea con id INEXISTENTE se descarta (skipped), NO viaja en batchOps', () => {
		const ops: MutateTasksOp[] = [{ op: 'complete', taskId: 'no-existe' }];
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, new Map());
		expect(batchOps).toEqual([]);
		expect(originalIndexes).toEqual([]);
		expect(skipped).toEqual([{ index: 0, error: expect.stringMatching(/no está entre/i) }]);
	});

	it('una op fallida no impide las demás — el índice ORIGINAL se conserva pese al hueco', () => {
		const ops: MutateTasksOp[] = [
			{ op: 'complete', taskId: 'no-existe' },
			{ op: 'delete', taskId: 't1' }
		];
		const existing = new Map([['t1', topLevel('t1')]]);
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([{ index: 0, error: expect.any(String) }]);
		expect(originalIndexes).toEqual([1]); // la única enviada es la op de índice 1
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 't1', kind: 'delete', payload: {} }]);
	});

	it.each([
		['set_section', { op: 'set_section', taskId: 's1', section: 'Bugs' } satisfies MutateTasksOp],
		['move_to_list', { op: 'move_to_list', taskId: 's1', list: 'Proyecto' } satisfies MutateTasksOp]
	])('subtarea en `op:"%s"` (residencia): se descarta', (_name, op) => {
		const sub = topLevel('s1', { parentId: 't1' });
		const { batchOps, skipped } = buildBatchFromOps([op], new Map([['s1', sub]]));
		expect(batchOps).toEqual([]);
		expect(skipped[0].error).toMatch(/SUBTAREA/);
	});

	/**
	 * Superficie 2 (la 1 es la tool individual, en
	 * `describe('reschedule_task sobre una subtarea …')` y, con el cableado
	 * real, en `index.test.ts`): un `op:"reschedule"` sobre una subtarea entra
	 * con CUALQUIER payload. Fue condicional (fecha sí, `date: null` no) hasta
	 * el 2026-09-04; la condición se retiró al entrar en la app el guard de
	 * `parentId` de `task-ops.unscheduleTask` (`a745235a`).
	 */
	it('subtarea en `op:"reschedule"` CON fecha: se ACEPTA y viaja en batchOps', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [{ op: 'reschedule', taskId: 's1', date: '2026-01-01' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 's1', kind: 'reschedule', payload: { date: '2026-01-01' } }
		]);
	});

	it('subtarea en `op:"reschedule"` con date:null: TAMBIÉN se acepta y viaja en batchOps', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [{ op: 'reschedule', taskId: 's1', date: null }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 's1', kind: 'reschedule', payload: { date: null } }
		]);
	});

	it('CONTROL — tarea RAÍZ en `op:"reschedule"` con date:null: sigue viajando', () => {
		const ops: MutateTasksOp[] = [{ op: 'reschedule', taskId: 't1', date: null }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', topLevel('t1')]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'reschedule', payload: { date: null } }
		]);
	});

	it('un lote de `reschedule` sobre la MISMA subtarea (con fecha y sin ella) viaja ENTERO', () => {
		// Antes el primer elemento se descartaba y el lote salía a 2 de 3; el
		// índice original de los que sí viajaban es lo que hay que conservar.
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [
			{ op: 'reschedule', taskId: 's1', date: null },
			{ op: 'reschedule', taskId: 's1', date: '2026-01-01' },
			{ op: 'complete', taskId: 't1' }
		];
		const existing = new Map([
			['s1', sub],
			['t1', topLevel('t1')]
		]);
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(originalIndexes).toEqual([0, 1, 2]);
		expect(batchOps).toHaveLength(3);
	});

	it('la decisión de subtarea de una op sale de la tabla, y solo la de una tarea targeteada', () => {
		// Guardarraíl de que ninguna op depende ya del PAYLOAD: el mismo
		// `reschedule` con y sin fecha tiene que dar el MISMO veredicto, y una
		// op que no targetea una tarea no comprueba existencia.
		const sub = topLevel('s1', { parentId: 't1' });
		const existing = new Map([['s1', sub]]);
		for (const date of [null, '2026-01-01']) {
			const built = buildBatchFromOps([{ op: 'reschedule', taskId: 's1', date }], existing);
			expect(built.skipped).toEqual([]);
			expect(built.batchOps).toHaveLength(1);
		}
		expect(buildBatchFromOps([{ op: 'update', taskId: 's1', content: 'x' }], existing).skipped).toEqual([]);
		expect(
			buildBatchFromOps([{ op: 'set_section', taskId: 's1', section: null }], existing).skipped
		).toEqual([{ index: 0, error: subtaskNotAllowedError('s1').message }]);
		// Op que NO targetea una tarea: pasa sin estar en `existing`.
		expect(buildBatchFromOps([{ op: 'create_list', name: 'X' }], new Map()).skipped).toEqual([]);
	});

	/**
	 * MC2 del audit de paridad (23 sep 2026): dos ramas del materializador de
	 * la app descartan la op en SILENCIO y aun así devuelven `applied`
	 * (`inbound-materialize.ts`, cases `setSection`/`addSubtask`) — el cliente
	 * ya no se fía de ese resultado y las rechaza ANTES de encolar.
	 */
	it('set_section sobre una tarea SIN lista (`somedayListId` ausente): se rechaza ANTES de encolar', () => {
		const sinLista = topLevel('t1'); // somedayListId ausente
		const ops: MutateTasksOp[] = [{ op: 'set_section', taskId: 't1', section: 'Bugs' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', sinLista]]));
		expect(batchOps).toEqual([]);
		expect(skipped).toEqual([{ index: 0, error: taskWithoutListNotAllowedError('t1').message }]);
	});

	it('set_section para QUITAR la sección (`section: null`) sobre una tarea SIN lista: también se rechaza', () => {
		// La app la ignora igual en silencio (`if (!t.somedayListId) break`,
		// sin mirar el valor de `section`) — el rechazo local es simétrico.
		const sinLista = topLevel('t1');
		const ops: MutateTasksOp[] = [{ op: 'set_section', taskId: 't1', section: null }];
		const { skipped } = buildBatchFromOps(ops, new Map([['t1', sinLista]]));
		expect(skipped).toEqual([{ index: 0, error: taskWithoutListNotAllowedError('t1').message }]);
	});

	it('CONTROL — set_section sobre una tarea CON lista: sigue viajando en batchOps', () => {
		const conLista = topLevel('t1', { somedayListId: 'l1' });
		const ops: MutateTasksOp[] = [{ op: 'set_section', taskId: 't1', section: 'Bugs' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', conLista]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'setSection', payload: { section: 'Bugs' } }
		]);
	});

	it('set_parent null + set_section en el MISMO lote (tarea sin lista previa): no se rechaza, decide el servidor', () => {
		const sinLista = topLevel('t1');
		const ops: MutateTasksOp[] = [
			{ op: 'set_parent', taskId: 't1', parentId: null },
			{ op: 'set_section', taskId: 't1', section: 'Bugs' }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', sinLista]]));
		expect(skipped).toEqual([]);
		expect(batchOps.map((o) => (o as { kind: string }).kind)).toEqual(['setParent', 'setSection']);
	});

	it('set_parent null + set_section sobre una SUBTAREA: la saca a primer nivel y la sección ya no se rechaza por subtarea', () => {
		const sub = topLevel('s1', { parentId: 'm1' });
		const ops: MutateTasksOp[] = [
			{ op: 'set_parent', taskId: 's1', parentId: null },
			{ op: 'set_section', taskId: 's1', section: 'Bugs' }
		];
		const { skipped } = buildBatchFromOps(ops, new Map([['s1', sub], ['m1', topLevel('m1')]]));
		expect(skipped).toEqual([]);
	});

	it('set_section ANTES de un set_parent null sigue validándose contra el estado previo', () => {
		const sinLista = topLevel('t1');
		const ops: MutateTasksOp[] = [
			{ op: 'set_section', taskId: 't1', section: 'Bugs' },
			{ op: 'set_parent', taskId: 't1', parentId: null }
		];
		const { skipped } = buildBatchFromOps(ops, new Map([['t1', sinLista]]));
		expect(skipped).toEqual([{ index: 0, error: taskWithoutListNotAllowedError('t1').message }]);
	});

	it('set_parent con madre + set_section: la tarea pierde la lista, se rechaza aunque la tuviera', () => {
		const conLista = topLevel('t1', { somedayListId: 'l1' });
		const ops: MutateTasksOp[] = [
			{ op: 'set_parent', taskId: 't1', parentId: 'm1' },
			{ op: 'set_section', taskId: 't1', section: 'Bugs' }
		];
		const { skipped } = buildBatchFromOps(ops, new Map([['t1', conLista], ['m1', topLevel('m1')]]));
		expect(skipped).toEqual([{ index: 1, error: taskWithoutListNotAllowedError('t1').message }]);
	});

	it('un set_parent null RECHAZADO (madre inexistente no aplica; subtarea de otra) no cuenta como dar lista', () => {
		const sinLista = topLevel('t1');
		const ops: MutateTasksOp[] = [
			{ op: 'set_parent', taskId: 't1', parentId: 'no-existe' },
			{ op: 'set_section', taskId: 't1', section: 'Bugs' }
		];
		const { skipped } = buildBatchFromOps(ops, new Map([['t1', sinLista]]));
		expect(skipped.map((x) => x.index)).toEqual([0, 1]);
	});

	it('add_subtask sobre una tarea que YA es una SUBTAREA: se rechaza ANTES de encolar (anidamiento de UN nivel)', () => {
		// `allowSubtask: true` de `add_subtask` en `TASK_TARGET_ALLOW_SUBTASK`
		// deja pasar el chequeo de residencia (no escribe `somedayListId`/
		// `sectionId`) — este es un guard APARTE, por la razón real (nunca
		// subcadena), no reutiliza `subtaskNotAllowedError`.
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [{ op: 'add_subtask', taskId: 's1', subtasks: ['x'] }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(batchOps).toEqual([]);
		expect(skipped).toEqual([{ index: 0, error: nestedSubtaskNotAllowedError('s1').message }]);
	});

	it('CONTROL — add_subtask sobre una tarea de PRIMER NIVEL: sigue viajando en batchOps', () => {
		const ops: MutateTasksOp[] = [{ op: 'add_subtask', taskId: 't1', subtasks: ['x'] }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['t1', topLevel('t1')]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'addSubtask', payload: { subtasks: ['x'] } }
		]);
	});

	/**
	 * Contracara POSITIVA de la anterior: `op:"update"` sobre una subtarea NO
	 * se descarta y llega ENTERA a la traducción a `BatchOp` — sus cuatro
	 * campos son accidentales permitidos en subtarea (docs/18 §2.5). Si
	 * alguien vuelve a poner `update: false` en `TASK_TARGET_ALLOW_SUBTASK`,
	 * este test se pone rojo aquí, no en producción.
	 */
	it('subtarea en `op:"update"`: se ACEPTA y viaja en batchOps (docs/18 §2.5)', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [
			{ op: 'update', taskId: 's1', content: 'texto nuevo', notes: 'nota', priority: 'p1', time: '09:30' }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 's1',
				kind: 'update',
				payload: { content: 'texto nuevo', notes: 'nota', priority: 1, time: '09:30' }
			}
		]);
	});

	it('subtarea CON allowSubtask (complete/cancel/delete/add_subtask/complete_subtask): se acepta', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [{ op: 'complete_subtask', subtaskId: 's1', done: true }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 's1', kind: 'complete', payload: { done: true } }
		]);
	});

	it('ops de LISTA/SECCIÓN y add_task NUNCA comprueban existencia (no están en `existing`, viajan igual)', () => {
		const ops: MutateTasksOp[] = [
			{ op: 'add_task', text: 'nueva tarea' },
			{ op: 'create_list', name: 'Lista' },
			{ op: 'remove_section', sectionId: 'sec1' },
			{ op: 'nest_list', listId: 'l1', parentId: null },
			{ op: 'rename_list', listId: 'l1', name: 'Otro nombre' },
			{ op: 'remove_list', listId: 'l1' }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map()); // existing VACÍO
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(6);
		// `literal: true` SIEMPRE (tarea cd39f028, 2026-09-24): ver el JSDoc de
		// `AddTaskInput.literal`.
		expect(batchOps[0]).toEqual({ type: 'ingest', task: { text: 'nueva tarea', literal: true } });
	});

	it('set_list_notes traduce nota, borrado y revive sin comprobar existencia de tarea', () => {
		const listId = 'l1';
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(
			[
				{ op: 'set_list_notes', listId, notes: 'Contexto de la lista' },
				{ op: 'set_list_notes', listId, notes: null, revive: true },
				{ op: 'set_list_notes', listId, notes: '', revive: false }
			],
			new Map()
		);
		expect(skipped).toEqual([]);
		expect(originalIndexes).toEqual([0, 1, 2]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: listId, kind: 'setListNotes', payload: { notes: 'Contexto de la lista' } },
			{ type: 'mutate', taskId: listId, kind: 'setListNotes', payload: { notes: null, revive: true } },
			{ type: 'mutate', taskId: listId, kind: 'setListNotes', payload: { notes: '', revive: false } }
		]);
	});

	it('ciclo de vida de proyecto: traduce a su kind con el listId en taskId, sin comprobar existencia de tarea', () => {
		const listId = 'l1';
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(
			[
				{ op: 'close_project', listId, as: 'done' },
				{ op: 'close_project', listId, as: 'cancelled' },
				{ op: 'reopen_project', listId },
				{ op: 'set_project_when', listId, when: '2026-11-01' },
				{ op: 'set_project_when', listId, when: 'someday' },
				{ op: 'set_project_when', listId, when: null },
				{ op: 'set_project_deadline', listId, deadline: '2026-12-01' },
				{ op: 'set_project_deadline', listId, deadline: null }
			],
			new Map()
		);
		expect(skipped).toEqual([]);
		expect(originalIndexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: listId, kind: 'closeProject', payload: { as: 'done' } },
			{ type: 'mutate', taskId: listId, kind: 'closeProject', payload: { as: 'cancelled' } },
			{ type: 'mutate', taskId: listId, kind: 'reopenProject', payload: {} },
			{ type: 'mutate', taskId: listId, kind: 'setProjectWhen', payload: { when: '2026-11-01' } },
			{ type: 'mutate', taskId: listId, kind: 'setProjectWhen', payload: { when: 'someday' } },
			{ type: 'mutate', taskId: listId, kind: 'setProjectWhen', payload: { when: null } },
			{ type: 'mutate', taskId: listId, kind: 'setProjectDeadline', payload: { deadline: '2026-12-01' } },
			{ type: 'mutate', taskId: listId, kind: 'setProjectDeadline', payload: { deadline: null } }
		]);
	});

	it('validación local: `update` sin ningún campo a cambiar se descarta ANTES de comprobar existencia', () => {
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 't1' }];
		// `existing` vacío a propósito: si la validación local no cortara antes,
		// esto fallaría igualmente por "no existe" — pero el mensaje debe ser el
		// de "indica al menos un campo", no el de existencia.
		const { skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped[0].error).toMatch(/al menos un campo/);
	});

	it('validación local: `move_to_list` sin `listId` NI `list` se descarta', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [{ op: 'move_to_list', taskId: 't1' }];
		const { skipped, batchOps } = buildBatchFromOps(ops, existing);
		expect(batchOps).toEqual([]);
		expect(skipped[0].error).toMatch(/listId.*list/);
	});

	it('create_list SIN `listId` explícito: genera uno propio (uuid) — distinto en cada llamada', () => {
		const ops: MutateTasksOp[] = [{ op: 'create_list', name: 'A' }];
		const { batchOps: first } = buildBatchFromOps(ops, new Map());
		const { batchOps: second } = buildBatchFromOps(ops, new Map());
		expect(first[0]).toMatchObject({ type: 'mutate', kind: 'createList' });
		expect(second[0]).toMatchObject({ type: 'mutate', kind: 'createList' });
		const firstId = (first[0] as { taskId: string }).taskId;
		const secondId = (second[0] as { taskId: string }).taskId;
		expect(firstId).not.toBe(secondId);
	});

	it('update: traduce priority p1..p4 al nivel numérico (p4 → null quita la prioridad)', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 't1', priority: 'p4' }];
		const { batchOps } = buildBatchFromOps(ops, existing);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'update', payload: { priority: null } }
		]);
	});

	it('update conserva la diferencia de protocolo entre tags omitidos y `[]`', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const { batchOps: omitted } = buildBatchFromOps(
			[{ op: 'update', taskId: 't1', content: 'nuevo' }],
			existing
		);
		const { batchOps: emptied } = buildBatchFromOps(
			[{ op: 'update', taskId: 't1', tags: [] }],
			existing
		);
		expect(omitted[0]).toEqual({
			type: 'mutate',
			taskId: 't1',
			kind: 'update',
			payload: { content: 'nuevo' }
		});
		expect(emptied[0]).toEqual({
			type: 'mutate',
			taskId: 't1',
			kind: 'update',
			payload: { tags: [] }
		});
	});

	/**
	 * Encadenado intra-lote (code-review 🟠 #3b): `create_list` con `listId`
	 * PRE-GENERADO por el llamante (en vez de dejar que el servidor asigne
	 * uno) para que OTRA op del MISMO `mutate_tasks` pueda targetearlo — un
	 * `move_to_list` no comprueba existencia de LISTA (solo de tarea, ver
	 * `TASK_TARGET_ALLOW_SUBTASK`), así que ambas ops del lote viajan sin
	 * depender de ninguna llamada previa.
	 */
	it('create_list con `listId` explícito: lo usa TAL CUAL (no genera uno nuevo) — permite encadenar con move_to_list al MISMO listId en el mismo lote', () => {
		const listId = 'a0b1c2d3-e4f5-4678-9abc-def012345678';
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [
			{ op: 'create_list', name: 'Proyecto nuevo', listId },
			{ op: 'move_to_list', taskId: 't1', listId }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: listId, kind: 'createList', payload: { name: 'Proyecto nuevo' } },
			{ type: 'mutate', taskId: 't1', kind: 'moveToList', payload: { listId } }
		]);
	});

	// ── MC6 (2026-09-24, paridad UI↔MCP): set_waiting/clear_waiting/
	// register_habit/set_list_kind, deadline/reminders de update ────────────

	it('set_waiting: traduce until/for a kind:setWaiting', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [
			{ op: 'set_waiting', taskId: 't1', until: '2099-01-01', for: 'María' }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'setWaiting', payload: { until: '2099-01-01', for: 'María' } }
		]);
	});

	it('set_waiting sin `for`: el payload no lo lleva (omitido, no null)', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [{ op: 'set_waiting', taskId: 't1', until: '2099-01-01' }];
		const { batchOps } = buildBatchFromOps(ops, existing);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'setWaiting', payload: { until: '2099-01-01' } }
		]);
	});

	it('clear_waiting: traduce a kind:clearWaiting sin payload', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const { batchOps, skipped } = buildBatchFromOps([{ op: 'clear_waiting', taskId: 't1' }], existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 't1', kind: 'clearWaiting', payload: {} }]);
	});

	it('subtarea en `op:"set_waiting"`: viaja (docs/18 §2.5, enmienda del 23 oct 2026)', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const op: MutateTasksOp = { op: 'set_waiting', taskId: 's1', until: '2099-01-01' };
		const { batchOps, skipped } = buildBatchFromOps([op], new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(1);
		expect(batchOps[0]).toMatchObject({ type: 'mutate', taskId: 's1', kind: 'setWaiting' });
	});

	it('subtarea en `op:"clear_waiting"`: SÍ se acepta (limpia una subtarea que ya lo tenga)', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const { batchOps, skipped } = buildBatchFromOps([{ op: 'clear_waiting', taskId: 's1' }], new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(1);
	});

	it('register_habit: su objetivo es el HÁBITO (habitId → taskId del BatchOp), sin comprobar existencia de tarea', () => {
		const ops: MutateTasksOp[] = [{ op: 'register_habit', habitId: 'h1', date: '2026-09-24' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 'h1', kind: 'registerHabit', payload: { date: '2026-09-24' } }
		]);
	});

	it('register_habit SIN `date`: el payload viaja vacío (falla server-side hasta que la app resuelva el HOY)', () => {
		const ops: MutateTasksOp[] = [{ op: 'register_habit', habitId: 'h1' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 'h1', kind: 'registerHabit', payload: {} }]);
	});

	it('set_list_kind: traduce listId/listKind a kind:setListKind', () => {
		const ops: MutateTasksOp[] = [{ op: 'set_list_kind', listId: 'l1', listKind: 'area' }];
		const { batchOps } = buildBatchFromOps(ops, new Map());
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 'l1', kind: 'setListKind', payload: { listKind: 'area' } }
		]);
	});

	it('create_list con `listKind`: viaja en el payload', () => {
		const ops: MutateTasksOp[] = [{ op: 'create_list', name: 'Casa', listKind: 'area' }];
		const { batchOps } = buildBatchFromOps(ops, new Map());
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: expect.any(String),
				kind: 'createList',
				payload: { name: 'Casa', listKind: 'area' }
			}
		]);
	});

	it('update con `deadline`/`reminders`: viajan en el payload', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [
			{ op: 'update', taskId: 't1', deadline: '2026-12-31', reminders: [60, 0] }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 't1',
				kind: 'update',
				payload: { deadline: '2026-12-31', reminders: [60, 0] }
			}
		]);
	});

	it('update con `expectedContent`/`expectedNotes`: viajan en el payload; sin ellos no', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const { batchOps } = buildBatchFromOps(
			[
				{ op: 'update', taskId: 't1', content: 'b', expectedContent: 'a', expectedNotes: 'n' },
				{ op: 'update', taskId: 't1', content: 'c' }
			],
			existing
		);
		expect(batchOps).toEqual([
			{
				type: 'mutate',
				taskId: 't1',
				kind: 'update',
				payload: { content: 'b', expectedContent: 'a', expectedNotes: 'n' }
			},
			{ type: 'mutate', taskId: 't1', kind: 'update', payload: { content: 'c' } }
		]);
	});

	it('update con `deadline:null`: quita el deadline', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 't1', deadline: null }];
		const { batchOps } = buildBatchFromOps(ops, existing);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't1', kind: 'update', payload: { deadline: null } }
		]);
	});

	it.each([
		['deadline', { op: 'update', taskId: 's1', deadline: '2026-12-31' } satisfies MutateTasksOp, { deadline: '2026-12-31' }],
		['reminders', { op: 'update', taskId: 's1', reminders: [30] } satisfies MutateTasksOp, { reminders: [30] }],
		[
			'recurrence',
			{ op: 'update', taskId: 's1', recurrence: { freq: 'daily' } } satisfies MutateTasksOp,
			{ recurrence: { freq: 'daily' } }
		]
	])('update.%s sobre una SUBTAREA: viaja (§2.5, enmienda del 23 oct 2026)', (_name, op, payload) => {
		const sub = topLevel('s1', { parentId: 't1' });
		const { batchOps, skipped } = buildBatchFromOps([op], new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(1);
		expect(batchOps[0]).toMatchObject({ type: 'mutate', taskId: 's1', kind: 'update' });
		expect((batchOps[0] as { payload: object }).payload).toMatchObject(payload);
	});

	it('update.recurrence:null sobre una SUBTAREA: viaja', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const { batchOps, skipped } = buildBatchFromOps(
			[{ op: 'update', taskId: 's1', recurrence: null }],
			new Map([['s1', sub]])
		);
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(1);
	});

	it('update.recurrence con regla sobre una tarea de PRIMER NIVEL: no la toca el guard de subtarea', () => {
		const top = topLevel('t1', { date: '2026-09-25' });
		const { skipped } = buildBatchFromOps(
			[{ op: 'update', taskId: 't1', recurrence: { freq: 'daily' } }],
			new Map([['t1', top]])
		);
		expect(skipped).toEqual([]);
	});

	it('update con `content` (no deadline/reminders) sobre una SUBTAREA: sigue viajando (campo accidental permitido)', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const ops: MutateTasksOp[] = [{ op: 'update', taskId: 's1', content: 'x' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(1);
	});

	it.each([
		['add_task', { op: 'add_task', text: 'x', tags: ['WIP'] } satisfies MutateTasksOp],
		['update', { op: 'update', taskId: 't1', tags: ['done'] } satisfies MutateTasksOp]
	])(
		'%s con un tag reservado (case-insensitive) en `tags`: se descarta — el estado va como @marca en content',
		(_name, op) => {
			const existing = new Map([['t1', topLevel('t1')]]);
			const { batchOps, skipped } = buildBatchFromOps([op], existing);
			expect(batchOps).toEqual([]);
			expect(skipped[0].error).toMatch(/@marca/);
		}
	);

	it('add_task/update con tags NO reservados: viajan igual que siempre', () => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [
			{ op: 'add_task', text: 'x', tags: ['casa'] },
			{ op: 'update', taskId: 't1', tags: ['trabajo'] }
		];
		const { batchOps, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(2);
	});

	// ── MC7 (2026-09-24, tarea 8eee8c72): archive/unarchive/skip_occurrence/
	// archive_habit/unarchive_habit/delete_habit ────────────────────────────

	it.each([
		['archive', 'archive'],
		['unarchive', 'unarchive']
	])('%s: traduce taskId a kind:%s con payload vacío', (op, kind) => {
		const existing = new Map([['t1', topLevel('t1')]]);
		const ops: MutateTasksOp[] = [{ op, taskId: 't1' } as MutateTasksOp];
		const { batchOps, skipped } = buildBatchFromOps(ops, existing);
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 't1', kind, payload: {} }]);
	});

	it('archive sobre una SUBTAREA: se RECHAZA, su archivado se hereda de la madre (25 sep 2026)', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const { batchOps, skipped } = buildBatchFromOps([{ op: 'archive', taskId: 's1' }], new Map([['s1', sub]]));
		expect(batchOps).toEqual([]);
		expect(skipped).toEqual([{ index: 0, error: subtaskNotAllowedError('s1', 'archive').message }]);
		expect(skipped[0].error).toMatch(/archiva su tarea madre/);
		expect(skipped[0].error).toMatch(/unarchive sí vale/);
	});

	it('unarchive sobre una SUBTAREA: SÍ se acepta (arregla una subtarea ya archivada)', () => {
		const sub = topLevel('s1', { parentId: 't1', archivedAt: '2026-09-20T10:00:00.000Z' });
		const { batchOps, skipped } = buildBatchFromOps([{ op: 'unarchive', taskId: 's1' }], new Map([['s1', sub]]));
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 's1', kind: 'unarchive', payload: {} }]);
	});

	it('skip_occurrence: traduce a kind:skipOccurrence con taskId=seriesId (decisión MC7, ver el JSDoc del tipo)', () => {
		const ops: MutateTasksOp[] = [{ op: 'skip_occurrence', seriesId: 's1', date: '2026-10-01' }];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 's1', kind: 'skipOccurrence', payload: { seriesId: 's1', date: '2026-10-01' } }
		]);
	});

	it.each([
		['archive_habit', 'archiveHabit'],
		['unarchive_habit', 'unarchiveHabit'],
		['delete_habit', 'deleteHabit']
	])('%s: su objetivo es el HÁBITO (habitId → taskId del BatchOp), sin comprobar existencia de tarea', (op, kind) => {
		const ops: MutateTasksOp[] = [{ op, habitId: 'h1' } as MutateTasksOp];
		const { batchOps, skipped } = buildBatchFromOps(ops, new Map());
		expect(skipped).toEqual([]);
		expect(batchOps).toEqual([{ type: 'mutate', taskId: 'h1', kind, payload: {} }]);
	});

	it('set_parent: anida con madre existente y desanida una SUBTAREA; madre inexistente se descarta', () => {
		const sub = topLevel('s1', { parentId: 't1' });
		const existing = new Map([
			['t1', topLevel('t1')],
			['t2', topLevel('t2')],
			['s1', sub]
		]);
		const ops: MutateTasksOp[] = [
			{ op: 'set_parent', taskId: 't2', parentId: 't1' },
			{ op: 'set_parent', taskId: 's1', parentId: null },
			{ op: 'set_parent', taskId: 't2', parentId: 'no-existe' }
		];
		const { batchOps, originalIndexes, skipped } = buildBatchFromOps(ops, existing);
		expect(batchOps).toEqual([
			{ type: 'mutate', taskId: 't2', kind: 'setParent', payload: { parentId: 't1' } },
			{ type: 'mutate', taskId: 's1', kind: 'setParent', payload: { parentId: null } }
		]);
		expect(originalIndexes).toEqual([0, 1]);
		expect(skipped).toHaveLength(1);
		expect(skipped[0].index).toBe(2);
		expect(skipped[0].error).toContain('la tarea madre no-existe no está entre las tareas');
	});

	it('set_parent: las reglas de negocio NO se repiten aquí (madre subtarea o la propia tarea viajan y decide la app)', () => {
		const existing = new Map([
			['t1', topLevel('t1')],
			['s1', topLevel('s1', { parentId: 't1' })]
		]);
		const { batchOps, skipped } = buildBatchFromOps(
			[
				{ op: 'set_parent', taskId: 't1', parentId: 's1' },
				{ op: 'set_parent', taskId: 't1', parentId: 't1' }
			],
			existing
		);
		expect(skipped).toEqual([]);
		expect(batchOps).toHaveLength(2);
	});
});

// ── Reparto en dos fases (incidente 071553) — `planBatchPhases` /
// `filterPhase2AfterPhase1` ─────────────────────────────────────────────────

describe('planBatchPhases', () => {
	const LIST_ID = 'a0b1c2d3-e4f5-4678-9abc-def012345678';

	it('sin dependencia (ningún add_task con el listId de un create_list del lote): NO parte', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: 't1', kind: 'complete', payload: { done: true } },
			{ type: 'ingest', task: { text: 'suelta' } }
		];
		const plan = planBatchPhases(batchOps, [0, 1]);
		expect(plan.split).toBe(false);
		expect(plan.phases).toEqual([{ ops: batchOps, originalIndexes: [0, 1] }]);
		expect(plan.dependents).toEqual([]);
	});

	it('add_task con listId de una lista YA EXISTENTE (sin create_list en el lote): NO parte', () => {
		const batchOps: BatchOp[] = [{ type: 'ingest', task: { text: 'a la lista', listId: LIST_ID } }];
		const plan = planBatchPhases(batchOps, [0]);
		expect(plan.split).toBe(false);
		expect(plan.dependents).toEqual([]);
	});

	it('create_list + N add_task con ese listId: parte en fase mutate y fase ingest', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'tarea 1', listId: LIST_ID } },
			{ type: 'ingest', task: { text: 'tarea 2', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2]);
		expect(plan.split).toBe(true);
		expect(plan.phases).toHaveLength(2);
		expect(plan.phases[0]).toEqual({ ops: [batchOps[0]], originalIndexes: [0] });
		expect(plan.phases[1]).toEqual({ ops: [batchOps[1], batchOps[2]], originalIndexes: [1, 2] });
		expect(plan.dependents).toEqual([
			{ index: 1, listId: LIST_ID },
			{ index: 2, listId: LIST_ID }
		]);
	});

	it('con dependencia, un `mutate` AJENO a create_list también va en la fase 1, en su orden original', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: 't1', kind: 'complete', payload: { done: true } },
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'tarea', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2]);
		expect(plan.split).toBe(true);
		expect(plan.phases[0]).toEqual({ ops: [batchOps[0], batchOps[1]], originalIndexes: [0, 1] });
		expect(plan.phases[1]).toEqual({ ops: [batchOps[2]], originalIndexes: [2] });
	});

	it('con dependencia, un add_task SIN listId (o con el de otra lista) viaja igual en la fase 2', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'depende', listId: LIST_ID } },
			{ type: 'ingest', task: { text: 'sin lista' } },
			{ type: 'ingest', task: { text: 'lista ajena', listId: 'otra-lista-ya-existente' } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2, 3]);
		expect(plan.split).toBe(true);
		expect(plan.phases[1].originalIndexes).toEqual([1, 2, 3]);
		expect(plan.dependents).toEqual([{ index: 1, listId: LIST_ID }]);
	});
});

describe('filterPhase2AfterPhase1', () => {
	const LIST_ID = 'a0b1c2d3-e4f5-4678-9abc-def012345678';

	it('plan sin partir (`split:false`): devuelve todo vacío, no hay fase 2 que filtrar', () => {
		const batchOps: BatchOp[] = [{ type: 'ingest', task: { text: 'x' } }];
		const plan = planBatchPhases(batchOps, [0]);
		const filtered = filterPhase2AfterPhase1(plan, []);
		expect(filtered).toEqual({ ops: [], originalIndexes: [], skipped: [] });
	});

	it('create_list OK: las altas dependientes SÍ se mandan', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'tarea', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [0, 1]);
		const phase1Results: BatchResultItem[] = [{ index: 0, type: 'mutate', ok: true, id: LIST_ID }];
		const filtered = filterPhase2AfterPhase1(plan, phase1Results);
		expect(filtered.ops).toEqual([batchOps[1]]);
		expect(filtered.originalIndexes).toEqual([1]);
		expect(filtered.skipped).toEqual([]);
	});

	it('create_list FALLA: las altas dependientes NO se mandan y salen como fallo con su índice original', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'tarea 1', listId: LIST_ID } },
			{ type: 'ingest', task: { text: 'tarea 2', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2]);
		const phase1Results: BatchResultItem[] = [
			{ index: 0, type: 'mutate', ok: false, error: 'nombre duplicado' }
		];
		const filtered = filterPhase2AfterPhase1(plan, phase1Results);
		expect(filtered.ops).toEqual([]);
		expect(filtered.originalIndexes).toEqual([]);
		expect(filtered.skipped).toEqual([
			{ index: 1, error: expect.stringContaining('op [0]') },
			{ index: 2, error: expect.stringContaining('op [0]') }
		]);
		expect(filtered.skipped[0].error).toMatch(/no se pudo crear en este lote/);
		expect(filtered.skipped[0].error).toMatch(/no se ha creado/);
	});

	it('una alta que NO depende de ningún create_list del lote sobrevive al filtro aunque OTRA sí dependa', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'X' } },
			{ type: 'ingest', task: { text: 'depende', listId: LIST_ID } },
			{ type: 'ingest', task: { text: 'sin lista' } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2]);
		const phase1Results: BatchResultItem[] = [
			{ index: 0, type: 'mutate', ok: false, error: 'nombre duplicado' }
		];
		const filtered = filterPhase2AfterPhase1(plan, phase1Results);
		expect(filtered.ops).toEqual([batchOps[2]]);
		expect(filtered.originalIndexes).toEqual([2]);
		expect(filtered.skipped).toEqual([{ index: 1, error: expect.any(String) }]);
	});

	/**
	 * Nit de revisión (🔴, sobre el commit que introdujo esta función): con DOS
	 * `create_list` del mismo lote prometiendo el MISMO `listId`, un `Map`
	 * simple `listId → {index, ok}` se quedaba con el ÚLTIMO — podía citar la
	 * op equivocada, o dar la lista por creada con una hermana rota. La regla:
	 * una promesa de `listId` solo se cumple si TODOS los `create_list` que la
	 * prometen salieron `ok`; el mensaje cita el que falló con el índice
	 * ORIGINAL más bajo.
	 */
	it('DOS create_list con el MISMO listId: si uno falla, la promesa se rompe y se cita el que falló ANTES (por índice original)', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'A' } },
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'B' } },
			{ type: 'ingest', task: { text: 'tarea', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [5, 2, 9]); // índices originales fuera de orden a propósito
		const phase1Results: BatchResultItem[] = [
			{ index: 0, type: 'mutate', ok: true, id: LIST_ID },
			{ index: 1, type: 'mutate', ok: false, error: 'nombre duplicado' }
		];
		const filtered = filterPhase2AfterPhase1(plan, phase1Results);
		expect(filtered.ops).toEqual([]);
		// El que falló (índice original 2) es el que se cita, no el que salió
		// bien (índice original 5) ni el orden de llegada al `Map`.
		expect(filtered.skipped).toEqual([{ index: 9, error: expect.stringContaining('op [2]') }]);
	});

	it('DOS create_list con el MISMO listId: si AMBOS salen ok, la alta dependiente viaja', () => {
		const batchOps: BatchOp[] = [
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'A' } },
			{ type: 'mutate', taskId: LIST_ID, kind: 'createList', payload: { name: 'B' } },
			{ type: 'ingest', task: { text: 'tarea', listId: LIST_ID } }
		];
		const plan = planBatchPhases(batchOps, [0, 1, 2]);
		const phase1Results: BatchResultItem[] = [
			{ index: 0, type: 'mutate', ok: true, id: LIST_ID },
			{ index: 1, type: 'mutate', ok: true, id: LIST_ID }
		];
		const filtered = filterPhase2AfterPhase1(plan, phase1Results);
		expect(filtered.ops).toEqual([batchOps[2]]);
		expect(filtered.skipped).toEqual([]);
	});
});

describe('excludeIngestForBrokenListPromises', () => {
	const LIST_ID = 'a0b1c2d3-e4f5-4678-9abc-def012345678';

	it('brokenListIds vacío: no toca nada (mismas referencias)', () => {
		const batchOps: BatchOp[] = [{ type: 'ingest', task: { text: 'x', listId: LIST_ID } }];
		const result = excludeIngestForBrokenListPromises(batchOps, [0], new Map());
		expect(result).toEqual({ batchOps, originalIndexes: [0], skipped: [] });
	});

	/**
	 * El agujero 🔴 que cierra esta función: un `create_list` descartado por
	 * FORMA inválida (p. ej. sin `name`) nunca llega a `batchOps`, así que
	 * `planBatchPhases` (que solo ve `batchOps`) no encuentra ninguna
	 * dependencia y el `add_task` con ese `listId` viajaría SOLO — huérfano,
	 * exactamente el síntoma del incidente 071553. Este filtro corre ANTES de
	 * `planBatchPhases` con el `listId` roto ya conocido (lo construye
	 * `index.ts` a partir de `shapeFailures`/`built.skipped`, ver
	 * `BrokenListPromise`).
	 */
	it('add_task con listId de un create_list ROTO (nunca llegó a batchOps): se excluye y sale como fallo', () => {
		const batchOps: BatchOp[] = [{ type: 'ingest', task: { text: 'tarea', listId: LIST_ID } }];
		const brokenListIds = new Map([[LIST_ID, { index: 0, error: 'create_list: falta `name`' }]]);
		const result = excludeIngestForBrokenListPromises(batchOps, [1], brokenListIds);
		expect(result.batchOps).toEqual([]);
		expect(result.originalIndexes).toEqual([]);
		expect(result.skipped).toEqual([
			{ index: 1, error: expect.stringContaining('op [0]') }
		]);
		expect(result.skipped[0].error).toMatch(/no se pudo crear en este lote/);
		expect(result.skipped[0].error).toMatch(/no se ha creado/);
	});

	it('un add_task independiente (sin listId roto) sobrevive aunque OTRO del lote sí esté excluido', () => {
		const batchOps: BatchOp[] = [
			{ type: 'ingest', task: { text: 'depende', listId: LIST_ID } },
			{ type: 'ingest', task: { text: 'suelta' } },
			{ type: 'mutate', taskId: 't1', kind: 'complete', payload: { done: true } }
		];
		const brokenListIds = new Map([[LIST_ID, { index: 0, error: 'create_list: falta `name`' }]]);
		const result = excludeIngestForBrokenListPromises(batchOps, [1, 2, 3], brokenListIds);
		expect(result.batchOps).toEqual([batchOps[1], batchOps[2]]);
		expect(result.originalIndexes).toEqual([2, 3]);
		expect(result.skipped).toEqual([{ index: 1, error: expect.any(String) }]);
	});
});

// ── uploadAttachment (POST /api/attachments?taskId=) ────────────────────────

describe('uploadAttachment', () => {
	const TASK_ID = '11111111-1111-1111-1111-111111111111';
	const RESPONSE_BODY = {
		id: 'att-1',
		taskId: TASK_ID,
		filename: 'informe año.pdf',
		mime: 'application/pdf',
		size: 9,
		storageKey: 'attachments/att-1',
		createdAt: 1_700_000_000_000
	};

	function mockUploadResponse(body: unknown, status = 200): ReturnType<typeof vi.fn> {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		return fetchSpy;
	}

	it('camino feliz: PUT del cuerpo binario, mime, nombre URL-encodeado, taskId en la query, Bearer', async () => {
		const fetchSpy = mockUploadResponse(RESPONSE_BODY);
		const bytes = Buffer.from('contenido');

		const got = await uploadAttachment(config, {
			taskId: TASK_ID,
			filename: 'informe año.pdf',
			mime: 'application/pdf',
			bytes
		});

		expect(got).toEqual(RESPONSE_BODY);
		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`https://lumbre.test/api/attachments?taskId=${TASK_ID}`);
		expect(init.method).toBe('POST');
		expect(init.body).toBe(bytes);
		const headers = init.headers as Record<string, string>;
		expect(headers.authorization).toBe('Bearer tok-123');
		// `Content-Type` fijo, NUNCA el mime real (ver el JSDoc de
		// `uploadAttachment`) — el mime real viaja en `ATTACHMENT_CONTENT_TYPE_HEADER`.
		expect(headers['content-type']).toBe('application/octet-stream');
		expect(headers[ATTACHMENT_CONTENT_TYPE_HEADER]).toBe('application/pdf');
		// espacio → %20, "ñ" → %C3%B1 (UTF-8) — encodeURIComponent exacto, no una
		// aproximación con solo espacios escapados.
		expect(headers['x-lumbre-filename']).toBe(encodeURIComponent('informe año.pdf'));
		expect(headers['x-lumbre-filename']).toBe('informe%20a%C3%B1o.pdf');
	});

	/**
	 * EL GUARDARRAÍL REAL (movido aquí desde `attachments.test.ts` el
	 * 2026-08-27, ver el JSDoc de `uploadAttachment`): el `Content-Type` que
	 * sale por el cable NUNCA es uno de los cuatro que `is_form_content_type`
	 * de SvelteKit intercepta como formulario (`application/octet-stream` no
	 * está en esa lista, por construcción), pase lo que pase con el mapa de
	 * mimes de `mimeForFilename` — el mime real viaja aparte, en
	 * `x-lumbre-content-type`. Antes esto se comprobaba degradando el mime
	 * ANTES de llegar aquí; ahora `uploadAttachment` lo garantiza siempre, así
	 * que se comprueba para un `.png` (nunca degradaba) Y un `.txt` (sí
	 * degradaba) — los dos tienen que salir con el MISMO `Content-Type` fijo.
	 */
	it('Content-Type SIEMPRE application/octet-stream; el mime real va en x-lumbre-content-type (.png y .txt)', async () => {
		for (const mime of ['image/png', 'text/plain']) {
			const fetchSpy = mockUploadResponse(RESPONSE_BODY);
			await uploadAttachment(config, { taskId: TASK_ID, filename: 'f', mime, bytes: Buffer.from('x') });
			const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
			const headers = init.headers as Record<string, string>;
			expect(headers['content-type']).toBe('application/octet-stream');
			expect(headers[ATTACHMENT_CONTENT_TYPE_HEADER]).toBe(mime);
		}
	});

	it('404: la tarea no existe/borrada/archivada — mensaje del servidor si lo hay', async () => {
		mockUploadResponse({ message: 'La tarea no existe, está borrada o archivada' }, 404);
		await expect(
			uploadAttachment(config, { taskId: TASK_ID, filename: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('x') })
		).rejects.toThrow(/no existe, está borrada o archivada/);
	});

	it('413: propaga el mensaje EXACTO del servidor (distingue tamaño vs cuota, este cliente no lo adivina)', async () => {
		mockUploadResponse({ message: 'Cuota de adjuntos agotada para esta cuenta' }, 413);
		await expect(
			uploadAttachment(config, { taskId: TASK_ID, filename: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('x') })
		).rejects.toThrow(/Cuota de adjuntos agotada/);
	});

	it('429: mensaje de rate limit, igual que el resto del cliente', async () => {
		mockUploadResponse({ message: 'rate limited' }, 429);
		await expect(
			uploadAttachment(config, { taskId: TASK_ID, filename: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('x') })
		).rejects.toThrow(/Demasiadas peticiones/);
	});

	it('401: mensaje de token inválido, igual que el resto del cliente', async () => {
		mockUploadResponse({ message: 'unauthorized' }, 401);
		await expect(
			uploadAttachment(config, { taskId: TASK_ID, filename: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('x') })
		).rejects.toThrow(/Token inválido/);
	});

	it('respuesta 200 sin `id`: LumbreApiError, no un adjunto a medias', async () => {
		mockUploadResponse({ ok: true });
		await expect(
			uploadAttachment(config, { taskId: TASK_ID, filename: 'a.pdf', mime: 'application/pdf', bytes: Buffer.from('x') })
		).rejects.toThrow(/no confirmó la subida/);
	});
});

// ── deleteAttachment (DELETE /api/attachments/:id) ──────────────────────────

describe('deleteAttachment', () => {
	const ATTACHMENT_ID = '22222222-2222-4222-8222-222222222222';

	function mockDeleteResponse(body: unknown, status = 200): ReturnType<typeof vi.fn> {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		return fetchSpy;
	}

	it('camino feliz: DELETE exacto por id con Bearer y confirmación {ok:true}', async () => {
		const fetchSpy = mockDeleteResponse({ ok: true });

		await deleteAttachment(config, ATTACHMENT_ID);

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`https://lumbre.test/api/attachments/${ATTACHMENT_ID}`);
		expect(init.method).toBe('DELETE');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-123');
	});

	it('lleva content-type application/json y cuerpo {} (SvelteKit 3 da 403 a una mutación sin Content-Type)', async () => {
		const fetchSpy = mockDeleteResponse({ ok: true });

		await deleteAttachment(config, ATTACHMENT_ID);

		const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
		expect(init.body).toBe('{}');
	});

	it('404 no distingue un id inexistente de uno ajeno (anti-IDOR)', async () => {
		mockDeleteResponse({ message: 'No encontrado' }, 404);
		await expect(deleteAttachment(config, ATTACHMENT_ID)).rejects.toThrow(
			`Adjunto ${ATTACHMENT_ID} no encontrado (o no pertenece al dueño del token).`
		);
	});

	it('401 conserva el error de credencial común del cliente', async () => {
		mockDeleteResponse({ message: 'Token no válido' }, 401);
		await expect(deleteAttachment(config, ATTACHMENT_ID)).rejects.toThrow(/Token inválido/);
	});

	it('429 conserva el error de rate limit común del cliente', async () => {
		mockDeleteResponse({ message: 'Demasiadas peticiones' }, 429);
		await expect(deleteAttachment(config, ATTACHMENT_ID)).rejects.toThrow(/Demasiadas peticiones/);
	});

	it('otros errores propagan status y detalle del servidor', async () => {
		mockDeleteResponse({ message: 'almacenamiento no disponible' }, 503);
		await expect(deleteAttachment(config, ATTACHMENT_ID)).rejects.toThrow(
			/Lumbre respondió 503: almacenamiento no disponible/
		);
	});

	it('200 sin {ok:true}: error de contrato, no falso positivo', async () => {
		mockDeleteResponse({ ok: false });
		await expect(deleteAttachment(config, ATTACHMENT_ID)).rejects.toThrow(/no confirmó el borrado/);
	});
});

// ── getAttachment (GET /api/attachments/:id) ────────────────────────────────

describe('getAttachment — tope de descarga', () => {
	const ATTACHMENT_ID = '33333333-3333-4333-8333-333333333333';

	/** Responde con un stream que va soltando `chunks` trozos de 1 MiB, y
	 *  cuenta cuántos llegó a pedir el lector: así se ve si la descarga se
	 *  cortó o se la tragó entera. */
	function streamedResponse(
		chunks: number,
		declareLength: boolean,
		mime = 'application/pdf'
	): { fetchSpy: ReturnType<typeof vi.fn>; served: () => number } {
		let served = 0;
		const megabyte = new Uint8Array(1024 * 1024);
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (served >= chunks) {
					controller.close();
					return;
				}
				served += 1;
				controller.enqueue(megabyte);
			}
		});
		const headers: Record<string, string> = { 'content-type': mime };
		if (declareLength) headers['content-length'] = String(chunks * 1024 * 1024);
		const fetchSpy = vi.fn().mockResolvedValue(new Response(body, { status: 200, headers }));
		vi.stubGlobal('fetch', fetchSpy);
		return { fetchSpy, served: () => served };
	}

	it('una imagen dentro del tope se descarga entera', async () => {
		const { served } = streamedResponse(2, true, 'image/png');
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded.contentType).toBe('image/png');
		expect(downloaded.bytes).toHaveLength(2 * 1024 * 1024);
		expect(downloaded.size).toBe(2 * 1024 * 1024);
		expect(downloaded.skipped).toBeUndefined();
		expect(served()).toBe(2);
	});

	it('un adjunto de tipo no legible no se lee: tamaño de content-length y stream cancelado', async () => {
		const { served } = streamedResponse(26, true, 'application/zip');
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded.skipped).toBe('unsupported');
		expect(downloaded.bytes).toBeUndefined();
		expect(downloaded.size).toBe(26 * 1024 * 1024);
		// 1 y no 0: `ReadableStream` adelanta un `pull` al construir la
		// `Response`, antes de que nadie lea.
		expect(served()).toBeLessThanOrEqual(1);
	});

	it('tipo no legible y sin content-length: tamaño desconocido (null), sin leer', async () => {
		const { served } = streamedResponse(26, false, 'application/zip');
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded).toMatchObject({ skipped: 'unsupported', size: null });
		expect(served()).toBeLessThanOrEqual(1);
	});

	it.each(['image/jpeg', 'application/pdf', 'text/plain'])(
		'%s por encima de 3,5 MiB con content-length ni se lee el cuerpo',
		async (mime) => {
			const { served } = streamedResponse(4, true, mime);
			const downloaded = await getAttachment(config, ATTACHMENT_ID);
			expect(downloaded).toMatchObject({ skipped: 'too-large', size: 4 * 1024 * 1024 });
			expect(downloaded.bytes).toBeUndefined();
			expect(downloaded.text).toBeUndefined();
			expect(served()).toBeLessThanOrEqual(1);
		}
	);

	it.each(['image/jpeg', 'application/pdf', 'text/csv'])(
		'%s por encima de 3,5 MiB sin content-length: el stream se corta al pasarse',
		async (mime) => {
			const { served } = streamedResponse(26, false, mime);
			const downloaded = await getAttachment(config, ATTACHMENT_ID);
			expect(downloaded).toMatchObject({ skipped: 'too-large', size: null });
			expect(downloaded.text).toBeUndefined();
			// 3 MiB enteros caben; el cuarto trozo dispara el corte y se cancela
			// (el `pull` adelantado del stream puede pedir uno más): lejos de los 26.
			expect(served()).toBeLessThanOrEqual(5);
		}
	);

	it('un PDF dentro del tope se descarga entero como bytes', async () => {
		streamedResponse(1, true, 'application/pdf');
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded).toMatchObject({ kind: 'pdf', size: 1024 * 1024 });
		expect(downloaded.bytes).toHaveLength(1024 * 1024);
		expect(downloaded.skipped).toBeUndefined();
	});

	function textResponse(body: Blob | string, contentType: string) {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(new Response(body, { status: 200, headers: { 'content-type': contentType } }))
		);
	}

	it.each([
		'text/plain; charset=utf-8',
		'text/markdown',
		'text/csv',
		'application/json',
		'application/xml',
		'application/ld+json',
		'application/atom+xml'
	])('%s se devuelve como texto UTF-8', async (mime) => {
		textResponse('canción, ñandú — ✓', mime);
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded).toMatchObject({ kind: 'text', text: 'canción, ñandú — ✓' });
		expect(downloaded.bytes).toBeUndefined();
	});

	it('texto: tope propio de 256 KiB (exacto cabe; un byte más, too-large) mientras PDF e imagen siguen en 3,5 MiB', async () => {
		textResponse('a'.repeat(256 * 1024), 'text/plain');
		expect((await getAttachment(config, ATTACHMENT_ID)).text).toHaveLength(256 * 1024);
		textResponse('a'.repeat(256 * 1024 + 1), 'application/json');
		expect(await getAttachment(config, ATTACHMENT_ID)).toMatchObject({ kind: 'text', skipped: 'too-large' });
		streamedResponse(1, true, 'application/pdf'); // 1 MiB > 256 KiB, pero PDF
		expect((await getAttachment(config, ATTACHMENT_ID)).bytes).toHaveLength(1024 * 1024);
	});

	it('texto grande con content-length: ni se lee el cuerpo', async () => {
		const { served } = streamedResponse(1, true, 'text/csv');
		expect(await getAttachment(config, ATTACHMENT_ID)).toMatchObject({ skipped: 'too-large', size: 1024 * 1024 });
		expect(served()).toBeLessThanOrEqual(1);
	});

	it.each(['text/plain; charset=iso-8859-1', 'text/csv;charset="windows-1252"', 'text/plain; charset=UTF-16'])(
		'%s: charset no UTF-8, metadata not-utf8 sin decodificar ni descargar',
		async (mime) => {
			const { served } = streamedResponse(1, true, mime);
			const downloaded = await getAttachment(config, ATTACHMENT_ID);
			expect(downloaded).toMatchObject({ kind: 'text', skipped: 'not-utf8' });
			expect(downloaded.charset).toMatch(/iso-8859-1|windows-1252|utf-16/);
			expect(downloaded.text).toBeUndefined();
			expect(served()).toBeLessThanOrEqual(1);
		}
	);

	it.each(['text/plain; charset=utf-8', 'text/plain; charset=UTF-8', 'text/plain; charset="utf-8"'])(
		'%s: charset UTF-8 se decodifica',
		async (mime) => {
			textResponse('ñ', mime);
			expect((await getAttachment(config, ATTACHMENT_ID)).text).toBe('ñ');
		}
	);

	it('un texto que no decodifica como UTF-8 da skipped not-utf8 y no texto con U+FFFD', async () => {
		textResponse(new Blob([new Uint8Array([0x68, 0xe9, 0x6c, 0x6c, 0x6f])]), 'text/plain'); // "héllo" en latin-1
		const downloaded = await getAttachment(config, ATTACHMENT_ID);
		expect(downloaded).toMatchObject({ kind: 'text', skipped: 'not-utf8', size: 5 });
		expect(downloaded.text).toBeUndefined();
	});
});

describe('timeouts de red (R4)', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** `fetch` que nunca resuelve y solo reacciona a la señal de aborto. */
	function hangingFetch() {
		return vi.fn(
			(_url: string | URL, init?: RequestInit) =>
				new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
				})
		);
	}

	it('una petición JSON sin respuesta falla a los 30 s con un mensaje claro', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('fetch', hangingFetch());
		const pending = listTasks(config, {});
		const assertion = expect(pending).rejects.toThrow('Lumbre no respondió en 30 s');
		await vi.advanceTimersByTimeAsync(29_999);
		await vi.advanceTimersByTimeAsync(1);
		await assertion;
		await expect(pending).rejects.toBeInstanceOf(LumbreApiError);
	});

	it('un GET dice solo que no respondió; un POST y la subida avisan de que la escritura pudo aplicarse', async () => {
		const uncertain = 'La escritura pudo aplicarse: compruébalo antes de reintentar.';
		vi.useFakeTimers();
		vi.stubGlobal('fetch', hangingFetch());

		const get = listTasks(config, {}).catch((e: Error) => e.message);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await get).toBe('Lumbre no respondió en 30 s.');

		const post = addTask(config, { text: 'x' } as Parameters<typeof addTask>[1]).catch((e: Error) => e.message);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await post).toBe(`Lumbre no respondió en 30 s. ${uncertain}`);

		const upload = uploadAttachment(config, {
			taskId: 't',
			filename: 'a.txt',
			mime: 'text/plain',
			bytes: Buffer.from('x')
		}).catch((e: Error) => e.message);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(await upload).toBe(`Lumbre no respondió en 120 s. ${uncertain}`);

		const download = getAttachment(config, '33333333-3333-4333-8333-333333333333').catch(
			(e: Error) => e.message
		);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(await download).toBe('Lumbre no respondió en 120 s.');
	});

	it('la descarga de un adjunto sin respuesta falla a los 120 s', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('fetch', hangingFetch());
		const assertion = expect(
			getAttachment(config, '33333333-3333-4333-8333-333333333333')
		).rejects.toThrow('Lumbre no respondió en 120 s');
		await vi.advanceTimersByTimeAsync(119_999);
		await vi.advanceTimersByTimeAsync(1);
		await assertion;
	});

	it('la subida de un adjunto sin respuesta falla a los 120 s', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('fetch', hangingFetch());
		const assertion = expect(
			uploadAttachment(config, {
				taskId: 't',
				filename: 'a.txt',
				mime: 'text/plain',
				bytes: Buffer.from('x')
			})
		).rejects.toThrow('Lumbre no respondió en 120 s');
		await vi.advanceTimersByTimeAsync(120_000);
		await assertion;
	});

	it('una petición que responde a tiempo no deja temporizador pendiente', async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
			)
		);
		await expect(listTasks(config, {})).resolves.toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

// ── Content-Type por defecto en mutaciones (requestOnce) ────────────────────

describe('Content-Type por defecto en peticiones', () => {
	function mockJson(body: unknown): ReturnType<typeof vi.fn> {
		const fetchSpy = vi.fn().mockResolvedValue(
			new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
		);
		vi.stubGlobal('fetch', fetchSpy);
		return fetchSpy;
	}

	it('refreshSync: POST con content-type application/json y cuerpo {}', async () => {
		const fetchSpy = mockJson({ ok: true });

		await refreshSync(config);

		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://lumbre.test/api/sync/flush');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
		expect(init.body).toBe('{}');
	});

	it('un GET no lleva content-type', async () => {
		const fetchSpy = mockJson([]);

		await listTasks(config, {});

		const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(init.method ?? 'GET').toBe('GET');
		expect(Object.keys(init.headers as Record<string, string>)).not.toContain('content-type');
	});

	it('la subida de adjunto conserva application/octet-stream', async () => {
		const fetchSpy = mockJson({ id: 'att-1' });

		await uploadAttachment(config, {
			taskId: '11111111-1111-1111-1111-111111111111',
			filename: 'f.png',
			mime: 'image/png',
			bytes: Buffer.from('x')
		}).catch(() => undefined);

		const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect((init.headers as Record<string, string>)['content-type']).toBe('application/octet-stream');
	});
});
