/** Workspace-owned mention title index and current AI context resolution. */
import Dexie, { type ObservabilitySet } from 'dexie';
import { createDb, buildIndex, searchWithIndex } from '~/core/search/orama';
import { reportError } from '~/utils/errors';
import { FILE_CATALOG_POST_TYPE, isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration } from '~/db/client';
import type { ExplorerItemKey } from '~/db/schema';
import { parseFileHashes } from '~/db/files-util';

export interface MentionItem {
    id: string;
    source: 'document' | 'chat' | 'file';
    label: string;
    subtitle?: string;
    score?: number;
    imageHash?: string;
    imageSizeBytes?: number;
}

let MAX_PER_GROUP = 5;
export function mentionResultsPerGroup() { return MAX_PER_GROUP; }
let MAX_CONTEXT_BYTES = 50_000;
let ENABLED_SOURCES: { documents: boolean; conversations: boolean } = {
    documents: true,
    conversations: true,
};

/**
 * Sets runtime configuration for the mentions system.
 *
 * @param config - Configuration options
 * @param config.maxPerGroup - Maximum results per source group (documents/conversations). Default: 5
 * @param config.maxContextBytes - Maximum bytes of context to return when resolving mentions. Default: 50,000
 * @param config.enabledSources - Which mention sources are enabled (documents, conversations)
 *
 * @remarks
 * - Called once during plugin initialization (see mentions.client.ts)
 * - Changes take effect immediately for subsequent searches
 */
export function setMentionsConfig(config: {
    maxPerGroup?: number;
    maxContextBytes?: number;
    enabledSources?: { documents?: boolean; conversations?: boolean };
}) {
    if (config.maxPerGroup !== undefined) MAX_PER_GROUP = config.maxPerGroup;
    if (config.maxContextBytes !== undefined)
        MAX_CONTEXT_BYTES = config.maxContextBytes;
    if (config.enabledSources) {
        if (config.enabledSources.documents !== undefined)
            ENABLED_SOURCES.documents = config.enabledSources.documents;
        if (config.enabledSources.conversations !== undefined)
            ENABLED_SOURCES.conversations = config.enabledSources.conversations;
    }
}


interface IndexRecord {
    id: string;
    recordId: string;
    title: string;
    source: MentionItem['source'];
}

// Indexed and re-read titles must agree for untitled records to stay selectable.
function mentionTitle(source: MentionItem['source'], title?: string | null): string {
    return title || (source === 'chat' ? 'Untitled Chat' : 'Untitled');
}

function titleRecord(
    source: MentionItem['source'],
    row: { id: string; title?: string | null }
): IndexRecord {
    return {
        id: `${source}:${row.id}`,
        recordId: row.id,
        title: mentionTitle(source, row.title),
        source,
    };
}

let mentionsDb: unknown = null;
let records: IndexRecord[] = [];
let initPromise: Promise<void> | null = null;
let revision = 0;
let workspaceGeneration = -1;
const invalidationListeners = new Set<() => void>();

/** Open pickers subscribe only for their visible lifetime. */
export function subscribeMentionInvalidation(listener: () => void): () => void {
    invalidationListeners.add(listener);
    return () => { invalidationListeners.delete(listener); };
}

/** Invalidates both pending reads and already-built indexes. */
export function resetIndex() {
    revision += 1;
    initPromise = null;
    mentionsDb = null;
    records = [];
    for (const listener of invalidationListeners) listener();
}

if (typeof window !== 'undefined') {
    window.addEventListener('or3:invalidate-mention-index', resetIndex);
    import.meta.hot?.dispose(() => window.removeEventListener('or3:invalidate-mention-index', resetIndex));
}

async function readDocumentTitles(db: ReturnType<typeof getDb>) {
    try {
        // The next key component is numeric. An array sorts above every timestamp.
        const keys = await db.posts.where('explorer_item_key')
            .between(['active', 'document'], ['active', 'document', []])
            .keys() as unknown as ExplorerItemKey[];
        // Preserve the postType index's primary-key order for tied results.
        return keys.map(([, , , title, id]) => ({ id, title }))
            .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    } catch {
        const posts = await db.posts.where('postType').equals('doc').toArray();
        return posts.filter(isVisibleWorkspaceItem);
    }
}

