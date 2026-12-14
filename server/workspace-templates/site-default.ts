import { randomUUID } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { freezeSetup, parseRecord, published, templateStore, type PublicationRecord, type Snapshot } from './store';
import { defaultSetupKey, useKey, type SetupRecord } from './setup';

const settingKey = 'site:default-template';
interface Selection {
    source: string;
    slug: string;
    title: string;
    revision: string;
}

async function current(event: H3Event) {
    const db = templateStore(event);
    const [saved] = await db.read([settingKey]);
    const selection = parseRecord<Selection>(saved);
    if (!selection) return null;
    const { source, slug, revision } = selection;
    const [raw, blocked, holder] = await db.read(['pub:' + source, 'block:' + source, 'slug:' + slug]);
    const publication = parseRecord<PublicationRecord>(raw);
    const available = !blocked && holder === source && publication?.live && publication.slug === slug &&
        await db.workspaceIsLive(source);
    const status = !available ? 'unavailable' : publication.revision !== revision ? 'changed' : 'active';
    return { selection, status, saved: saved!, raw: raw! } as const;
}

export async function readSiteDefault(event: H3Event) {
    const result = await current(event);
    return result ? { ...result.selection, status: result.status } : null;
}

export async function reviewTemplate(event: H3Event, slug: string) {
    const { source, record, value, raw } = await published(event, slug, 'setup');
    const snapshot = parseRecord<Snapshot>(value);
    if (!snapshot || snapshot.workspaceId !== source || snapshot.slug !== slug)
        throw createError({ statusCode: 409, statusMessage: 'This template is unavailable.' });
    const selection: Selection = { source, slug, title: snapshot.page.title, revision: record.revision };
    return { selection, snapshot, raw };
}

export async function saveSiteDefault(event: H3Event, expected: string | null, next: { slug: string; revision: string } | null) {
    const db = templateStore(event);
    const [saved] = await db.read([settingKey]);
    const conflict = () => createError({ statusCode: 409, statusMessage: 'The template or site default changed. Reload and review it again.' });
    if ((parseRecord<Selection>(saved)?.revision ?? null) !== expected) throw conflict();
    const checks: Record<string, string | null> = { [settingKey]: saved ?? null };
    let selection: Selection | null = null;
    if (next) {
        const reviewed = await reviewTemplate(event, next.slug);
        if (reviewed.selection.revision !== next.revision) throw conflict();
        selection = reviewed.selection;
        checks['pub:' + selection.source] = reviewed.raw;
        checks['block:' + selection.source] = null;
        checks['slug:' + selection.slug] = selection.source;
    }
    if (!await db.commit({ checks, set: { [settingKey]: selection ? JSON.stringify(selection) : null } })) throw conflict();
    return selection ? { ...selection, status: 'active' as const } : null;
}

/** Keep these separate from link intents. One owner can have several new workspaces awaiting first open. */
export async function assignSiteDefault(event: H3Event, user: string, target: string) {
    const result = await current(event);
    if (result?.status !== 'active') return false;
    const { selection: { source, slug }, saved, raw } = result;
    const db = templateStore(event);
    const [value] = await db.read(['setup:' + source]);
    const snapshot = parseRecord<Snapshot>(value);
    if (!snapshot || snapshot.workspaceId !== source || snapshot.slug !== slug) return false;
    const id = randomUUID();
    const key = useKey(user, id);
    const pending = defaultSetupKey(target);
    // The new workspace already has its own name and description. No referral or Shop acceptance.
    const record: SetupRecord = {
        id, user, target, source, slug, created: Date.now(), complete: false,
        signup: false, prepared: true, siteDefault: true,
    };
    return db.commit({
        checks: {
            [settingKey]: saved, ['pub:' + source]: raw, ['block:' + source]: null, ['slug:' + slug]: source,
            [pending]: null, [key]: null,
        },
        set: {
            [pending]: JSON.stringify({ id, user, slug, source }),
            [key]: JSON.stringify(record),
            ['seed:' + key]: JSON.stringify(freezeSetup(snapshot)),
        },
    });
}
