import { createHash } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { getAdminStoreProvider } from '../admin/stores/registry';
import type { Publication } from '../../shared/workspace-templates/schema';

/** Signup intent cookie; lives here so session resolution can check it without loading setup code. */
export const TEMPLATE_INTENT = 'or3_template_intent';

export interface Snapshot extends Publication {
    creator: string;
    official: boolean;
    pluginNames?: Record<string, string>;
    services: Array<{ name: string; url: string; signIn: 'none' | 'members' }>;
}
export interface TemplateUse {
    id: string;
    user: string;
    target: string | null;
    snapshot: Snapshot;
    created: number;
    complete: boolean;
    signup: boolean;
    /** Fingerprint of the plugin terms the person saw. */
    terms?: string;
    warnings?: string[];
}
export interface MediaRef { id: string; mime: string; sizeBytes: number }
export interface PublicationRecord {
    slug: string;
    live: boolean;
    official: boolean;
    revision: string;
    intentKey: string;
    slots: Record<string, string>;
    media: Record<string, MediaRef>;
}

export function templateStore(event: H3Event) {
    const config = useRuntimeConfig(event);
    const provider = getAdminStoreProvider(config.sync.provider || config.public.sync.provider);
    const store = provider?.createWorkspaceTemplateStore?.(event);
    if (!store) throw createError({ statusCode: 503, statusMessage: 'Update the sync provider to use workspace templates.' });
    return store;
}
export function parseRecord<T>(raw: string | null | undefined): T | null {
    return raw ? JSON.parse(raw) as T : null;
}
export function templateLinkSuffix(workspace: string, official: boolean) {
    return official ? '' : '-' + createHash('sha256').update(workspace).digest('hex').slice(0, 8);
}
export function unavailable(): never {
    throw createError({ statusCode: 404, statusMessage: 'Ask the person who shared this template for a current link.' });
}
/** Resolve and recheck the slug against the same snapshot as moderation and the requested payload. */
export async function published(event: H3Event, slug: string, field?: 'page' | 'setup') {
    const db = templateStore(event);
    const [source] = await db.read(['slug:' + slug]);
    if (!source) unavailable();
    const keys = ['pub:' + source, 'block:' + source];
    if (field) keys.push(field + ':' + source);
    const [raw, blocked, value] = await db.read(keys);
    const record = parseRecord<PublicationRecord>(raw);
    if (blocked || !record?.live || record.slug !== slug || !await db.workspaceIsLive(source)) unavailable();
    return { db, source, raw: raw!, record, value };
}
export async function templateStats(event: H3Event, source: string) {
    const [views, starts, created, signups] = await templateStore(event).read(
        ['views', 'starts', 'created', 'signups'].map(field => field + ':' + source),
    );
    return { views: Number(views), starts: Number(starts), created: Number(created), signups: Number(signups) };
}
export function freezeSetup(snapshot: Snapshot): Snapshot {
    return { ...snapshot, page: { title: snapshot.page.title, byline: '', headline: '', intro: '', cover: null, sections: [] } };
}

export function templateHostEnabled(event: H3Event) {
    const config = useRuntimeConfig(event);
    return !!(config.public.ssrAuthEnabled && getAdminStoreProvider(config.sync.provider || config.public.sync.provider)?.createWorkspaceTemplateStore);
}
