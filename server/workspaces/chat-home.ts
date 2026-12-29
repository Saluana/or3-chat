import { isUtf8 } from 'node:buffer';
import { createError, type H3Event } from 'h3';
import { z } from 'zod';
import type { SessionContext } from '~/core/hooks/hook-types';
import {
    WorkspaceHomeLayoutSchema,
    workspaceHomeAssetIds,
    generatedAssetIds,
    workspaceHomeMaxBytes,
} from '~~/shared/workspace-chat-home/schema';
import {
    workspaceHomeMaxArtworkBytes,
    workspaceHomeMaxArtworkUploads,
    type WorkspaceHomeSettings,
} from '~~/shared/workspace-chat-home/settings';
import { getWorkspaceSettingsStore } from '../admin/stores/registry';
import { can } from '../auth/can';
import { getActiveStorageGatewayAdapter } from '../storage/gateway/registry';
import type { TemplateMediaStorage } from '../storage/gateway/types';
import { isStorageEnabled } from '../utils/storage/is-storage-enabled';

const key = 'chat.home';
const revision = z.number().int().nonnegative();
const assetId = z.uuid();
const mime = z.enum(['image/webp', 'image/png', 'image/gif', 'text/plain']);
const asset = z.strictObject({ provider: z.string(), id: z.string(), mime });
const record = z.strictObject({
    version: z.literal(1),
    revision,
    layout: WorkspaceHomeLayoutSchema.nullable(),
    assets: z.record(assetId, asset),
});
type RecordValue = z.infer<typeof record>;
type StoredAsset = z.infer<typeof asset>;

const uploadLimit = 32 + Math.ceil(workspaceHomeMaxArtworkBytes / 3) * 4;
export const workspaceHomeRequestBytes = workspaceHomeMaxBytes + workspaceHomeMaxArtworkUploads * (uploadLimit + 128) + 1024;
export const WorkspaceHomeWriteSchema = z.strictObject({
    workspaceId: z.string().min(1).max(256),
    revision,
    layout: WorkspaceHomeLayoutSchema.nullable(),
    uploads: z.array(z.strictObject({ id: assetId, data: z.string().max(uploadLimit) }))
        .max(workspaceHomeMaxArtworkUploads).default([]),
});

function unavailable() {
    return createError({ statusCode: 503, statusMessage: 'Workspace start screen settings are unavailable.' });
}

function conflict() {
    return createError({ statusCode: 409, statusMessage: 'The workspace start screen has changed. Reload the saved version.' });
}

function invalidArtwork() {
    return createError({ statusCode: 400, statusMessage: 'Use a valid, workspace-owned PNG, WebP or GIF image up to 1 MiB.' });
}

function mediaStore(event: H3Event) {
    if (!isStorageEnabled(event)) return null;
    const adapter = getActiveStorageGatewayAdapter();
    return adapter?.templateMedia ? { provider: adapter.id, store: adapter.templateMedia } : null;
}

function decodeAsset(data: string, widget: boolean) {
    if (widget) {
        const prefix = 'data:text/plain;base64,';
        const encoded = data.slice(prefix.length);
        const bytes = Buffer.from(encoded, 'base64');
        if (!data.startsWith(prefix) || !bytes.length || bytes.length > 65536 ||
            bytes.toString('base64') !== encoded || !isUtf8(bytes) || !bytes.toString().trim()) {
            throw createError({ statusCode: 400, statusMessage: 'Use a UTF-8 widget up to 64 KiB.' });
        }
        return { mime: 'text/plain' as const, bytes };
    }
    const match = /^data:(image\/(?:webp|png|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
    if (!match) throw invalidArtwork();
    const type = mime.parse(match[1]);
    const bytes = Buffer.from(match[2]!, 'base64');
    if (bytes.byteLength > workspaceHomeMaxArtworkBytes || bytes.toString('base64') !== match[2]) throw invalidArtwork();
    const valid = type === 'image/webp'
        ? bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
        : type === 'image/png'
        ? bytes.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452'
        : /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6));
    if (!valid) throw invalidArtwork();
    return { mime: type, bytes };
}

