import Dexie, { type Transaction } from 'dexie';
import { policyNumber } from '../../shared/config/operator-policy';
import { workspaceRevision } from '~~/shared/posts/workspace-revision';
import { WORKSPACE_CHANGE_KEY } from '~~/shared/posts/document-change';
import { getDb, type Or3DB } from './client';
import { getWriteTxTableNames, newId, nextClock, nowSec } from './util';
import type { Post } from './schema';
import type { TipTapDocument } from '~/types/database';
import { collectDocumentFileHashes } from '~/utils/documents/document-content';
import {
    assertRevisionSyncPayloadSize,
    isCorruptRevision,
    type DocumentRevisionEncoding,
    type DocumentRevisionSnapshot,
} from '~/utils/documents/revision-codec';
import {
    decodeRevisionInWorker,
    encodeRevisionInWorker,
} from '~/utils/documents/revision-codec-client';

export const DOCUMENT_REVISION_POST_TYPE = 'or3:document-revision' as const;
export const DOCUMENT_REVISION_CHUNK_POST_TYPE = 'or3:document-revision-chunk' as const;
export const DOCUMENT_REVISION_BUDGET_BYTES = policyNumber('documents.history.budgetMiBPerDocument', 5) * 1024 * 1024;

export type DocumentRevisionSource = 'auto' | 'manual' | 'ai' | 'restore';

export interface DocumentRevisionManifest {
    version: 1;
    revisionId: string;
    documentId: string;
    source: DocumentRevisionSource;
    createdAt: number;
    sequence?: number;
    titleContentHash: string;
    encoding: DocumentRevisionEncoding;
    originalBytes: number;
    encodedBytes: number;
    chunkIds: string[];
    fileHashes: string[];
}

export interface CompleteDocumentRevision {
    manifest: DocumentRevisionManifest;
    snapshot: DocumentRevisionSnapshot;
}

function revisionChunkId(revisionId: string, index: number): string {
    return `${revisionId}:chunk:${index}`;
}

function isManifestInteger(value: unknown, minimum = 0): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function parseManifest(row: Post): DocumentRevisionManifest | null {
    if (row.deleted || row.postType !== DOCUMENT_REVISION_POST_TYPE) return null;
    try {
        const value = JSON.parse(row.content) as Partial<DocumentRevisionManifest>;
        if (
            value.version !== 1
            || typeof value.revisionId !== 'string'
            || value.revisionId !== row.id
            || value.documentId !== row.title
            || !Array.isArray(value.chunkIds)
            || !value.chunkIds.length || value.chunkIds.length > 4096
            || !value.chunkIds.every((id, index) => id === revisionChunkId(row.id, index))
            || typeof value.titleContentHash !== 'string' || !/^[a-f0-9]{64}$/u.test(value.titleContentHash)
            || (value.encoding !== 'gzip-base64url' && value.encoding !== 'identity-base64url')
            || !isManifestInteger(value.createdAt) || value.createdAt > 8_640_000_000_000
            || !isManifestInteger(value.originalBytes)
            || !isManifestInteger(value.encodedBytes)
        ) return null;
        return {
            version: 1,
            revisionId: value.revisionId,
            documentId: value.documentId,
            source: value.source === 'manual' || value.source === 'ai' || value.source === 'restore'
                ? value.source
                : 'auto',
            createdAt: value.createdAt,
            sequence: isManifestInteger(value.sequence, 1) ? value.sequence : undefined,
            titleContentHash: value.titleContentHash,
            encoding: value.encoding,
            originalBytes: value.originalBytes,
            encodedBytes: value.encodedBytes,
            chunkIds: value.chunkIds,
            fileHashes: Array.isArray(value.fileHashes)
                ? value.fileHashes.filter((hash): hash is string => typeof hash === 'string')
                : [],
        };
    } catch {
        return null;
    }
}

