import type { FileMeta } from '../../schema';

export function imageMeta(hash: string, overrides: Partial<FileMeta> = {}): FileMeta {
    return {
        hash,
        name: `${hash}.png`,
        mime_type: 'image/png',
        kind: 'image',
        size_bytes: 100,
        ref_count: 0,
        created_at: 1,
        updated_at: 1,
        deleted: false,
        clock: 1,
        ...overrides,
    };
}

export function baseMeta({ hash, ...overrides }: Partial<FileMeta> & Pick<FileMeta, 'hash'>, refCount = 0) {
    return imageMeta(hash, {
        name: 'Image', size_bytes: 0, width: 1, height: 1, clock: 0,
        page_count: undefined, ref_count: refCount, ...overrides,
    });
}
