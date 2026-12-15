import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpApp } from './http.js';
import { createAccountNotesSeenStore, saveNotesSeenState, touchNotesSeen } from './notes.js';
import { OAuthService, OAUTH_CALLBACK, OAUTH_ISSUER, OAUTH_RESOURCE, OAUTH_RESOURCE_METADATA, OAUTH_SCOPE } from './oauth.js';
import { closeServers } from './test-support/close-servers.js';
import { VIBE_REDIRECT, fillRegistryBehindOldest, vibeRegistration } from './test-support/dcr-registry.js';

const CLIENT_ID = 'https://claude.ai/.well-known/oauth-client/lumbre';
const CODEX_CALLBACK_ID = 'codexCallback123';
const CODEX_CLIENT_ID = `https://chatgpt.com/oauth/codex/${CODEX_CALLBACK_ID}/client.json`;
const CODEX_REGISTERED_REDIRECT = `http://127.0.0.1/callback/${CODEX_CALLBACK_ID}`;
const CODEX_REDIRECT = `http://127.0.0.1:49152/callback/${CODEX_CALLBACK_ID}`;
const CODEX_STABLE_CLIENT_ID = 'https://chatgpt.com/oauth/codex/client.json';
const CODEX_STABLE_REGISTERED_REDIRECT = 'http://127.0.0.1/callback';
const CODEX_STABLE_REDIRECT = 'http://127.0.0.1:49153/callback';
const CLAUDE_CODE_CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
const CLAUDE_CODE_REDIRECT = 'http://localhost:54321/callback';
const VERIFIER = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const UPSTREAM_TOKEN = 'a'.repeat(64);
const BACKCHANNEL_SECRET = 'secreto-backchannel-de-prueba-32-caracteres';
const CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';

const servers: Server[] = [];
const stateDirs: string[] = [];

async function listen(oauth: OAuthService, appUrl = 'https://app.lumbre.test'): Promise<string> {
	const server = createHttpApp(appUrl, oauth);
	// `keepAliveTimeout` por defecto son 5 s, y `fetch` (undici) reutiliza
	// sockets de su pool. Este fichero dura ya varios segundos —hay un test que
	// mantiene una subida abierta 2 s—, así que un socket abierto al principio
	// puede pasar de 5 s ocioso y ser reutilizado justo cuando el servidor lo
	// está cerrando: `fetch failed` en un test que no tiene nada que ver, visto
	// una vez en `al cap exacto…` (que por sí solo tarda 302 ms, o sea que no
	// era lentitud suya). Subirlo aquí quita esa carrera; no cambia nada del
	// servidor real, que este helper solo lo usa el test.
	server.keepAliveTimeout = 60_000;
	server.listen(0, '127.0.0.1');
	servers.push(server);
	await new Promise<void>((resolve, reject) => {
		if (server.listening) resolve();
		else {
			server.once('listening', resolve);
			server.once('error', reject);
		}
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function newStateDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'lumbre-mcp-oauth-'));
	stateDirs.push(dir);
	return dir;
}

async function getStatusWithHost(target: string, host: string): Promise<number> {
	const url = new URL(target);
	return await new Promise<number>((resolve, reject) => {
		const req = httpRequest(
			{ hostname: url.hostname, port: url.port, path: url.pathname, method: 'GET', headers: { host } },
			(response) => {
				response.resume();
				response.once('end', () => resolve(response.statusCode ?? 0));
			}
		);
		req.once('error', reject);
		req.end();
	});
}

function oauthFetch(
	overrides: {
		metadataStatus?: number;
		metadataLocation?: string;
		metadataContentType?: string;
		metadataBody?: string;
		metadataCacheControl?: string;
		onMetadata?: () => void;
		metadataGate?: Promise<void>;
		requestStatus?: number;
		requestBody?: unknown;
		exchangeStatus?: number;
		exchangeBody?: unknown | ((body: Record<string, unknown>) => unknown);
		exchangeError?: boolean;
		introspectStatus?: number;
		introspectBody?: unknown | ((body: Record<string, unknown>) => unknown);
		revokeStatus?: number;
		revokeBody?: unknown;
		onBackchannel?: (path: string, body: unknown) => void;
	} = {}
): typeof fetch {
	let requestCounter = 0;
	const transactions = new Map<string, string>();
	return async (input, init) => {
		const url = String(input);
		if (url === CLIENT_ID) {
			overrides.onMetadata?.();
			await overrides.metadataGate;
			return new Response(
				overrides.metadataBody ?? JSON.stringify({
					client_id: CLIENT_ID,
					client_name: '<Claude & Lumbre>',
					redirect_uris: [OAUTH_CALLBACK],
					token_endpoint_auth_method: 'none',
					grant_types: ['authorization_code', 'refresh_token'],
					response_types: ['code']
				}),
				{
					status: overrides.metadataStatus ?? 200,
					headers: {
						'content-type': overrides.metadataContentType ?? 'application/json',
						...(overrides.metadataCacheControl ? { 'cache-control': overrides.metadataCacheControl } : {}),
						...(overrides.metadataLocation ? { location: overrides.metadataLocation } : {})
					}
				}
			);
		}
		const backchannelPrefix = 'https://app.lumbre.pro/api/integrations/lumbre-mcp/';
		if (url.startsWith(backchannelPrefix)) {
			expect(init?.method).toBe('POST');
			expect(init?.redirect).toBe('error');
			expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${BACKCHANNEL_SECRET}`);
			const path = url.slice(backchannelPrefix.length);
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			overrides.onBackchannel?.(path, body);
			if (path === 'requests') {
				requestCounter += 1;
				const requestId = `10000000-0000-4000-8000-${String(requestCounter).padStart(12, '0')}`;
				transactions.set(requestId, String(body.transactionId));
				return new Response(JSON.stringify(overrides.requestBody ?? {
					authorizationUrl: `https://app.lumbre.pro/integrations/lumbre-mcp?request=${requestId}`,
					requestId,
					expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
				}), { status: overrides.requestStatus ?? 200, headers: { 'content-type': 'application/json' } });
			}
			if (path === 'exchange') {
				if (overrides.exchangeError) throw new Error('timeout simulado');
				const expectedTransaction = transactions.get(String(body.requestId));
				if (expectedTransaction) expect(body.transactionId).toBe(expectedTransaction);
				const exchangeBody = typeof overrides.exchangeBody === 'function'
					? overrides.exchangeBody(body)
					: overrides.exchangeBody;
				return new Response(JSON.stringify(exchangeBody ?? {
					credentialId: CREDENTIAL_ID,
					accessToken: UPSTREAM_TOKEN,
					tokenType: 'Bearer',
					resource: OAUTH_RESOURCE,
					scope: OAUTH_SCOPE
				}), { status: overrides.exchangeStatus ?? 200, headers: { 'content-type': 'application/json' } });
			}
			if (path === 'introspect') {
				const introspectBody = typeof overrides.introspectBody === 'function'
					? overrides.introspectBody(body)
					: overrides.introspectBody;
				return new Response(JSON.stringify(introspectBody ?? {
					active: true,
					credentialId: CREDENTIAL_ID,
					clientId: CLIENT_ID,
					resource: OAUTH_RESOURCE,
					scope: OAUTH_SCOPE
				}), { status: overrides.introspectStatus ?? 200, headers: { 'content-type': 'application/json' } });
			}
			if (path === 'revoke') {
				return new Response(JSON.stringify(overrides.revokeBody ?? { ok: true }), {
					status: overrides.revokeStatus ?? 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
		if (url.startsWith('https://app.lumbre.test/api/tasks')) {
			expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${UPSTREAM_TOKEN}`);
			return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
		}
		throw new Error(`fetch inesperado: ${url}`);
	};
}

/**
 * Respuesta de `/requests` fechada con el reloj INYECTADO del test. Con un
 * `now` falso, el `expiresAt` que fabrica `oauthFetch` por defecto (que usa el
 * `Date.now()` real) cae fuera de la ventana que valida `handleAuthorize` y el
 * consentimiento sale 502 en vez de 302.
 */
function pendingRequestBody(now: number, requestId = '50000000-0000-4000-8000-000000000001'): Record<string, unknown> {
	return {
		authorizationUrl: `https://app.lumbre.pro/integrations/lumbre-mcp?request=${requestId}`,
		requestId,
		expiresAt: new Date(now + 10 * 60_000).toISOString()
	};
}

function authorizeUrl(baseUrl: string, overrides: Record<string, string> = {}): string {
	const params = new URLSearchParams({
		response_type: 'code',
		client_id: CLIENT_ID,
		redirect_uri: OAUTH_CALLBACK,
		scope: OAUTH_SCOPE,
		resource: OAUTH_RESOURCE,
		code_challenge: CHALLENGE,
		code_challenge_method: 'S256',
		state: 'estado con espacios & símbolos',
		...overrides
	});
	return `${baseUrl}/authorize?${params}`;
}

async function beginAuthorization(baseUrl: string, overrides: Record<string, string> = {}): Promise<Response> {
	return await fetch(authorizeUrl(baseUrl, overrides), { redirect: 'manual' });
}

async function authorize(baseUrl: string): Promise<{ code: string; state: string }> {
	const consent = await beginAuthorization(baseUrl);
	expect(consent.status).toBe(302);
	expect(consent.headers.get('referrer-policy')).toBe('no-referrer');
	const lumbre = new URL(consent.headers.get('location')!);
	expect(lumbre.origin).toBe('https://app.lumbre.pro');
	const requestId = lumbre.searchParams.get('request');
	expect(requestId).toBeTruthy();
	const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, {
		redirect: 'manual'
	});
	expect(approved.status).toBe(302);
	const callback = new URL(approved.headers.get('location')!);
	expect(`${callback.origin}${callback.pathname}`).toBe(OAUTH_CALLBACK);
	expect(callback.searchParams.get('iss')).toBe(OAUTH_ISSUER);
	expect(callback.searchParams.get('state')).toBe('estado con espacios & símbolos');
	return { code: callback.searchParams.get('code')!, state: callback.searchParams.get('state')! };
}

async function exchangeCode(baseUrl: string, code: string, verifier = VERIFIER): Promise<Record<string, unknown>> {
	const response = await fetch(`${baseUrl}/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			client_id: CLIENT_ID,
			redirect_uri: OAUTH_CALLBACK,
			resource: OAUTH_RESOURCE,
			code_verifier: verifier
		})
	});
	expect(response.status).toBe(200);
	return (await response.json()) as Record<string, unknown>;
}

async function refresh(baseUrl: string, token: string, overrides: Record<string, string> = {}): Promise<Response> {
	return await fetch(`${baseUrl}/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: token,
			client_id: CLIENT_ID,
			resource: OAUTH_RESOURCE,
			...overrides
		})
	});
}