function makePost(input: {
    id: string;
    title: string;
    content: string;
    postType: typeof DOCUMENT_REVISION_POST_TYPE | typeof DOCUMENT_REVISION_CHUNK_POST_TYPE;
    createdAt: number;
    fileHashes?: string[];
}): Post {
    return {
        id: input.id,
        title: input.title,
        content: input.content,
        postType: input.postType,
        meta: '',
        file_hashes: input.fileHashes?.length ? JSON.stringify(input.fileHashes) : null,
        created_at: input.createdAt,
        updated_at: input.createdAt,
        deleted: false,
        clock: nextClock(),
    };
}

async function manifestRows(documentId: string, db: Or3DB): Promise<Post[]> {
    return db.posts
        .where('[postType+title]')
        .equals([DOCUMENT_REVISION_POST_TYPE, documentId])
        .and((row) => !row.deleted)
        .toArray();
}

export async function readDocumentRevision(
    manifest: DocumentRevisionManifest,
    db = getDb()
): Promise<CompleteDocumentRevision | null> {
    const result = await assessDocumentRevision(manifest, db);
    return result.status === 'complete' ? result.revision : null;
}

async function assessDocumentRevision(manifest: DocumentRevisionManifest, db: Or3DB) {
    try {
        const chunks = await db.posts.bulkGet(manifest.chunkIds);
        if (!chunks.every((row, index): row is Post => !!row && !row.deleted
            && row.postType === DOCUMENT_REVISION_CHUNK_POST_TYPE
            && row.title === manifest.revisionId && row.id === revisionChunkId(manifest.revisionId, index))) {
            return { status: 'incomplete', chunks } as const;
        }
        try {
            const snapshot = await decodeRevisionInWorker({
                encoding: manifest.encoding,
                hash: manifest.titleContentHash,
                originalBytes: manifest.originalBytes,
                chunks: chunks.map(row => row.content),
            });
            return { status: 'complete', chunks, revision: { manifest, snapshot } } as const;
        } catch (error) {
            if (isCorruptRevision(error)) return { status: 'corrupt', chunks } as const;
            throw error;
        }
    } catch {
        return { status: 'unavailable' } as const;
    }
}

function newestFirst(left: DocumentRevisionManifest, right: DocumentRevisionManifest) {
    return right.createdAt - left.createdAt || (right.sequence ?? 0) - (left.sequence ?? 0)
        || right.revisionId.localeCompare(left.revisionId);
}

export async function listCompleteDocumentRevisions(
    documentId: string,
    db = getDb(),
    progress?: { current: () => boolean; firstPage: (rows: CompleteDocumentRevision[]) => void }
): Promise<CompleteDocumentRevision[]> {
    const manifests = (await manifestRows(documentId, db))
        .map(parseManifest)
        .filter((value): value is DocumentRevisionManifest => Boolean(value))
        .sort(newestFirst);
    const complete: CompleteDocumentRevision[] = [];
    let published = false;
    for (let index = 0; index < manifests.length; index += 4) {
        if (progress && !progress.current()) return [];
        const batch = await Promise.all(manifests.slice(index, index + 4)
            .map(manifest => assessDocumentRevision(manifest, db)));
        for (const result of batch) {
            if (result.status === 'unavailable') throw new Error('Revision history unavailable');
            if (result.status === 'complete') complete.push(result.revision);
        }
        if (!published && complete.length && index + 4 < manifests.length && progress?.current()) {
            progress.firstPage(complete.slice());
            published = true;
        }
    }
    return complete;
}

let lastSequence = 0;

