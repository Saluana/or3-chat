import { createHash } from 'node:crypto';
import { createError, getHeader, getQuery, getRouterParam, setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import { getActiveStorageGatewayAdapter } from '../storage/gateway/registry';
import { templateSlug } from '../../shared/workspace-templates/schema';
import { readBounded } from '../../shared/files/read-bounded';
import { requireTemplateHost } from './access';
import { published, unavailable, type MediaRef, type PublicationRecord } from './store';
import type { PublicTemplatePage, TemplatePage } from '../../shared/workspace-templates/schema';

export function mapTemplateMedia<T extends TemplatePage | PublicTemplatePage>(page: T, url: (key: string, data: string) => string): T {
    const icon = (value: string | undefined, key: string) =>
        value && !value.startsWith('i-') ? url(key, value) : value;
    return {
        ...page,
        cover: page.cover && url('cover', page.cover),
        icon: icon(page.icon, 'icon'),
        sections: page.sections.map((section) => {
            const key = 'section-' + section.id;
            if (section.type === 'media') return { ...section, image: url(key, section.image) };
            if (section.type === 'gallery') return {
                ...section,
                items: section.items.map((item, i) => ({ ...item, image: url(key + '.' + i, item.image) })),
            };
            if (section.type === 'features') return {
                ...section,
                items: section.items.map((item, i) => ({ ...item, icon: icon(item.icon, key + '.' + i) })),
            };
            return section;
        }),
    };
}

function mediaStorage() {
    const storage = getActiveStorageGatewayAdapter()?.templateMedia;
    if (!storage) throw createError({ statusCode: 503, statusMessage: 'Update the storage provider to publish template images.' });
    return storage;
}

export async function prepareMedia(page: TemplatePage, previous: PublicationRecord | null) {
    const slots: Record<string, string> = {};
    const media: Record<string, MediaRef> = {};
    const uploads = new Map<string, { bytes: Buffer; mime: string }>();
    const stored = mapTemplateMedia(page, (slot, image) => {
        const mime = image.startsWith('data:image/gif;') ? 'image/gif' : 'image/webp';
        const bytes = Buffer.from(image.slice(image.indexOf(',') + 1), 'base64');
        const valid = mime === 'image/gif' ? /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6)) :
            bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
        if (!valid) throw createError({ statusCode: 400, statusMessage: 'Choose a valid WebP or GIF image.' });
        const digest = createHash('sha256').update(bytes).digest('hex');
        slots[slot] = digest;
        const existing = previous?.media[digest];
        if (existing) media[digest] = existing;
        else uploads.set(digest, { bytes, mime });
        return digest;
    });
    const staged: MediaRef[] = [];
    try {
        for (const [digest, { bytes, mime }] of uploads) {
            const ref = { id: await mediaStorage().put(bytes, mime), mime, sizeBytes: bytes.byteLength };
            staged.push(ref);
            media[digest] = ref;
        }
    } catch (error) {
        await discardMedia(staged);
        throw error;
    }
    return { page: stored, media, slots, staged };
}
export async function discardMedia(refs: MediaRef[]) {
    for (const ref of refs) {
        try { await mediaStorage().remove(ref.id); }
        catch (error) { console.warn('[templates] Could not remove unreferenced image', ref.id, error); }
    }
}
export async function editorMedia(page: TemplatePage, record: PublicationRecord) {
    const needed = new Set<string>();
    mapTemplateMedia(page, (_, digest) => {
        needed.add(digest);
        return digest;
    });
    const data = new Map(await readBounded([...needed], async digest => {
        const ref = Object.hasOwn(record.media, digest) && record.media[digest];
        if (!ref) unavailable();
        const bytes = await mediaStorage().read(ref.id);
        return [digest, 'data:' + ref.mime + ';base64,' + Buffer.from(bytes).toString('base64')] as const;
    }));
    return mapTemplateMedia(page, (_, digest) => data.get(digest)!);
}

export async function serveMedia(event: H3Event, slot: string | undefined) {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success || !slot) unavailable();
    const { record } = await published(event, slug.data);
    const digest = Object.hasOwn(record.slots, slot) && record.slots[slot];
    const version = getQuery(event).v;
    if (!digest || (version !== undefined && version !== digest)) unavailable();
    const ref = record.media[digest];
    if (!ref) unavailable();
    const etag = '"' + digest + '"';
    setResponseHeader(event, 'ETag', etag);
    setResponseHeader(event, 'Cache-Control', 'public, no-cache');
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    const matches = getHeader(event, 'if-none-match')?.split(',').some(tag => {
        const candidate = tag.trim().replace(/^W\//, '');
        return candidate === '*' || candidate === etag;
    });
    if (matches) { setResponseStatus(event, 304); return; }
    setResponseHeader(event, 'Content-Type', ref.mime);
    return Buffer.from(await mediaStorage().read(ref.id));
}