/** Share initial work; reset cancels publication by any superseded build. */
export function initMentionsIndex(): Promise<void> {
    if (workspaceGeneration !== getWorkspaceGeneration()) {
        workspaceGeneration = getWorkspaceGeneration();
        resetIndex();
    }
    if (mentionsDb) return Promise.resolve();
    if (initPromise) return initPromise;
    const pending = (async () => {
        const version = revision;
        const generation = getWorkspaceGeneration();
        const db = getDb();
        try {
            const nextRecords = await db.transaction('r', db.posts, db.threads, db.file_meta, async () => {
                const [documents, files, threads] = await Promise.all([
                    readDocumentTitles(db),
                    db.posts.where('postType').equals(FILE_CATALOG_POST_TYPE).toArray(),
                    db.threads.toArray(),
                ]);
                const candidates = files.filter(isVisibleWorkspaceItem).flatMap(post => {
                    const hashes = parseFileHashes(post.file_hashes);
                    return hashes.length === 1 ? [{ post, hash: hashes[0]! }] : [];
                });
                const hashes = [...new Set(candidates.map(file => file.hash))];
                const metadata = await db.file_meta.bulkGet(hashes);
                const liveFiles = new Set(metadata.flatMap(meta => meta && !meta.deleted ? [meta.hash] : []));
                const rows: IndexRecord[] = [];
                for (const post of documents) rows.push(titleRecord('document', post));
                for (const { post, hash } of candidates) {
                    if (liveFiles.has(hash)) rows.push(titleRecord('file', post));
                }
                for (const thread of threads) {
                    if (!thread.deleted) rows.push(titleRecord('chat', thread));
                }
                return rows;
            });
            // Search only uses titles. Preserve Orama's validation for malformed stored IDs.
            const schema: Record<string, string> = nextRecords.every(row => typeof row.recordId === 'string')
                ? { title: 'string' }
                : { recordId: 'string', title: 'string', source: 'string' };
            const next = await createDb(schema, { sort: { enabled: false } });
            if (next) await buildIndex(next, nextRecords);
            // Workspace switches and mutations retire the entire snapshot.
            if (generation !== getWorkspaceGeneration()) return;
            if (version !== revision) return;
            records = nextRecords;
            mentionsDb = next;
            return;
        } catch (error) {
            if (generation !== getWorkspaceGeneration()) return;
            if (version !== revision) return;
            reportError(error, { code: 'ERR_INTERNAL', message: 'Mentions index init failed',
                tags: { domain: 'chat', feature: 'mentions', stage: 'init' }, toast: false });
            return;
        }
    })();
    initPromise = pending;
    void pending.finally(() => { if (initPromise === pending) initPromise = null; });
    return pending;
}

// Direct and cross-tab writes can bypass the plugin's invalidation hooks.
// Keep validating hits as usual, but don't trust misses from that revision.
let dirtyRevision = -1;
function observeTitleWrites(parts: ObservabilitySet) {
    if ((!mentionsDb && !initPromise) || workspaceGeneration !== getWorkspaceGeneration()) return;
    const db = getDb();
    if ([db.posts, db.threads].some(table => `idb://${db.name}/${table.name}/` in parts)) {
        dirtyRevision = revision;
    }
}
if (typeof window !== 'undefined') {
    Dexie.on('storagemutated', observeTitleWrites);
    import.meta.hot?.dispose(() => Dexie.on.storagemutated.unsubscribe(observeTitleWrites));
}

interface MentionSearchOptions {
    maxPerGroup?: number;
    documentsEnabled?: boolean;
    conversationsEnabled?: boolean;
    currentDocumentId?: string;
}

/** Search titles only, with per-source limits and a substring fallback. */
export async function searchMentions(query: string, options?: MentionSearchOptions): Promise<MentionItem[]> {
    return (await searchMentionIndex(query, options)) ?? [];
}

/** Null means the caller must consult its fallback. An empty array is a confirmed miss. */
export async function searchMentionIndex(
    query: string,
    options?: MentionSearchOptions,
    fallbackMatches?: (title: string) => boolean,
): Promise<MentionItem[] | null> {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const version = revision;
    const index = mentionsDb;
    const current = () => generation === getWorkspaceGeneration() && version === revision;
    if (!index || workspaceGeneration !== generation) return null;
    const limit = Math.max(1, options?.maxPerGroup ?? MAX_PER_GROUP);
    const enabled = records.filter(row => row.source === 'chat'
        ? (options?.conversationsEnabled ?? ENABLED_SOURCES.conversations)
        : (options?.documentsEnabled ?? ENABLED_SOURCES.documents)
            && !(row.source === 'document' && row.recordId === options?.currentDocumentId));
    const needle = query.trim().toLowerCase();
    let matches: IndexRecord[];
    try {
        const pageSize = 50;
        const response = await searchWithIndex(index, needle, pageSize, { properties: ['title'] });
        if (!current()) return null;
        const byId = new Map(enabled.map(row => [row.id, row]));
        matches = response.hits.flatMap(hit => {
            const result = hit as { id?: string; document?: { id?: string } };
            const row = byId.get(result.id ?? result.document?.id ?? '');
            return row ? [row] : [];
        });
        if (response.hits.length === pageSize) {
            // A single group can occupy the entire ranked page. Only append
            // enough literal title matches to fill the other group's slots.
            const ranked = new Set(matches);
            let chats = matches.filter(row => row.source === 'chat').length;
            let docs = matches.length - chats;
            for (const row of enabled) {
                if (chats >= limit && docs >= limit) break;
                const chat = row.source === 'chat';
                if ((chat ? chats : docs) >= limit || ranked.has(row)) continue;
                if (!row.title.toLowerCase().includes(needle)) continue;
                matches.push(row);
                if (chat) chats++;
                else docs++;
            }
        } else if (!matches.length) matches = enabled.filter(row => row.title.toLowerCase().includes(needle));
    } catch {
        if (!current()) return null;
        matches = enabled.filter(row => row.title.toLowerCase().includes(needle));
    }
    if (!matches.length) {
        // The editor's locale-aware fallback can differ from toLowerCase().
        if (dirtyRevision === version || (fallbackMatches && enabled.some(row => fallbackMatches(row.title)))) return null;
        return [];
    }
    const documents: MentionItem[] = []; // Files share the document quota.
    const chats: MentionItem[] = [];
    for (const record of matches) {
        if (!current()) return null;
        const group = record.source === 'chat' ? chats : documents;
        if (group.length >= limit) continue;
        const item: MentionItem = { id: record.recordId, source: record.source, label: record.title };
        if (record.source === 'chat') {
            const row = await db.threads.get(item.id);
            if (!row || row.deleted || mentionTitle(record.source, row.title) !== record.title) continue;
        } else {
            const row = await db.posts.get(item.id);
            if (!row || !isVisibleWorkspaceItem(row) || row.postType !== (record.source === 'file' ? FILE_CATALOG_POST_TYPE : 'doc')
                || mentionTitle(record.source, row.title) !== record.title) continue;
            if (record.source === 'file') {
                const hashes = parseFileHashes(row.file_hashes);
                const meta = hashes.length === 1 ? await db.file_meta.get(hashes[0]!) : undefined;
                if (!meta || meta.deleted) continue;
                if (meta.mime_type.startsWith('image/')) { item.imageHash = meta.hash; item.imageSizeBytes = meta.size_bytes; }
            }
        }
        group.push(item);
    }
    if (!current() || (!documents.length && !chats.length)) return null;
    return [...documents, ...chats];
}

