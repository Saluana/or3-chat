import { sha256Hex } from '../runtime-crypto';

// A provider-visible label is never authority. Recompute it from the verified
// message's file hashes, inside the originating conversation, on every use.
export async function uploadRef(threadId: string, hash: string) {
    return 'upload:' + (await sha256Hex(JSON.stringify(['upload-v1', threadId, hash]))).slice(0, 12);
}

export const uploadPattern = /^upload:[a-f0-9]{12}$/;

export type UploadRow = {
    id: string; thread_id: string; role: string; deleted?: unknown; pending?: unknown; file_hashes?: unknown;
};

export function uploadHashes(row: UploadRow, threadId: string): string[] {
    if (row.thread_id !== threadId || row.role !== 'user' || row.deleted || row.pending || !row.file_hashes) return [];
    try {
        const list: unknown = typeof row.file_hashes === 'string' ? JSON.parse(row.file_hashes) : row.file_hashes;
        return Array.isArray(list) && list.every(value => typeof value === 'string' &&
            /^(?:sha256:[0-9a-f]{64}|(?:md5:)?[0-9a-f]{32})$/.test(value)) ? list : [];
    } catch { return []; }
}

export async function uploadIndex(threadId: string, hashes: Iterable<string>) {
    const index = new Map<string, string | null>();
    await Promise.all([...new Set(hashes)].map(async hash => {
        const ref = await uploadRef(threadId, hash);
        index.set(ref, index.has(ref) ? null : hash);
    }));
    return index;
}

// Never guess between several uploads, or shift a stale position onto a
// different file. Explicit labels remain usable after more uploads.
export async function resolveUploads(threadId: string, rows: readonly UploadRow[], current: readonly string[]) {
    const groups = rows.map(row => uploadHashes(row, threadId)).filter(group => group.length);
    const index = await uploadIndex(threadId, [...groups.flat(), ...current]);
    const latest = current.length ? current : groups.at(-1);
    if (latest?.length === 1) index.set('latest:upload', latest[0]!);
    if (!current.length && groups.length === 1 && groups[0]!.length === 1)
        index.set('attachment:1', groups[0]![0]!);
    return index;
}
