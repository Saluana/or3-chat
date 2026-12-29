import { createError, type H3Event } from 'h3';
import { createHash } from 'node:crypto';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';

function normalizeDownloadHash(value: string): string | null {
    const normalized = value.trim().toLowerCase();
    if (/^sha256:[0-9a-f]{64}$/.test(normalized)) return normalized;
    if (/^[0-9a-f]{64}$/.test(normalized)) return `sha256:${normalized}`;
    if (/^md5:[0-9a-f]{32}$/.test(normalized)) return normalized;
    if (/^[0-9a-f]{32}$/.test(normalized)) return `md5:${normalized}`;
    return null;
}

export async function resolveLiveStorageId(
    event: H3Event,
    workspaceId: string,
    hash: string,
): Promise<{
    hash: string;
    storageId: string;
    sizeBytes: number;
    mimeType?: string;
    name?: string;
    fileKind?: 'image' | 'pdf' | 'file';
}> {
    const canonicalHash = normalizeDownloadHash(hash);
    if (!canonicalHash) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid request' });
    }

    const syncAdapter = getActiveSyncGatewayAdapter();
    if (!syncAdapter?.queryCanonicalStorage) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Storage authorization is not available',
        });
    }

    const page = await syncAdapter.queryCanonicalStorage(event, {
        scope: { workspaceId },
        kind: 'live_metadata',
        hash: canonicalHash,
        limit: 1,
    });
    if (page.hasMore && !page.nextCursor) {
        throw createError({
            statusCode: 502,
            statusMessage: 'Storage authorization provider returned an invalid page',
        });
    }

    const record = page.items.find((item) => {
        if (item.kind !== 'metadata' || typeof item.storageId !== 'string') {
            return false;
        }
        if ((item as { deleted?: unknown }).deleted === true) return false;
        const recordHash = normalizeDownloadHash(item.hash);
        return recordHash === canonicalHash && item.storageId.trim().length > 0;
    });
    if (!record || record.kind !== 'metadata' || !record.storageId) {
        // Keep missing, deleted, pending, and cross-workspace hashes
        // indistinguishable to callers.
        throw createError({ statusCode: 404, statusMessage: 'File not found' });
    }

    return {
        hash: canonicalHash,
        sizeBytes: record.sizeBytes,
        storageId: record.storageId.trim(),
        ...(typeof record.mimeType === 'string' ? { mimeType: record.mimeType } : {}),
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
        ...(record.fileKind ? { fileKind: record.fileKind } : {}),
    };
}

export async function readVerifiedOriginal(response: Response, sizeBytes: number, hash: string) {
    if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw createError({ statusCode: 404, statusMessage: 'Cloud attachment unavailable' });
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    let completed = false;
    const digest = createHash('sha256');
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                completed = true;
                break;
            }
            length += value.byteLength;
            if (length > sizeBytes) {
                throw createError({ statusCode: 409, statusMessage: 'Cloud attachment size mismatch' });
            }
            digest.update(value);
            chunks.push(Buffer.from(value));
        }
    } finally {
        if (!completed) await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
    if (length !== sizeBytes || digest.digest('hex') !== hash.slice(7))
        throw createError({ statusCode: 409, statusMessage: 'Cloud attachment integrity mismatch' });
    return Buffer.concat(chunks, length);
}