export async function prepareDocumentRevision(input: {
    documentId: string;
    title: string;
    content: TipTapDocument;
    source: DocumentRevisionSource;
}): Promise<{ manifest: DocumentRevisionManifest; rows: Post[] }> {
    const snapshot: DocumentRevisionSnapshot = {
        title: input.title,
        content: input.content,
    };
    // Capture file ownership from the same content the codec snapshots.
    const fileHashes = collectDocumentFileHashes(snapshot.content);
    const encoded = await encodeRevisionInWorker(snapshot);
    const revisionId = newId();
    const createdAt = nowSec();
    const chunkIds = encoded.chunks.map((_, index) => revisionChunkId(revisionId, index));
    // Also supply an ordering hint for callers that embed prepared rows in
    // their own atomic document/receipt write.
    lastSequence = Math.max(lastSequence + 1, Date.now() * 1000);
    const manifest: DocumentRevisionManifest = {
        sequence: lastSequence,
        version: 1,
        revisionId,
        documentId: input.documentId,
        source: input.source,
        createdAt,
        titleContentHash: encoded.hash,
        encoding: encoded.encoding,
        originalBytes: encoded.originalBytes,
        encodedBytes: encoded.encodedBytes,
        chunkIds,
        fileHashes,
    };
    const rows = [
        ...encoded.chunks.map((content, index) => makePost({
            id: chunkIds[index]!,
            title: revisionId,
            content,
            postType: DOCUMENT_REVISION_CHUNK_POST_TYPE,
            createdAt,
        })),
        makePost({
            id: revisionId,
            title: input.documentId,
            content: JSON.stringify(manifest),
            postType: DOCUMENT_REVISION_POST_TYPE,
            createdAt,
            fileHashes,
        }),
    ];
    rows.forEach(assertRevisionSyncPayloadSize);
    return { manifest, rows };
}

// Dexie returns null outside a transaction, even in versions typing it as required.
function requireRevisionTransaction(db: Or3DB, tx: Transaction | null) {
    if (!tx || tx.db !== db || tx.mode !== 'readwrite')
        throw new Error('Document revisions require the captured posts write transaction.');
}

export async function writePreparedDocumentRevisionInTx(
    db: Or3DB, prepared: Awaited<ReturnType<typeof prepareDocumentRevision>>,
) {
    // Chat Undo receipts require the exact prepared id, even for identical content.
    await writeRevisionInTx(db, prepared);
}

async function writeRevisionInTx(
    db: Or3DB, prepared: Awaited<ReturnType<typeof prepareDocumentRevision>>,
    deduplicate?: { unreadableId?: string },
) {
    requireRevisionTransaction(db, Dexie.currentTransaction);
    // Serialize both duplicate detection and sequencing under the posts write lock.
    let newest: DocumentRevisionManifest | undefined;
    for (const row of await manifestRows(prepared.manifest.documentId, db)) {
        const prior = parseManifest(row);
        if (!prior) continue;
        if (!newest || newestFirst(prior, newest) < 0) newest = prior;
        if (prior.sequence !== undefined) {
            prepared.manifest.sequence = Math.max(prepared.manifest.sequence!, prior.sequence + 1);
        }
    }
    if (deduplicate && newest?.titleContentHash === prepared.manifest.titleContentHash
        && newest.revisionId !== deduplicate.unreadableId) return newest;
    if (!Number.isSafeInteger(prepared.manifest.sequence)) throw new Error('Revision sequence exhausted.');
    const row = prepared.rows.at(-1)!;
    row.content = JSON.stringify(prepared.manifest);
    assertRevisionSyncPayloadSize(row);
    await db.posts.bulkPut(prepared.rows);
    return null;
}

export async function createDocumentRevision(input: {
    documentId: string;
    title: string;
    content: TipTapDocument;
    source: DocumentRevisionSource;
    /** Keep the previewed version through this pre-restore retention pass. */
    preserveRevisionId?: string;
}, db = getDb()): Promise<DocumentRevisionManifest | null> {
    const prepared = await prepareDocumentRevision(input);
    const deduplicate: { unreadableId?: string } = {};
    for (;;) {
        const duplicate = await db.transaction('rw', getWriteTxTableNames(db, 'posts'),
            () => writeRevisionInTx(db, prepared, deduplicate));
        if (!duplicate) break;
        // Decode outside IndexedDB. If incomplete, recheck for a newer save
        // under the lock before writing a replacement checkpoint.
        if (await readDocumentRevision(duplicate, db)) return null;
        deduplicate.unreadableId = duplicate.revisionId;
    }
    await pruneDocumentRevisions(input.documentId, db, input.source === 'restore' ? input.preserveRevisionId : undefined);
    return prepared.manifest;
}