afterEach(async () => {
	// No `server.close()` a secas: con el keep-alive de 60 s de `listen`, una
	// petición en vuelo lo dejaba un minuto sin resolver (`close-servers.ts`).
	await closeServers(servers);
	await Promise.all(stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	delete process.env.XDG_STATE_HOME;
});

beforeEach(async () => {
	process.env.LUMBRE_MCP_BACKCHANNEL_SECRET = BACKCHANNEL_SECRET;
	delete process.env.LUMBRE_APP_BASE_URL;
	// La huella de notas vive en `XDG_STATE_HOME/lumbre-mcp` (`notes.ts`), no en
	// el `stateDir` que se le pasa a `OAuthService`. Desde que una autorización
	// que sale del almacén se lleva su fichero de huella, CUALQUIER test que
	// revoque algo acaba haciendo un `unlink` ahí: sin esto caería en el
	// directorio de estado real de quien corre los tests.
	process.env.XDG_STATE_HOME = await newStateDir();
});

describe('OAuth 2.1 para claude.ai', () => {
	it('publica descubrimiento path-specific/alias y challenge RFC 9728', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }));
		for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
			const response = await fetch(`${baseUrl}${path}`);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				resource: OAUTH_RESOURCE,
				authorization_servers: [OAUTH_ISSUER],
				bearer_methods_supported: ['header'],
				scopes_supported: [OAUTH_SCOPE]
			});
		}
		const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
		expect(metadata.issuer).toBe(OAUTH_ISSUER);
		expect(metadata.client_id_metadata_document_supported).toBe(true);
		expect(metadata.registration_endpoint).toBe(`${OAUTH_ISSUER}/register`);
		expect(metadata.code_challenge_methods_supported).toEqual(['S256']);

		const noAuth = await fetch(`${baseUrl}/mcp`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
		});
		expect(noAuth.status).toBe(401);
		expect(noAuth.headers.get('www-authenticate')).toBe(
			`Bearer resource_metadata="${OAUTH_RESOURCE_METADATA}", scope="${OAUTH_SCOPE}"`
		);
		const invalidOAuth = await fetch(`${baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				authorization: 'Bearer lm_at_no-existe'
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
		});
		expect(invalidOAuth.status).toBe(401);
		expect(invalidOAuth.headers.get('www-authenticate')).toBe(noAuth.headers.get('www-authenticate'));
	});

	it('completa code+PKCE, cifra el token upstream y sobrevive a reinicio con rotación refresh', async () => {
		const stateDir = await newStateDir();
		let currentTime = 1_000_000;
		const now = () => currentTime;
		const first = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ requestBody: {
				authorizationUrl: 'https://app.lumbre.pro/integrations/lumbre-mcp?request=10000000-0000-4000-8000-000000000001',
				requestId: '10000000-0000-4000-8000-000000000001',
				expiresAt: new Date(currentTime + 10 * 60_000).toISOString()
			} }),
			now
		});
		const firstBase = await listen(first);
		const { code } = await authorize(firstBase);
		const tokens = await exchangeCode(firstBase, code);
		const access = String(tokens.access_token);
		const oldRefresh = String(tokens.refresh_token);
		expect(access).toMatch(/^lm_at_/);
		expect(oldRefresh).toMatch(/^lm_rt_/);
		expect(await first.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);
		const mcp = await fetch(`${firstBase}/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				authorization: `Bearer ${access}`
			},
			body: JSON.stringify({
				jsonrpc: '2.0', id: 10, method: 'initialize',
				params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oauth-test', version: '1' } }
			})
		});
		expect(mcp.status).toBe(200);
		expect(((await mcp.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('lumbre-mcp');
		const headerWins = await fetch(`${firstBase}/mcp/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				authorization: `Bearer ${access}`
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 11,
				method: 'tools/call',
				params: { name: 'list_tasks', arguments: { scope: 'today', notes: 'none' } }
			})
		});
		expect(headerWins.status).toBe(200);

		const storeText = await readFile(join(stateDir, 'oauth-store.json'), 'utf8');
		expect(storeText).not.toContain(UPSTREAM_TOKEN);
		expect(storeText).not.toContain(access);
		expect(storeText).not.toContain(oldRefresh);
		expect((await stat(join(stateDir, 'oauth-store.json'))).mode & 0o777).toBe(0o600);
		expect((await stat(join(stateDir, 'oauth.key'))).mode & 0o777).toBe(0o600);

		const second = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now });
		const secondBase = await listen(second);
		expect(await second.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);
		// La familia tiene una vigencia absoluta: rotar no prolonga ni el grant
		// ni sus tombstones de forma indefinida.
		currentTime += 29 * 24 * 60 * 60_000;
		expect(await second.resolveAccessToken(access)).toBeUndefined();
		const rotated = await refresh(secondBase, oldRefresh);
		expect(rotated.status).toBe(200);
		const rotatedTokens = (await rotated.json()) as { access_token: string; refresh_token: string };
		expect(rotatedTokens.refresh_token).not.toBe(oldRefresh);
		expect((await refresh(secondBase, oldRefresh, { resource: `${OAUTH_ISSUER}/otro` })).status).toBe(400);
		expect(await second.resolveAccessToken(rotatedTokens.access_token)).toBe(UPSTREAM_TOKEN);

		currentTime += 12 * 60 * 60_000;
		const third = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now });
		const thirdBase = await listen(third);
		// Replay después de reiniciar revoca la familia completa, incluido el
		// refresh vigente.
		expect((await refresh(thirdBase, oldRefresh)).status).toBe(400);
		expect(await third.resolveAccessToken(rotatedTokens.access_token)).toBeUndefined();
		expect((await refresh(thirdBase, rotatedTokens.refresh_token)).status).toBe(400);

		const fourth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now });
		const fourthBase = await listen(fourth);
		expect((await refresh(fourthBase, rotatedTokens.refresh_token)).status).toBe(400);
	});

	it('persiste la transacción cifrada y callback/restart es one-shot; denied conserva state', async () => {
		const stateDir = await newStateDir();
		let transactionId = '';
		let exchangeCalls = 0;
		const fetchFn = oauthFetch({
			onBackchannel: (path, body) => {
				if (path === 'requests') transactionId = String((body as { transactionId: string }).transactionId);
				if (path === 'exchange') exchangeCalls += 1;
			}
		});
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn }));
		const started = await beginAuthorization(firstBase);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request')!;
		const persisted = await readFile(join(stateDir, 'oauth-store.json'), 'utf8');
		expect(persisted).not.toContain(transactionId);
		expect(persisted).not.toContain(UPSTREAM_TOKEN);

		const restartedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn }));
		const approved = await fetch(
			`${restartedBase}/oauth/lumbre/callback?request=${requestId}&decision=approved`,
			{ redirect: 'manual' }
		);
		expect(approved.status).toBe(302);
		expect(exchangeCalls).toBe(1);
		expect((await fetch(
			`${restartedBase}/oauth/lumbre/callback?request=${requestId}&decision=approved`,
			{ redirect: 'manual' }
		)).status).toBe(400);
		expect(exchangeCalls).toBe(1);

		const deniedStart = await beginAuthorization(restartedBase);
		const deniedId = new URL(deniedStart.headers.get('location')!).searchParams.get('request')!;
		const denied = await fetch(
			`${restartedBase}/oauth/lumbre/callback?request=${deniedId}&decision=denied`,
			{ redirect: 'manual' }
		);
		const claude = new URL(denied.headers.get('location')!);
		expect(claude.searchParams.get('error')).toBe('access_denied');
		expect(claude.searchParams.get('state')).toBe('estado con espacios & símbolos');
		expect(exchangeCalls).toBe(1);
	});

	it('callback alterado/caducado no canjea y no filtra secretos', async () => {
		let currentTime = Date.now();
		let exchangeCalls = 0;
		const fetchFn = oauthFetch({ onBackchannel: (path) => { if (path === 'exchange') exchangeCalls += 1; } });
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(), fetch: fetchFn, now: () => currentTime
		}));
		const started = await beginAuthorization(baseUrl);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request')!;
		expect((await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=otro`)).status).toBe(400);
		currentTime += 10 * 60_000 + 1;
		const expired = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`);
		expect(expired.status).toBe(400);
		expect(await expired.text()).not.toContain(UPSTREAM_TOKEN);
		expect(expired.headers.get('location')).toBeNull();
		expect(exchangeCalls).toBe(0);
	});

	it('requests/exchange fallan cerrados ante redirect, 5xx y contrato alterado', async () => {
		const malicious = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ requestBody: {
				authorizationUrl: 'https://app.lumbre.pro/integrations/lumbre-mcp?request=11111111-1111-4111-8111-111111111111&extra=1',
				requestId: '11111111-1111-4111-8111-111111111111',
				expiresAt: new Date(Date.now() + 60_000).toISOString()
			} })
		});
		const maliciousBase = await listen(malicious);
		const rejected = await beginAuthorization(maliciousBase);
		expect(rejected.status).toBe(502);
		expect(rejected.headers.get('location')).toBeNull();

		const unavailableBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(), fetch: oauthFetch({ requestStatus: 503 })
		}));
		expect((await beginAuthorization(unavailableBase)).status).toBe(503);

		const stateDir = await newStateDir();
		const mismatchFetch = oauthFetch({
			exchangeBody: {
				credentialId: CREDENTIAL_ID, accessToken: UPSTREAM_TOKEN, tokenType: 'Bearer',
				resource: `${OAUTH_ISSUER}/otro`, scope: OAUTH_SCOPE
			},
			revokeStatus: 503
		});
		const mismatchBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: mismatchFetch }));
		const started = await beginAuthorization(mismatchBase);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request')!;
		const callback = await fetch(
			`${mismatchBase}/oauth/lumbre/callback?request=${requestId}&decision=approved`
		);
		expect(callback.status).toBe(502);
		const store = await readFile(join(stateDir, 'oauth-store.json'), 'utf8');
		expect(store).not.toContain(UPSTREAM_TOKEN);
		expect((JSON.parse(store) as { revocationOutbox: unknown[] }).revocationOutbox).toHaveLength(1);

		let ambiguousExchangeCalls = 0;
		const ambiguousBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({
				exchangeError: true,
				onBackchannel: (path) => { if (path === 'exchange') ambiguousExchangeCalls += 1; }
			})
		}));
		const ambiguousStart = await beginAuthorization(ambiguousBase);
		const ambiguousId = new URL(ambiguousStart.headers.get('location')!).searchParams.get('request')!;
		expect((await fetch(
			`${ambiguousBase}/oauth/lumbre/callback?request=${ambiguousId}&decision=approved`
		)).status).toBe(503);
		expect((await fetch(
			`${ambiguousBase}/oauth/lumbre/callback?request=${ambiguousId}&decision=approved`
		)).status).toBe(400);
		expect(ambiguousExchangeCalls).toBe(1);
	});

	it('dos refresh concurrentes detectan replay y dejan toda la familia revocada', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const initial = await exchangeCode(baseUrl, code);
		const responses = await Promise.all([
			refresh(baseUrl, String(initial.refresh_token)),
			refresh(baseUrl, String(initial.refresh_token))
		]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
		const successful = responses.find((response) => response.status === 200)!;
		const rotated = (await successful.json()) as { access_token: string; refresh_token: string };
		expect(await oauth.resolveAccessToken(rotated.access_token)).toBeUndefined();
		expect((await refresh(baseUrl, rotated.refresh_token)).status).toBe(400);
	});

	it('al cap exacto, rotación/revoke/replay eliminan familias y persisten tras reinicio', async () => {
		const stateDir = await newStateDir();
		let credentialCounter = 0;
		const credentials = new Map<string, string>();
		const contractFetch = oauthFetch({
			exchangeBody: () => {
				credentialCounter += 1;
				const credentialId = `22222222-2222-4222-8222-${String(credentialCounter).padStart(12, '0')}`;
				const accessToken = (credentialCounter + 10).toString(16).repeat(64);
				credentials.set(accessToken, credentialId);
				return { credentialId, accessToken, tokenType: 'Bearer', resource: OAUTH_RESOURCE, scope: OAUTH_SCOPE };
			},
			introspectBody: (body: Record<string, unknown>) => ({
				active: true,
				credentialId: credentials.get(String(body.accessToken)),
				clientId: CLIENT_ID,
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			})
		});
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: contractFetch });
		const baseUrl = await listen(oauth);
		const grants: Array<{ access: string; refresh: string }> = [];
		for (let index = 0; index < 3; index += 1) {
			const { code } = await authorize(baseUrl);
			const issued = await exchangeCode(baseUrl, code);
			grants.push({ access: String(issued.access_token), refresh: String(issued.refresh_token) });
		}
		const rotated = await refresh(baseUrl, grants[2]!.refresh);
		expect(rotated.status).toBe(200);
		const rotatedTokens = (await rotated.json()) as { access_token: string; refresh_token: string };

		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			grants: Array<{ familyId: string; familyExpiresAt: number; refreshExpiresAt: number }>;
			usedRefreshTokens: Array<{ hash: string; familyId: string; expiresAt: number }>;
		};
		expect(store.grants.every((grant) => grant.refreshExpiresAt === grant.familyExpiresAt)).toBe(true);
		const replayTombstone = store.usedRefreshTokens[0]!;
		store.usedRefreshTokens = [
			replayTombstone,
			...Array.from({ length: 9_999 }, (_, index) => ({
				hash: `cap-${index}`,
				familyId: `otra-familia-${index}`,
				expiresAt: replayTombstone.expiresAt
			}))
		];
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });

		const capped = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: contractFetch });
		const cappedBase = await listen(capped);
		// Rotar al cap revoca fail-safe en vez de responder 503 o dejar el grant.
		expect((await refresh(cappedBase, grants[0]!.refresh)).status).toBe(400);
		const revoked = await fetch(`${cappedBase}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: grants[1]!.access, client_id: CLIENT_ID })
		});
		expect(revoked.status).toBe(200);
		expect((await refresh(cappedBase, grants[2]!.refresh)).status).toBe(400);
		expect((await refresh(cappedBase, rotatedTokens.refresh_token)).status).toBe(400);

		const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { grants: unknown[] };
		expect(persisted.grants).toEqual([]);
		const restarted = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: contractFetch });
		const restartedBase = await listen(restarted);
		expect((await refresh(restartedBase, grants[0]!.refresh)).status).toBe(400);
		expect((await refresh(restartedBase, rotatedTokens.refresh_token)).status).toBe(400);
		expect(await restarted.resolveAccessToken(grants[1]!.access)).toBeUndefined();
	});

	it('el cap por familia descarta la tombstone más antigua (FIFO) sin crecer ni revocar', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			grants: Array<{ familyId: string; familyExpiresAt: number }>;
			usedRefreshTokens: Array<{ hash: string; familyId: string; expiresAt: number }>;
		};
		const grant = store.grants[0]!;
		store.usedRefreshTokens = Array.from({ length: 64 }, (_, index) => ({
			hash: `familia-cap-${index}`,
			familyId: grant.familyId,
			expiresAt: grant.familyExpiresAt
		}));
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });

		const capped = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const cappedBase = await listen(capped);
		expect((await refresh(cappedBase, String(issued.refresh_token))).status).toBe(200);
		const persisted = JSON.parse(await readFile(storePath, 'utf8')) as {
			grants: Array<{ familyId: string }>;
			usedRefreshTokens: Array<{ hash: string; familyId: string }>;
		};
		expect(persisted.grants.map((item) => item.familyId)).toEqual([grant.familyId]);
		const family = persisted.usedRefreshTokens.filter((item) => item.familyId === grant.familyId);
		expect(family).toHaveLength(64);
		// Sale la más antigua y entra la del refresh que se acaba de rotar.
		expect(family.map((item) => item.hash)).not.toContain('familia-cap-0');
		expect(family.map((item) => item.hash)).toContain('familia-cap-1');
		expect(family.at(-1)!.hash).toBe(createHash('sha256').update(String(issued.refresh_token), 'utf8').digest('base64url'));
	});

	it('65 rotaciones legítimas seguidas no revocan la familia (M1)', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch(),
			// Este test mide el tope de tombstones, no el límite por IP de `/token`.
			publicLimits: { token: { requestsPerMinute: 1_000, concurrent: 16 } }
		});
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		const history = [String(issued.refresh_token)];
		let current = { access: String(issued.access_token), refresh: String(issued.refresh_token) };
		for (let index = 0; index < 65; index += 1) {
			const response = await refresh(baseUrl, current.refresh);
			expect(response.status, `rotación ${index + 1}`).toBe(200);
			const body = (await response.json()) as { access_token: string; refresh_token: string };
			current = { access: body.access_token, refresh: body.refresh_token };
			history.push(current.refresh);
		}
		expect(await oauth.resolveAccessToken(current.access)).toBe(UPSTREAM_TOKEN);
		const persisted = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as {
			grants: unknown[];
			usedRefreshTokens: unknown[];
		};
		expect(persisted.grants).toHaveLength(1);
		expect(persisted.usedRefreshTokens).toHaveLength(64);

		// El refresh más antiguo ya salió de las tombstones: es un refresh
		// desconocido, 400 y nada más; la familia sigue viva.
		expect((await refresh(baseUrl, history[0]!)).status).toBe(400);
		expect(await oauth.resolveAccessToken(current.access)).toBe(UPSTREAM_TOKEN);
		// Uno reciente SÍ sigue vigilado: su replay revoca la familia entera.
		expect((await refresh(baseUrl, history.at(-2)!)).status).toBe(400);
		expect(await oauth.resolveAccessToken(current.access)).toBeUndefined();
		expect((await refresh(baseUrl, current.refresh)).status).toBe(400);
	});

	it('store v3 ya sobre cap se rechaza intacto y no pierde la credencial', async () => {
		const stateDir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		const { code } = await authorize(firstBase);
		await exchangeCode(firstBase, code);
		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			grants: Array<{ familyId: string; familyExpiresAt: number }>;
			usedRefreshTokens: Array<{ hash: string; familyId: string; expiresAt: number }>;
		};
		const grant = store.grants[0]!;
		store.usedRefreshTokens = Array.from({ length: 65 }, (_, index) => ({
			hash: `overflow-${index}`,
			familyId: grant.familyId,
			expiresAt: grant.familyExpiresAt
		}));
		const exactText = JSON.stringify(store);
		await writeFile(storePath, exactText, { mode: 0o600 });
		let backchannelCalls = 0;
		const corrupt = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ onBackchannel: () => { backchannelCalls += 1; } })
		});
		await expect(corrupt.ensureReady()).rejects.toThrow(/sobre el límite/);
		expect(backchannelCalls).toBe(0);
		expect(await readFile(storePath, 'utf8')).toBe(exactText);
	});

	it('revoke invalida access y refresh de la familia y persiste tras reinicio', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const tokens = await exchangeCode(baseUrl, code);
		const access = String(tokens.access_token);
		const refreshToken = String(tokens.refresh_token);
		const response = await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		});
		expect(response.status).toBe(200);
		expect(await oauth.resolveAccessToken(access)).toBeUndefined();
		expect((await refresh(baseUrl, refreshToken)).status).toBe(400);

		const restarted = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const restartedBase = await listen(restarted);
		expect((await refresh(restartedBase, refreshToken)).status).toBe(400);
	});

	it('introspect inactive invalida familia y conserva revoke en outbox hasta ACK tras reinicio', async () => {
		const stateDir = await newStateDir();
		const healthy = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const healthyBase = await listen(healthy);
		const { code } = await authorize(healthyBase);
		const issued = await exchangeCode(healthyBase, code);

		const inactive = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ introspectBody: { active: false }, revokeStatus: 503 })
		});
		const inactiveBase = await listen(inactive);
		const rejected = await refresh(inactiveBase, String(issued.refresh_token));
		expect(rejected.status).toBe(400);
		expect((await rejected.json()) as { error: string }).toMatchObject({ error: 'invalid_grant' });
		const queued = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as {
			grants: unknown[]; revocationOutbox: unknown[];
		};
		expect(queued.grants).toEqual([]);
		expect(queued.revocationOutbox).toHaveLength(1);
		expect(JSON.stringify(queued)).not.toContain(UPSTREAM_TOKEN);

		const restarted = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		await restarted.ensureReady();
		const drained = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as { revocationOutbox: unknown[] };
		expect(drained.revocationOutbox).toEqual([]);
	});

	it('introspect 5xx/malformed falla temporalmente sin rotar el refresh', async () => {
		const stateDir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		const { code } = await authorize(firstBase);
		const issued = await exchangeCode(firstBase, code);
		for (const brokenFetch of [
			oauthFetch({ introspectStatus: 503 }),
			oauthFetch({ introspectBody: { active: true } })
		]) {
			const brokenBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: brokenFetch }));
			const failed = await refresh(brokenBase, String(issued.refresh_token));
			expect(failed.status).toBe(503);
			expect((await failed.json()) as { error: string }).toMatchObject({ error: 'temporarily_unavailable' });
		}
		const recoveredBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		expect((await refresh(recoveredBase, String(issued.refresh_token))).status).toBe(200);
	});

	it('refresh/revoke aleatorios no reescriben el store', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		await exchangeCode(baseUrl, code);
		const storePath = join(stateDir, 'oauth-store.json');
		const before = await readFile(storePath, 'utf8');
		const beforeMtime = (await stat(storePath)).mtimeMs;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await refresh(baseUrl, 'lm_rt_no-existe')).status).toBe(400);
		const revoked = await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: 'lm_at_no-existe', client_id: CLIENT_ID })
		});
		expect(revoked.status).toBe(200);
		expect(await readFile(storePath, 'utf8')).toBe(before);
		expect((await stat(storePath)).mtimeMs).toBe(beforeMtime);
	});

	it('refresh/revoke desconocidos no amplifican un outbox pendiente', async () => {
		const stateDir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		const { code } = await authorize(firstBase);
		const issued = await exchangeCode(firstBase, code);
		let revokeCalls = 0;
		const pendingFetch = oauthFetch({
			revokeStatus: 503,
			onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; }
		});
		const pendingBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: pendingFetch }));
		expect((await fetch(`${pendingBase}/revoke`, {
			method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: String(issued.access_token), client_id: CLIENT_ID })
		})).status).toBe(200);
		expect(revokeCalls).toBe(1);
		revokeCalls = 0;
		expect((await refresh(pendingBase, 'lm_rt_no-existe')).status).toBe(400);
		expect((await fetch(`${pendingBase}/revoke`, {
			method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: 'lm_at_no-existe', client_id: CLIENT_ID })
		})).status).toBe(200);
		expect(revokeCalls).toBe(0);
		const store = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as { revocationOutbox: unknown[] };
		expect(store.revocationOutbox).toHaveLength(1);
	});

	it('readiness reintenta como máximo una revocación pendiente por pasada', async () => {
		const stateDir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		const { code } = await authorize(firstBase);
		const access = String((await exchangeCode(firstBase, code)).access_token);
		const failingBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir, fetch: oauthFetch({ revokeStatus: 503 })
		}));
		expect((await fetch(`${failingBase}/revoke`, {
			method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		})).status).toBe(200);
		const storePath = join(stateDir, 'oauth-store.json');
		const queued = JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: Array<Record<string, unknown>>;
		};
		queued.revocationOutbox.push(
			{ ...queued.revocationOutbox[0]!, credentialId: '22222222-2222-4222-8222-222222222223' },
			{ ...queued.revocationOutbox[0]!, credentialId: '22222222-2222-4222-8222-222222222224' }
		);
		await writeFile(storePath, JSON.stringify(queued), { mode: 0o600 });
		let revokeCalls = 0;
		const restarted = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } })
		});
		await restarted.ensureReady();
		expect(revokeCalls).toBe(1);
		expect((JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: unknown[];
		}).revocationOutbox).toHaveLength(2);
		await restarted.ensureReady();
		expect(revokeCalls).toBe(2);
	});

	it('limita concurrencia/rate y reutiliza la caché CIMD', async () => {
		let releaseMetadata!: () => void;
		let metadataStarted!: () => void;
		const gate = new Promise<void>((resolve) => (releaseMetadata = resolve));
		const started = new Promise<void>((resolve) => (metadataStarted = resolve));
		const concurrent = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ metadataGate: gate, onMetadata: metadataStarted }),
			publicLimits: { authorize: { concurrent: 1, requestsPerMinute: 10 } }
		});
		const concurrentBase = await listen(concurrent);
		const first = beginAuthorization(concurrentBase);
		await started;
		expect((await beginAuthorization(concurrentBase)).status).toBe(429);
		releaseMetadata();
		expect((await first).status).toBe(302);

		let metadataCalls = 0;
		const cached = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ onMetadata: () => (metadataCalls += 1) }),
			publicLimits: { authorize: { concurrent: 2, requestsPerMinute: 1 } }
		});
		const cachedBase = await listen(cached);
		expect((await beginAuthorization(cachedBase)).status).toBe(302);
		// El segundo cae por rate-limit antes de disparar otro fetch CIMD.
		expect((await beginAuthorization(cachedBase)).status).toBe(429);
		expect(metadataCalls).toBe(1);

		let cacheHits = 0;
		const cacheOnly = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ onMetadata: () => (cacheHits += 1) }),
			publicLimits: { authorize: { concurrent: 2, requestsPerMinute: 10 } }
		});
		const cacheBase = await listen(cacheOnly);
		expect((await beginAuthorization(cacheBase)).status).toBe(302);
		expect((await beginAuthorization(cacheBase)).status).toBe(302);
		expect(cacheHits).toBe(1);

		for (const directive of ['no-store', 'no-cache']) {
			let uncachedCalls = 0;
			const uncached = new OAuthService({ backchannelRetryDelaysMs: [],
				stateDir: await newStateDir(),
				fetch: oauthFetch({
					metadataCacheControl: `${directive}, max-age=3600`,
					onMetadata: () => (uncachedCalls += 1)
				}),
				publicLimits: { authorize: { concurrent: 2, requestsPerMinute: 10 } }
			});
			const uncachedBase = await listen(uncached);
			expect((await beginAuthorization(uncachedBase)).status).toBe(302);
			expect((await beginAuthorization(uncachedBase)).status).toBe(302);
			expect(uncachedCalls).toBe(2);
		}

		const tokenAndRevoke = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch(),
			publicLimits: {
				token: { concurrent: 2, requestsPerMinute: 1 },
				revoke: { concurrent: 2, requestsPerMinute: 1 }
			}
		});
		const limitedBase = await listen(tokenAndRevoke);
		expect((await refresh(limitedBase, 'lm_rt_no-existe')).status).toBe(400);
		expect((await refresh(limitedBase, 'lm_rt_otro')).status).toBe(429);
		const revoke = (token: string) => fetch(`${limitedBase}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token, client_id: CLIENT_ID })
		});
		expect((await revoke('lm_at_no-existe')).status).toBe(200);
		expect((await revoke('lm_at_otro')).status).toBe(429);
	});

	it('acota la caché CIMD y expulsa la entrada menos reciente', async () => {
		let metadataCalls = 0;
		const backchannelFetch = oauthFetch();
		const dynamicFetch: typeof fetch = async (input, init) => {
			const clientId = String(input);
			if (!clientId.startsWith('https://claude.ai/')) return await backchannelFetch(input, init);
			metadataCalls += 1;
			return new Response(
				JSON.stringify({
					client_id: clientId,
					client_name: 'Claude test',
					redirect_uris: [OAUTH_CALLBACK],
					token_endpoint_auth_method: 'none'
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: dynamicFetch,
			publicLimits: { authorize: { concurrent: 2, requestsPerMinute: 300 } },
			// Este test mide la caché CIMD, no los presupuestos: hace 130
			// autorizaciones en un segundo, muy por encima de lo que permite el
			// presupuesto global (60/min), el de por cliente y el de por IP. Se sube igual que
			// ya se subía el límite por IP, por el mismo motivo.
			authorizeBudget: { perIpPerMinute: 300, perClientPerMinute: 300, globalPerMinute: 300 }
		});
		const baseUrl = await listen(oauth);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		for (let index = 0; index < 128; index += 1) {
			const clientId = `https://claude.ai/oauth/client-${index}.json`;
			expect((await beginAuthorization(baseUrl, { client_id: clientId })).status).toBe(302);
		}
		expect(metadataCalls).toBe(129);
		// CLIENT_ID fue la entrada LRU y ya debe volver a consultarse.
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect(metadataCalls).toBe(130);
	});

	it('al arrancar borra los temporales huérfanos del store y de la clave, y nada más (I3/H10)', async () => {
		const stateDir = await newStateDir();
		await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).ensureReady();
		const orphans = ['oauth-store.json.4242.0123456789ab.tmp', 'oauth.key.77.abcdefabcdef.tmp'];
		const foreign = ['.notes-seen-0123456789abcdef.json.1.tmp', 'oauth-store.json.bak', 'oauth-store.json.tmp'];
		for (const name of [...orphans, ...foreign]) await writeFile(join(stateDir, name), '{}', { mode: 0o600 });
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const restarted = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
			await restarted.ensureReady();
			const names = await readdir(stateDir);
			for (const name of orphans) expect(names).not.toContain(name);
			for (const name of [...foreign, 'oauth.key']) expect(names).toContain(name);
			expect(errors.mock.calls.map((call) => call.join(' ')).join('\n')).toMatch(/2 temporal\(es\) huérfano/);
			// Solo una vez por proceso: un temporal que aparezca después (el de
			// una escritura en curso, en la vida real) no se toca.
			await writeFile(join(stateDir, orphans[0]!), '{}', { mode: 0o600 });
			await restarted.ensureReady();
			expect(await readdir(stateDir)).toContain(orphans[0]);
		} finally {
			errors.mockRestore();
		}
	});

	it('la clave se publica completa y sin temporal; dos arranques a la vez acaban con la MISMA (H9)', async () => {
		const stateDir = await newStateDir();
		const first = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const second = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		await Promise.all([first.ensureReady(), second.ensureReady()]);
		const names = await readdir(stateDir);
		expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([]);
		const keyPath = join(stateDir, 'oauth.key');
		expect(await readFile(keyPath, 'utf8')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
		// Lo que cifra uno lo descifra el otro: misma clave en memoria.
		await issueTokens(await listen(first));
		await expect(second.ensureReady()).resolves.toBeUndefined();
	});

	it('el barrido de huérfanos de un servicio no borra el temporal de la clave que otro tiene en curso (H9)', async () => {
		const stateDir = await newStateDir();
		let enterLink!: () => void;
		const linkEntered = new Promise<void>((resolve) => (enterLink = resolve));
		let releaseLink!: () => void;
		const linkGate = new Promise<void>((resolve) => (releaseLink = resolve));
		const slowLink = async (existing: string, target: string): Promise<void> => {
			enterLink();
			await linkGate;
			await link(existing, target);
		};
		const slow = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), linkFile: slowLink });
		const fast = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const slowReady = slow.ensureReady();
		await linkEntered;
		await fast.ensureReady();
		releaseLink();
		await expect(slowReady).resolves.toBeUndefined();
		expect((await readdir(stateDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
	});

	it.each(['ENOTSUP', 'EPERM'])('sin enlaces duros (%s) la clave se crea con wx, completa y sin temporal (H9)', async (code) => {
		const stateDir = await newStateDir();
		let linkCalls = 0;
		const linkFile = async (): Promise<void> => {
			linkCalls += 1;
			throw Object.assign(new Error('sin enlaces duros'), { code });
		};
		const first = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), linkFile });
		await first.ensureReady();
		expect(linkCalls).toBe(1);
		const keyPath = join(stateDir, 'oauth.key');
		expect(await readFile(keyPath, 'utf8')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
		expect((await readdir(stateDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
		// Es la clave que usa el proceso: lo que cifra lo lee otro desde disco.
		await issueTokens(await listen(first));
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).ensureReady()).resolves.toBeUndefined();
	});

	it('store sin clave o con clave incoherente falla cerrado en readiness', async () => {
		const stateDir = await newStateDir();
		const first = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(first);
		const { code } = await authorize(baseUrl);
		await exchangeCode(baseUrl, code);
		const storePath = join(stateDir, 'oauth-store.json');
		const originalStore = await readFile(storePath, 'utf8');
		const corrupted = JSON.parse(originalStore) as {
			grants: Array<{ familyId: string; refreshHash: string; refreshExpiresAt: number }>;
			usedRefreshTokens: Array<{ hash: string; familyId: string; expiresAt: number }>;
		};
		corrupted.usedRefreshTokens.push({
			hash: corrupted.grants[0]!.refreshHash,
			familyId: corrupted.grants[0]!.familyId,
			expiresAt: corrupted.grants[0]!.refreshExpiresAt
		});
		await writeFile(storePath, JSON.stringify(corrupted), { mode: 0o600 });
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).ensureReady()).rejects.toThrow(/incoherente/);
		await writeFile(storePath, originalStore, { mode: 0o600 });

		await unlink(join(stateDir, 'oauth.key'));
		const missingKey = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		await expect(missingKey.ensureReady()).rejects.toThrow(/clave/);
		const missingBase = await listen(missingKey);
		expect((await fetch(`${missingBase}/readyz`)).status).toBe(503);
		await expect(stat(join(stateDir, 'oauth.key'))).rejects.toMatchObject({ code: 'ENOENT' });

		await writeFile(join(stateDir, 'oauth.key'), Buffer.alloc(32, 7).toString('base64url'), { mode: 0o600 });
		const wrongKey = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		await expect(wrongKey.ensureReady()).rejects.toThrow();
		const wrongBase = await listen(wrongKey);
		expect((await fetch(`${wrongBase}/readyz`)).status).toBe(503);
	});

	it('readiness falla cerrado con secreto backchannel ausente o corto', async () => {
		delete process.env.LUMBRE_MCP_BACKCHANNEL_SECRET;
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }).ensureReady()).rejects.toThrow(/SECRET/);
		await expect(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(), fetch: oauthFetch(), backchannelSecret: 'corto'
		}).ensureReady()).rejects.toThrow(/SECRET/);
		process.env.LUMBRE_MCP_BACKCHANNEL_SECRET = BACKCHANNEL_SECRET;
	});

	it('store provisional v2 se rechaza intacto y nunca toca el backchannel', async () => {
		const stateDir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
		const { code } = await authorize(firstBase);
		const issued = await exchangeCode(firstBase, code);
		const storePath = join(stateDir, 'oauth-store.json');
		const provisional = JSON.parse(await readFile(storePath, 'utf8')) as {
			version: number;
			grants: Array<Record<string, unknown>>;
		};
		provisional.version = 2;
		for (const grant of provisional.grants) {
			delete grant.provider;
			delete grant.credentialId;
		}
		const exactText = JSON.stringify(provisional);
		await writeFile(storePath, exactText, { mode: 0o600 });
		let backchannelCalls = 0;
		const legacy = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ onBackchannel: () => { backchannelCalls += 1; } })
		});
		await expect(legacy.ensureReady()).rejects.toThrow(/provisional v1\/v2/);
		expect(await legacy.resolveAccessToken(String(issued.access_token))).toBeUndefined();
		expect(backchannelCalls).toBe(0);
		expect(await readFile(storePath, 'utf8')).toBe(exactText);
	});

	it('store v3 exige todas sus colecciones y falla cerrado sin reescribir ni llamar al backchannel', async () => {
		const complete = {
			version: 3,
			grants: [],
			usedRefreshTokens: [],
			authorizationRequests: [],
			authorizationCodes: [],
			revocationOutbox: []
		};
		for (const missing of [
			'grants', 'usedRefreshTokens', 'authorizationRequests', 'authorizationCodes', 'revocationOutbox'
		] as const) {
			const stateDir = await newStateDir();
			await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).ensureReady();
			const storePath = join(stateDir, 'oauth-store.json');
			const incompleteStore: Partial<typeof complete> = structuredClone(complete);
			delete incompleteStore[missing];
			const exactText = JSON.stringify(incompleteStore);
			await writeFile(storePath, exactText, { mode: 0o600 });
			let backchannelCalls = 0;
			const incomplete = new OAuthService({ backchannelRetryDelaysMs: [],
				stateDir,
				fetch: oauthFetch({ onBackchannel: () => { backchannelCalls += 1; } })
			});
			await expect(incomplete.ensureReady(), missing).rejects.toThrow(/store OAuth inválido/);
			expect(backchannelCalls, missing).toBe(0);
			expect(await readFile(storePath, 'utf8'), missing).toBe(exactText);
		}
	});

	it('store v3 rechaza credenciales terminales coexistentes, IDs y hashes duplicados sin mutarlo', async () => {
		const cases: Array<{
			name: string;
			mutate: (store: Record<string, Array<Record<string, unknown>>>, savedCode: Record<string, unknown>) => void;
		}> = [
			{
				name: 'grant+code',
				mutate: (store, savedCode) => { store.authorizationCodes!.push(savedCode); }
			},
			{
				name: 'grant+outbox',
				mutate: (store) => {
					const grant = store.grants![0]!;
					store.revocationOutbox!.push({
						provider: grant.provider,
						credentialId: grant.credentialId,
						clientId: grant.clientId,
						resource: grant.resource,
						scope: grant.scope,
						upstream: grant.upstream
					});
				}
			},
			{
				name: 'code+outbox',
				mutate: (store, savedCode) => {
					store.grants = [];
					store.authorizationCodes!.push(savedCode);
					store.revocationOutbox!.push({
						provider: 'lumbre-web',
						credentialId: savedCode.credentialId,
						clientId: savedCode.clientId,
						resource: savedCode.resource,
						scope: savedCode.scope,
						upstream: savedCode.upstream
					});
				}
			},
			{
				name: 'hash code+access',
				mutate: (store, savedCode) => {
					store.authorizationCodes!.push({
						...savedCode,
						credentialId: '33333333-3333-4333-8333-333333333333',
						codeHash: store.grants![0]!.accessHash
					});
				}
			}
		];
		for (const testCase of cases) {
			const stateDir = await newStateDir();
			const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }));
			const { code } = await authorize(baseUrl);
			const storePath = join(stateDir, 'oauth-store.json');
			const codeStore = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, Array<Record<string, unknown>>>;
			const savedCode = structuredClone(codeStore.authorizationCodes![0]!);
			await exchangeCode(baseUrl, code);
			const store = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, Array<Record<string, unknown>>>;
			testCase.mutate(store, savedCode);
			const exactText = JSON.stringify(store);
			await writeFile(storePath, exactText, { mode: 0o600 });
			let backchannelCalls = 0;
			const corrupted = new OAuthService({ backchannelRetryDelaysMs: [],
				stateDir,
				fetch: oauthFetch({ onBackchannel: () => { backchannelCalls += 1; } })
			});
			await expect(corrupted.ensureReady(), testCase.name).rejects.toThrow(/store OAuth incoherente/);
			expect(backchannelCalls, testCase.name).toBe(0);
			expect(await readFile(storePath, 'utf8'), testCase.name).toBe(exactText);
		}

		const pendingDir = await newStateDir();
		const pendingBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: pendingDir, fetch: oauthFetch() }));
		await beginAuthorization(pendingBase);
		const pendingPath = join(pendingDir, 'oauth-store.json');
		const pendingStore = JSON.parse(await readFile(pendingPath, 'utf8')) as {
			authorizationRequests: Array<Record<string, unknown>>;
		};
		pendingStore.authorizationRequests.push(structuredClone(pendingStore.authorizationRequests[0]!));
		const exactPending = JSON.stringify(pendingStore);
		await writeFile(pendingPath, exactPending, { mode: 0o600 });
		let pendingCalls = 0;
		await expect(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: pendingDir,
			fetch: oauthFetch({ onBackchannel: () => { pendingCalls += 1; } })
		}).ensureReady()).rejects.toThrow(/store OAuth incoherente/);
		expect(pendingCalls).toBe(0);
		expect(await readFile(pendingPath, 'utf8')).toBe(exactPending);
	});

	it('normaliza una sola vez el nombre CIMD antes de enviarlo y persistirlo', async () => {
		const rawName = `  ${'C'.repeat(130)}  `;
		const expectedName = 'C'.repeat(120);
		let sentName: unknown;
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({
				metadataBody: JSON.stringify({
					client_id: CLIENT_ID,
					client_name: rawName,
					redirect_uris: [OAUTH_CALLBACK],
					token_endpoint_auth_method: 'none',
					grant_types: ['authorization_code', 'refresh_token'],
					response_types: ['code']
				}),
				onBackchannel: (path, body) => {
					if (path === 'requests') sentName = (body as Record<string, unknown>).clientName;
				}
			})
		}));
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect(sentName).toBe(expectedName);
		const store = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as {
			authorizationRequests: Array<{ clientName: string }>;
		};
		expect(store.authorizationRequests[0]!.clientName).toBe(expectedName);
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).ensureReady()).resolves.toBeUndefined();
	});

	it('una solicitud o un código con un redirect que ya no se admite se da por caducado al cargar, y lo demás sigue', async () => {
		// Lo que deja en el almacén una regla de redirect anterior más laxa (o
		// una alteración): antes invalidaba el almacén entero y tumbaba el
		// OAuth de todos; ahora ese pendiente sale por la vía de la caducidad,
		// con su línea en el log.
		const credentials = [CREDENTIAL_ID, '33333333-3333-4333-8333-333333333333'];
		let exchanges = 0;
		const issuing = oauthFetch({
			exchangeBody: () => ({
				credentialId: credentials[exchanges++],
				accessToken: UPSTREAM_TOKEN,
				tokenType: 'Bearer',
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			})
		});
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: issuing }));
		const tokens = await exchangeCode(baseUrl, (await authorize(baseUrl)).code);
		const { code: staleCode } = await authorize(baseUrl);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			authorizationRequests: Array<{ redirectUri: string }>;
			authorizationCodes: Array<{ redirectUri: string }>;
		};
		expect(store.authorizationRequests).toHaveLength(1);
		expect(store.authorizationCodes).toHaveLength(1);
		store.authorizationRequests[0]!.redirectUri = 'https://evil.example/callback';
		store.authorizationCodes[0]!.redirectUri = 'https://evil.example/callback';
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });

		const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const backchannelPaths: string[] = [];
		const reloaded = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ onBackchannel: (path) => { backchannelPaths.push(path); } })
		});
		try {
			await expect(reloaded.ensureReady()).resolves.toBeUndefined();
			const logged = errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('dado por caducado'));
			expect(logged).toHaveLength(2);
			expect(logged[0]).toContain('(solicitud)');
			expect(logged[1]).toContain('(código)');
			for (const line of logged) {
				expect(line).toContain(`client_id ${CLIENT_ID}`);
				expect(line).not.toContain('evil.example');
			}
		} finally {
			errors.mockRestore();
		}
		// El arranque (`ensureReady`) pasa el housekeeping: el código, ya
		// caducado, sale como cualquier otro y su credencial upstream se revoca.
		// El grant no se toca y su token sigue valiendo.
		expect(backchannelPaths).toEqual(['revoke']);
		expect(await reloaded.resolveAccessToken(String(tokens.access_token))).toBe(UPSTREAM_TOKEN);
		// Ni con el redirect alterado ni con el bueno sale un token.
		const reloadedBase = await listen(reloaded);
		for (const redirectUri of ['https://evil.example/callback', OAUTH_CALLBACK]) {
			const exchange = await fetch(`${reloadedBase}/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code: staleCode,
					client_id: CLIENT_ID,
					redirect_uri: redirectUri,
					resource: OAUTH_RESOURCE,
					code_verifier: VERIFIER
				})
			});
			expect(exchange.status, redirectUri).toBe(400);
		}
		const persisted = JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown[]>;
		expect(persisted.authorizationRequests).toEqual([]);
		expect(persisted.authorizationCodes).toEqual([]);
		expect(persisted.revocationOutbox).toEqual([]);
		expect(persisted.grants).toHaveLength(1);
	});

	it('readyz valida Host y deduplica/cachea comprobaciones concurrentes', async () => {
		let currentTime = 10_000;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch(), now: () => currentTime });
		const readySpy = vi.spyOn(oauth, 'ensureReady');
		const baseUrl = await listen(oauth);
		expect(await getStatusWithHost(`${baseUrl}/readyz`, 'evil.example')).toBe(403);
		expect(readySpy).not.toHaveBeenCalled();

		const concurrent = await Promise.all(Array.from({ length: 20 }, () => fetch(`${baseUrl}/readyz`)));
		expect(concurrent.every((response) => response.status === 200)).toBe(true);
		expect(readySpy).toHaveBeenCalledTimes(1);
		expect((await fetch(`${baseUrl}/readyz`)).status).toBe(200);
		expect(readySpy).toHaveBeenCalledTimes(1);

		currentTime += 5_001;
		expect((await fetch(`${baseUrl}/readyz`)).status).toBe(200);
		expect(readySpy).toHaveBeenCalledTimes(2);
	});

	it('persiste en orden flush temporal, rename y flush del directorio; aborta antes de rename', async () => {
		const steps: string[] = [];
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch(),
			persistenceStep: (step) => {
				steps.push(step);
			}
		});
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		await exchangeCode(baseUrl, code);
		expect(steps.length).toBeGreaterThanOrEqual(3);
		expect(steps.length % 3).toBe(0);
		for (let index = 0; index < steps.length; index += 3) {
			expect(steps.slice(index, index + 3)).toEqual([
				'temporary-file-synced', 'store-renamed', 'state-directory-synced'
			]);
		}

		const sabotagedDir = await newStateDir();
		let temporarySyncs = 0;
		const sabotaged = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: sabotagedDir,
			fetch: oauthFetch(),
			persistenceStep: (step) => {
				if (step === 'temporary-file-synced' && ++temporarySyncs === 4) {
					throw new Error('sabotaje antes de rename');
				}
			}
		});
		const sabotagedBase = await listen(sabotaged);
		const pending = await authorize(sabotagedBase);
		const failed = await fetch(`${sabotagedBase}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code: pending.code, client_id: CLIENT_ID,
				redirect_uri: OAUTH_CALLBACK, resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		expect(failed.status).toBe(500);
		const survivingStore = await readFile(join(sabotagedDir, 'oauth-store.json'), 'utf8');
		expect(survivingStore).not.toContain(UPSTREAM_TOKEN);
		expect((await readdir(sabotagedDir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
	});

	it('PKCE incorrecto no consume ni revoca; el correcto canjea una sola vez', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }));
		const { code } = await authorize(baseUrl);
		const invalid = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: 'x'.repeat(43)
			})
		});
		expect(invalid.status).toBe(400);
		const correct = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		expect(correct.status).toBe(200);
		const replay = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		expect(replay.status).toBe(400);
	});

	it('reutilizar un código ya canjeado revoca la familia emitida con él, también tras reiniciar (B3)', async () => {
		const stateDir = await newStateDir();
		let revokeCalls = 0;
		const fetchFn = oauthFetch({ onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } });
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn }));
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		const storeText = await readFile(join(stateDir, 'oauth-store.json'), 'utf8');
		expect(storeText).not.toContain(code);

		// Un código cualquiera no toca nada.
		const restarted = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn });
		const restartedBase = await listen(restarted);
		const replay = (value: string) => fetch(`${restartedBase}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code: value, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		expect((await replay('lm_code_no-existe')).status).toBe(400);
		expect(await restarted.resolveAccessToken(String(issued.access_token))).toBe(UPSTREAM_TOKEN);
		expect(revokeCalls).toBe(0);

		// El código de verdad, otra vez: 400 y la familia entera fuera.
		const reused = await replay(code);
		expect(reused.status).toBe(400);
		expect(((await reused.json()) as { error: string }).error).toBe('invalid_grant');
		expect(await restarted.resolveAccessToken(String(issued.access_token))).toBeUndefined();
		expect((await refresh(restartedBase, String(issued.refresh_token))).status).toBe(400);
		expect(revokeCalls).toBe(1);
		const after = JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as {
			grants: unknown[]; redeemedCodes: unknown[]; revocationOutbox: unknown[];
		};
		expect(after.grants).toEqual([]);
		expect(after.redeemedCodes).toEqual([]);
		expect(after.revocationOutbox).toEqual([]);
	});

	it('dos canjes concurrentes del mismo código: uno recibe tokens, el otro 400, y la familia queda revocada (B3)', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const redeem = () => fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		const responses = await Promise.all([redeem(), redeem()]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
		const issued = (await responses.find((response) => response.status === 200)!.json()) as {
			access_token: string; refresh_token: string;
		};
		expect(await oauth.resolveAccessToken(issued.access_token)).toBeUndefined();
		expect((await refresh(baseUrl, issued.refresh_token)).status).toBe(400);
	});

	it('el registro de un código canjeado caduca con el código: pasado CODE_TTL ya no revoca nada', async () => {
		const stateDir = await newStateDir();
		let currentTime = 3_000_000;
		const fetchFn = oauthFetch({ requestBody: pendingRequestBody(currentTime) });
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn, now: () => currentTime });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		currentTime += 5 * 60_000 + 1;
		const late = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code', code, client_id: CLIENT_ID, redirect_uri: OAUTH_CALLBACK,
				resource: OAUTH_RESOURCE, code_verifier: VERIFIER
			})
		});
		expect(late.status).toBe(400);
		expect(await oauth.resolveAccessToken(String(issued.access_token))).toBe(UPSTREAM_TOKEN);
	});

	it('el access emitido en la última hora de la familia no la sobrevive (I1)', async () => {
		const stateDir = await newStateDir();
		let currentTime = 4_000_000;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ requestBody: pendingRequestBody(currentTime) }),
			now: () => currentTime
		});
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		expect(issued.expires_in).toBe(3600);
		// Diez minutos antes del fin de la familia (30 días desde el canje).
		currentTime += 30 * 24 * 60 * 60_000 - 10 * 60_000;
		const rotated = await refresh(baseUrl, String(issued.refresh_token));
		expect(rotated.status).toBe(200);
		const body = (await rotated.json()) as { access_token: string; expires_in: number };
		expect(body.expires_in).toBe(600);
		expect(await oauth.resolveAccessToken(body.access_token)).toBe(UPSTREAM_TOKEN);
		currentTime += 10 * 60_000;
		expect(await oauth.resolveAccessToken(body.access_token)).toBeUndefined();
	});

	it('rechaza resource distinto, client_id fuera de claude.ai y redirects de CIMD', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }));
		expect((await beginAuthorization(baseUrl, { resource: `${OAUTH_ISSUER}/otro` })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { scope: 'otro:scope' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { redirect_uri: 'https://claude.ai/otro-callback' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { client_id: 'https://evil.example/client.json' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { client_id: 'https://claude.ai/a/../client.json' })).status).toBe(400);

		const redirectedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ metadataStatus: 302, metadataLocation: 'https://claude.ai/otro' })
		}));
		expect((await beginAuthorization(redirectedBase)).status).toBe(400);

		const wrongContentBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ metadataContentType: 'text/application/json-evil' })
		}));
		expect((await beginAuthorization(wrongContentBase)).status).toBe(400);

		const oversizedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ metadataBody: 'x'.repeat(64 * 1024 + 1) })
		}));
		expect((await beginAuthorization(oversizedBase)).status).toBe(400);
	});

	it('acepta el CIMD de Codex con el puerto loopback efímero registrado por path', async () => {
		const fallback = oauthFetch();
		const codexFetch: typeof fetch = async (input, init) => {
			if (String(input) === CODEX_CLIENT_ID) {
				return new Response(JSON.stringify({
					client_id: CODEX_CLIENT_ID,
					client_name: 'Codex',
					redirect_uris: [CODEX_REGISTERED_REDIRECT],
					token_endpoint_auth_method: 'none',
					grant_types: ['authorization_code', 'refresh_token'],
					response_types: ['code']
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return await fallback(input, init);
		};
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: codexFetch }));
		const accepted = await beginAuthorization(baseUrl, { client_id: CODEX_CLIENT_ID, redirect_uri: CODEX_REDIRECT });
		expect(accepted.status).toBe(302);
		expect(accepted.headers.get('location')).toMatch(/^https:\/\/app\.lumbre\.pro\/integrations\/lumbre-mcp\?request=/);

		expect((await beginAuthorization(baseUrl, {
			client_id: CODEX_CLIENT_ID,
			redirect_uri: `http://localhost:49152/callback/${CODEX_CALLBACK_ID}`
		})).status).toBe(400);
		expect((await beginAuthorization(baseUrl, {
			client_id: CODEX_CLIENT_ID,
			redirect_uri: 'https://evil.example/callback'
		})).status).toBe(400);
	});

	it('acepta el CIMD estable issuer-bound que usa Codex 0.151', async () => {
		const fallback = oauthFetch({
			introspectBody: {
				active: true,
				credentialId: CREDENTIAL_ID,
				clientId: CODEX_STABLE_CLIENT_ID,
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			}
		});
		const codexFetch: typeof fetch = async (input, init) => {
			if (String(input) === CODEX_STABLE_CLIENT_ID) {
				return new Response(JSON.stringify({
					client_id: CODEX_STABLE_CLIENT_ID,
					client_name: 'Codex',
					redirect_uris: [CODEX_STABLE_REGISTERED_REDIRECT],
					token_endpoint_auth_method: 'none',
					grant_types: ['authorization_code', 'refresh_token'],
					response_types: ['code']
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return await fallback(input, init);
		};
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: codexFetch }));
		const accepted = await beginAuthorization(baseUrl, {
			client_id: CODEX_STABLE_CLIENT_ID,
			redirect_uri: CODEX_STABLE_REDIRECT
		});
		expect(accepted.status).toBe(302);
		expect(accepted.headers.get('location')).toMatch(/^https:\/\/app\.lumbre\.pro\/integrations\/lumbre-mcp\?request=/);
		const requestId = new URL(accepted.headers.get('location')!).searchParams.get('request');
		const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, {
			redirect: 'manual'
		});
		expect(approved.status).toBe(302);
		const callback = new URL(approved.headers.get('location')!);
		expect(`${callback.origin}${callback.pathname}`).toBe(CODEX_STABLE_REDIRECT);
		expect(callback.searchParams.get('iss')).toBe(OAUTH_ISSUER);
		const token = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code: callback.searchParams.get('code')!,
				client_id: CODEX_STABLE_CLIENT_ID,
				redirect_uri: CODEX_STABLE_REDIRECT,
				resource: OAUTH_RESOURCE,
				code_verifier: VERIFIER
			})
		});
		expect(token.status).toBe(200);
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: codexFetch }).ensureReady()).resolves.toBeUndefined();
	});

	/**
	 * `fetch` con el CIMD oficial de Claude Code (el CLI): solo callbacks
	 * loopback sin puerto, como el documento real. `redirectUris` deja probar
	 * un documento que declara uno solo de los dos hosts.
	 */
	function claudeCodeFetch(redirectUris: readonly string[] = ['http://localhost/callback', 'http://127.0.0.1/callback']): typeof fetch {
		const fallback = oauthFetch({
			introspectBody: {
				active: true,
				credentialId: CREDENTIAL_ID,
				clientId: CLAUDE_CODE_CLIENT_ID,
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			}
		});
		return async (input, init) => {
			if (String(input) === CLAUDE_CODE_CLIENT_ID) {
				return new Response(JSON.stringify({
					client_id: CLAUDE_CODE_CLIENT_ID,
					client_name: 'Claude Code',
					client_uri: 'https://claude.ai',
					redirect_uris: redirectUris,
					grant_types: ['authorization_code', 'refresh_token'],
					response_types: ['code'],
					token_endpoint_auth_method: 'none'
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return await fallback(input, init);
		};
	}

	it('Claude Code (CIMD oficial) completa authorize, token y refresh con un loopback de puerto libre', async () => {
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: claudeCodeFetch() }));
		const consent = await beginAuthorization(baseUrl, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: CLAUDE_CODE_REDIRECT });
		expect(consent.status).toBe(302);
		const lumbre = new URL(consent.headers.get('location')!);
		expect(lumbre.origin).toBe('https://app.lumbre.pro');
		const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${lumbre.searchParams.get('request')}&decision=approved`, {
			redirect: 'manual'
		});
		expect(approved.status).toBe(302);
		const callback = new URL(approved.headers.get('location')!);
		expect(`${callback.origin}${callback.pathname}`).toBe(CLAUDE_CODE_REDIRECT);
		expect(callback.searchParams.get('iss')).toBe(OAUTH_ISSUER);
		const exchange = (redirectUri: string): Promise<Response> => fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code: callback.searchParams.get('code')!,
				client_id: CLAUDE_CODE_CLIENT_ID,
				redirect_uri: redirectUri,
				resource: OAUTH_RESOURCE,
				code_verifier: VERIFIER
			})
		});
		// El canje exige el MISMO redirect del authorize: otro puerto no vale.
		expect((await exchange('http://localhost:54322/callback')).status).toBe(400);
		const token = await exchange(CLAUDE_CODE_REDIRECT);
		expect(token.status).toBe(200);
		const tokens = (await token.json()) as Record<string, unknown>;
		const refreshed = await refresh(baseUrl, String(tokens.refresh_token), { client_id: CLAUDE_CODE_CLIENT_ID });
		expect(refreshed.status).toBe(200);
		expect(((await refreshed.json()) as Record<string, unknown>).access_token).toEqual(expect.any(String));
		// Lo guardado (grant de Claude Code) vuelve a cargar desde disco.
		await expect(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: claudeCodeFetch() }).ensureReady()).resolves.toBeUndefined();
	});

	it('Claude Code: 127.0.0.1 con puerto libre también vale, y cada host solo casa consigo mismo', async () => {
		const both = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: claudeCodeFetch() }));
		expect((await beginAuthorization(both, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: 'http://127.0.0.1:61000/callback' })).status).toBe(302);
		expect((await beginAuthorization(both, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: 'http://localhost/callback' })).status).toBe(302);
		expect((await beginAuthorization(both, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: 'http://localhost:65535/callback' })).status).toBe(302);

		const onlyLocalhost = await listen(new OAuthService({
			backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: claudeCodeFetch(['http://localhost/callback'])
		}));
		expect((await beginAuthorization(onlyLocalhost, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: 'http://127.0.0.1:61000/callback' })).status).toBe(400);
		expect((await beginAuthorization(onlyLocalhost, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: 'http://localhost:61000/callback' })).status).toBe(302);
	});

	it('Claude Code: rechaza todo redirect que no sea su callback loopback', async () => {
		const backchannelCalls: string[] = [];
		const fallback = claudeCodeFetch();
		const tracking: typeof fetch = async (input, init) => {
			if (String(input).startsWith('https://app.lumbre.pro/')) backchannelCalls.push(String(input));
			return await fallback(input, init);
		};
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: tracking }));
		for (const redirectUri of [
			OAUTH_CALLBACK,
			'https://evil.example/callback',
			'https://localhost:54321/callback',
			'http://evil.example:54321/callback',
			'http://localhost.evil.com:54321/callback',
			'http://127.0.0.1.evil.com:54321/callback',
			'http://[::1]:54321/callback',
			'http://0.0.0.0:54321/callback',
			'http://user@localhost:54321/callback',
			'http://localhost:54321/callback#fragmento',
			'http://localhost:54321/callback?x=1',
			'http://localhost:54321/callback/',
			'http://localhost:54321/otro',
			'http://LOCALHOST:54321/callback',
			'http://localhost:54321/x/../callback',
			// `?` y `#` vacíos: `URL()` los deja en '' y parecían ausentes.
			'http://localhost:54321/callback?',
			'http://localhost:54321/callback#',
			'http://localhost:0/callback',
			'http://localhost:65536/callback',
			'http://localhost:054321/callback',
			'http://localhost:/callback'
		]) {
			const response = await beginAuthorization(baseUrl, { client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: redirectUri });
			expect(response.status, redirectUri).toBe(400);
			expect(response.headers.get('location'), redirectUri).toBeNull();
		}
		expect(backchannelCalls).toEqual([]);
	});

	it('el cliente web de claude.ai sigue exigiendo su callback https aunque su documento declare un loopback', async () => {
		const baseUrl = await listen(new OAuthService({
			backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({
				metadataBody: JSON.stringify({
					client_id: CLIENT_ID,
					client_name: 'Claude',
					redirect_uris: [OAUTH_CALLBACK, 'http://localhost/callback', 'http://127.0.0.1/callback'],
					token_endpoint_auth_method: 'none'
				})
			})
		}));
		expect((await beginAuthorization(baseUrl, { redirect_uri: 'http://localhost:54321/callback' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { redirect_uri: 'http://127.0.0.1:54321/callback' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl, { redirect_uri: 'http://localhost/callback' })).status).toBe(400);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
	});

	it('authorize no acepta formulario ni entrada de tokens en el navegador', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }));
		const response = await fetch(`${baseUrl}/authorize`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `token=${'a'.repeat(20_000)}`
		});
		expect(response.status).toBe(405);
		expect(await response.text()).not.toContain(UPSTREAM_TOKEN);
	});

	it('el store se sirve de memoria entre peticiones y la escritura lo invalida', async () => {
		// Sin caché, CADA `/mcp` con bearer `lm_at_…` releía, parseaba y
		// normalizaba el fichero entero. La prueba de que ahora no lo hace es
		// que el resolver SIGUE funcionando con el fichero borrado; la de que
		// la caché no se queda vieja es que un `revoke` —que sí escribe— se ve
		// en el acto en la MISMA instancia.
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const tokens = await exchangeCode(baseUrl, code);
		const access = String(tokens.access_token);
		expect(await oauth.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);

		await unlink(join(stateDir, 'oauth-store.json'));
		expect(await oauth.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);

		expect((await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		})).status).toBe(200);
		expect(await oauth.resolveAccessToken(access)).toBeUndefined();
	});

	it('resolveAccessToken no clona el store en cada petición (R10) y no contamina la caché', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const tokens = await exchangeCode(baseUrl, code);
		const access = String(tokens.access_token);
		expect(await oauth.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);

		const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
		try {
			for (let i = 0; i < 5; i++) expect(await oauth.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);
			expect(cloneSpy).not.toHaveBeenCalled();
		} finally {
			cloneSpy.mockRestore();
		}

		// Un escritor sigue trabajando sobre su copia: revocar se ve en el acto.
		expect((await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		})).status).toBe(200);
		expect(await oauth.resolveAccessToken(access)).toBeUndefined();
	});

	it('el índice por accessHash sigue a altas, rotaciones, revocaciones y relecturas del disco (abuso #9)', async () => {
		const stateDir = await newStateDir();
		const farm = credentialFarm();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() });
		const baseUrl = await listen(oauth);
		const first = await issueTokens(baseUrl);
		const [firstUpstream] = [...farm.credentials.keys()];
		expect(await oauth.resolveAccessToken(first.access)).toBe(firstUpstream);
		// Alta: un grant nuevo resuelve sin tocar nada más.
		const second = await issueTokens(baseUrl);
		const secondUpstream = [...farm.credentials.keys()][1];
		expect(await oauth.resolveAccessToken(second.access)).toBe(secondUpstream);
		// Rotación: el access viejo deja de resolver y el nuevo resuelve.
		const rotated = await rotate(baseUrl, first.refresh);
		expect(await oauth.resolveAccessToken(first.access)).toBeUndefined();
		expect(await oauth.resolveAccessToken(rotated.access)).toBe(firstUpstream);
		// Revocación.
		expect((await revokeFromClient(baseUrl, second.access)).status).toBe(200);
		expect(await oauth.resolveAccessToken(second.access)).toBeUndefined();
		expect(await oauth.resolveAccessToken(rotated.access)).toBe(firstUpstream);
		// Cambio externo del fichero (otro proceso revoca): la relectura de
		// `ensureReady` lo adopta y el índice lo sigue.
		const other = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() });
		expect((await revokeFromClient(await listen(other), rotated.access)).status).toBe(200);
		expect(await oauth.resolveAccessToken(rotated.access)).toBe(firstUpstream);
		await oauth.ensureReady();
		expect(await oauth.resolveAccessToken(rotated.access)).toBeUndefined();
		// Y un proceso nuevo carga del disco con el índice vacío.
		expect(await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() }).resolveAccessToken(rotated.access)).toBeUndefined();
	});

	it('una lectura en vuelo NO pisa una escritura que termina antes (caché por generación)', async () => {
		/**
		 * La carrera: `ensureReady` lanza su lectura del disco, y mientras esa
		 * lectura está en vuelo un `mutateStore` completa su `rename` y adopta
		 * el estado nuevo. Si al resolver se adoptara la lectura vieja, la
		 * caché quedaría un paso por detrás del disco: el token recién emitido
		 * deja de resolver, y la siguiente escritura parte de ese estado viejo
		 * y lo serializa, perdiendo la anterior EN DISCO y sin error ninguno.
		 *
		 * Se intercala a mano, sin depender de tiempos: la costura `storeRead`
		 * deja la lectura ya hecha colgada de una promesa que suelta este test
		 * cuando le conviene. El contenido leído es el de ANTES de la
		 * escritura; lo que se retrasa es su entrega.
		 */
		const stateDir = await newStateDir();
		let releaseRead: (() => void) | undefined;
		let onRead: (() => void) | undefined;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch(),
			storeRead: async () => {
				if (!onRead) return;
				const announce = onRead;
				onRead = undefined; // solo se cuelga la PRIMERA lectura
				announce();
				await new Promise<void>((resolveRead) => (releaseRead = resolveRead));
			}
		});
		const baseUrl = await listen(oauth);
		// Flujo completo: deja store y clave en disco, y la caché caliente.
		const { code } = await authorize(baseUrl);
		const issued = await exchangeCode(baseUrl, code);
		const oldAccess = String(issued.access_token);
		await oauth.ensureReady();

		const storePath = join(stateDir, 'oauth-store.json');
		const readStarted = new Promise<void>((resolveStarted) => (onRead = resolveStarted));
		const readiness = oauth.ensureReady();
		await readStarted;

		// Con la lectura de readiness colgada, una rotación de refresh completa
		// su escritura: emite un access token nuevo y retira el viejo.
		const rotated = await refresh(baseUrl, String(issued.refresh_token));
		expect(rotated.status).toBe(200);
		const newAccess = String(((await rotated.json()) as { access_token: string }).access_token);
		expect(await oauth.resolveAccessToken(newAccess)).toBe(UPSTREAM_TOKEN);

		releaseRead!();
		await readiness;

		// Aquí estaba el fallo: al resolver, la lectura vieja se adoptaba y la
		// caché volvía al estado ANTERIOR a la rotación — el token nuevo dejaba
		// de resolver y el retirado volvía a valer.
		expect(await oauth.resolveAccessToken(newAccess)).toBe(UPSTREAM_TOKEN);
		expect(await oauth.resolveAccessToken(oldAccess)).toBeUndefined();

		// Y la escritura SIGUIENTE no parte de ese estado viejo: al revocar, lo
		// que queda en DISCO es coherente con lo que se acababa de emitir.
		expect((await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: newAccess, client_id: CLIENT_ID })
		})).status).toBe(200);
		const persisted = JSON.parse(await readFile(storePath, 'utf8')) as { grants: unknown[] };
		expect(persisted.grants).toHaveLength(0);
		// Una instancia nueva, que solo ve el disco, coincide: la revocación no
		// se perdió al serializar desde la caché.
		expect(await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() }).resolveAccessToken(newAccess)).toBeUndefined();
	});

	it('/mcp limita los intentos FALLIDOS por IP y no gasta presupuesto con los que autentican', async () => {
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch(),
			failedMcpAttemptsPerMinute: 2
		});
		const baseUrl = await listen(oauth);
		const { code } = await authorize(baseUrl);
		const access = String((await exchangeCode(baseUrl, code)).access_token);
		const call = async (authorization?: string): Promise<number> =>
			(await fetch(`${baseUrl}/mcp`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
					...(authorization ? { authorization } : {})
				},
				body: JSON.stringify({
					jsonrpc: '2.0', id: 1, method: 'initialize',
					params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rate', version: '1' } }
				})
			})).status;

		// Un cliente MCP real hace ráfagas: cinco llamadas buenas seguidas, muy
		// por encima del presupuesto, y ninguna lo toca.
		for (let index = 0; index < 5; index += 1) expect(await call(`Bearer ${access}`)).toBe(200);

		expect(await call()).toBe(401);
		expect(await call('Bearer lm_at_no-existe')).toBe(401);
		// Agotado: otro intento SIN credencial utilizable ya no recibe 401.
		expect(await call()).toBe(429);

		// Y esto es lo que el limitador NO puede hacer: con el cupo agotado
		// desde esta misma IP, una petición con credencial válida sigue
		// pasando. Es el caso real —claude.ai reintentando con un access token
		// caducado desde una salida compartida y refrescándolo después—, y con
		// el presupuesto mirado antes de resolver se comía un 429.
		expect(await call(`Bearer ${access}`)).toBe(200);
		// Una credencial que el relé NO puede comprobar (token en el path o
		// Bearer directo) sí se corta con el cupo agotado: si no, cualquier
		// `Bearer x` llegaba a Lumbre sin límite (hallazgo 2 del audit de abuso).
		expect((await fetch(`${baseUrl}/mcp/a1b2c3d4e5f60718293a4b5c6d7e8f90`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
			body: JSON.stringify({
				jsonrpc: '2.0', id: 2, method: 'initialize',
				params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rate', version: '1' } }
			})
		})).status).toBe(429);
		expect(await call('Bearer token-directo-cualquiera')).toBe(429);
	});

	it('una credencial que Lumbre rechazó se recuerda por su hash unos segundos, no en claro', () => {
		let currentTime = 5_000_000;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: '/nunca-se-usa', fetch: oauthFetch(), now: () => currentTime });
		const req = { headers: {}, socket: { remoteAddress: '192.0.2.9' } } as unknown as IncomingMessage;
		expect(oauth.isRejectedCredential('token-rechazado')).toBe(false);
		oauth.recordUpstreamRejection(req, 'token-rechazado');
		expect(oauth.isRejectedCredential('token-rechazado')).toBe(true);
		expect(oauth.isRejectedCredential('otro-token')).toBe(false);
		const remembered = (oauth as unknown as { rejectedCredentials: Map<string, number> }).rejectedCredentials;
		expect([...remembered.keys()]).toEqual([createHash('sha256').update('token-rechazado', 'utf8').digest('base64url')]);
		currentTime += 15_000;
		expect(oauth.isRejectedCredential('token-rechazado')).toBe(false);
	});

	it('el presupuesto global de authorize sobrevive a la expulsión por tamaño de las ventanas por IP', async () => {
		/**
		 * `rateWindows` expulsa por orden de inserción al llegar a 2.048
		 * claves, y la ventana global era de las más viejas de cada minuto:
		 * bastaba generar claves nuevas —rotando IPs, y el espacio
		 * `mcp-failed:<ip>` es gratis de llenar— para reiniciar justo el
		 * presupuesto que tiene que resistir eso.
		 */
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch(),
			publicLimits: { authorize: { requestsPerMinute: 300, concurrent: 8 } },
			authorizeBudget: { perClientPerMinute: 300, globalPerMinute: 2 }
		});
		const baseUrl = await listen(oauth);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect((await beginAuthorization(baseUrl)).status).toBe(429);

		// Se inundan las ventanas por IP con 2.100 claves distintas del mismo
		// minuto, directamente por la API pública del limitador (2.100
		// peticiones HTTP solo harían el test lento, no más veraz).
		for (let index = 0; index < 2_100; index += 1) {
			const ip = `203.0.113.${index % 256}.${index}`;
			oauth.recordFailedMcpAttempt({
				headers: { 'x-forwarded-for': ip },
				socket: { remoteAddress: ip }
			} as unknown as IncomingMessage);
		}

		// El global sigue agotado: no se reinició con la expulsión.
		expect((await beginAuthorization(baseUrl)).status).toBe(429);
	});

	it('un formulario descomunal se corta con 413 y el servidor deja de recibirlo', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: oauthFetch() }));
		const url = new URL(`${baseUrl}/token`);

		// (1) `content-length` declarado por encima del tope: se rechaza ANTES
		// de leer un byte. Sin esa comprobación el servidor se quedaba
		// esperando un cuerpo que no llega nunca y este test caducaba.
		const declared = await new Promise<number>((resolve, reject) => {
			const request = httpRequest(
				{
					hostname: url.hostname, port: url.port, path: '/token', method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '999999999' }
				},
				(response) => {
					response.resume();
					resolve(response.statusCode ?? 0);
				}
			);
			request.once('error', reject);
			request.write('token=a');
		});
		expect(declared).toBe(413);

		// (2) Sin `content-length` (chunked) y escribiendo sin parar: se
		// responde 413 y la conexión se cierra sola. Sin el arreglo el 413
		// también salía, pero el proceso seguía tragando el cuerpo para
		// siempre y este `write` nunca fallaba.
		const chunked = await new Promise<{ status: number; cut: boolean }>((resolve, reject) => {
			let status = 0;
			const request = httpRequest(
				{
					hostname: url.hostname, port: url.port, path: '/token', method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'chunked' }
				},
				(response) => {
					status = response.statusCode ?? 0;
					response.resume();
				}
			);
			const timer = setInterval(() => request.write(`relleno=${'a'.repeat(8 * 1024)}&`), 5);
			const finish = (cut: boolean): void => {
				clearInterval(timer);
				request.destroy();
				resolve({ status, cut });
			};
			request.once('error', () => finish(true));
			request.once('close', () => finish(true));
			setTimeout(() => finish(false), 10_000).unref();
			request.once('response', () => undefined);
			request.on('error', reject);
		});
		expect(chunked.status).toBe(413);
		expect(chunked.cut).toBe(true);
	}, 20_000);

	it('un formulario lento no ocupa la ranura de /token y se corta con 408 al vencer el plazo (M3)', async () => {
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch(),
			publicLimits: { token: { concurrent: 1, requestsPerMinute: 60 } },
			formReadTimeoutMs: 300
		}));
		const url = new URL(`${baseUrl}/token`);
		// Declara 100 bytes y manda 10: el servidor se queda esperando el resto.
		const slow = new Promise<{ status: number; elapsed: number }>((resolve, reject) => {
			const started = Date.now();
			const request = httpRequest(
				{
					hostname: url.hostname, port: url.port, path: '/token', method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '100' }
				},
				(response) => {
					response.resume();
					resolve({ status: response.statusCode ?? 0, elapsed: Date.now() - started });
				}
			);
			request.once('error', reject);
			request.write('grant_type');
		});
		// Con la única ranura de concurrencia, un refresh normal NO recibe 429
		// mientras el lento sigue mandando: la ranura se toma tras leer.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await refresh(baseUrl, 'lm_rt_no-existe')).status).toBe(400);
		const { status, elapsed } = await slow;
		expect(status).toBe(408);
		expect(elapsed).toBeLessThan(5_000);
	});

	it('la outbox de revocación caduca sus pendientes y no crece sin límite', async () => {
		const stateDir = await newStateDir();
		let currentTime = 1_000_000;
		const storePath = join(stateDir, 'oauth-store.json');
		// Un revoke con Lumbre caída deja la credencial en la outbox.
		const failing = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ revokeStatus: 503, requestBody: pendingRequestBody(currentTime) }),
			now: () => currentTime
		});
		const baseUrl = await listen(failing);
		const { code } = await authorize(baseUrl);
		const access = String((await exchangeCode(baseUrl, code)).access_token);
		expect((await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		})).status).toBe(200);
		const queued = JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: Array<Record<string, unknown>>;
		};
		expect(queued.revocationOutbox).toHaveLength(1);
		expect(queued.revocationOutbox[0]!.queuedAt).toBe(currentTime);

		// Pasados 30 días + 1 ms ya no queda ningún grant local que pueda usar
		// esa credencial: la pendiente se descarta en la siguiente poda.
		currentTime += 30 * 24 * 60 * 60_000 + 1;
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now: () => currentTime }).ensureReady();
			expect(errors.mock.calls.map((call) => call.join(' ')).join('\n')).toMatch(/outbox de revocación: 1/);
		} finally {
			errors.mockRestore();
		}
		expect((JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: unknown[];
		}).revocationOutbox).toHaveLength(0);
	});

	it('una outbox heredada sin queuedAt sigue cargando, se sella y se recorta al tope', async () => {
		const stateDir = await newStateDir();
		let currentTime = 2_000_000;
		const storePath = join(stateDir, 'oauth-store.json');
		const first = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ revokeStatus: 503, requestBody: pendingRequestBody(currentTime) }),
			now: () => currentTime
		});
		const baseUrl = await listen(first);
		const { code } = await authorize(baseUrl);
		const access = String((await exchangeCode(baseUrl, code)).access_token);
		await fetch(`${baseUrl}/revoke`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ token: access, client_id: CLIENT_ID })
		});
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: Array<Record<string, unknown>>;
		};
		// Store de la versión ANTERIOR a este campo: 300 pendientes, ninguna
		// con `queuedAt`. Debe cargar —no es corrupción, es una versión previa
		// del mismo `version: 3`— y quedarse en el tope de 256.
		const legacy = store.revocationOutbox[0]!;
		delete legacy.queuedAt;
		store.revocationOutbox = Array.from({ length: 300 }, (_, index) => ({
			...legacy,
			credentialId: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`
		}));
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });

		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await new OAuthService({ backchannelRetryDelaysMs: [],
				stateDir, fetch: oauthFetch({ revokeStatus: 503 }), now: () => currentTime
			}).ensureReady();
		} finally {
			errors.mockRestore();
		}
		const pruned = JSON.parse(await readFile(storePath, 'utf8')) as {
			revocationOutbox: Array<{ queuedAt?: number }>;
		};
		expect(pruned.revocationOutbox).toHaveLength(256);
		expect(pruned.revocationOutbox.every((item) => item.queuedAt === currentTime)).toBe(true);
	});

	it('authorize limita por client_id y no llama al backchannel de más', async () => {
		let requests = 0;
		const backchannelFetch = oauthFetch({
			onBackchannel: (path) => { if (path === 'requests') requests += 1; }
		});
		// Hace falta un SEGUNDO cliente con CIMD propio para distinguir "por
		// client_id" de "global": `oauthFetch` solo sirve el documento de
		// `CLIENT_ID`.
		const twoClientsFetch: typeof fetch = async (input, init) => {
			const clientId = String(input);
			if (!clientId.startsWith('https://claude.ai/') || clientId === CLIENT_ID) {
				return await backchannelFetch(input, init);
			}
			return new Response(
				JSON.stringify({
					client_id: clientId,
					client_name: 'Otro cliente',
					redirect_uris: [OAUTH_CALLBACK],
					token_endpoint_auth_method: 'none'
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: twoClientsFetch,
			publicLimits: { authorize: { requestsPerMinute: 300, concurrent: 8 } },
			authorizeBudget: { perIpPerMinute: 300, perClientPerMinute: 2, globalPerMinute: 300 }
		});
		const baseUrl = await listen(oauth);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		// El tercero con el MISMO client_id se queda fuera, y —esto es el
		// punto— sin haber creado un registro más en app.lumbre.pro.
		expect((await beginAuthorization(baseUrl)).status).toBe(429);
		expect(requests).toBe(2);
		// Otro cliente conserva su propio cupo: el límite es por client_id.
		expect((await beginAuthorization(baseUrl, { client_id: 'https://claude.ai/oauth/otro.json' })).status).toBe(302);
		expect(requests).toBe(3);
	});

	it('con la cola de pendientes llena se rechaza ANTES de crear el registro en Lumbre', async () => {
		const stateDir = await newStateDir();
		let requests = 0;
		const fetchFn = oauthFetch({ onBackchannel: (path) => { if (path === 'requests') requests += 1; } });
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn }));
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect(requests).toBe(1);

		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			authorizationRequests: Array<Record<string, unknown>>;
		};
		const pending = store.authorizationRequests[0]!;
		store.authorizationRequests = Array.from({ length: 1_000 }, (_, index) => ({
			...pending,
			requestId: `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`
		}));
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });

		// Instancia nueva para que lea del disco esa cola llena.
		const full = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn }));
		expect((await beginAuthorization(full)).status).toBe(503);
		// Antes el 503 llegaba DESPUÉS del backchannel: llenar la cola dejaba
		// mil registros creados en Lumbre que aquí ni se guardaban.
		expect(requests).toBe(1);
	});

	it('ocho authorize concurrentes con un hueco libre crean UN registro en Lumbre, no ocho (abuso #7)', async () => {
		const stateDir = await newStateDir();
		let requests = 0;
		const fetchFn = oauthFetch({ onBackchannel: (path) => { if (path === 'requests') requests += 1; } });
		const limits = {
			publicLimits: { authorize: { requestsPerMinute: 300, concurrent: 16 } },
			authorizeBudget: { perIpPerMinute: 300, perClientPerMinute: 300, globalPerMinute: 300 }
		};
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn, ...limits }));
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		const storePath = join(stateDir, 'oauth-store.json');
		const store = JSON.parse(await readFile(storePath, 'utf8')) as {
			authorizationRequests: Array<Record<string, unknown>>;
		};
		const pending = store.authorizationRequests[0]!;
		store.authorizationRequests = Array.from({ length: 999 }, (_, index) => ({
			...pending,
			requestId: `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`
		}));
		await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });
		requests = 0;

		const nearlyFull = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: fetchFn, ...limits }));
		const statuses = (await Promise.all(Array.from({ length: 8 }, () => beginAuthorization(nearlyFull))))
			.map((response) => response.status)
			.sort();
		expect(statuses).toEqual([302, 503, 503, 503, 503, 503, 503, 503]);
		expect(requests).toBe(1);
		expect((JSON.parse(await readFile(storePath, 'utf8')) as {
			authorizationRequests: unknown[];
		}).authorizationRequests).toHaveLength(1_000);
	});

	it('el presupuesto de authorize es por IP primero: el client_id público no se agota desde 12 IPs (abuso #4)', async () => {
		let requests = 0;
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ onBackchannel: (path) => { if (path === 'requests') requests += 1; } }),
			publicLimits: { authorize: { requestsPerMinute: 300, concurrent: 8 } }
		}));
		const from = async (ip: string): Promise<number> =>
			(await fetch(authorizeUrl(baseUrl), { redirect: 'manual', headers: { 'x-forwarded-for': ip } })).status;
		for (let index = 0; index < 12; index += 1) expect(await from(`203.0.113.${index}`)).toBe(302);
		// Una IP legítima que llega después conecta: antes recibía 429.
		expect(await from('198.51.100.7')).toBe(302);
		expect(requests).toBe(13);

		// Una sola IP que insiste se queda en SU cupo (3/min) y no gasta el del
		// client_id: el 429 llega sin crear registro en Lumbre.
		for (let index = 0; index < 3; index += 1) expect(await from('192.0.2.50')).toBe(302);
		expect(await from('192.0.2.50')).toBe(429);
		expect(requests).toBe(16);
		expect(await from('198.51.100.8')).toBe(302);
	});

	it('PKCE: rechaza code_challenge_method=plain y su ausencia antes de leer el CIMD', async () => {
		let metadataCalls = 0;
		let backchannelCalls = 0;
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ onMetadata: () => (metadataCalls += 1), onBackchannel: () => (backchannelCalls += 1) })
		}));
		const plain = await beginAuthorization(baseUrl, { code_challenge_method: 'plain', code_challenge: VERIFIER.slice(0, 43) });
		expect(plain.status).toBe(400);
		expect(((await plain.json()) as { error: string }).error).toBe('invalid_request');
		const params = new URL(authorizeUrl(baseUrl)).searchParams;
		params.delete('code_challenge_method');
		const missing = await fetch(`${baseUrl}/authorize?${params}`, { redirect: 'manual' });
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { error: string }).error).toBe('invalid_request');
		expect(missing.headers.get('location')).toBeNull();
		expect(metadataCalls).toBe(0);
		expect(backchannelCalls).toBe(0);
	});

	it('un CIMD de claude.ai que registra otra redirect_uri da 400 sin tocar Lumbre (B2)', async () => {
		let backchannelCalls = 0;
		const otherRedirect = 'https://claude.ai/api/otro_callback';
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({
				metadataBody: JSON.stringify({
					client_id: CLIENT_ID,
					client_name: 'Claude',
					redirect_uris: [OAUTH_CALLBACK, otherRedirect],
					token_endpoint_auth_method: 'none'
				}),
				onBackchannel: () => (backchannelCalls += 1)
			})
		}));
		const rejected = await beginAuthorization(baseUrl, { redirect_uri: otherRedirect });
		expect(rejected.status).toBe(400);
		expect(((await rejected.json()) as { error: string }).error).toBe('invalid_request');
		expect(rejected.headers.get('location')).toBeNull();
		expect(backchannelCalls).toBe(0);
		// La URI fija de claude.ai, registrada en el mismo documento, sigue valiendo.
		expect((await beginAuthorization(baseUrl)).status).toBe(302);
		expect(backchannelCalls).toBe(1);
	});

	it('un decision=denied falsificado no aborta la autorización de otro', async () => {
		let exchangeCalls = 0;
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: oauthFetch({ onBackchannel: (path) => { if (path === 'exchange') exchangeCalls += 1; } })
		}));
		const started = await beginAuthorization(baseUrl);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request')!;

		// Alguien que conoce el UUID manda un `denied`: se le redirige a él y
		// ya está. La autorización pendiente NO se toca.
		const forged = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=denied`, {
			redirect: 'manual'
		});
		expect(forged.status).toBe(302);
		expect(new URL(forged.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
		expect(exchangeCalls).toBe(0);

		// El callback de verdad sigue funcionando: antes se encontraba la
		// pendiente ya consumida y devolvía 400.
		const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, {
			redirect: 'manual'
		});
		expect(approved.status).toBe(302);
		expect(new URL(approved.headers.get('location')!).searchParams.get('code')).toMatch(/^lm_code_/);
		expect(exchangeCalls).toBe(1);

		// Y sigue siendo de un solo uso: el consumo atómico antes de `exchange`
		// no se ha aflojado.
		expect((await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, {
			redirect: 'manual'
		})).status).toBe(400);
		expect(exchangeCalls).toBe(1);
	});

	it('los hashes de credencial se comparan en tiempo constante', async () => {
		// El canal temporal de un `===` no se observa desde un test (depende
		// del planificador, del GC y de la máquina): lo que se congela aquí es
		// la propiedad que sí se puede comprobar —que no queda ninguna
		// comparación directa de un hash de credencial— para que no vuelva a
		// entrar una por descuido. Ver `matchesHash` en `oauth.ts`.
		const source = await readFile('src/oauth.ts', 'utf8');
		// Una sola comprobación, y cubre los DOS órdenes (`a.codeHash === b` y
		// `b === a.codeHash`). Exige identificador a ambos lados justo para no
		// casar con los `typeof grant.accessHash !== 'string'` de
		// `normalizeStore`, que son chequeos de tipo, no de credencial.
		expect(source).not.toMatch(
			/\.(?:codeHash|accessHash|refreshHash|hash)\s*[!=]==\s*[A-Za-z_$]|[!=]==\s*\w+\.(?:codeHash|accessHash|refreshHash|hash)\b/
		);
	});
});

