/** POST {id, kind: 'host'|'device'} → {expiresAt}. Lets that iroh ID use our relay for a while. */
import { createError, defineEventHandler } from 'h3';
import { createRelayIdStore, relayIdSchema } from '../../../../shared/agents/server/relay-ids';
import { requireAgentsAccount } from '../_request';
import { resolveAdminDataDir } from '../../../admin/auth/data-paths';
import { assertUserOpen } from '../../../utils/account-deletion/registry';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

export default defineEventHandler(async (event) => {
    const { account, enabled, generation } = await requireAgentsAccount(event, { name: 'relay-id', perMinute: 30 });
    if (!enabled) throw createError({ statusCode: 403, statusMessage: 'Agents is turned off on this site.' });
    assertUserOpen(account);
    const parsed = relayIdSchema.safeParse(await readLimitedJsonBody(event, 256));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'That ID is not valid.' });
    const registered = await createRelayIdStore(resolveAdminDataDir())
        .register(account, parsed.data, generation, Date.now());
    if (!registered) throw createError({ statusCode: 503, statusMessage: 'Linking is busy. Try again shortly.' });
    return registered;
});
