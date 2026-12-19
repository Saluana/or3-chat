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

// Keep a small, short-lived download window for multiple failed saves.
// Never put media bytes in chat, sessionStorage or a persistent cache.
const unsaved = shallowReactive(new Map<string, { file: File; generation: number; timer: ReturnType<typeof setTimeout> }>());
function discard(key: string) {
    clearTimeout(unsaved.get(key)?.timer);
    unsaved.delete(key);
}

const saving = shallowReactive(new Set<string>());
export const isSaving = (key: string) => saving.has(key);
export async function duringSave<T>(key: string, save: () => Promise<T>) {
    saving.add(key);
    try { return await save(); }
    finally { saving.delete(key); }
}

// Only one automatic attempt per job per page. Further attempts require a tap.
// Do not let a second pane immediately retry a failed retrieval.
const resumed = new Set<string>();
export function claimRecovery(key: string) {
    if (resumed.has(key) || active.has(key)) return false;
    resumed.add(key);
    if (resumed.size > 256) resumed.delete(resumed.values().next().value!);
    return true;
}

export function retainUnsaved(scope: WorkspaceOperationScope, key: string, file: File, error: unknown) {
    scope.assertCurrent('write');
    const failure = error as { name?: string; code?: string; message?: string } | null;
    if (failure?.code !== 'ERR_FILE_TOO_LARGE' && failure?.code !== 'ERR_STORAGE_QUOTA_EXCEEDED'
        && failure?.code !== 'ERR_DB_QUOTA_EXCEEDED' && failure?.name !== 'QuotaExceededError'
        && !failure?.message?.startsWith('Browser storage is full.')) return false;
    discard(key);
    let total = file.size;
    for (const [id, entry] of unsaved) {
        if (entry.generation !== scope.generation) discard(id);
        else total += entry.file.size;
    }
    for (const [id, entry] of unsaved) {
        if (unsaved.size < 6 && total <= 128 * 1024 * 1024) break;
        total -= entry.file.size;
        discard(id);
    }
    unsaved.set(key, { file, generation: scope.generation, timer: setTimeout(() => discard(key), 15 * 60_000) });
    return true;
}

export function unsavedFile(scope: WorkspaceOperationScope, key: string) {
    const entry = unsaved.get(key);
    if (entry?.generation !== scope.generation) return;
    try { scope.assertCurrent('write'); return entry.file; }
    catch { return; }
}

export function clearReceipt(key: string) {
    discard(key);
    try { sessionStorage.removeItem(key); } catch { /* optional */ }
}

export interface Receipt { appendHash?: string; poll: string; proof?: string; expires?: number; model?: string }
export function readReceipt(key: string): Receipt | undefined {
    try {
        const saved = sessionStorage.getItem(key);
        if (!saved) return;
        const job = JSON.parse(saved) as Receipt | null;
        if (typeof job?.poll === 'string' && job.poll && (job.expires === undefined || job.expires > Date.now())) return job;
    } catch { /* Unavailable or corrupt tab storage. */ }
    try { sessionStorage.removeItem(key); } catch { /* optional */ }
}
