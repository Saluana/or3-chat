/**
 * The relay asks, once per new connection, whether to let an iroh ID in (`access.http` in
 * deploy/agent-relay). Only 200 with the text `true` admits.
 *
 * No session, so no `can()`: the caller is our relay, proven by a secret from the server's own
 * settings or the admin page. It returns nothing about any person. Without a relay, the route does not exist.
 */
import { createError, defineEventHandler, getRequestHeader, setResponseHeader } from 'h3';
import { hearRelay, isRelay } from '../../../agents/relay';
import { createRelayIdStore, relayIdSchema } from '../../../../shared/agents/server/relay-ids';
import { remoteDirectory } from '../../../remote-access/runtime';
import { readAgentsSwitch } from '../_request';
import { resolveAdminDataDir } from '../../../admin/auth/data-paths';
import { isSsrAuthEnabled } from '../../../utils/auth/is-ssr-auth-enabled';

const refused = () => createError({ statusCode: 403, statusMessage: 'Refused' });

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const caller = isSsrAuthEnabled(event) ? await isRelay(event, getRequestHeader(event, 'authorization')) : 'unknown';
    if (caller === 'unknown') throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    const id = relayIdSchema.shape.id.safeParse(getRequestHeader(event, 'x-iroh-endpoint-id'));
    if (caller === 'no') {
        hearRelay(id.data, 'wrong_secret');
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8');
    if (hearRelay(id.data, caller)) return 'true';
    if (!caller.active) throw refused();
    if (id.success && remoteDirectory()?.admits(id.data, Date.now())) return 'true';
    const { enabled, generation } = await readAgentsSwitch();
    if (!id.success || !enabled ||
        !await createRelayIdStore(resolveAdminDataDir()).admits(id.data, generation, Date.now())) throw refused();
    return 'true';
});