function parseRecord(raw: string | null): RecordValue {
    if (raw === null) return { version: 1, revision: 0, layout: null, assets: {} };
    try {
        const parsed = record.parse(JSON.parse(raw));
        const ids = parsed.layout ? workspaceHomeAssetIds(parsed.layout) : [];
        if (ids.length === Object.keys(parsed.assets).length && ids.every(id => Object.hasOwn(parsed.assets, id))) return parsed;
    } catch {
        throw unavailable();
    }
    throw unavailable();
}

// Layout validation bounds the fan-out to 32 unique assets. A slow or missing
// object must not hold up sign-in or suppress other widgets. Late reads never
// mutate the response, and omitted designs still have the authorized media route.
async function inlineDesigns(current: RecordValue, media: NonNullable<ReturnType<typeof mediaStore>>) {
    const ids = [...generatedAssetIds(current.layout)];
    if (!ids.length) return;
    const available = new Map<string, string>();
    const reads = ids.map(async id => {
        const asset = current.assets[id];
        if (!asset || asset.mime !== 'text/plain' || asset.provider !== media.provider) return;
        try {
            const bytes = await media.store.read(asset.id);
            if (bytes.byteLength > 65536 || !isUtf8(bytes)) return;
            const html = Buffer.from(bytes).toString('utf8');
            if (html.trim()) available.set(id, html);
        } catch { /* Leave this id for the media route. */ }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(reads), new Promise<void>(resolve => { timer = setTimeout(resolve, 250); })]);
    clearTimeout(timer);
    let remaining = 512 * 1024 - 2;
    const designs: Record<string, string> = {};
    for (const id of ids) {
        const html = available.get(id);
        if (!html) continue;
        const size = id.length + 4 + Buffer.byteLength(JSON.stringify(html));
        if (size > remaining) continue;
        designs[id] = html;
        remaining -= size;
    }
    return Object.keys(designs).length ? designs : undefined;
}

export async function readWorkspaceHome(event: H3Event, session: SessionContext, workspaceId: string,
    { includeDesigns = true } = {}): Promise<WorkspaceHomeSettings> {
    try {
        const settings = getWorkspaceSettingsStore(event);
        const current = parseRecord(await settings.get(workspaceId, key));
        const { revision, layout } = current;
        const canEdit = Boolean(settings.compareAndSet) && session.role === 'owner' && can(session, 'workspace.settings.manage', {
            kind: 'workspace', id: workspaceId,
        }).allowed;
        const userId = session.user?.id;
        const deliver = includeDesigns && session.authenticated && session.workspace?.id === workspaceId &&
            Object.values(current.assets).some(asset => asset.mime === 'text/plain');
        let media: ReturnType<typeof mediaStore> = null;
        if (canEdit || deliver) {
            try { media = mediaStore(event); }
            catch { /* A storage outage must not hide the rest of Home. */ }
        }
        const result: WorkspaceHomeSettings = { revision, layout, canEdit, canUploadArtwork: canEdit && !!media };
        if (deliver && userId && media) {
            const designs = await inlineDesigns(current, media);
            if (designs) {
                result.designs = designs;
                result.designScope = { userId, workspaceId, revision };
            }
        }
        return result;
    } catch {
        return { revision: 0, layout: null, canEdit: false, canUploadArtwork: false, readFailed: true };
    }
}

async function discardArtwork(store: TemplateMediaStorage, assets: Iterable<StoredAsset>) {
    for (const { id } of assets) {
        try { await store.remove(id); }
        catch (error) { console.warn('[workspace-home] Could not remove artwork', id, error); }
    }
}