export function selectRevisionIdsForRetention(
    manifests: DocumentRevisionManifest[],
    now = nowSec(),
    budgetBytes = DOCUMENT_REVISION_BUDGET_BYTES
): Set<string> {
    const sorted = [...manifests].sort(newestFirst);
    if (!sorted.length) return new Set();

    const preferred = new Set(sorted.slice(0, policyNumber('documents.history.recentRevisions', 20)).map((item) => item.revisionId));
    const today = Math.floor(now / 86_400);
    const oldestDay = today - policyNumber('documents.history.dailySnapshotDays', 14);
    const keptDays = new Set<number>();
    for (const revision of sorted) {
        const day = Math.floor(revision.createdAt / 86_400);
        if (day >= oldestDay && day < today && !keptDays.has(day)) {
            preferred.add(revision.revisionId);
            keptDays.add(day);
        }
    }
    preferred.add(sorted[0]!.revisionId);

    let size = sorted
        .filter((item) => preferred.has(item.revisionId))
        .reduce((sum, item) => sum + item.encodedBytes, 0);
    if (size <= budgetBytes) return preferred;

    // The preferences are deliberately soft. Remove the oldest preferred
    // checkpoints until the cap is met, but never remove the newest complete one.
    for (const item of [...sorted].reverse()) {
        if (item.revisionId === sorted[0]!.revisionId) continue;
        if (!preferred.delete(item.revisionId)) continue;
        size -= item.encodedBytes;
        if (size <= budgetBytes) break;
    }
    return preferred;
}