// ── Purga de autorizaciones: huella de notas y barrido de credenciales ──────

interface StoredState {
	grants: Array<{ credentialId: string; familyId: string }>;
	usedRefreshTokens: Array<{ familyId: string }>;
	authorizationCodes: unknown[];
	revocationOutbox: Array<{ credentialId: string }>;
}

async function readStoredState(stateDir: string): Promise<StoredState> {
	return JSON.parse(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')) as StoredState;
}

/** Directorio de la huella de notas: el `XDG_STATE_HOME` temporal del
 *  `beforeEach`, nunca el de la máquina. */
function notesDir(): string {
	return join(process.env.XDG_STATE_HOME!, 'lumbre-mcp');
}

/** Nombre en disco de la huella de una credencial, derivado AQUÍ por separado
 *  de `notes.ts`: así el test comprueba que se borra el fichero de ESA
 *  credencial y no "alguno". */
function notesFileOf(token: string): string {
	return `notes-seen-${createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16)}.json`;
}

/** Escribe la huella de `token` con el mismo store que usa `http.ts`. */
async function seedNotesFile(token: string): Promise<string> {
	await createAccountNotesSeenStore(token).save(touchNotesSeen({}, 'tarea-con-nota', 4, '2026-07-01T00:00:00.000Z'));
	const name = notesFileOf(token);
	expect(await readdir(notesDir())).toContain(name);
	return name;
}

async function notesFiles(): Promise<string[]> {
	return (await readdir(notesDir()).catch(() => [] as string[])).filter((name) => name.startsWith('notes-seen')).sort();
}

async function issueTokens(baseUrl: string): Promise<{ access: string; refresh: string }> {
	const { code } = await authorize(baseUrl);
	const issued = await exchangeCode(baseUrl, code);
	return { access: String(issued.access_token), refresh: String(issued.refresh_token) };
}

async function rotate(baseUrl: string, refreshToken: string): Promise<{ access: string; refresh: string }> {
	const response = await refresh(baseUrl, refreshToken);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { access_token: string; refresh_token: string };
	return { access: body.access_token, refresh: body.refresh_token };
}

async function revokeFromClient(baseUrl: string, token: string): Promise<Response> {
	return await fetch(`${baseUrl}/revoke`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ token, client_id: CLIENT_ID })
	});
}

