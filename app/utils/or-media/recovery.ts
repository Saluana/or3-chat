import { shallowReactive } from 'vue';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';

// A restored transcript can still say "running" after the original page is gone.
const active = shallowReactive(new Set<string>());
export const isActive = (key: string) => active.has(key);
export async function withActiveJob<T>(key: string, run: () => Promise<T>) {
    if (active.has(key)) throw new Error('This job is already being retrieved.');
    active.add(key);
    try { return await run(); }
    finally { active.delete(key); }
}

// Never persist unsaved bytes in chat or web storage. Retain only the latest
// storage failure, for a short window and in the originating workspace session.
const unsaved = shallowReactive(new Map<string, { file: File; generation: number }>());
let expiry: ReturnType<typeof setTimeout> | undefined;
export function retainUnsaved(scope: WorkspaceOperationScope, key: string, file: File, error: unknown) {
    scope.assertCurrent('write');
    const failure = error as { name?: string; code?: string; message?: string } | null;
    if (failure?.code !== 'ERR_FILE_TOO_LARGE' && failure?.name !== 'QuotaExceededError'
        && !failure?.message?.startsWith('Browser storage is full.')) return false;
    clearTimeout(expiry);
    unsaved.clear();
    unsaved.set(key, { file, generation: scope.generation });
    expiry = setTimeout(() => unsaved.clear(), 15 * 60_000);
    return true;
}

export function unsavedFile(scope: WorkspaceOperationScope, key: string) {
    const entry = unsaved.get(key);
    if (entry?.generation !== scope.generation) return;
    try { scope.assertCurrent('write'); return entry.file; }
    catch { return; }
}

export function clearReceipt(key: string) {
    unsaved.delete(key);
    try { sessionStorage.removeItem(key); } catch { /* optional */ }
}

export interface Receipt { poll: string; proof?: string; expires?: number; model?: string }
export function readReceipt(key: string): Receipt | undefined {
    try {
        const saved = sessionStorage.getItem(key);
        if (!saved) return;
        const job = JSON.parse(saved) as Receipt | null;
        if (typeof job?.poll === 'string' && job.poll && (job.expires === undefined || job.expires > Date.now())) return job;
    } catch { /* Unavailable or corrupt tab storage. */ }
    try { sessionStorage.removeItem(key); } catch { /* optional */ }
}
