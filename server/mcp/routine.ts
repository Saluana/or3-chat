import { isPull } from './clients';
import { useRuntimeConfig } from '#imports';
import { deliverDot } from './dot';
import { request } from 'undici';
import { accountScopes, forgetScope } from '../secrets/account-catalog';
import { accountVaultInventory, embeddedInventory, getActiveSecretStore } from '../secrets/registry';
import { validateWebhookUrl } from '../utils/webhooks/url-validator';
import { createSsrfSafeAgent } from '../utils/webhooks/ssrf-safe-agent';
import { setCloudRoutine } from '../../shared/mcp/cloud-agents';
import { audit, authorize, fixtureOrigin, runtime } from './runtime';
import type { Grant, InboxStore } from './store';

export async function destination(raw: string) {
    const url = new URL(raw);
    if (url.hash || url.username || url.password) throw Error('invalid');
    if (fixtureOrigin() && raw === process.env.OR3_MCP_FIXTURE_ROUTINE &&
        url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
    if (!process.env.OR3_MCP_ROUTINE_HOST || url.host !== process.env.OR3_MCP_ROUTINE_HOST)
        throw Error('invalid');
    return validateWebhookUrl(raw, { requireHttps: true });
}

const consumer = '@or3.mcp.';
function vault(g: Pick<Grant, 'id' | 'owner' | 'workspace'>) {
    const secrets = getActiveSecretStore();
    const namespace = useRuntimeConfig().secrets.namespace;
    if (!secrets || !namespace) throw Error('unavailable');
    const scope = { namespace, ownerUserId: g.owner, workspaceId: g.workspace, consumerId: consumer + g.id };
    return { secrets, scope, name: 'routine', context: { actorId: g.owner } };
}

async function removeKey(g: Parameters<typeof vault>[0]) {
    const { secrets, scope, name, context } = vault(g);
    const entry = await secrets.inspect({ scope, name }, context);
    if (entry?.state === 'available') await secrets.delete({ scope, name, expectedRevision: entry.ref.revision }, context);
    return scope;
}
export async function removeRoutine(store: InboxStore, g: Grant) {
    await removeKey(g);
    await store.cleaned(g.id);
}

const looked = new Set<string>();
/**
 * A restored database can be older than the vault beside it. A routine's key whose agent it doesn't know can't be
 * used by anything, and must not stay either. Looks once for each person, until the server restarts.
 */
export async function removeStrayRoutines(store: InboxStore, owner: string) {
    if (looked.has(owner)) return;
    looked.add(owner);
    try {
        const binding = accountVaultInventory();
        const scopes = binding ? accountScopes(binding, owner) : embeddedInventory()?.ownerScopes(owner);
        if (!scopes) return;
        for (const { workspaceId, consumerId } of scopes) {
            const id = consumerId.slice(consumer.length);
            if (!consumerId.startsWith(consumer) || await store.get(id)) continue;
            const scope = await removeKey({ id, owner, workspace: workspaceId });
            if (binding) forgetScope(binding, scope);
            audit('cleanup', 'ok', id);
        }
    } catch {
        audit('cleanup', 'unavailable');
    }
}

export async function saveRoutine(store: InboxStore, g: Grant, input: { url: string; key: string }) {
    await destination(input.url).catch(() => { throw Error('invalid'); });
    if (!/^[\x21-\x7e]+$/.test(input.key)) throw Error('invalid');
    const { secrets, scope, name, context } = vault(g);
    const entry = await secrets.inspect({ scope, name }, context);
    await authorize(g.id, false, store);
    await store.reserveRoutine(g.id);
    await secrets.put({ scope, name, expectedRevision: entry?.ref.revision ?? 0, value: JSON.stringify(input) }, context);
    try { return await store.routine(g.id); }
    catch (error) { await removeRoutine(store, g); throw error; }
}

export async function deliver(url: URL, key: string, reference: string) {
    const dispatcher = url.protocol === 'https:' ? createSsrfSafeAgent() : undefined;
    try {
        const response = await request(url, {
            method: 'POST', dispatcher, signal: AbortSignal.timeout(5000),
            headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            body: JSON.stringify({ reference }),
        });
        await response.body.dump({ limit: 4096 });
        if (response.statusCode === 200) return 'accepted';
        // Only explicit non-acceptance may be retried. Unclassified failures stay uncertain.
        return response.statusCode === 429 ? 'failed' : 'uncertain';
    } finally { await dispatcher?.destroy(); }
}

const dispatchEnabled = () => process.env.OR3_MCP_DISPATCH === 'true';

export async function dispatch() {
    const app = await runtime();
    const { store, generation } = app;
    const days = Number(process.env.OR3_MCP_RETENTION_DAYS);
    const cutoff = Number.isSafeInteger(days) && days > 0 ? Date.now() - days * 86400000 : undefined;
    for (const grant of await store.maintain(generation, cutoff)) {
        // One stuck vault entry must not hold up everyone else's alerts. The next pass tries again.
        if (app.dot || app.muse || app.grok) { await store.cleaned(grant.id); continue; }
        try { await removeRoutine(store, grant); }
        catch { audit('cleanup', 'unavailable', grant.id); }
    }
    if (!dispatchEnabled() || ((app.muse || app.grok) && !app.dot)) return;
    const alert = await store.claim();
    if (!alert) return;
    let sent = false;
    try {
        const { grant } = await authorize(alert.id, false, store);
        if (isPull(grant.binding)) {
            // The shared store schedules all ready grants. Pull inboxes need no event.
            await store.finish(alert, 'accepted');
            return;
        }
        const beforeSend = async () => {
            await authorize(grant.id, false, store);
            if (!await store.pending(alert) || !dispatchEnabled()) throw Error('denied');
        };
        let outcome: 'accepted' | 'failed' | 'uncertain' | 'deferred';
        if (app.dot) {
            outcome = await deliverDot(app, grant, alert.request, beforeSend);
            sent = outcome !== 'deferred';
        } else {
            const { secrets, scope, name, context } = vault(grant);
            const entry = await secrets.resolve({ scope, selector: { name } }, context);
            const routine = setCloudRoutine.parse(JSON.parse(entry.value));
            const url = await destination(routine.url);
            await beforeSend();
            sent = true;
            outcome = await deliver(url, routine.key, alert.request);
        }
        await authorize(grant.id, false, store);
        await store.finish(alert, outcome);
        audit('alert', outcome, alert.id);
    } catch {
        // Nothing left this server yet, for example because the key store was away, so it may be tried again.
        const outcome = sent ? 'uncertain' : 'failed';
        try { if (!sent) await store.finish(alert, outcome); } catch { /* Access ended in the meantime. */ }
        audit('alert', outcome, alert.id);
    }
}
