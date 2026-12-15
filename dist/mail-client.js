import { z } from 'zod';
import { LumbreApiError, REQUEST_TIMEOUT_MS } from './lumbre-client.js';
import { LUMBRE_APP_ORIGIN, readBoundedJson } from './lumbre-oauth-backchannel.js';
import { MAIL_SCOPE, MAIL_SCOPE_HEADER } from './mail-scope.js';
const MAX_MAIL_BYTES = 512 * 1024;
/** Tanto la app como JSON Schema cuentan puntos de código, no unidades UTF-16. */
export function mailText(maxLength) {
    return z.string().refine((value) => !value.includes('\0') && Array.from(value).length <= maxLength, `Texto inválido o de más de ${maxLength} caracteres.`).meta({ maxLength });
}
const timestamp = z.iso.datetime({ offset: true });
const header = z.strictObject({
    id: z.uuid(),
    subject: z.string(),
    date: timestamp,
    from: z.strictObject({ name: z.string().nullable(), domain: z.string().nullable() }).nullable()
});
const threadMessage = header.extend({
    text: mailText(8000),
    truncated: z.boolean(),
    bodyMissing: z.boolean()
});
const listing = z.strictObject({ messages: z.array(header).max(20), truncated: z.boolean() });
const responses = {
    accounts: z.strictObject({ accounts: z.array(z.strictObject({ id: z.uuid(), label: z.string() })) }),
    search: listing,
    latest: listing.extend({ messages: z.array(header).max(1) }),
    unanswered: listing,
    thread: listing.extend({ messages: z.array(threadMessage).max(20) })
        .refine(({ messages }) => messages.reduce((length, message) => length + Array.from(message.text).length, 0) <= 24000),
    propose: z.strictObject({ proposalId: z.uuid(), expiresAt: timestamp })
};
const unavailable = 'No se pudo verificar el acceso a Correo o la respuesta de Lumbre.';
/** Los errores del proveedor, los cuerpos de error y los fallos de red pueden
 * contener datos privados. Solo pasan mensajes nuestros y una espera numérica. */
async function mailError(response) {
    if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        const seconds = retry && /^[1-9]\d{0,5}$/.test(retry) ? Number(retry) : 60;
        return new LumbreApiError(`Límite de Correo (429). Espera ${seconds} s.`, 429);
    }
    if (response.status === 409) {
        const body = await readBoundedJson(response);
        const conflict = z.strictObject({ code: z.string() }).safeParse(body);
        if (conflict.success && conflict.data.code === 'invitation_unavailable') {
            return new LumbreApiError('No se puede comprobar la invitación. Consúltala en el lector de Lumbre.', 409);
        }
        if (conflict.success && conflict.data.code === 'team_invitation') {
            return new LumbreApiError('Convocatoria de Equipo. Abre la invitación existente en el lector de Lumbre.', 409);
        }
        return new LumbreApiError('Conflicto de propuesta. Comprueba la operación en Lumbre antes de repetirla.', 409);
    }
    // Un buzón o módulo sin acceso no invalida el bearer para las demás herramientas.
    if ([401, 403, 404].includes(response.status)) {
        return new LumbreApiError('Correo no disponible para esta conexión, buzón o selección.', response.status);
    }
    return new LumbreApiError(unavailable, response.status);
}
/** Nunca seguimos redirecciones, guardamos correo ni reintentamos una
 * propuesta de resultado incierto. Se descarta el cuerpo de error sobrante. */
async function postMail(config, input) {
    const response = await fetch(`${LUMBRE_APP_ORIGIN}/api/mail/mcp`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${config.token}`,
            'content-type': 'application/json',
            [MAIL_SCOPE_HEADER]: MAIL_SCOPE
        },
        body: JSON.stringify(input),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    try {
        // Fetch combina los valores repetidos. Solo se admite el valor único y exacto.
        if (response.headers.get(MAIL_SCOPE_HEADER) !== MAIL_SCOPE)
            return;
        if (!response.ok)
            return await mailError(response);
        return responses[input.op].parse(await readBoundedJson(response, MAX_MAIL_BYTES));
    }
    finally {
        if (!response.bodyUsed)
            await response.body?.cancel();
    }
}
/** Revalida también los errores que puedan dar pistas sobre un mensaje. */
export async function requestMail(config, input, accessActive) {
    if (config.authMode !== 'oauth' || config.baseUrl !== LUMBRE_APP_ORIGIN)
        throw new LumbreApiError(unavailable);
    const result = await postMail(config, input).catch(() => undefined);
    if (result && await accessActive().catch(() => false)) {
        if (result instanceof LumbreApiError)
            throw result;
        return result;
    }
    // El mensaje de una excepción de fetch o de validación tampoco se refleja.
    throw new LumbreApiError(unavailable + (input.op === 'propose'
        ? ' Comprueba en Lumbre si se creó la propuesta antes de reintentar con el mismo operationId.'
        : ''));
}
//# sourceMappingURL=mail-client.js.map