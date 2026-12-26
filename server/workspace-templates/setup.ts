import { randomUUID } from 'node:crypto';
import { createError, isError, type H3Event } from 'h3';
import { freezeSetup, parseRecord, published, templateStore, unavailable, type Snapshot, type TemplateUse } from './store';

export interface PendingSetup { id: string; slug: string; source: string }
// The original user identifies the stored record and its lease. Only the active
// workspace's verified owner may resume it, always using their own permissions.
export type AssignedDefault = PendingSetup & { user: string };
export type SetupRecord = Omit<TemplateUse, 'snapshot'> & { slug: string; source: string; prepared?: boolean; contentApplied?: boolean; siteDefault?: boolean };
export const useKey = (user: string, id: string) => 'use:' + user + ':' + id;
export const defaultSetupKey = (workspace: string) => 'default-setup:' + workspace;

// A shared link can resume across workspaces. A default belongs only to the workspace being opened.
export async function pendingSetups(event: H3Event, user: string, ownerWorkspace?: string) {
    const keys = ['pending:' + user];
    if (ownerWorkspace) keys.push(defaultSetupKey(ownerWorkspace));
    const [raw, assigned] = await templateStore(event).read(keys);
    const pending = parseRecord<(PendingSetup & { user?: string })[]>(raw) ?? [];
    const siteDefault = parseRecord<AssignedDefault>(assigned);
    if (siteDefault) pending.unshift(siteDefault);
    return pending;
}
export function requiredTemplatePluginIds(setup: Snapshot['setup']) {
    return setup.plugins.filter(id => !setup.optionalPlugins?.includes(id));
}
export async function pendingTemplatePluginsForWorkspace(event: H3Event, user: string, workspaceId: string) {
    const pending = await pendingSetups(event, user, workspaceId);
    if (!pending.length) return [];
    const db = templateStore(event);
    const records = await db.read(pending.map(item => useKey(item.user ?? user, item.id)));
    const record = records.map(raw => parseRecord<SetupRecord>(raw)).find(candidate =>
        candidate?.target === workspaceId && !candidate.complete && candidate.contentApplied === true);
    if (!record) return [];
    const [seed] = await db.read(['seed:' + useKey(record.user, record.id)]);
    const snapshot = parseRecord<Snapshot>(seed);
    return snapshot ? requiredTemplatePluginIds(snapshot.setup) : [];
}
export function setupBusy(): never {
    throw createError({ statusCode: 409, statusMessage: 'Wait a moment, then select Create workspace again to resume setup.', data: { code: 'TEMPLATE_SETUP_BUSY' } });
}
export async function beginSetup(event: H3Event, user: string, slug: string, id: string,
    publication: Awaited<ReturnType<typeof published>>, terms?: string, firstWorkspace?: string) {
    const { db, source } = publication;
    const key = useKey(user, id);
    const pendingKey = 'pending:' + user;
    const [raw, pendingRaw, signup] = await db.read([key, pendingKey, 'signup:' + user]);
    const existing = parseRecord<SetupRecord>(raw);
    if (existing) return existing.id;
    const pending = parseRecord<PendingSetup[]>(pendingRaw) ?? [];
    const previous = pending.find(item => item.source === source);
    if (previous) return previous.id;
    if (firstWorkspace && signup) return null;
    const snapshot = parseRecord<Snapshot>(publication.value);
    if (!snapshot) throw createError({ statusCode: 404 });
    const record: SetupRecord = { id, user, slug, source, target: firstWorkspace ?? null, signup: !!firstWorkspace, ...(terms ? { terms } : {}), created: Date.now(), complete: false };
    const checks: Record<string, string | null> = { [key]: null, [pendingKey]: pendingRaw ?? null, ['pub:' + source]: publication.raw, ['block:' + source]: null };
    const set: Record<string, string> = {
        [key]: JSON.stringify(record), ['seed:' + key]: JSON.stringify(freezeSetup(snapshot)),
        [pendingKey]: JSON.stringify([...pending, { id, source, slug }]),
    };
    if (firstWorkspace) {
        checks['signup:' + user] = null;
        set['signup:' + user] = JSON.stringify({ id, creator: snapshot.official ? null : snapshot.creator });
    }
    if (!await db.commit({ checks, set })) setupBusy();
    return id;
}

export async function claimSetup(event: H3Event, user: string, id: string) {
    const db = templateStore(event), key = useKey(user, id), lock = 'lease:' + key;
    const [previous, raw, seed] = await db.read([lock, key, 'seed:' + key]);
    const record = parseRecord<SetupRecord>(raw);
    if (!record) throw createError({ statusCode: 404 });
    const lease = JSON.stringify({ token: randomUUID(), expires: Date.now() + 300_000 });
    if ((parseRecord<{ expires: number }>(previous)?.expires ?? 0) > Date.now()
        || !await db.commit({ checks: { [lock]: previous ?? null, [key]: raw! }, set: { [lock]: lease } })) setupBusy();
    return {
        record, snapshot: parseRecord<Snapshot>(seed),
        async save(next: Partial<Pick<SetupRecord, 'target' | 'prepared' | 'contentApplied'>>) {
            Object.assign(record, next);
            if (!await db.commit({ checks: { [lock]: lease }, set: { [key]: JSON.stringify(record) } })) setupBusy();
        },
        async finish(warnings: string[]) {
            const completed = JSON.stringify({ ...record, complete: true, warnings });
            if (record.siteDefault && record.target) {
                if (!await db.commit({
                    checks: { [lock]: lease },
                    set: { [key]: completed, ['seed:' + key]: null, [defaultSetupKey(record.target)]: null },
                })) setupBusy();
                return;
            }
            await close({ [key]: completed }, ['created:' + record.source, ...(record.signup ? ['signups:' + record.source] : [])]);
        },
        async restart() {
            if (record.siteDefault) unavailable();
            // Keep the request and lease while replacing the target so another tab cannot start a second setup.
            try {
                const publication = await published(event, record.slug, 'setup');
                const snapshot = parseRecord<Snapshot>(publication.value);
                if (publication.source !== record.source || !snapshot) unavailable();
                const next = { ...record, target: null, prepared: false, contentApplied: false };
                const frozen = freezeSetup(snapshot);
                if (!await db.commit({
                    checks: { [lock]: lease, ['pub:' + record.source]: publication.raw, ['block:' + record.source]: null },
                    set: { [key]: JSON.stringify(next), ['seed:' + key]: JSON.stringify(frozen) },
                })) setupBusy();
                Object.assign(record, next);
                return frozen;
            } catch (error) {
                if (isError(error) && error.statusCode === 404) await close({ [key]: null, [lock]: null });
                throw error;
            }
        },
        release: () => db.commit({ checks: { [lock]: lease }, set: { [lock]: null } }),
    };
    async function close(set: Record<string, string | null>, increment: string[] = []) {
        const pendingKey = 'pending:' + user;
        for (let attempt = 0; attempt < 4; attempt++) {
            const [raw] = await db.read([pendingKey]);
            const pending = parseRecord<PendingSetup[]>(raw) ?? [];
            if (await db.commit({
                checks: { [lock]: lease, [pendingKey]: raw ?? null },
                set: { ...set, ['seed:' + key]: null, [pendingKey]: JSON.stringify(pending.filter(item => item.id !== id)) },
                increment,
            })) return;
        }
        setupBusy();
    }
}
