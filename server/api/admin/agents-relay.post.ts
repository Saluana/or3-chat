/** Setting up, checking and turning off the relay for linked devices. One small action at a time. */
import { lookup } from 'node:dns/promises';
import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../admin/api';
import { withAdminJournal } from '../../admin/activity/journal';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { endRelayChecks, readAgentRelay, relayCheck, relaySettings, startRelayCheck } from '../../agents/relay';
import { describeRelay } from '../../agents/relay-admin';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { readRelayAddress } from '../../../shared/agents/server/relay-setting-store';

const id = z.string().regex(/^[0-9a-f]{64}$/);
const Body = z.discriminatedUnion('action', [
    /** A new address, or a new secret for the same one. The answer holds the secret, this once. */
    z.object({ action: z.literal('prepare'), address: z.string().max(200), contact: z.string().trim().email().max(254) }).strict(),
    z.object({ action: z.literal('cancel') }).strict(),
    /** Before the browser connects under this made-up ID. */
    z.object({ action: z.literal('check'), id, /** The one in use, even while another is being set up. */ active: z.literal(true).optional() }).strict(),
    /** What the relay has said about that ID so far. Turns the new relay on when it passed. */
    z.object({ action: z.literal('checked'), id }).strict(),
    z.object({ action: z.literal('off') }).strict(),
]);

export default defineEventHandler(async event => {
    const { principal } = await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const parsed = Body.safeParse(await readLimitedJsonBody(event, 1024));
    if (!parsed.success) {
        const contact = parsed.error.issues.some(({ path }) => path[0] === 'contact');
        throw createError({ statusCode: 400, statusMessage: contact ? 'Enter an email address for the certificate.' : 'That can’t be done here.' });
    }
    const body = parsed.data;
    // One check asks about its own ID every second. Starting a check still counts like any change.
    enforceGenericAdminRateLimit(event, body.action === 'checked' ? `agents-relay-check:${body.id}` : 'agents-relay-write');
    const { source, url, active, draft } = await readAgentRelay(event);
    const store = relaySettings();
    const journal = <T>(action: string, address: string, work: () => Promise<T>) => withAdminJournal({
        actor: principal.kind === 'super_admin' ? principal.username : 'admin',
        action: 'agents-relay.' + action, target: { kind: 'relay', id: new URL(address).host },
    }, work);

    if (body.action === 'check') {
        startRelayCheck(body.id);
        const target = body.active ? url : draft?.url ?? url;
        if (!target || !target.includes('://')) throw createError({ statusCode: 409, statusMessage: 'Enter the relay’s address first.' });
        // Only whether the name exists. This server never connects to an address typed here.
        const found = await lookup(new URL(target).hostname.replace(/^\[|\]$/g, '')).then(() => true, () => false);
        return { url: target, found };
    }
    if (body.action === 'checked') {
        const heard = relayCheck(body.id);
        if (typeof heard !== 'object') return { heard, relay: await describeRelay(event) };
        // Only the setup that really asked is turned on, not another one saved in the meantime.
        const passed = draft?.fingerprint === heard.fingerprint
            ? await journal('on', draft.url, () => store.turnOn(heard.fingerprint, () => relayCheck(body.id) === heard)) : !draft;
        if (!passed) return { heard: 'old_relay', relay: await describeRelay(event) };
        return { heard: 'asked', relay: await describeRelay(event) };
    }
    if (source === 'settings') throw createError({ statusCode: 409, statusMessage: 'The relay is set by your server’s settings.' });
    if (body.action === 'prepare') {
        const address = readRelayAddress(body.address);
        if (!address) throw createError({ statusCode: 400, statusMessage: 'That doesn’t look like an address. Try something like relay.example.com.' });
        if (/^https:.*:\d+\/$/.test(address)) throw createError({ statusCode: 400, statusMessage: 'Leave out the port. The relay always uses the usual one.' });
        endRelayChecks();
        const { secret } = await journal('prepare', address, () => store.prepare(address, body.contact));
        return { secret, relay: await describeRelay(event) };
    }
    endRelayChecks();
    if (body.action === 'cancel') {
        if (draft) await journal('cancel', draft.url, () => store.dropDraft());
    } else if (active) await journal('off', active.url, () => store.turnOff());
    return { relay: await describeRelay(event) };
});