type OAuthFetchOverrides = NonNullable<Parameters<typeof oauthFetch>[0]>;

/**
 * Lumbre simulada con VARIAS credenciales: cada canje devuelve una distinta y
 * la introspección responde por cada una (`inactive` marca las que la app
 * declara inactivas: revocadas allí, de una cuenta borrada o de un usuario
 * desactivado, que desde el relé son indistinguibles).
 */
function credentialFarm() {
	let counter = 0;
	/** token upstream → credentialId, en orden de emisión. */
	const credentials = new Map<string, string>();
	const inactive = new Set<string>();
	const base: OAuthFetchOverrides = {
		exchangeBody: () => {
			counter += 1;
			const credentialId = `22222222-2222-4222-8222-${String(counter).padStart(12, '0')}`;
			const accessToken = (counter + 10).toString(16).repeat(64);
			credentials.set(accessToken, credentialId);
			return { credentialId, accessToken, tokenType: 'Bearer', resource: OAUTH_RESOURCE, scope: OAUTH_SCOPE };
		},
		introspectBody: (body: Record<string, unknown>) => {
			const token = String(body.accessToken);
			if (inactive.has(token)) return { active: false };
			return {
				active: true,
				credentialId: credentials.get(token),
				clientId: CLIENT_ID,
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			};
		}
	};
	return {
		credentials,
		inactive,
		fetch: (overrides: OAuthFetchOverrides = {}) => oauthFetch({ ...base, ...overrides })
	};
}

