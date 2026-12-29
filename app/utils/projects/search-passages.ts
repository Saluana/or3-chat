import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { isBrowser } from '~/utils/env';
import { chunkText } from '~/core/search/command-palette/chunker';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';

// Match canonically equivalent spellings but keep original text for excerpts.
export function projectSearchText(value: string) {
    return value.normalize('NFC').toLowerCase();
}

// Combining marks stay with their base letter and do not count toward
// the minimum. Capture ranking counts repeats; turn retrieval deduplicates.
export function projectSearchWords(text: string): string[] {
    return projectSearchText(text).match(/(?:[\p{L}\p{N}]\p{M}*){3,}/gu) ?? [];
}

type Passage = { text: string; normalized: string };
type Entry = { passages: Passage[]; bytes: number; until: number };
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ENTRIES = 12;
const TTL = 60_000;
const entries = new Map<string, Entry>();
let bytes = 0;
let owner: WorkspaceOperationScope['db'] | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function remove(key: string, entry: Entry) {
    bytes -= entry.bytes;
    entries.delete(key);
}

function sweep() {
    clearTimeout(timer);
    timer = undefined;
    let next = Infinity;
    const now = Date.now();
    for (const [key, entry] of entries) {
        if (entry.until <= now) remove(key, entry);
        else next = Math.min(next, entry.until);
    }
    if (next !== Infinity) timer = setTimeout(sweep, next - now);
}

function clear() {
    clearTimeout(timer);
    timer = undefined;
    entries.clear();
    bytes = 0;
    owner = undefined;
}

let listening = false;
function observe() {
    if (listening || !isBrowser()) return;
    listening = true;
    subscribePrivateCacheReset(clear, 'pagehide');
    subscribeFileInvalidation(db => { if (db === owner) clear(); });
}

/** Only reuse the expensive conversion. The caller still validates live
 * sources and readable bytes and charges the retrieval allowance on a hit. */
export async function searchPassages(
    scope: WorkspaceOperationScope,
    identity: readonly (string | number | undefined)[],
    read: () => string | Promise<string | undefined>,
    revalidate: () => Promise<boolean>,
): Promise<Passage[] | undefined> {
    scope.assertCurrent();
    observe();
    if (owner !== scope.db) clear();
    owner = scope.db;
    const key = JSON.stringify([scope.workspaceId, scope.subject, scope.generation, ...identity]);
    const cached = entries.get(key);
    if (cached && cached.until > Date.now()) {
        if (!await revalidate()) return;
        scope.assertCurrent();
        if (entries.get(key) === cached) {
            entries.delete(key);
            entries.set(key, cached);
            return cached.passages;
        }
    }
    const text = await read();
    if (text === undefined || !await revalidate()) return;
    scope.assertCurrent();
    const passages = chunkText(text, { size: 8000, overlap: 500 })
        .map(value => ({ text: value, normalized: projectSearchText(value) }));
    // Conservatively charge UTF-16, including overlap and per-passage overhead.
    const size = passages.reduce((n, p) => n + 80 + (p.text.length + p.normalized.length) * 2, 0);
    if (!size || size > MAX_BYTES || owner !== scope.db || !listening) return passages;
    const previous = entries.get(key);
    if (previous) remove(key, previous);
    for (const [id, entry] of entries) {
        if (entries.size < MAX_ENTRIES && bytes + size <= MAX_BYTES) break;
        remove(id, entry);
    }
    entries.set(key, { passages, bytes: size, until: Date.now() + TTL });
    bytes += size;
    sweep();
    return passages;
}
