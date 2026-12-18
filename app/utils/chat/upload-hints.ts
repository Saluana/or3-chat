import { uploadRef, uploadHashes, type UploadRow } from '~~/shared/chat/upload-references';
import type { WorkspaceOperationScope } from './workspace-access';

type Info = { name?: string; mime_type?: string; width?: number | null; height?: number | null };
type Row = UploadRow & { data?: unknown };

function snapshot(info: Info) {
    let name = typeof info.name === 'string' ? info.name.split(/[\\/]/).pop()!
        .replace(/[\[\]\u0000-\u001f\u007f\u200e\u200f\u061c\u2028-\u202e\u2066-\u2069]/gu, '') : '';
    while (/(?:upload|attachment|latest):/i.test(name)) name = name.replace(/(?:upload|attachment|latest):/gi, '');
    name = name.slice(0, 80);
    const mime_type = typeof info.mime_type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]{1,80}$/i.test(info.mime_type)
        ? info.mime_type : 'application/octet-stream';
    const { width, height } = info;
    return { name, mime_type, ...(Number.isSafeInteger(width) && Number.isSafeInteger(height) && width! > 0 && height! > 0
        ? { width, height } : {}) };
}

// Store the original label, not a mutable Files title. Never use provider
// text, display metadata, or a historical file ID as a permission grant.
export async function prepareUploadHints(threadId: string, db: WorkspaceOperationScope['db'],
    history: readonly Row[], currentHashes: string[], includeHints = true) {
    const hints = new Map<string, string>();
    const rows = includeHints ? history.map(row => ({ row, hashes: uploadHashes(row, threadId) })).filter(item => item.hashes.length) : [];
    const pending = new Set(currentHashes);
    for (const { row, hashes } of rows) {
        if (!Array.isArray((row.data as { upload_info?: unknown } | null)?.upload_info))
            for (const hash of hashes) pending.add(hash);
    }
    const hashes = [...pending];
    const metadata = hashes.length ? await db.file_meta.bulkGet(hashes) : [];
    const live = new Map(hashes.map((hash, i) => [hash, metadata[i]]));
    const current = currentHashes.map(hash => {
        const meta = live.get(hash);
        return meta && !meta.deleted ? snapshot(meta) : null;
    });
    if (!includeHints) return { hints, current, hint: '' };
    async function label(files: string[], saved: unknown, currentTurn: boolean) {
        const lines = await Promise.all(files.map(async (hash, i) => {
            const info = Array.isArray(saved) ? saved[i] as Info & { deleted?: unknown } | null : live.get(hash);
            if (!info || typeof info !== 'object' || info.deleted) return '';
            const { name, mime_type, width, height } = snapshot(info);
            const kind = mime_type === 'application/pdf' ? 'pdf' : mime_type.split('/')[0];
            const size = width && height ? ' ' + width + 'x' + height : '';
            return '[' + kind + (currentTurn ? ' attachment:' + (i + 1) : '') + ' ' + await uploadRef(threadId, hash) +
                ' ' + mime_type + size + (name ? ' ' + JSON.stringify(name) : '') + ']';
        }));
        return lines.filter(Boolean).join('\n');
    }
    await Promise.all(rows.map(async ({ row, hashes }) => {
        hints.set(row.id, await label(hashes, (row.data as { upload_info?: unknown } | null)?.upload_info, false));
    }));
    return { hints, current, hint: await label(currentHashes, current, true) };
}