/** Dos autorizaciones de dos credenciales distintas, cada una con su huella. */
async function seedTwoGrants() {
	const stateDir = await newStateDir();
	const farm = credentialFarm();
	const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() }));
	const grants = [await issueTokens(baseUrl), await issueTokens(baseUrl)];
	const tokens = [...farm.credentials.keys()];
	expect(tokens).toHaveLength(2);
	const files = [await seedNotesFile(tokens[0]!), await seedNotesFile(tokens[1]!)];
	return {
		stateDir,
		farm,
		baseUrl,
		grants,
		tokens,
		files,
		storeText: await readFile(join(stateDir, 'oauth-store.json'), 'utf8')
	};
}

describe('una autorización que sale del almacén se lleva su huella de notas', () => {
	it('`/revoke` del cliente borra la huella que escribió ESA credencial; la outbox se vacía con el ACK como antes', async () => {
		const stateDir = await newStateDir();
		let revokeCalls = 0;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } })
		});
		const baseUrl = await listen(oauth);
		const { access } = await issueTokens(baseUrl);

		// La huella la escribe el camino REAL: una tool por `/mcp` con el bearer
		// OAuth, que `http.ts` resuelve a la credencial upstream. Así el test
		// ata el nombre del fichero a esa credencial, y no a una suposición.
		const originalFetch = globalThis.fetch;
		vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
			const target = String(url);
			if (target.startsWith(baseUrl)) return await originalFetch(url, init);
			if (target.includes('/api/tasks')) {
				return new Response(JSON.stringify([{
					id: '55555555-5555-5555-5555-555555555555',
					content: 'tarea con nota',
					notes: 'una nota cualquiera para que se guarde huella',
					notesUpdatedAt: '2026-07-20T00:00:00.000Z',
					done: false, priority: null, date: null, deadline: null, list: null,
					createdAt: new Date().toISOString(), parentId: null
				}]), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			throw new Error(`fetch no mockeado en este test: ${target}`);
		}));
		try {
			const listed = await fetch(`${baseUrl}/mcp`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
					authorization: `Bearer ${access}`
				},
				body: JSON.stringify({
					jsonrpc: '2.0', id: 1, method: 'tools/call',
					params: { name: 'list_tasks', arguments: { scope: 'all' } }
				})
			});
			expect(listed.status).toBe(200);
		} finally {
			vi.unstubAllGlobals();
		}
		expect(await notesFiles()).toEqual([notesFileOf(UPSTREAM_TOKEN)]);

		expect((await revokeFromClient(baseUrl, access)).status).toBe(200);

		expect(await notesFiles()).toEqual([]);
		const stored = await readStoredState(stateDir);
		expect(stored.grants).toEqual([]);
		expect(stored.revocationOutbox).toEqual([]);
		expect(revokeCalls).toBe(1);
	});

	it('`/revoke` con Lumbre caída: la huella se borra igual y la revocación upstream queda en la outbox', async () => {
		const stateDir = await newStateDir();
		const { access } = await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() })));
		const file = await seedNotesFile(UPSTREAM_TOKEN);
		const downBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch({ revokeStatus: 503 }) }));

		expect((await revokeFromClient(downBase, access)).status).toBe(200);

		expect(await notesFiles()).not.toContain(file);
		const stored = await readStoredState(stateDir);
		expect(stored.grants).toEqual([]);
		expect(stored.revocationOutbox.map((item) => item.credentialId)).toEqual([CREDENTIAL_ID]);
	});

	it('refresh con la credencial inactiva en Lumbre: se va la familia y también su huella', async () => {
		const stateDir = await newStateDir();
		const issued = await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() })));
		const file = await seedNotesFile(UPSTREAM_TOKEN);
		const inactiveBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir, fetch: oauthFetch({ introspectBody: { active: false } })
		}));

		expect((await refresh(inactiveBase, issued.refresh)).status).toBe(400);

		expect(await notesFiles()).not.toContain(file);
		expect((await readStoredState(stateDir)).grants).toEqual([]);
	});

	it('reutilizar un refresh ya usado revoca la familia y borra su huella', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const issued = await issueTokens(baseUrl);
		const rotated = await rotate(baseUrl, issued.refresh);
		const file = await seedNotesFile(UPSTREAM_TOKEN);
		// Rotar NO es salir del almacén: la huella sigue tras la rotación.
		expect(await notesFiles()).toContain(file);

		expect((await refresh(baseUrl, issued.refresh)).status).toBe(400);

		expect(await notesFiles()).not.toContain(file);
		expect((await readStoredState(stateDir)).grants).toEqual([]);
		expect(await oauth.resolveAccessToken(rotated.access)).toBeUndefined();
	});

	it('la caducidad de la familia (30 días) retira el grant y borra su huella en la siguiente poda', async () => {
		const stateDir = await newStateDir();
		let currentTime = 3_000_000;
		const now = () => currentTime;
		await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir, fetch: oauthFetch({ requestBody: pendingRequestBody(currentTime) }), now
		})));
		const file = await seedNotesFile(UPSTREAM_TOKEN);

		// Un día antes de caducar, la poda no toca ni el grant ni la huella.
		currentTime += 29 * 24 * 60 * 60_000;
		await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now }).ensureReady();
		expect((await readStoredState(stateDir)).grants).toHaveLength(1);
		expect(await notesFiles()).toContain(file);

		currentTime += 24 * 60 * 60_000 + 1;
		await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch(), now }).ensureReady();
		expect((await readStoredState(stateDir)).grants).toEqual([]);
		expect(await notesFiles()).not.toContain(file);
	});

	it('la huella NO se borra mientras otra autorización conserve la misma credencial upstream', async () => {
		// No debería pasar (una credencial por autorización), pero el nombre del
		// fichero sale del TOKEN: si Lumbre repitiera uno, borrar la huella al
		// irse la primera autorización se la quitaría a la segunda, que sigue viva.
		const stateDir = await newStateDir();
		const sharedToken = 'c'.repeat(64);
		let counter = 0;
		let latestCredentialId = '';
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({
				exchangeBody: () => {
					counter += 1;
					latestCredentialId = `22222222-2222-4222-8222-${String(counter).padStart(12, '0')}`;
					return {
						credentialId: latestCredentialId, accessToken: sharedToken, tokenType: 'Bearer',
						resource: OAUTH_RESOURCE, scope: OAUTH_SCOPE
					};
				},
				introspectBody: () => ({
					active: true, credentialId: latestCredentialId, clientId: CLIENT_ID,
					resource: OAUTH_RESOURCE, scope: OAUTH_SCOPE
				})
			})
		});
		const baseUrl = await listen(oauth);
		const first = await issueTokens(baseUrl);
		const second = await issueTokens(baseUrl);
		const file = await seedNotesFile(sharedToken);

		expect((await revokeFromClient(baseUrl, first.access)).status).toBe(200);
		expect(await notesFiles()).toContain(file);
		expect(await oauth.resolveAccessToken(second.access)).toBe(sharedToken);

		expect((await revokeFromClient(baseUrl, second.access)).status).toBe(200);
		expect(await notesFiles()).not.toContain(file);
	});

	it('si la huella no se puede borrar, la revocación NO falla y queda dicho en el log con un recuento, sin nombres', async () => {
		const stateDir = await newStateDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		const baseUrl = await listen(oauth);
		const { access } = await issueTokens(baseUrl);
		// Un DIRECTORIO con el nombre de la huella: `unlink` falla con algo que
		// no es "no existe", que es el caso que hay que no tragarse en silencio.
		const file = notesFileOf(UPSTREAM_TOKEN);
		await mkdir(join(notesDir(), file), { recursive: true });
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect((await revokeFromClient(baseUrl, access)).status).toBe(200);
			const lines = errors.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes('huella de notas'));
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatch(/^\[lumbre-mcp-oauth\] huella de notas: 1 fichero/);
			for (const secret of [UPSTREAM_TOKEN, CREDENTIAL_ID, file, 'notes-seen-']) expect(lines[0]).not.toContain(secret);
		} finally {
			errors.mockRestore();
		}
		// La autorización sí salió: lo que no se pudo borrar no la retiene.
		expect((await readStoredState(stateDir)).grants).toEqual([]);
		expect(await oauth.resolveAccessToken(access)).toBeUndefined();
	});

	it('si la escritura del almacén falla ANTES del rename, el grant sigue y su huella también', async () => {
		const stateDir = await newStateDir();
		let sabotage = false;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch(),
			persistenceStep: (step) => {
				if (sabotage && step === 'temporary-file-synced') throw new Error('sabotaje antes de rename');
			}
		});
		const baseUrl = await listen(oauth);
		const { access } = await issueTokens(baseUrl);
		const file = await seedNotesFile(UPSTREAM_TOKEN);

		sabotage = true;
		expect((await revokeFromClient(baseUrl, access)).status).toBe(500);
		expect(await notesFiles()).toContain(file);
		expect(await oauth.resolveAccessToken(access)).toBe(UPSTREAM_TOKEN);

		sabotage = false;
		expect((await revokeFromClient(baseUrl, access)).status).toBe(200);
		expect(await notesFiles()).not.toContain(file);
	});

	it('si falla un paso POSTERIOR al rename, el grant ya salió del disco y su huella se borra igual', async () => {
		const stateDir = await newStateDir();
		let sabotage = false;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch(),
			persistenceStep: (step) => {
				if (sabotage && step === 'store-renamed') throw new Error('sabotaje tras el rename');
			}
		});
		const baseUrl = await listen(oauth);
		const { access } = await issueTokens(baseUrl);
		const file = await seedNotesFile(UPSTREAM_TOKEN);

		sabotage = true;
		expect((await revokeFromClient(baseUrl, access)).status).toBe(500);
		sabotage = false;

		expect((await readStoredState(stateDir)).grants).toEqual([]);
		expect(await notesFiles()).not.toContain(file);
	});
});

