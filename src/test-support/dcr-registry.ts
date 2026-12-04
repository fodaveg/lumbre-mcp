import { readFile, writeFile } from 'node:fs/promises';
import { expect } from 'vitest';

/**
 * Registro dinámico (DCR) para los arneses de `oauth.test.ts` y
 * `sumego-oidc.test.ts`: el cuerpo de `/register` de Mistral Vibe y un
 * almacén con el registro lleno, para provocar la expulsión FIFO.
 */

/** Callback loopback que declara Mistral Vibe al registrarse. */
export const VIBE_REDIRECT = 'http://127.0.0.1:47823/callback';

/** Cuerpo de `/register` de Mistral Vibe; `overrides` cambia campos sueltos. */
export function vibeRegistration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		client_name: 'Mistral Vibe',
		redirect_uris: [VIBE_REDIRECT],
		grant_types: ['authorization_code', 'refresh_token'],
		response_types: ['code'],
		token_endpoint_auth_method: 'none',
		...overrides
	};
}

/** Llena el registro DCR detrás del único cliente que hay en el almacén
 *  (255 más, hasta el tope de 256): el siguiente `/register` lo expulsa. */
export async function fillRegistryBehindOldest(storePath: string): Promise<void> {
	const store = JSON.parse(await readFile(storePath, 'utf8')) as { registeredClients: Array<Record<string, unknown>> };
	expect(store.registeredClients).toHaveLength(1);
	store.registeredClients.push(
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
	);
	await writeFile(storePath, JSON.stringify(store), { mode: 0o600 });
}