/** Extract valid identities from saved editor JSON, once per source and ID. */
export function collectMentions(doc: unknown): MentionItem[] {
    const mentions: MentionItem[] = [];
    const seen = new Set<string>();
    function walk(value: unknown) {
        if (!value || typeof value !== 'object') return;
        const node = value as { type?: unknown; attrs?: Partial<MentionItem>; content?: unknown };
        const attrs = node.attrs;
        if (node.type === 'mention' && attrs && typeof attrs.id === 'string' && attrs.id
            && (attrs.source === 'document' || attrs.source === 'chat' || attrs.source === 'file')) {
            const key = `${attrs.source}:${attrs.id}`;
            if (!seen.has(key)) {
                seen.add(key);
                mentions.push({ id: attrs.id, source: attrs.source, label: typeof attrs.label === 'string' ? attrs.label : '' });
            }
        }
        if (Array.isArray(node.content)) node.content.forEach(walk);
    }
    walk(doc);
    return mentions;
}

function truncateBytes(text: string, maxBytes: number): string {
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) return text;
    // Streaming decode omits an incomplete final UTF-8 code point.
    return new TextDecoder().decode(bytes.slice(0, maxBytes), { stream: true }) + '\n...[truncated]';
}

/** Reuse workspace reads so mentions honor live editors, transcript visibility,
 * current titles, and originating account/workspace access throughout the read. */
export async function resolveMention(mention: MentionItem): Promise<string | null> {
    try {
        if (mention.source === 'chat' ? !ENABLED_SOURCES.conversations : !ENABLED_SOURCES.documents) return null;
        const scope = captureWorkspaceOperation({ subject: null, workspaceId: getActiveWorkspaceId() ?? 'local',
            threadId: 'mention-context', messageId: null, requestId: 'mention-context', callId: mention.id,
            abortSignal: new AbortController().signal });
        const { readWorkspaceItem, workspaceRead } = await import('~/utils/chat/workspace-items');
        scope.assertCurrent();
        if (mention.source === 'file') {
            const read = await workspaceRead(scope, { kind: 'file', id: mention.id });
            scope.assertCurrent();
            const coverage = 'textCoverage' in read ? read.textCoverage : 'none';
            return `(Referenced File: ${read.source.title}; indexed text: ${coverage}; this page: ${read.coverage})\n${truncateBytes(read.content, MAX_CONTEXT_BYTES)}`;
        }
        if (mention.source !== 'document' && mention.source !== 'chat') return null;
        const read = await readWorkspaceItem(scope, { kind: mention.source, id: mention.id });
        scope.assertCurrent();
        const kind = mention.source === 'document' ? 'Document' : 'Chat';
        return `(Referenced ${kind}: ${read.source.title})\n${truncateBytes(read.content, MAX_CONTEXT_BYTES)}`;
    } catch (error) {
        reportError(error, { code: 'ERR_INTERNAL', message: `Failed to resolve ${mention.source} ${mention.id}`,
            tags: { domain: 'chat', feature: 'mentions', stage: 'resolve' }, toast: false });
        return null;
    }
}

export default { initMentionsIndex, searchMentions, collectMentions, resolveMention, resetIndex, setMentionsConfig };
