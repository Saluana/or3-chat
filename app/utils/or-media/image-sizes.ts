import { getFileMeta } from '~/db/files';
import { resultRecord } from '~/utils/chat/portable-result-card';
import { mediaKindForTool } from '~~/shared/or-media/registry';

type Size = { width: number; height: number };
type Row = { toolCalls?: readonly { name: string; status: string; result?: string }[] };

// A saved file's id is derived from its bytes, so its size never goes stale.
// Only geometry is kept, and only in memory.
const sizes = new Map<string, Size>();
const prefix = 'workspace-file-';

export function imageSizeOf(file?: { width?: number; height?: number } | null): Size | undefined {
    const { width = 0, height = 0 } = file ?? {};
    return width > 0 && height > 0 && Number.isSafeInteger(width) && Number.isSafeInteger(height)
        ? { width, height } : undefined;
}

export function rememberImageSize(fileId: string, size: Size) {
    sizes.delete(fileId);
    if (sizes.size >= 500) sizes.delete(sizes.keys().next().value!);
    sizes.set(fileId, size);
}

export const knownImageSize = (fileId: string) => sizes.get(fileId);

/** Learn saved image sizes ahead of the viewport so a card mounts at its true height. */
export async function warmImageSizes(rows: readonly Row[], range: { startIndex: number; endIndex: number }) {
    const ids = new Set<string>();
    for (const row of rows.slice(Math.max(0, range.startIndex), range.endIndex + 1)) {
        for (const call of row.toolCalls ?? []) {
            if (call.status !== 'complete' || !call.result || mediaKindForTool(call.name) !== 'image') continue;
            try {
                const id = resultRecord(JSON.parse(call.result)).fileId;
                if (typeof id === 'string' && id.startsWith(prefix) && !sizes.has(id)) ids.add(id);
            } catch { /* The card reports an unreadable result itself. */ }
        }
    }
    await Promise.all([...ids].map(async id => {
        const size = imageSizeOf(await getFileMeta(id.slice(prefix.length).replace('-', ':')).catch(() => undefined));
        if (size) rememberImageSize(id, size);
    }));
}