export async function pruneDocumentRevisions(documentId: string, db = getDb(), preserveRevisionId?: string): Promise<{
    removed: number;
    overBudget: boolean;
}> {
    const document = await db.posts.get(documentId);
    const documentRevision = document ? await workspaceRevision(document) : null;
    const rows = await manifestRows(documentId, db);
    // An unfamiliar manifest may be readable by a newer client.
    if (rows.some(row => {
        try {
            const parsed = JSON.parse(row.content) as { encoding?: unknown } | null;
            const encoding = parsed?.encoding;
            return typeof encoding === 'string' && !['identity-base64url', 'gzip-base64url'].includes(encoding);
        } catch { return false; }
    })) return { removed: 0, overBudget: true };
    const manifests = rows.map(parseManifest)
        .filter((value): value is DocumentRevisionManifest => Boolean(value));
    // Decode outside the write transaction, then fence every assessed row in it.
    // A synced/imported manifest is not evidence that a checkpoint is recoverable.
    const assessed: Array<{ manifest: DocumentRevisionManifest; chunks: Array<Post | undefined>; complete: boolean }> = [];
    for (const manifest of manifests) {
        const result = await assessDocumentRevision(manifest, db);
        if (result.status === 'unavailable') return { removed: 0, overBudget: true };
        assessed.push({ manifest, chunks: result.chunks, complete: result.status === 'complete' });
    }
    if (assessed.length && !assessed.some(item => item.complete)) {
        // Worker/storage failure must never turn cleanup into loss of all history.
        return { removed: 0, overBudget: true };
    }
    const retained = selectRevisionIdsForRetention(assessed.filter(item => item.complete).map(item => item.manifest));
    // Writing the safety checkpoint must not evict the selected restore
    // target before the editor can finish its conflict and availability checks.
    if (preserveRevisionId) retained.add(preserveRevisionId);
    // Allow partial sync/import deliveries to finish before reclaiming their rows.
    const graceStart = nowSec() - 7 * 24 * 60 * 60;
    for (const item of assessed) {
        if (!item.complete && item.manifest.createdAt >= graceStart) retained.add(item.manifest.revisionId);
    }
    const pruned = manifests.filter((item) => !retained.has(item.revisionId));
    let removed = 0;
    if (pruned.length) {
        await db.transaction(
            'rw',
            getWriteTxTableNames(db, ['posts', 'messages'], { includeTombstones: true }),
            async () => {
                const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
                if (!same(document, await db.posts.get(documentId))) return;
                // Read receipts under the same lock as deletion. Only receipts for
                // the current document revision can still Undo; older ones expire.
                await db.messages.where('role').equals('assistant').and(message => !message.deleted).each(message => {
                    if (!message.data || typeof message.data !== 'object' || Array.isArray(message.data)) return;
                    for (const [key, raw] of Object.entries(message.data)) {
                        if (!key.startsWith(WORKSPACE_CHANGE_KEY) || !raw || typeof raw !== 'object') continue;
                        const receipt = raw as Record<string, unknown>;
                        if (receipt.version === 1 && receipt.status === 'applied' && receipt.documentId === documentId
                            && receipt.afterRevision === documentRevision && typeof receipt.beforeRevisionId === 'string') {
                            retained.add(receipt.beforeRevisionId);
                        }
                    }
                });
                for (const item of assessed) {
                    const before = rows.find(row => row.id === item.manifest.revisionId);
                    if (!same(before, await db.posts.get(item.manifest.revisionId))
                        || !same(item.chunks, await db.posts.bulkGet(item.manifest.chunkIds))) return;
                }
                for (const manifest of pruned) {
                    if (retained.has(manifest.revisionId)) continue;
                    // Never let a stored manifest authorize deletion of another post.
                    const chunks = await db.posts.bulkGet(manifest.chunkIds);
                    const owned = chunks.filter((row): row is Post => Boolean(row
                        && row.postType === DOCUMENT_REVISION_CHUNK_POST_TYPE && row.title === manifest.revisionId
                        && manifest.chunkIds.includes(row.id)));
                    await db.posts.bulkDelete([manifest.revisionId, ...owned.map(row => row.id)]);
                    removed += 1;
                }
            }
        );
    }
    const retainedBytes = manifests
        .filter((item) => retained.has(item.revisionId))
        .reduce((sum, item) => sum + item.encodedBytes, 0);
    return {
        removed,
        overBudget: retainedBytes > DOCUMENT_REVISION_BUDGET_BYTES,
    };
}

export async function repairOrphanRevisionChunks(options: {
    bootstrapComplete: boolean;
    now?: number;
}, db = getDb()): Promise<number> {
    if (!options.bootstrapComplete) return 0;
    const threshold = (options.now ?? nowSec()) - (7 * 24 * 60 * 60);
    const oldChunk = (row: Post) => !row.deleted && row.postType === DOCUMENT_REVISION_CHUNK_POST_TYPE
        && row.created_at <= threshold;
    async function orphanIds(chunks: Post[]) {
        const manifestIds = [...new Set(chunks.map((row) => row.title))];
        const manifests = await db.posts.bulkGet(manifestIds);
        const validIds = new Set(manifests
            .filter((row): row is Post => Boolean(row && !row.deleted && row.postType === DOCUMENT_REVISION_POST_TYPE))
            .map((row) => row.id));
        return chunks.filter((row) => !validIds.has(row.title)).map((row) => row.id);
    }
    const candidates = await orphanIds(await db.posts.where('postType')
        .equals(DOCUMENT_REVISION_CHUNK_POST_TYPE).and(oldChunk).toArray());
    if (!candidates.length) return 0;
    // Scan outside the write lock, then recheck only candidates. Another tab
    // may have completed a revision or refreshed its chunks in the meantime.
    return db.transaction('rw', getWriteTxTableNames(db, 'posts', { includeTombstones: true }), async () => {
        const rows = await db.posts.bulkGet(candidates);
        const confirmed = await orphanIds(rows.filter((row): row is Post => !!row && oldChunk(row)));
        if (confirmed.length) await db.posts.bulkDelete(confirmed);
        return confirmed.length;
    });
}