describe('barrido periódico de credenciales (sweepInactiveCredentials)', () => {
	it('una credencial que Lumbre declara inactiva pierde grant, tombstones y huella; la de OTRA credencial activa queda intacta', async () => {
		const seeded = await seedTwoGrants();
		let revokeCalls = 0;
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: seeded.stateDir,
			fetch: seeded.farm.fetch({ onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } })
		});
		const baseUrl = await listen(oauth);
		// Una rotación por familia: así las dos tienen una tombstone que mirar.
		const goneRotated = await rotate(baseUrl, seeded.grants[0]!.refresh);
		const keptRotated = await rotate(baseUrl, seeded.grants[1]!.refresh);
		const [goneToken, keptToken] = seeded.tokens as [string, string];
		const goneCredentialId = seeded.farm.credentials.get(goneToken)!;
		const keptCredentialId = seeded.farm.credentials.get(keptToken)!;
		const before = await readStoredState(seeded.stateDir);
		expect(before.grants).toHaveLength(2);
		expect(before.usedRefreshTokens).toHaveLength(2);
		const goneFamily = before.grants.find((grant) => grant.credentialId === goneCredentialId)!.familyId;
		const keptFamily = before.grants.find((grant) => grant.credentialId === keptCredentialId)!.familyId;

		seeded.farm.inactive.add(goneToken);
		const result = await oauth.sweepInactiveCredentials();

		expect(result).toMatchObject({
			skipped: false, aborted: false, purgedGrants: 1, retiredOutboxItems: 0, undetermined: 0
		});
		const after = await readStoredState(seeded.stateDir);
		expect(after.grants.map((grant) => grant.credentialId)).toEqual([keptCredentialId]);
		expect(after.usedRefreshTokens.map((item) => item.familyId)).toEqual([keptFamily]);
		expect(JSON.stringify(after)).not.toContain(goneFamily);
		expect(JSON.stringify(after)).not.toContain(goneCredentialId);
		// La app ya la declara inactiva: no hay nada que revocar allí, así que
		// ni se encola en la outbox ni se llama a `/revoke`.
		expect(after.revocationOutbox).toEqual([]);
		expect(revokeCalls).toBe(0);
		const files = await notesFiles();
		expect(files).not.toContain(seeded.files[0]);
		expect(files).toContain(seeded.files[1]);
		expect(await oauth.resolveAccessToken(goneRotated.access)).toBeUndefined();
		expect((await refresh(baseUrl, goneRotated.refresh)).status).toBe(400);
		expect(await oauth.resolveAccessToken(keptRotated.access)).toBe(keptToken);
	});

	it('control negativo: SIN barrido, el grant y la huella de una credencial inactiva siguen ahí', async () => {
		// Mismo escenario que el test anterior hasta el barrido, que aquí no se
		// llama: lo que borra es el barrido, no el arranque ni la readiness.
		const seeded = await seedTwoGrants();
		seeded.farm.inactive.add(seeded.tokens[0]!);
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: seeded.stateDir, fetch: seeded.farm.fetch() });
		await listen(oauth);

		await oauth.ensureReady();
		await oauth.checkReady();

		expect(await readFile(join(seeded.stateDir, 'oauth-store.json'), 'utf8')).toBe(seeded.storeText);
		expect(await notesFiles()).toEqual([...seeded.files].sort());
		expect(await oauth.resolveAccessToken(seeded.grants[0]!.access)).toBe(seeded.tokens[0]);
	});

	it.each([
		['un 503', { introspectStatus: 503 }],
		['un 429 (el límite de la ruta en Lumbre)', { introspectStatus: 429 }],
		['un 401 del canal (secreto mal configurado)', { introspectStatus: 401 }],
		['un 404 del canal (ruta de introspección ausente en Lumbre)', { introspectStatus: 404 }],
		['una respuesta fuera de contrato (`active:true` sin el resto)', { introspectBody: { active: true } }],
		['un `active:false` con campos de más', { introspectBody: { active: false, motivo: 'revocada' } }],
		['un `active` que no es booleano', { introspectBody: { active: 'false' } }]
	] as Array<[string, OAuthFetchOverrides]>)('con %s no purga NADA y se corta en la primera credencial', async (_label, overrides) => {
		const seeded = await seedTwoGrants();
		// Aunque la app las tuviera por inactivas, lo que llega no es un
		// `{active:false}` limpio con 2xx: no se puede saber, no se purga.
		for (const token of seeded.tokens) seeded.farm.inactive.add(token);
		let introspections = 0;
		const sweeper = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: seeded.stateDir,
			fetch: seeded.farm.fetch({ ...overrides, onBackchannel: (path) => { if (path === 'introspect') introspections += 1; } })
		});

		const result = await sweeper.sweepInactiveCredentials();

		expect(result).toMatchObject({ skipped: false, aborted: true, purgedGrants: 0, retiredOutboxItems: 0 });
		expect(introspections).toBe(1);
		expect(await readFile(join(seeded.stateDir, 'oauth-store.json'), 'utf8')).toBe(seeded.storeText);
		expect(await notesFiles()).toEqual([...seeded.files].sort());
	});

	it('freno de purga masiva: más de la mitad inactivas en una pasada (con 5 o más) no purga ninguna (I4)', async () => {
		const stateDir = await newStateDir();
		const farm = credentialFarm();
		const issuing = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: farm.fetch(),
			authorizeBudget: { perIpPerMinute: 300, perClientPerMinute: 300, globalPerMinute: 300 }
		});
		const baseUrl = await listen(issuing);
		// `credentialFarm` fabrica tokens de 64 caracteres hasta la 5.ª
		// credencial, y 5 es justo el mínimo del freno.
		for (let index = 0; index < 5; index += 1) await issueTokens(baseUrl);
		const tokens = [...farm.credentials.keys()];
		expect(tokens).toHaveLength(5);
		// Una revocación pendiente en la outbox, con la credencial de tokens[0]
		// (mismo sobre cifrado, otro credentialId): el freno no debe parar su
		// `flush`, solo su retirada por `inactive`.
		const storePath = join(stateDir, 'oauth-store.json');
		const seeded = JSON.parse(await readFile(storePath, 'utf8')) as {
			grants: Array<{ credentialId: string; clientId: string; resource: string; scope: string; upstream: unknown }>;
			revocationOutbox: unknown[];
		};
		const source = seeded.grants.find((grant) => grant.credentialId === farm.credentials.get(tokens[0]!))!;
		seeded.revocationOutbox.push({
			provider: 'lumbre-web',
			credentialId: '33333333-3333-4333-8333-000000000001',
			clientId: source.clientId,
			resource: source.resource,
			scope: source.scope,
			upstream: source.upstream,
			queuedAt: Date.now()
		});
		await writeFile(storePath, JSON.stringify(seeded), { mode: 0o600 });
		const storeText = await readFile(storePath, 'utf8');

		// 3 de 5 inactivas: parece un incidente de Lumbre, no bajas reales.
		for (const token of tokens.slice(0, 3)) farm.inactive.add(token);
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			let revokeCalls = 0;
			const held = await new OAuthService({ backchannelRetryDelaysMs: [],
				stateDir,
				fetch: farm.fetch({ revokeStatus: 503, onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } })
			}).sweepInactiveCredentials();
			expect(held).toMatchObject({ aborted: true, purgedGrants: 0, retiredOutboxItems: 0, heldBack: 3 });
			// El `flush` se intentó; Lumbre no lo aceptó y, aunque declara
			// inactiva esa credencial, con el freno puesto la pendiente se queda.
			expect(revokeCalls).toBe(1);
			expect(await readFile(storePath, 'utf8')).toBe(storeText);
			const lines = errors.mock.calls.map((call) => call.join(' ')).join('\n');
			expect(lines).toMatch(/freno de purga masiva, 3 de 5 autorizaciones/);
			for (const secret of [...tokens, ...farm.credentials.values()]) expect(lines).not.toContain(secret);

			// Con Lumbre aceptando el revoke, el freno sigue puesto pero la
			// outbox se vacía igual.
			const flushed = await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() }).sweepInactiveCredentials();
			expect(flushed).toMatchObject({ aborted: true, purgedGrants: 0, heldBack: 3 });
			const afterFlush = await readStoredState(stateDir);
			expect(afterFlush.revocationOutbox).toEqual([]);
			expect(afterFlush.grants).toHaveLength(5);
		} finally {
			errors.mockRestore();
		}

		// 2 de 5 no pasan de la mitad: se purgan como siempre.
		farm.inactive.delete(tokens[2]!);
		const purged = await new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: farm.fetch() }).sweepInactiveCredentials();
		expect(purged).toMatchObject({ aborted: false, purgedGrants: 2, heldBack: 0 });
		expect((await readStoredState(stateDir)).grants).toHaveLength(3);
	});

	it('con un fallo de red o un timeout no purga nada y se corta', async () => {
		const seeded = await seedTwoGrants();
		const inner = seeded.farm.fetch();
		let introspections = 0;
		const sweeper = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: seeded.stateDir,
			fetch: async (input, init) => {
				if (String(input).endsWith('/introspect')) {
					introspections += 1;
					throw new Error('timeout simulado');
				}
				return await inner(input, init);
			}
		});

		const result = await sweeper.sweepInactiveCredentials();

		expect(result).toMatchObject({ skipped: false, aborted: true, purgedGrants: 0, retiredOutboxItems: 0 });
		expect(introspections).toBe(1);
		expect(await readFile(join(seeded.stateDir, 'oauth-store.json'), 'utf8')).toBe(seeded.storeText);
		expect(await notesFiles()).toEqual([...seeded.files].sort());
	});

	it.each([
		['otro `credentialId`', { credentialId: '99999999-9999-4999-8999-999999999999' }],
		['otro `clientId`', { clientId: 'https://claude.ai/otro-cliente' }],
		['otro `resource`', { resource: `${OAUTH_ISSUER}/otro` }],
		['otro `scope`', { scope: 'otro:scope' }]
	] as Array<[string, Record<string, string>]>)('una introspección activa pero con %s no purga y deja seguir con las demás', async (_label, mismatch) => {
		const seeded = await seedTwoGrants();
		let introspections = 0;
		const sweeper = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir: seeded.stateDir,
			fetch: seeded.farm.fetch({
				introspectBody: (body: Record<string, unknown>) => ({
					active: true,
					credentialId: seeded.farm.credentials.get(String(body.accessToken)),
					clientId: CLIENT_ID,
					resource: OAUTH_RESOURCE,
					scope: OAUTH_SCOPE,
					...mismatch
				}),
				onBackchannel: (path) => { if (path === 'introspect') introspections += 1; }
			})
		});

		const result = await sweeper.sweepInactiveCredentials();

		// No es un fallo del canal (Lumbre respondió dentro de contrato), así
		// que no corta; pero tampoco es un `active:false`: no se purga.
		expect(result).toMatchObject({ skipped: false, aborted: false, purgedGrants: 0, undetermined: 2 });
		expect(introspections).toBe(2);
		expect(await readFile(join(seeded.stateDir, 'oauth-store.json'), 'utf8')).toBe(seeded.storeText);
		expect(await notesFiles()).toEqual([...seeded.files].sort());
	});

	it('un elemento de la outbox cuya credencial Lumbre declara inactiva se retira; si sigue activa o no se sabe, se queda', async () => {
		const stateDir = await newStateDir();
		const { access } = await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() })));
		const downBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch({ revokeStatus: 503 }) }));
		expect((await revokeFromClient(downBase, access)).status).toBe(200);
		expect((await readStoredState(stateDir)).revocationOutbox).toHaveLength(1);

		// Lumbre no acepta el `revoke` y no se puede introspeccionar: se queda.
		const unknown = await new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir, fetch: oauthFetch({ revokeStatus: 503, introspectStatus: 503 })
		}).sweepInactiveCredentials();
		expect(unknown).toMatchObject({ aborted: true, retiredOutboxItems: 0 });
		expect((await readStoredState(stateDir)).revocationOutbox).toHaveLength(1);

		// Lumbre no acepta el `revoke` y la credencial sigue ACTIVA: se queda,
		// porque todavía hay algo que revocar.
		let revokeCalls = 0;
		const stillActive = await new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: oauthFetch({ revokeStatus: 503, onBackchannel: (path) => { if (path === 'revoke') revokeCalls += 1; } })
		}).sweepInactiveCredentials();
		expect(stillActive).toMatchObject({ aborted: false, retiredOutboxItems: 0 });
		expect(revokeCalls).toBe(1);
		expect((await readStoredState(stateDir)).revocationOutbox).toHaveLength(1);

		// Lumbre la declara inactiva: ya no hay nada que revocar, se retira.
		const inactive = await new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir, fetch: oauthFetch({ revokeStatus: 503, introspectBody: { active: false } })
		}).sweepInactiveCredentials();
		expect(inactive).toMatchObject({ aborted: false, purgedGrants: 0, retiredOutboxItems: 1 });
		expect((await readStoredState(stateDir)).revocationOutbox).toEqual([]);
	});

	it('borra una huella con más de 30 días aunque nadie guarde nada, y no toca notes-seen.json, oauth-store.json ni oauth.key', async () => {
		// Como en producción: el almacén OAuth y las huellas comparten directorio.
		const stateDir = notesDir();
		const oauth = new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() });
		await issueTokens(await listen(oauth));
		const liveFile = await seedNotesFile(UPSTREAM_TOKEN);
		// La conexión antigua por token de la API: el relé no guarda credencial
		// suya, así que su huella solo puede caducar por tiempo.
		const staleFile = await seedNotesFile('token-de-la-api-que-ya-nadie-usa');
		await saveNotesSeenState(touchNotesSeen({}, 'stdio', 4, '2026-07-01T00:00:00.000Z'));
		const old = new Date(Date.now() - 40 * 24 * 60 * 60_000);
		for (const name of [staleFile, 'notes-seen.json', 'oauth-store.json', 'oauth.key']) {
			await utimes(join(stateDir, name), old, old);
		}

		const result = await oauth.sweepInactiveCredentials();

		expect(result).toMatchObject({ skipped: false, aborted: false, purgedGrants: 0, prunedNotesFiles: 1 });
		const names = await readdir(stateDir);
		expect(names).not.toContain(staleFile);
		for (const name of [liveFile, 'notes-seen.json', 'oauth-store.json', 'oauth.key']) expect(names).toContain(name);
	});

	it('dos barridos solapados: el segundo no hace nada', async () => {
		const stateDir = await newStateDir();
		await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() })));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const inner = oauthFetch();
		let introspections = 0;
		const sweeper = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: async (input, init) => {
				if (String(input).endsWith('/introspect')) {
					introspections += 1;
					await gate;
				}
				return await inner(input, init);
			}
		});

		const first = sweeper.sweepInactiveCredentials();
		await vi.waitFor(() => expect(introspections).toBe(1));
		const second = await sweeper.sweepInactiveCredentials();
		expect(second).toMatchObject({ skipped: true, aborted: false, purgedGrants: 0, retiredOutboxItems: 0, prunedNotesFiles: 0 });
		expect(introspections).toBe(1);

		release();
		expect(await first).toMatchObject({ skipped: false, aborted: false });
		// Y el cerrojo se suelta al terminar: el siguiente barrido sí corre.
		expect(await sweeper.sweepInactiveCredentials()).toMatchObject({ skipped: false });
		expect(introspections).toBe(2);
	});

	it('carrera: el cliente revoca entre la introspección y la retirada; el barrido no retira nada ni lanza', async () => {
		const stateDir = await newStateDir();
		const { access } = await issueTokens(await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: oauthFetch() })));
		const file = await seedNotesFile(UPSTREAM_TOKEN);
		const inner = oauthFetch({ introspectBody: { active: false } });
		let racingBase = '';
		let revokedInBetween = 0;
		const racing = new OAuthService({ backchannelRetryDelaysMs: [],
			stateDir,
			fetch: async (input, init) => {
				if (String(input).endsWith('/introspect')) {
					// Justo mientras Lumbre contesta, el cliente revoca por su cuenta.
					if ((await revokeFromClient(racingBase, access)).status === 200) revokedInBetween += 1;
				}
				return await inner(input, init);
			}
		});
		racingBase = await listen(racing);

		const result = await racing.sweepInactiveCredentials();

		expect(revokedInBetween).toBe(1);
		// El grant ya no estaba cuando el barrido fue a retirarlo: no cuenta
		// una purga que no hizo, y no falla.
		expect(result).toMatchObject({ skipped: false, aborted: false, purgedGrants: 0, retiredOutboxItems: 0 });
		const stored = await readStoredState(stateDir);
		expect(stored.grants).toEqual([]);
		expect(stored.revocationOutbox).toEqual([]);
		expect(await notesFiles()).not.toContain(file);
	});

	it('el log del barrido da recuentos y nada que identifique: ni token, ni credentialId, ni familyId, ni nombre de fichero', async () => {
		const seeded = await seedTwoGrants();
		const before = await readStoredState(seeded.stateDir);
		seeded.farm.inactive.add(seeded.tokens[0]!);
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const sweeper = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: seeded.stateDir, fetch: seeded.farm.fetch() });
			expect(await sweeper.sweepInactiveCredentials()).toMatchObject({ purgedGrants: 1 });
			const lines = errors.mock.calls.map((call) => call.join(' '));
			const sweepLines = lines.filter((line) => line.includes('barrido'));
			expect(sweepLines).toHaveLength(1);
			expect(sweepLines[0]).toMatch(/^\[lumbre-mcp-oauth\] /);
			expect(sweepLines[0]).toMatch(/\b1 autorización/);
			const everything = lines.join('\n');
			for (const secret of [
				...seeded.tokens,
				...seeded.farm.credentials.values(),
				...before.grants.map((grant) => grant.familyId),
				...seeded.files,
				'notes-seen-'
			]) {
				expect(everything).not.toContain(secret);
			}

			// Un barrido que no purga ni descarta nada no escribe nada.
			errors.mockClear();
			expect(await sweeper.sweepInactiveCredentials()).toMatchObject({ purgedGrants: 0, aborted: false });
			expect(errors).not.toHaveBeenCalled();

			// Tampoco el que se corta por un fallo del canal sin haber purgado.
			const down = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: seeded.stateDir, fetch: seeded.farm.fetch({ introspectStatus: 503 }) });
			expect(await down.sweepInactiveCredentials()).toMatchObject({ purgedGrants: 0, aborted: true });
			expect(errors).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
	});
});

