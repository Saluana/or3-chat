/**
 * The relay asks, once per new connection, whether to let an iroh ID in (`access.http` in
 * deploy/agent-relay). Only 200 with the text `true` admits.
 *
 * No session, so no `can()`: the caller is our relay, proven by a secret from the server's own
 * settings. It returns nothing about any person. Without the secret set, the route does not exist.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createError, defineEventHandler, getRequestHeader, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { createRelayIdStore, relayIdSchema } from '../../../../shared/agents/server/relay-ids';
import { readAgentsSwitch } from '../_request';
import { resolveAdminDataDir } from '../../../admin/auth/data-paths';
import { isSsrAuthEnabled } from '../../../utils/auth/is-ssr-auth-enabled';

const digest = (value: string) => createHash('sha256').update(value).digest();
const refused = () => createError({ statusCode: 403, statusMessage: 'Refused' });

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    // Nitro reads an all-digit env value as a number.
    const secret = String(useRuntimeConfig(event).agentRelayToken);
    if (!isSsrAuthEnabled(event) || secret.length < 32) throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    if (!timingSafeEqual(digest(getRequestHeader(event, 'authorization') ?? ''), digest(`Bearer ${secret}`))) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    const id = relayIdSchema.shape.id.safeParse(getRequestHeader(event, 'x-iroh-endpoint-id'));
    const { enabled, generation } = await readAgentsSwitch();
    if (!id.success || !enabled ||
        !await createRelayIdStore(resolveAdminDataDir()).admits(id.data, generation, Date.now())) throw refused();
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8');
    return 'true';
});
