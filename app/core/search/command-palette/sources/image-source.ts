import type { Or3DB } from '~/db/client';
import { listImagePage, type ImageIndexedCursor } from '~/db/files-select';
import type { FileMeta } from '~/db/schema';
import {
    classifyFileKind,
    isSupportedRasterMimeType,
} from '~~/shared/files/file-kind';
import {
    CORE_PALETTE_CATEGORIES,
    type PalettePreview,
    type PalettePreviewContext,
    type PaletteResource,
    type PaletteSearchSource,
} from '../types';

function category() {
    return CORE_PALETTE_CATEGORIES.find((c) => c.id === 'image')!;
}

export function isImageFileMeta(meta: Omit<FileMeta, 'kind' | 'mime_type'> & { kind?: FileMeta['kind']; mime_type?: string }): boolean {
    const kind = meta.kind ?? classifyFileKind(meta.mime_type ?? '');
    return !meta.deleted &&
        kind === 'image' &&
        isSupportedRasterMimeType(meta.mime_type ?? '');
}

export function createImagePaletteSource(): PaletteSearchSource {
    return {
        id: 'image',
        label: 'Images',
        category: category(),
        order: 60,
        async load(context) {
            context.signal?.throwIfAborted();
            const db = (await context.getDb()) as Or3DB;
            const resources: PaletteResource[] = [];
            let cursor: ImageIndexedCursor | null = null;
            do {
                context.signal?.throwIfAborted();
                const page = await listImagePage({ state: 'active', sort: 'newest', limit: 250, cursor }, db);
                context.signal?.throwIfAborted();
                resources.push(...page.items.map(fileMetaToResource));
                cursor = page.nextCursor;
            } while (cursor);
            return resources;
        },
        async loadRecords(context, recordIds) {
            context.signal?.throwIfAborted();
            const db = await context.getDb() as Or3DB;
            const ids = [...new Set(recordIds)];
            const resources: PaletteResource[] = [];
            const removedKeys: string[] = [];
            for (let start = 0; start < ids.length; start += 250) {
                context.signal?.throwIfAborted();
                const rows = await db.file_meta.bulkGet(ids.slice(start, start + 250));
                context.signal?.throwIfAborted();
                rows.forEach((row, i) => {
                    if (row && isImageFileMeta(row)) resources.push(fileMetaToResource(row));
                    else removedKeys.push('image:' + ids[start + i]);
                });
            }
            return { resources, removedKeys };
        },
        async hydratePreview(resource, context) {
            return hydrateImagePreview(resource, context);
        },
    };
}

export function fileMetaToResource(meta: FileMeta): PaletteResource {
    const keywords = [
        meta.name,
        meta.mime_type,
        meta.kind,
        meta.width != null && meta.height != null
            ? `${meta.width}x${meta.height}`
            : '',
    ].filter(Boolean);
    return {
        key: `image:${meta.hash}`,
        sourceId: 'image',
        categoryId: 'image',
        recordId: meta.hash,
        title: meta.name || meta.hash.slice(0, 8),
        subtitle: meta.mime_type,
        keywords,
        updatedAt: meta.updated_at,
        revision: `${meta.clock}:${meta.updated_at}:${meta.name}:${meta.mime_type}:${meta.width}x${meta.height}`,
        icon: 'i-lucide-image',
        primaryAction: {
            id: `image:open:${meta.hash}`,
            label: 'Open image',
            target: { kind: 'image', hash: meta.hash },
        },
        secondaryActions: [],
        metadata: {
            mime_type: meta.mime_type,
            kind: meta.kind,
            width: meta.width ?? null,
            height: meta.height ?? null,
            size_bytes: meta.size_bytes,
        },
    };
}

export async function hydrateImagePreview(
    resource: PaletteResource,
    context: PalettePreviewContext
): Promise<PalettePreview> {
    const db = (await context.getDb()) as Or3DB;
    try {
        context.signal?.throwIfAborted();
        const [{ allowThumbnailDownload, imagePreview }, { getFileBlob }] = await Promise.all([
            import('~/utils/files/image-previews'), import('~/db/files'),
        ]);
        const hash = resource.recordId;
        const blob = await imagePreview(hash, 480, async () => {
            const meta = await db.file_meta.get(hash);
            if (!meta || !isImageFileMeta(meta) || context.signal?.aborted) return;
            return getFileBlob(hash, db, { localOnly: !allowThumbnailDownload(meta.size_bytes) });
        },
            { db, signal: context.signal });
        if (!blob) {
            const meta = await db.file_meta.get(hash);
            const remote = !context.signal?.aborted && !!meta?.storage_id && isImageFileMeta(meta);
            return {
                title: resource.title,
                categoryId: 'image',
                metadata: resource.metadata,
                unavailable: !remote,
                description: remote ? 'Open this image while online to load the original.' : undefined,
            };
        }
        if (context.signal?.aborted) {
            return {
                title: resource.title,
                categoryId: 'image',
                unavailable: true,
            };
        }
        const objectUrl = URL.createObjectURL(blob);
        return {
            title: resource.title,
            categoryId: 'image',
            metadata: resource.metadata,
            imageObjectUrl: objectUrl,
            cleanup: () => {
                URL.revokeObjectURL(objectUrl);
            },
        };
    } catch {
        return {
            title: resource.title,
            categoryId: 'image',
            metadata: resource.metadata,
            unavailable: true,
        };
    }
}