describe('registro dinámico restringido: Mistral Vibe y el client público de VS Code', () => {
	const VSCODE_PUBLIC_CLIENT_ID = 'aebc6443-996d-45c2-90f0-388ff96faa56';

	async function registerClient(baseUrl: string, body: unknown, contentType = 'application/json'): Promise<Response> {
		return await fetch(`${baseUrl}/register`, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body: typeof body === 'string' ? body : JSON.stringify(body)
		});
	}

	/** oauthFetch cuyo `introspect` devuelve como `clientId` el del último
	 *  `/requests` recibido: el canje y el refresh de CUALQUIER cliente (no
	 *  solo el de claude.ai de la constante) casan con lo que Lumbre debe
	 *  devolver. */
	function echoClientIdFetch(
		onRequests?: (clientId: string, body: Record<string, unknown>) => void,
		overrides: Record<string, unknown> = {}
	): typeof fetch {
		let currentClientId = CLIENT_ID;
		// Cada canje devuelve una credencial NUEVA, como Lumbre de verdad:
		// el almacén declara incoherente tener dos vivas con el mismo id.
		let currentCredentialId = CREDENTIAL_ID;
		return oauthFetch({
			...overrides,
			onBackchannel: (path, body) => {
				if (path === 'requests') {
					currentClientId = String((body as Record<string, unknown>).clientId);
					onRequests?.(currentClientId, body as Record<string, unknown>);
				}
			},
			exchangeBody: () => {
				// Un id NUEVO por canje (como Lumbre): el almacén declara
				// incoherente una credencial viva que ya está en la outbox de
				// revocación, y este test comparte almacén entre servicios.
				currentCredentialId = randomUUID();
				return { credentialId: currentCredentialId, accessToken: UPSTREAM_TOKEN, tokenType: 'Bearer', resource: OAUTH_RESOURCE, scope: OAUTH_SCOPE };
			},
			introspectBody: () => ({
				active: true,
				credentialId: currentCredentialId,
				clientId: currentClientId,
				resource: OAUTH_RESOURCE,
				scope: OAUTH_SCOPE
			})
		});
	}

	/** Flujo completo de código con el cliente y redirect indicados. */
	async function authorizeWith(baseUrl: string, clientId: string, redirectUri: string): Promise<string> {
		const consent = await beginAuthorization(baseUrl, { client_id: clientId, redirect_uri: redirectUri });
		expect(consent.status).toBe(302);
		const lumbre = new URL(consent.headers.get('location')!);
		const requestId = lumbre.searchParams.get('request');
		expect(requestId).toBeTruthy();
		const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, {
			redirect: 'manual'
		});
		expect(approved.status).toBe(302);
		const callback = new URL(approved.headers.get('location')!);
		const target = new URL(redirectUri);
		expect(`${callback.origin}${callback.pathname}`).toBe(`${target.origin}${target.pathname}`);
		expect(callback.searchParams.get('iss')).toBe(OAUTH_ISSUER);
		return callback.searchParams.get('code')!;
	}

	async function exchangeWith(baseUrl: string, code: string, clientId: string, redirectUri: string): Promise<Record<string, unknown>> {
		const response = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				client_id: clientId,
				redirect_uri: redirectUri,
				resource: OAUTH_RESOURCE,
				code_verifier: VERIFIER
			})
		});
		expect(response.status).toBe(200);
		return (await response.json()) as Record<string, unknown>;
	}

	it('registra a Mistral Vibe y completa code+PKCE con un puerto distinto al registrado', async () => {
		const service = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: echoClientIdFetch() });
		const baseUrl = await listen(service);
		const registered = await registerClient(baseUrl, vibeRegistration());
		expect(registered.status).toBe(201);
		const body = (await registered.json()) as Record<string, unknown>;
		expect(body.client_id).toMatch(/^lm_cl_[A-Za-z0-9_-]{43}$/);
		expect(body.client_id_issued_at).toEqual(expect.any(Number));
		expect(body.token_endpoint_auth_method).toBe('none');
		expect(body.scope).toBe(OAUTH_SCOPE);
		const clientId = body.client_id as string;
		// RFC 8252 §7.3: el puerto del redirect de loopback puede ser otro.
		const redirectUri = 'http://127.0.0.1:49155/callback';
		const code = await authorizeWith(baseUrl, clientId, redirectUri);
		const tokens = await exchangeWith(baseUrl, code, clientId, redirectUri);
		expect(tokens.access_token).toMatch(/^lm_at_/);
		expect(tokens.refresh_token).toMatch(/^lm_rt_/);
		// Regresión: el Bearer emitido a un cliente DCR (`lm_cl_…`) tiene que
		// resolver como el de cualquiera: `resolveAccessToken` validaba el
		// client_id del grant como documento HTTPS y devolvía undefined.
		expect(await service.resolveAccessToken(String(tokens.access_token))).toBe(UPSTREAM_TOKEN);
		const rotated = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'refresh_token',
				refresh_token: String(tokens.refresh_token),
				client_id: clientId,
				resource: OAUTH_RESOURCE
			})
		});
		expect(rotated.status).toBe(200);
	});

	it('Mistral Vibe refresca SIN resource ni scope: se toma el del grant y la familia sigue atada', async () => {
		// Lo que manda de verdad Vibe 3.0.3 (SDK `mcp` 1.30.0): su
		// `app_server/_mcp_auth.py::_refresh_oauth` crea un proveedor nuevo y hace
		// un `GET` sin `MCP-Protocol-Version` ni metadata descubierta, así que
		// `should_include_resource_param()` da False y el formulario lleva solo
		// grant_type, refresh_token y client_id. Exigir `resource` le devolvía
		// `invalid_request`, que Vibe trata como transitorio: borraba el cliente y
		// rehacía DCR + login cada hora.
		const service = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: echoClientIdFetch() });
		const baseUrl = await listen(service);
		const registered = await registerClient(baseUrl, vibeRegistration());
		expect(registered.status).toBe(201);
		const clientId = ((await registered.json()) as Record<string, unknown>).client_id as string;
		const code = await authorizeWith(baseUrl, clientId, VIBE_REDIRECT);
		const tokens = await exchangeWith(baseUrl, code, clientId, VIBE_REDIRECT);
		const vibeRefresh = async (refreshToken: string, extra: Record<string, string> = {}): Promise<Response> =>
			await fetch(`${baseUrl}/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...extra })
			});

		const first = await vibeRefresh(String(tokens.refresh_token));
		expect(first.status).toBe(200);
		const rotated = (await first.json()) as Record<string, unknown>;
		expect(rotated.access_token).toMatch(/^lm_at_/);
		expect(rotated.refresh_token).toMatch(/^lm_rt_/);
		expect(rotated.scope).toBe(OAUTH_SCOPE);
		expect(await service.resolveAccessToken(String(rotated.access_token))).toBe(UPSTREAM_TOKEN);

		// Un `resource` PRESENTE y distinto sigue siendo `invalid_grant`, y otro
		// client_id con el refresh bueno, también: la ausencia no abre nada más.
		const otherResource = await vibeRefresh(String(rotated.refresh_token), { resource: `${OAUTH_ISSUER}/otro` });
		expect(otherResource.status).toBe(400);
		expect(((await otherResource.json()) as Record<string, unknown>).error).toBe('invalid_grant');
		const otherClient = await fetch(`${baseUrl}/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: String(rotated.refresh_token), client_id: CLIENT_ID })
		});
		expect(otherClient.status).toBe(400);
		expect(((await otherClient.json()) as Record<string, unknown>).error).toBe('invalid_grant');

		// Segunda rotación, también sin resource: la cadena aguanta.
		const second = await vibeRefresh(String(rotated.refresh_token));
		expect(second.status).toBe(200);
		const again = (await second.json()) as Record<string, unknown>;
		expect(await service.resolveAccessToken(String(again.access_token))).toBe(UPSTREAM_TOKEN);

		// La detección de reuso sigue: el primer refresh, ya rotado y sin
		// resource, revoca la familia entera.
		const replay = await vibeRefresh(String(tokens.refresh_token));
		expect(replay.status).toBe(400);
		expect(((await replay.json()) as Record<string, unknown>).error).toBe('invalid_grant');
		expect(await service.resolveAccessToken(String(again.access_token))).toBeUndefined();
		expect((await vibeRefresh(String(again.refresh_token))).status).toBe(400);
	});

	it('rechaza registros fuera de forma o fuera de la lista, sin tocar el almacén', async () => {
		const stateDir = await newStateDir();
		// Límite holgado: este test hace 15 registros seguidos y el de serie
		// (10/min e IP) los cortaría a mitad de la tabla de casos.
		const baseUrl = await listen(
			new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: echoClientIdFetch(), publicLimits: { register: { requestsPerMinute: 1000, concurrent: 8 } } })
		);
		const cases: [string, Record<string, unknown>][] = [
			['client_name desconocido', vibeRegistration({ client_name: 'Otro Cliente' })],
			['client_name ausente', vibeRegistration({ client_name: undefined })],
			['redirect no loopback', vibeRegistration({ redirect_uris: ['https://vscode.dev/redirect'] })],
			['redirect de la LAN', vibeRegistration({ redirect_uris: ['http://192.168.1.5:8080/callback'] })],
			['redirects vacíos', vibeRegistration({ redirect_uris: [] })],
			['cliente confidencial', vibeRegistration({ token_endpoint_auth_method: 'client_secret_basic' })],
			['con client_secret', { ...vibeRegistration(), client_secret: 'secreto' }],
			['grant client_credentials', vibeRegistration({ grant_types: ['client_credentials'] })],
			['response_type token', vibeRegistration({ response_types: ['token'] })],
			['scope ajeno', vibeRegistration({ scope: 'read' })],
			// La forma REAL de VS Code: DCR confidencial con redirects web.
			['DCR de VS Code', {
				client_name: 'Visual Studio Code',
				token_endpoint_auth_method: 'client_secret_basic',
				client_secret: 'un-secreto',
				redirect_uris: ['https://insiders.vscode.dev/redirect', 'https://vscode.dev/redirect', 'http://127.0.0.1:33418/'],
				grant_types: ['authorization_code', 'refresh_token'],
				response_types: ['code']
			}]
		];
		for (const [name, requestBody] of cases) {
			const response = await registerClient(baseUrl, requestBody);
			expect(response.status, name).toBe(400);
			const error = (await response.json()) as Record<string, unknown>;
			expect(error.error, name).toBe('invalid_client_metadata');
		}
		// Ni JSON roto ni método ni content-type: el mismo trato.
		expect((await registerClient(baseUrl, '{no json')).status).toBe(400);
		expect((await registerClient(baseUrl, vibeRegistration(), 'text/plain')).status).toBe(400);
		expect((await fetch(`${baseUrl}/register`, { method: 'GET' })).status).toBe(405);
		// Nada de eso dejó clientes en el almacén: uno válido sigue cabiendo.
		const later = await registerClient(baseUrl, vibeRegistration());
		expect(later.status).toBe(201);
	});

	it('deja una línea de log por registro rechazado, sin secretos, y ninguna por uno válido', async () => {
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: echoClientIdFetch() }));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const lines = (): string[] => errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('registro DCR rechazado'));
			const valid = await registerClient(baseUrl, vibeRegistration());
			expect(valid.status).toBe(201);
			expect(lines()).toEqual([]);
			const rejected = await registerClient(baseUrl, {
				client_name: 'Le Chat',
				redirect_uris: ['https://chat.mistral.ai/x/callback?state=abc#f'],
				client_secret: 'valor-secreto-no-logueable',
				grant_types: ['authorization_code'],
				application_type: 'native'
			});
			expect(rejected.status).toBe(400);
			expect(lines()).toHaveLength(1);
			const line = lines()[0]!;
			expect(line.startsWith('[lumbre-mcp-oauth] registro DCR rechazado: ')).toBe(true);
			expect(line).not.toContain('valor-secreto-no-logueable');
			expect(line).not.toContain('state=abc');
			const logged = JSON.parse(line.slice(line.indexOf('{')));
			expect(logged).toMatchObject({
				reason: 'Solo se admiten clientes públicos sin secreto.',
				client_name: 'Le Chat',
				redirect_uris: ['https://chat.mistral.ai/x/callback'],
				grant_types: ['authorization_code'],
				application_type: 'native',
				keys: ['client_name', 'redirect_uris', 'client_secret', 'grant_types', 'application_type']
			});
		} finally {
			errors.mockRestore();
		}
	});

	it('exige un registro vivo: lm_cl_ inventado o caducado no pasa de /authorize ni toca Lumbre', async () => {
		let lumbreCalls = 0;
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: echoClientIdFetch(() => { lumbreCalls += 1; }) }));
		const invented = `lm_cl_${'A'.repeat(43)}`;
		const response = await beginAuthorization(baseUrl, { client_id: invented, redirect_uri: VIBE_REDIRECT });
		expect(response.status).toBe(400);
		const error = (await response.json()) as Record<string, unknown>;
		expect(error.error).toBe('invalid_client');
		expect(lumbreCalls).toBe(0);

		// Caducado: registro con reloj fingido, avance de un año, y otra vez.
		const clockStart = Date.now();
		let clock = clockStart;
		const dir = await newStateDir();
		const timedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch(() => { lumbreCalls += 1; }), now: () => clock }));
		const registered = (await (await registerClient(timedBase, vibeRegistration())).json()) as Record<string, unknown>;
		const clientId = registered.client_id as string;
		clock = clockStart + 366 * 24 * 60 * 60_000;
		const expired = await beginAuthorization(timedBase, { client_id: clientId, redirect_uri: VIBE_REDIRECT });
		expect(expired.status).toBe(400);
		expect(((await expired.json()) as Record<string, unknown>).error).toBe('invalid_client');
		expect(lumbreCalls).toBe(0);
	});

	it('el registro persiste entre reinicios y se re-registra tras caducar sin romper el almacén', async () => {
		const clockStart = Date.now();
		let clock = clockStart;
		const dir = await newStateDir();
		const fetchFirst = echoClientIdFetch();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: fetchFirst, now: () => clock }));
		const registered = (await (await registerClient(baseUrl, vibeRegistration())).json()) as Record<string, unknown>;
		const clientId = registered.client_id as string;

		// Reinicio con el reloj real: el registro sigue vivo y autoriza.
		const restarted = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }));
		const code = await authorizeWith(restarted, clientId, VIBE_REDIRECT);
		expect(code).toBeTruthy();

		// Un año después: caducado, se re-registra, y el nuevo funciona. El
		// viejo arrastra una solicitud pendiente (la del authorize de arriba
		// ya consumió el callback, así que aquí solo importan el alta nueva y
		// la coherencia del almacén tras la poda).
		const yearLater = clockStart + 366 * 24 * 60 * 60_000;
		const futureBase = await listen(
			new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch(undefined, { requestBody: pendingRequestBody(yearLater) }), now: () => yearLater })
		);
		const again = (await (await registerClient(futureBase, vibeRegistration())).json()) as Record<string, unknown>;
		const newClientId = again.client_id as string;
		expect(newClientId).not.toBe(clientId);
		const futureCode = await authorizeWith(futureBase, newClientId, VIBE_REDIRECT);
		expect(futureCode).toBeTruthy();
		// El registro viejo ya no vale…
		const oldClient = await beginAuthorization(futureBase, { client_id: clientId, redirect_uri: VIBE_REDIRECT });
		expect(oldClient.status).toBe(400);
		// …y el almacén sigue siendo legible y coherente.
		const future = new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch(), now: () => yearLater });
		await expect(future.checkReady()).resolves.toBeUndefined();
	});

	it('admite a VS Code (Copilot local) con su client id público y redirect loopback de puerto y path libres', async () => {
		const stateDir = await newStateDir();
		const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir, fetch: echoClientIdFetch() }));
		// Como su fallback real: redirect sin path (VS Code escucha en el
		// raíz) y con path, y con cualquier puerto.
		for (const redirectUri of ['http://127.0.0.1:33418', 'http://localhost:33419/callback']) {
			const code = await authorizeWith(baseUrl, VSCODE_PUBLIC_CLIENT_ID, redirectUri);
			const tokens = await exchangeWith(baseUrl, code, VSCODE_PUBLIC_CLIENT_ID, redirectUri);
			expect(tokens.access_token).toMatch(/^lm_at_/);
		}
		// Fuera de loopback, ni hablar.
		const bad = await beginAuthorization(baseUrl, {
			client_id: VSCODE_PUBLIC_CLIENT_ID,
			redirect_uri: 'https://vscode.dev/redirect'
		});
		expect(bad.status).toBe(400);
	});

	it('limita /register por IP y expulsa al registro más antiguo al llegar al tope', async () => {
		// Rate limit de serie: 10/min e IP. La 11ª se queda fuera.
		const tightBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: echoClientIdFetch() }));
		for (let index = 0; index < 10; index += 1) {
			expect((await registerClient(tightBase, vibeRegistration())).status).toBe(201);
		}
		const throttled = await registerClient(tightBase, vibeRegistration());
		expect(throttled.status).toBe(429);
		expect(((await throttled.json()) as Record<string, unknown>).error).toBe('temporarily_unavailable');

		// Tope de clientes: un almacén ya lleno (256) conserva el tamaño y
		// expulsa al MÁS ANTIGUO, no al recién llegado.
		const dir = await newStateDir();
		const oldestId = `lm_cl_${'B'.repeat(43)}`;
		const fullStore = {
			version: 3,
			grants: [],
			usedRefreshTokens: [],
			authorizationRequests: [],
			authorizationCodes: [],
			revocationOutbox: [],
			redeemedCodes: [],
			usedLogoutTokens: [],
			closedSumegoSessions: [],
			registeredClients: [
				{
					clientId: oldestId,
					clientName: 'Mistral Vibe',
					redirectUris: [VIBE_REDIRECT],
					createdAt: Date.now() - 86_400_000,
					expiresAt: Date.now() + 86_400_000
				},
				...Array.from({ length: 255 }, (_, index) => {
					const suffix = index.toString(36);
					return {
						clientId: `lm_cl_${'C'.repeat(43 - suffix.length)}${suffix}`,
						clientName: 'Mistral Vibe',
						redirectUris: [VIBE_REDIRECT],
						createdAt: Date.now(),
						expiresAt: Date.now() + 86_400_000
					};
				})
			]
		};
		await writeFile(join(dir, 'oauth-store.json'), JSON.stringify(fullStore), 'utf8');
		// La clave de cifrado, como la escribiría el relé: sin ella, un
		// store presente se considera incoherente (falla cerrado).
		await writeFile(join(dir, 'oauth.key'), randomBytes(32).toString('base64url'), 'utf8');
		const cappedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }));
		const newest = await registerClient(cappedBase, vibeRegistration());
		expect(newest.status).toBe(201);
		const stored = JSON.parse(await readFile(join(dir, 'oauth-store.json'), 'utf8')) as { registeredClients: { clientId: string }[] };
		expect(stored.registeredClients).toHaveLength(256);
		expect(stored.registeredClients.some((client) => client.clientId === oldestId)).toBe(false);
		const evicted = await beginAuthorization(cappedBase, { client_id: oldestId, redirect_uri: VIBE_REDIRECT });
		expect(evicted.status).toBe(400);
	});

	it('expulsar al registro más antiguo retira también sus solicitudes y códigos pendientes', async () => {
		// Sin esto el almacén se escribía (y se cacheaba) con pendientes de un
		// cliente que ya no existe: los descartaba la siguiente lectura, sin
		// revocar la credencial del código ni su refresh de Sumego.
		const dir = await newStateDir();
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }));
		const oldest = (await (await registerClient(firstBase, vibeRegistration())).json()) as Record<string, unknown>;
		const oldestId = oldest.client_id as string;
		await authorizeWith(firstBase, oldestId, VIBE_REDIRECT);
		expect((await beginAuthorization(firstBase, { client_id: oldestId, redirect_uri: VIBE_REDIRECT })).status).toBe(302);
		const storePath = join(dir, 'oauth-store.json');
		const before = JSON.parse(await readFile(storePath, 'utf8')) as {
			authorizationCodes: Array<{ clientId: string; credentialId: string }>;
			authorizationRequests: Array<{ clientId: string }>;
		};
		expect(before.authorizationCodes.map((code) => code.clientId)).toEqual([oldestId]);
		expect(before.authorizationRequests.map((item) => item.clientId)).toEqual([oldestId]);
		const codeCredential = before.authorizationCodes[0]!.credentialId;
		await fillRegistryBehindOldest(storePath);

		const cappedBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }));
		expect((await registerClient(cappedBase, vibeRegistration())).status).toBe(201);
		const after = JSON.parse(await readFile(storePath, 'utf8')) as {
			registeredClients: Array<{ clientId: string }>;
			authorizationCodes: unknown[];
			authorizationRequests: unknown[];
			revocationOutbox: Array<{ credentialId: string }>;
		};
		expect(after.registeredClients.some((client) => client.clientId === oldestId)).toBe(false);
		expect(after.authorizationCodes).toEqual([]);
		expect(after.authorizationRequests).toEqual([]);
		expect(after.revocationOutbox.map((item) => item.credentialId)).toEqual([codeCredential]);
	});

	/** `fetch` que, la PRIMERA vez que el relé llama a esa ruta del canal con
	 *  Lumbre, ejecuta `meanwhile` antes de dejarla seguir: abre la ventana
	 *  entre lo que el relé ya leyó y lo que va a guardar. */
	function pausingAt(path: string, inner: typeof fetch, meanwhile: () => Promise<void>): typeof fetch {
		let pending = true;
		return async (input, init) => {
			if (pending && String(input) === `https://app.lumbre.pro/api/integrations/lumbre-mcp/${path}`) {
				pending = false;
				await meanwhile();
			}
			return await inner(input, init);
		};
	}

	/** Un cliente DCR que es el más antiguo de un registro lleno, y un servicio
	 *  sobre ese almacén que lo expulsa (otro `/register`) justo en la llamada
	 *  `path` del canal con Lumbre. */
	async function evictedDuring(path: string): Promise<{ baseUrl: string; storePath: string; oldestId: string }> {
		const dir = await newStateDir();
		const storePath = join(dir, 'oauth-store.json');
		const firstBase = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }));
		const oldest = (await (await registerClient(firstBase, vibeRegistration())).json()) as { client_id: string };
		await fillRegistryBehindOldest(storePath);
		let baseUrl = '';
		const evict = async () => {
			expect((await registerClient(baseUrl, vibeRegistration())).status).toBe(201);
		};
		baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: pausingAt(path, echoClientIdFetch(), evict) }));
		return { baseUrl, storePath, oldestId: oldest.client_id };
	}

	interface PendingsView {
		registeredClients: Array<{ clientId: string }>;
		authorizationCodes: unknown[];
		authorizationRequests: unknown[];
		revocationOutbox: Array<{ credentialId: string }>;
	}

	it('una expulsión FIFO entre la lectura del registro y el guardado de la solicitud no la deja viva', async () => {
		// B2 de la revisión de seguridad del 30 nov 2026: `/authorize` valida el
		// cliente con una lectura previa y guarda la solicitud después del canal
		// con Lumbre; si en medio se expulsa el registro, quedaba un pendiente
		// de un cliente que ya no existe (y en la caché, vivo).
		const { baseUrl, storePath, oldestId } = await evictedDuring('requests');
		const started = await beginAuthorization(baseUrl, { client_id: oldestId, redirect_uri: VIBE_REDIRECT });
		expect(started.status).toBe(302);
		const after = JSON.parse(await readFile(storePath, 'utf8')) as PendingsView;
		expect(after.registeredClients.some((client) => client.clientId === oldestId)).toBe(false);
		expect(after.authorizationRequests).toEqual([]);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request');
		const approved = await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, { redirect: 'manual' });
		expect(approved.status).toBe(400);
	});

	it('una expulsión FIFO durante el canje con Lumbre no deja el código vivo y su credencial va a la outbox', async () => {
		const { baseUrl, storePath, oldestId } = await evictedDuring('exchange');
		const started = await beginAuthorization(baseUrl, { client_id: oldestId, redirect_uri: VIBE_REDIRECT });
		expect(started.status).toBe(302);
		const requestId = new URL(started.headers.get('location')!).searchParams.get('request');
		await fetch(`${baseUrl}/oauth/lumbre/callback?request=${requestId}&decision=approved`, { redirect: 'manual' });
		const after = JSON.parse(await readFile(storePath, 'utf8')) as PendingsView;
		expect(after.registeredClients.some((client) => client.clientId === oldestId)).toBe(false);
		expect(after.authorizationRequests).toEqual([]);
		expect(after.authorizationCodes).toEqual([]);
		expect(after.revocationOutbox).toHaveLength(1);
	});

	const LE_CHAT_REDIRECT = 'https://callback.mistral.ai/v1/integrations_auth/oauth2_callback';

	/** El registro REAL de Le Chat (web de Mistral), tal y como lo dejó el log
	 *  de `/register` en producción el 28 oct 2026: manda `application_type: native`. */
	function leChatRegistration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			response_types: ['code'],
			scope: OAUTH_SCOPE,
			client_name: 'mistral-mcp-client',
			redirect_uris: [LE_CHAT_REDIRECT],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			application_type: 'native',
			...overrides
		};
	}

	it('Le Chat: register → authorize → callback → token → refresh con y sin resource, y se muestra como Le Chat', async () => {
		const shownNames: string[] = [];
		const service = new OAuthService({
			backchannelRetryDelaysMs: [],
			stateDir: await newStateDir(),
			fetch: echoClientIdFetch((_clientId, body) => shownNames.push(String(body.clientName)))
		});
		const baseUrl = await listen(service);
		const registered = await registerClient(baseUrl, leChatRegistration());
		expect(registered.status).toBe(201);
		const body = (await registered.json()) as Record<string, unknown>;
		expect(body.client_id).toMatch(/^lm_cl_[A-Za-z0-9_-]{43}$/);
		// El registro guarda y devuelve el nombre tal cual…
		expect(body.client_name).toBe('mistral-mcp-client');
		expect(body.redirect_uris).toEqual([LE_CHAT_REDIRECT]);
		expect(body.token_endpoint_auth_method).toBe('none');
		const clientId = body.client_id as string;

		const code = await authorizeWith(baseUrl, clientId, LE_CHAT_REDIRECT);
		// …pero el consentimiento de Lumbre dice «Le Chat».
		expect(shownNames).toEqual(['Le Chat']);
		const tokens = await exchangeWith(baseUrl, code, clientId, LE_CHAT_REDIRECT);
		expect(tokens.access_token).toMatch(/^lm_at_/);
		expect(await service.resolveAccessToken(String(tokens.access_token))).toBe(UPSTREAM_TOKEN);

		const leChatRefresh = async (refreshToken: string, extra: Record<string, string> = {}): Promise<Response> =>
			await fetch(`${baseUrl}/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...extra })
			});
		const withoutResource = await leChatRefresh(String(tokens.refresh_token));
		expect(withoutResource.status).toBe(200);
		const rotated = (await withoutResource.json()) as Record<string, unknown>;
		expect(await service.resolveAccessToken(String(rotated.access_token))).toBe(UPSTREAM_TOKEN);
		const withResource = await leChatRefresh(String(rotated.refresh_token), { resource: OAUTH_RESOURCE });
		expect(withResource.status).toBe(200);
		const again = (await withResource.json()) as Record<string, unknown>;
		expect(await service.resolveAccessToken(String(again.access_token))).toBe(UPSTREAM_TOKEN);

		// Vibe, en el mismo relé, sigue mostrándose con su nombre.
		const vibe = (await (await registerClient(baseUrl, vibeRegistration())).json()) as Record<string, unknown>;
		await authorizeWith(baseUrl, vibe.client_id as string, VIBE_REDIRECT);
		expect(shownNames).toEqual(['Le Chat', 'Mistral Vibe']);
	});

	it('Le Chat solo con su redirect exacto: cualquier otra forma se rechaza en /register y en /authorize', async () => {
		let lumbreCalls = 0;
		const baseUrl = await listen(
			new OAuthService({
				backchannelRetryDelaysMs: [],
				stateDir: await newStateDir(),
				fetch: echoClientIdFetch(() => { lumbreCalls += 1; }),
				publicLimits: { register: { requestsPerMinute: 1000, concurrent: 8 } }
			})
		);
		const cases: [string, Record<string, unknown>][] = [
			['mistral-mcp-client con loopback', leChatRegistration({ redirect_uris: [VIBE_REDIRECT] })],
			['mistral-mcp-client con otro https', leChatRegistration({ redirect_uris: ['https://callback.mistral.ai/v1/otra'] })],
			['mistral-mcp-client con otro host', leChatRegistration({ redirect_uris: ['https://evil.example/v1/integrations_auth/oauth2_callback'] })],
			['mistral-mcp-client con query', leChatRegistration({ redirect_uris: [`${LE_CHAT_REDIRECT}?x=1`] })],
			['mistral-mcp-client con fragmento', leChatRegistration({ redirect_uris: [`${LE_CHAT_REDIRECT}#f`] })],
			['mistral-mcp-client con barra final', leChatRegistration({ redirect_uris: [`${LE_CHAT_REDIRECT}/`] })],
			['mistral-mcp-client por http', leChatRegistration({ redirect_uris: [LE_CHAT_REDIRECT.replace('https:', 'http:')] })],
			['mistral-mcp-client con el host en mayúsculas', leChatRegistration({ redirect_uris: [LE_CHAT_REDIRECT.replace('callback.mistral.ai', 'CALLBACK.mistral.ai')] })],
			['mistral-mcp-client con lista mixta', leChatRegistration({ redirect_uris: [LE_CHAT_REDIRECT, VIBE_REDIRECT] })],
			['mistral-mcp-client con application_type no admitido', leChatRegistration({ application_type: 'browser' })],
			['mistral-mcp-client confidencial', leChatRegistration({ token_endpoint_auth_method: 'client_secret_post' })],
			['nombre parecido', leChatRegistration({ client_name: 'Mistral-MCP-Client' })],
			['Mistral Vibe con el redirect de Le Chat', vibeRegistration({ redirect_uris: [LE_CHAT_REDIRECT] })]
		];
		for (const [name, requestBody] of cases) {
			const response = await registerClient(baseUrl, requestBody);
			expect(response.status, name).toBe(400);
			expect(((await response.json()) as Record<string, unknown>).error, name).toBe('invalid_client_metadata');
		}
		// `web` también vale.
		const asWeb = await registerClient(baseUrl, leChatRegistration({ application_type: 'web' }));
		expect(asWeb.status).toBe(201);
		// Sin `application_type` también vale: es opcional (RFC 7591 §2).
		const withoutType = await registerClient(baseUrl, leChatRegistration({ application_type: undefined }));
		expect(withoutType.status).toBe(201);
		const clientId = ((await withoutType.json()) as Record<string, unknown>).client_id as string;
		// Registrado, el authorize solo acepta el redirect exacto.
		for (const redirectUri of [`${LE_CHAT_REDIRECT}?x=1`, `${LE_CHAT_REDIRECT}/`, VIBE_REDIRECT]) {
			const response = await beginAuthorization(baseUrl, { client_id: clientId, redirect_uri: redirectUri });
			expect(response.status, redirectUri).toBe(400);
		}
		expect(lumbreCalls).toBe(0);
	});

	it('el almacén solo admite a mistral-mcp-client con su redirect https y a Vibe con loopback', async () => {
		const storeWith = async (clientName: string, redirectUris: string[]): Promise<string> => {
			const dir = await newStateDir();
			const store = {
				version: 3,
				grants: [],
				usedRefreshTokens: [],
				authorizationRequests: [],
				authorizationCodes: [],
				revocationOutbox: [],
				redeemedCodes: [],
				usedLogoutTokens: [],
				closedSumegoSessions: [],
				registeredClients: [
					{ clientId: `lm_cl_${'D'.repeat(43)}`, clientName, redirectUris, createdAt: Date.now(), expiresAt: Date.now() + 86_400_000 }
				]
			};
			await writeFile(join(dir, 'oauth-store.json'), JSON.stringify(store), 'utf8');
			await writeFile(join(dir, 'oauth.key'), randomBytes(32).toString('base64url'), 'utf8');
			return dir;
		};
		const ready = async (dir: string): Promise<void> =>
			await new OAuthService({ backchannelRetryDelaysMs: [], stateDir: dir, fetch: echoClientIdFetch() }).ensureReady();
		await expect(ready(await storeWith('mistral-mcp-client', [LE_CHAT_REDIRECT]))).resolves.toBeUndefined();
		await expect(ready(await storeWith('Mistral Vibe', [VIBE_REDIRECT]))).resolves.toBeUndefined();
		await expect(ready(await storeWith('mistral-mcp-client', [VIBE_REDIRECT]))).rejects.toThrow(/cliente registrado/);
		await expect(ready(await storeWith('Mistral Vibe', [LE_CHAT_REDIRECT]))).rejects.toThrow(/cliente registrado/);
	});

	it('registeredClientNamesFromEnv: lista por entorno, y la lista vacía cae al de serie', async () => {
		const { registeredClientNamesFromEnv } = await import('./oauth.js');
		expect(registeredClientNamesFromEnv({})).toEqual(['Mistral Vibe']);
		expect(registeredClientNamesFromEnv({ LUMBRE_MCP_DCR_CLIENT_NAMES: ' Copilot CLI , Otro ' })).toEqual(['Copilot CLI', 'Otro']);
		expect(registeredClientNamesFromEnv({ LUMBRE_MCP_DCR_CLIENT_NAMES: ' , , ' })).toEqual(['Mistral Vibe']);
		// Y el servicio lo usa: un nombre ampliado por entorno pasa el registro.
		process.env.LUMBRE_MCP_DCR_CLIENT_NAMES = 'Copilot CLI';
		try {
			const baseUrl = await listen(new OAuthService({ backchannelRetryDelaysMs: [], stateDir: await newStateDir(), fetch: echoClientIdFetch() }));
			const allowed = await registerClient(baseUrl, vibeRegistration({ client_name: 'Copilot CLI' }));
			expect(allowed.status).toBe(201);
			const denied = await registerClient(baseUrl, vibeRegistration());
			expect(denied.status).toBe(400);
		} finally {
			delete process.env.LUMBRE_MCP_DCR_CLIENT_NAMES;
		}
	});
});