/** `authorize` runs after artwork uploads, immediately before the saved layout changes. */
export async function writeWorkspaceHome(event: H3Event, input: z.output<typeof WorkspaceHomeWriteSchema>,
    authorize: () => Promise<void>): Promise<WorkspaceHomeSettings> {
    const { workspaceId, layout, uploads } = input;
    const settings = getWorkspaceSettingsStore(event);
    if (!settings.compareAndSet) {
        throw createError({ statusCode: 501, statusMessage: 'The current workspace provider does not support start screen publishing.' });
    }
    const raw = await settings.get(workspaceId, key);
    const previous = parseRecord(raw);
    if (previous.revision !== input.revision) throw conflict();

    const used = new Set(layout ? workspaceHomeAssetIds(layout) : []);
    const widgets = generatedAssetIds(layout);
    const pending = new Map<string, ReturnType<typeof decodeAsset>>();
    for (const { id, data } of uploads) {
        if (!used.has(id) || pending.has(id)) throw invalidArtwork();
        pending.set(id, decodeAsset(data, widgets.has(id)));
    }
    const assets: Record<string, StoredAsset> = {};
    for (const id of used) {
        const existing = previous.assets[id];
        if (existing) {
            if (widgets.has(id) !== (existing.mime === 'text/plain')) throw invalidArtwork();
            assets[id] = existing;
            pending.delete(id);
        } else if (!pending.has(id)) throw invalidArtwork();
    }

    const media = mediaStore(event);
    if (pending.size && !media) {
        throw createError({ statusCode: 503, statusMessage: 'Artwork uploads need a compatible workspace storage provider.' });
    }
    const retired = Object.entries(previous.assets)
        .filter(([id]) => !used.has(id))
        .map(([, stored]) => stored);
    // Storage that is switched off may come back, so keep its objects referenced until it does.
    // Objects in a provider the workspace has moved away from cannot be reached and are not blocked on.
    if (retired.length && !media) {
        throw createError({ statusCode: 503, statusMessage: 'Removing artwork needs workspace storage.' });
    }
    const staged: StoredAsset[] = [];
    try {
        if (media) {
            for (const [id, image] of pending) {
                const stored = { provider: media.provider, id: await media.store.put(image.bytes, image.mime), mime: image.mime };
                staged.push(stored);
                assets[id] = stored;
            }
        }
        await authorize();
    } catch (error) {
        if (media) await discardArtwork(media.store, staged);
        throw error;
    }
    const next = { version: 1, revision: previous.revision + 1, layout, assets } satisfies RecordValue;
    const encoded = JSON.stringify(next);
    let committed: boolean;
    try {
        committed = await settings.compareAndSet(workspaceId, key, raw, encoded);
    } catch (error) {
        // A lost acknowledgement can follow a successful remote write. Only
        // claim success for an exact match, and never clean up uncertain writes.
        if (await settings.get(workspaceId, key).catch(() => null) !== encoded) throw error;
        committed = true;
    }
    if (!committed) {
        // A retry can report a conflict after the first attempt committed.
        // A newer edit may already have reused some of our staged objects.
        const current = await settings.get(workspaceId, key);
        if (current !== encoded) {
            if (media && staged.length) {
                const live = Object.values(parseRecord(current).assets);
                await discardArtwork(media.store, staged.filter(asset =>
                    !live.some(other => asset.provider === other.provider && asset.id === other.id)));
            }
            throw conflict();
        }
    }
    if (media) await discardArtwork(media.store, retired.filter(stored => stored.provider === media.provider));
    return { revision: next.revision, layout, canEdit: true, canUploadArtwork: Boolean(media) };
}

export async function readWorkspaceHomeArtwork(event: H3Event, workspaceId: string, id: string | undefined) {
    const parsed = assetId.safeParse(id);
    const notFound = () => createError({ statusCode: 404, statusMessage: 'Artwork is unavailable.' });
    if (!parsed.success) throw notFound();
    const current = parseRecord(await getWorkspaceSettingsStore(event).get(workspaceId, key));
    const image = current.assets[parsed.data];
    const media = mediaStore(event);
    if (!image || !media || image.provider !== media.provider) throw notFound();
    try {
        return { bytes: Buffer.from(await media.store.read(image.id)), mime: image.mime };
    } catch {
        throw notFound();
    }
}