describe('Correo por OAuth', () => {
	const path = '/oauth/mail/introspect';
	const mailScopeHeader = 'x-lumbre-mail-scope';
	const version = { [mailScopeHeader]: 'mailbox-v1' };
	const headers = {
		authorization: `Bearer ${BACKCHANNEL_SECRET}`,
		'content-type': 'application/json',
		...version
	};

	beforeEach(() => {
		vi.stubEnv('LUMBRE_MCP_MAIL_ENABLED', '1');
		vi.stubEnv('LUMBRE_MCP_MAIL_SCOPE', 'mailbox-v1');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	async function introspect(url: string, credentialId: string) {
		const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify({ credentialId }) });
		expect(response.headers.get(mailScopeHeader)).toBe('mailbox-v1');
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.status).toBe(200);
		return response.json();
	}

	async function rpc(url: string, bearer: string, method: string, params = {}) {
		const response = await fetch(url + '/mcp', {
			method: 'POST',
			headers: {
				authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream'
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
		});
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.status).toBe(200);
		return (await response.json()).result;
	}

	it.each([
		['sin interruptor', undefined, 'mailbox-v1'],
		['sin versión', '1', undefined],
		['con versión incompatible', '1', 'legacy']
	])('%s OAuth omite las herramientas de Correo y la introspección queda apagada', async (_label, enabled, scope) => {
		vi.stubEnv('LUMBRE_MCP_MAIL_ENABLED', enabled);
		vi.stubEnv('LUMBRE_MCP_MAIL_SCOPE', scope);
		const url = await listen(new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch() }), 'https://app.lumbre.pro');
		const { access } = await issueTokens(url);
		expect(JSON.stringify(await rpc(url, access, 'tools/list'))).not.toContain('mail_read');
		const response = await fetch(url + path, { method: 'POST', headers });
		expect(response.status).toBe(404);
		expect(response.headers.get(mailScopeHeader)).toBe('mailbox-v1');
		expect(await response.json()).toEqual({});
	});

	it('requiere también un secreto de canal válido con el interruptor y la versión correctos', () => {
		expect(new OAuthService({ backchannelSecret: 'corto' }).mailEnabled).toBe(false);
	});

	it('rechaza la versión ausente, incompatible o repetida sin esperar el cuerpo', async () => {
		const url = await listen(new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch() }));
		for (const scope of [undefined, 'MAILBOX-V1', 'legacy', ['mailbox-v1', 'mailbox-v1']]) {
			await new Promise<void>((resolve, reject) => {
				const request = httpRequest(url + path, {
					method: 'POST',
					headers: {
						authorization: headers.authorization, 'content-type': 'application/json', 'content-length': '256',
						...(scope === undefined ? {} : { [mailScopeHeader]: scope })
					}
				}, (response) => {
					let body = '';
					response.setEncoding('utf8');
					response.on('data', (chunk) => { body += chunk; });
					response.on('end', () => {
						try {
							expect(response.statusCode).toBe(503);
							expect(response.headers[mailScopeHeader]).toBe('mailbox-v1');
							expect(response.headers['cache-control']).toBe('no-store');
							expect(body).toBe('{}');
							resolve();
						} catch (error) {
							reject(error);
						} finally {
							request.destroy();
						}
					});
				});
				request.once('error', reject);
				request.setTimeout(3000, () => request.destroy(new Error('La introspección esperó un cuerpo incompatible')));
				request.flushHeaders();
			});
		}
	});

	it('marca como versionado el error de origen antes del handler de introspección', async () => {
		const url = await listen(new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch() }));
		const response = await fetch(url + path, { method: 'POST', headers: { ...headers, origin: 'https://example.test' } });
		expect(response.status).toBe(403);
		expect(response.headers.get(mailScopeHeader)).toBe('mailbox-v1');
		expect(response.headers.get('cache-control')).toBe('no-store');
		await response.text();
	});

	it('exige secreto de canal, POST, JSON estricto y URL sin parámetros', async () => {
		const url = await listen(new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch() }), 'https://app.lumbre.pro');
		const { access } = await issueTokens(url);
		const body = JSON.stringify({ credentialId: CREDENTIAL_ID });
		const request = { method: 'POST', headers, body };
		for (const secret of [access, UPSTREAM_TOKEN, 'no-es-el-secreto']) {
			const denied = await fetch(url + path, {
				...request, headers: { ...headers, authorization: `Bearer ${secret}` }
			});
			expect(denied.status).toBe(401);
			expect(denied.headers.get(mailScopeHeader)).toBe('mailbox-v1');
			expect(denied.headers.get('cache-control')).toBe('no-store');
			expect(await denied.json()).toEqual({});
		}
		expect((await fetch(url + path, { headers })).status).toBe(405);
		expect((await fetch(url + path + '?id=1', request)).status).toBe(400);
		expect((await fetch(url + path, { ...request, headers: { ...version, authorization: headers.authorization } })).status).toBe(400);
		for (const invalid of ['{', 'null', '{"credentialId":"x"}', JSON.stringify({ credentialId: CREDENTIAL_ID, userId: 'x' })]) {
			expect((await fetch(url + path, { ...request, body: invalid })).status).toBe(400);
		}
	});

	it('separa código, familia, rotación, caducidad y revocación en cola de otra conexión', async () => {
		let now = Date.now();
		const farm = credentialFarm();
		const stateDir = await newStateDir();
		const url = await listen(new OAuthService({
			stateDir, now: () => now, fetch: farm.fetch({ revokeStatus: 503 }), backchannelRetryDelaysMs: []
		}));
		const { code } = await authorize(url);
		const [first] = [...farm.credentials.values()];
		expect(await introspect(url, first)).toEqual({ active: false });
		const tokens = await exchangeCode(url, code);
		await issueTokens(url);
		const second = [...farm.credentials.values()][1];
		const rotated = await rotate(url, String(tokens.refresh_token));
		expect(await introspect(url, first)).toEqual({ active: true });
		expect((await revokeFromClient(url, rotated.access)).status).toBe(200);
		expect((await readStoredState(stateDir)).revocationOutbox).toMatchObject([{ credentialId: first }]);
		expect(await introspect(url, first)).toEqual({ active: false });
		now += 2 * 60 * 60_000;
		expect(await introspect(url, second)).toEqual({ active: true });
		now += 30 * 24 * 60 * 60_000;
		expect(await introspect(url, second)).toEqual({ active: false });
	});

	it('no usa un resultado positivo en caché si el almacén deja de poder leerse', async () => {
		const stateDir = await newStateDir();
		const url = await listen(new OAuthService({ stateDir, fetch: oauthFetch() }));
		await issueTokens(url);
		expect(await introspect(url, CREDENTIAL_ID)).toEqual({ active: true });
		await writeFile(join(stateDir, 'oauth-store.json'), '{');
		const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify({ credentialId: CREDENTIAL_ID }) });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({});
	});

	it('una revocación durante la lectura de la familia invalida esa comprobación con un error temporal', async () => {
		const storeRead = vi.fn<() => Promise<void>>();
		const oauth = new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch(), storeRead });
		const url = await listen(oauth);
		const { access } = await issueTokens(url);
		// El contenido del disco ya se leyó, pero todavía no se ha usado para autorizar.
		storeRead.mockImplementationOnce(async () => {
			expect((await revokeFromClient(url, access)).status).toBe(200);
		});
		await expect(oauth.mailAccessActive(access)).rejects.toMatchObject({ code: 'temporarily_unavailable', status: 503 });
		expect(await introspect(url, CREDENTIAL_ID)).toEqual({ active: false });
	});

	it('un ENOENT durante la lectura de la familia es indisponibilidad, no una revocación', async () => {
		let missing = false;
		const oauth = new OAuthService({
			stateDir: await newStateDir(), fetch: oauthFetch(),
			storeRead: () => {
				if (missing) throw Object.assign(new Error('almacén ausente'), { code: 'ENOENT' });
			}
		});
		const url = await listen(oauth);
		const { access } = await issueTokens(url);
		missing = true;
		const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify({ credentialId: CREDENTIAL_ID }) });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({});
		await expect(oauth.mailAccessActive(access)).rejects.toMatchObject({ code: 'ENOENT' });
		missing = false;
		expect(await introspect(url, CREDENTIAL_ID)).toEqual({ active: true });
	});

	it('un 401 de Correo deja consultar tareas con el mismo bearer', async () => {
		const url = await listen(new OAuthService({ stateDir: await newStateDir(), fetch: oauthFetch() }), 'https://app.lumbre.pro');
		const { access } = await issueTokens(url);
		const localFetch = globalThis.fetch;
		const requests: string[] = [];
		vi.stubGlobal('fetch', (async (input, init) => {
			if (String(input).startsWith(url + '/')) return localFetch(input, init);
			const path = new URL(String(input)).pathname;
			requests.push(path);
			if (path === '/api/mail/mcp') return Response.json({ code: 'unauthenticated' }, { status: 401, headers: version });
			if (path === '/api/tasks') return Response.json([]);
			throw new Error('Ruta inesperada');
		}) satisfies typeof fetch);
		const denied = await rpc(url, access, 'tools/call', { name: 'mail_read', arguments: { op: 'accounts' } });
		expect(denied.isError).toBe(true);
		const tasks = await rpc(url, access, 'tools/call', { name: 'list_tasks', arguments: { scope: 'all' } });
		expect(tasks.isError).not.toBe(true);
		expect(requests).toEqual(['/api/mail/mcp', '/api/tasks']);
	});

	it('reserva las tools a OAuth y descarta datos en vuelo cuando se revoca antes de devolverlos', async () => {
		const stateDir = await newStateDir();
		const service = new OAuthService({
			stateDir, fetch: oauthFetch({ revokeStatus: 503 }), backchannelRetryDelaysMs: []
		});
		const url = await listen(service, 'https://app.lumbre.pro');
		const { access } = await issueTokens(url);
		const otherOrigin = await listen(service);
		expect(JSON.stringify(await rpc(otherOrigin, access, 'tools/list'))).not.toContain('mail_read');
		const oauthTools = await rpc(url, access, 'tools/list');
		for (const name of ['mail_read', 'mail_propose']) {
			expect(oauthTools.tools).toContainEqual(expect.objectContaining({ name }));
			expect(JSON.stringify(await rpc(url, UPSTREAM_TOKEN, 'tools/list'))).not.toContain(name);
		}

		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const localFetch = globalThis.fetch;
		const mail = vi.fn(async () => {
			await revokeFromClient(url, access);
			return Response.json({ accounts: [{ id: randomUUID(), label: 'buzón privado' }] }, { headers: version });
		}).mockResolvedValueOnce(Response.json({ messages: [], truncated: false }, { headers: version }));
		vi.stubGlobal('fetch', (async (input, init) => {
			if (String(input).startsWith(url + '/')) return localFetch(input, init);
			return mail();
		}) satisfies typeof fetch);
		const resultBefore = await rpc(url, access, 'tools/call', {
			name: 'mail_read', arguments: { op: 'search', accountId: randomUUID(), query: 'consulta privada' }
		});
		expect(resultBefore.isError).not.toBe(true);
		expect(JSON.stringify(resultBefore)).toContain('messages');
		const result = await rpc(url, access, 'tools/call', { name: 'mail_read', arguments: { op: 'accounts' } });
		expect(mail).toHaveBeenCalledTimes(2);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toContain('buzón privado');
		expect(JSON.stringify(log.mock.calls)).not.toMatch(/buzón privado|consulta privada/);
		expect(await readFile(join(stateDir, 'oauth-store.json'), 'utf8')).not.toMatch(/buzón privado|consulta privada/);
		expect((await readStoredState(stateDir)).revocationOutbox).toHaveLength(1);
	});
});
