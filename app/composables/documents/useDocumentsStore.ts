import {
    acknowledgeDocumentDraft,
    documentDraftKey,
    documentDraftKeys,
    documentRecoveryScope,
    readDocumentDraft,
    writeDocumentDraft,
} from '~/utils/documents/document-recovery';
import { getCurrentWatcher, reactive, toRaw } from 'vue';
import { useDebounceFn } from '@vueuse/core';
import {
    createDocumentInDb,
    updateDocumentInDb,
    getDocumentInDb,
    type Document,
} from '~/db/documents';
import { changeRefCount } from '~/db/files';
import { reportError } from '~/utils/errors';
import { getDb, type Or3DB } from '~/db/client';
import { captureProjectOperation } from '~/utils/projects/operation';

import type { TipTapDocument } from '~/types/database';

interface EditorConflictDraft {
    provisionalRefs?: Record<string, number>;
    title: string;
    content: TipTapDocument;
    baselineTitle: string;
    baselineContent: TipTapDocument;
}

interface DocState {
    scope: string;
    record: Document | null;
    status: 'idle' | 'saving' | 'saved' | 'error' | 'loading' | 'unavailable';
    lastError?: unknown;
    pendingTitle?: string;
    pendingContent?: TipTapDocument | null; // TipTap JSON
    pendingTitleGeneration?: number;
    pendingContentGeneration?: number;
    editorConflicts?: Map<string, EditorConflictDraft>;
    editorOwners?: number;
    provisional?: Map<string, number>;
    nextGeneration: number;
    readGeneration?: number;
    flushPromise?: Promise<void>; // Track active flush operation
    debouncedSave?: ReturnType<typeof useDebounceFn<() => Promise<void>>>;
}

// A copied/imported document can have the same id in multiple workspaces.
// Cache and pending saves follow the actual originating DB, just like CRUD.
const documentScopes = new WeakMap<Or3DB, { key: string; documents: Map<string, DocState> }>();
const pendingSaves = new Set<DocState>();
// Keep only unsaved edits alive when the workspace DB's LRU handle is closed.
// The account and DB name identify a workspace across handle replacement.
const retainedDocuments = new Map<string, Map<string, DocState>>();
const saveDatabases = new WeakMap<DocState, Or3DB>();
const saveListeners = new Set<(db: Or3DB, id: string) => void>();

/** Subscribe to completed local document writes. Returns an unsubscribe handle. */
export function subscribeDocumentSaves(listener: (db: Or3DB, id: string) => void): () => void {
    saveListeners.add(listener);
    return () => { saveListeners.delete(listener); };
}

function guardDrafts(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = '';
}

interface RecoveredDraft {
    key: string;
    snapshot: string;
    pending: boolean;
    intake?: Map<string, number>;
    owners: Map<string, EditorConflictDraft>;
}
const recoveredDrafts = new WeakMap<DocState, RecoveredDraft[]>();

const tabWriterId = typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ownsDraft = (stored: unknown) => (stored as { writer?: unknown } | undefined)?.writer === tabWriterId;

// Plugins can supply arbitrary attributes. Keep Vue's normal ref unwrapping
// and getter receivers for anything outside a plain JSON tree.
function isDraftData(value: unknown, depth = 0): boolean {
    if (!value || typeof value !== 'object') return typeof value !== 'function';
    if (depth > 100 || '__v_isRef' in value || 'toJSON' in value) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = Object.getOwnPropertyDescriptor(value, i);
            if (!item || !('value' in item) || !isDraftData(item.value, depth + 1)) return false;
        }
        return true;
    }
    for (const key in value) {
        if (key === 'hasOwnProperty' || key.startsWith('__v_')) return false;
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field || !('value' in field) || !isDraftData(field.value, depth + 1)) return false;
    }
    return true;
}

function draftData<T>(value: T): T {
    if (getCurrentWatcher()) return value;
    try {
        if (value && typeof value === 'object' && '__v_raw' in value) return value;
        const raw = toRaw(value);
        if (isDraftData(raw)) return raw;
    } catch { /* Leave unusual proxies to the journal's serialization guard. */ }
    return value;
}

// A still-open writer can outlive acknowledgement of its journal by another
// tab. It may keep editing the text, but cannot reuse the transferred intake.
type ConflictJournal = { conflicts?: ([string, EditorConflictDraft | null] | null)[] };
const publishedIntake = new WeakMap<object, { key: string; owner: string }>();
function checkConflictIntake(draft: EditorConflictDraft) {
    if (!draft.provisionalRefs) return;
    const published = publishedIntake.get(toRaw(draft.provisionalRefs));
    if (!published) return;
    const stored = readDocumentDraft(published.key) as ConflictJournal | undefined;
    if (!ownsDraft(stored) || !Array.isArray(stored?.conflicts) || !stored.conflicts.some(entry =>
        entry?.[0] === published.owner && entry[1]?.provisionalRefs)) delete draft.provisionalRefs;
}

function syncDraft(id: string, st: DocState, acknowledgingSave = false) {
    const staged = st.pendingTitle !== undefined || st.pendingContent !== undefined;
    const recovered = recoveredDrafts.get(st) ?? [];
    const peerOwners = new Set<string>();
    // A restored tab can reuse its owner id. Only the original conflict object
    // belongs to the peer. Journal its replacement before retiring that snapshot.
    for (const source of recovered) {
        for (const [owner, original] of source.owners) {
            if (toRaw(st.editorConflicts?.get(owner)) === original) peerOwners.add(owner);
        }
    }
    const written = syncLocalDraft(id, st, staged, peerOwners, acknowledgingSave);
    const transfers = new Map<string, Record<string, number>>();
    for (const source of recovered) {
        // Keep a peer's journal separate. Only acknowledge an unchanged
        // snapshot, and only when its own staged fields have been resolved.
        const owners = Array.from(source.owners).filter(([owner]) =>
            peerOwners.has(owner) || (!written && st.editorConflicts?.has(owner)));
        // A local edit supersedes fields in memory only. Keep the original until
        // the staged generation is committed or explicitly discarded.
        const keepPending = source.pending && staged;
        if ((!source.pending || keepPending) && owners.length === source.owners.size) continue;
        const stored = readDocumentDraft(source.key) as { writer?: string } | undefined;
        if (!stored || JSON.stringify(stored) !== source.snapshot) continue;
        const remaining = keepPending || owners.length ? {
            ...(keepPending ? stored : { writer: stored.writer }),
            conflicts: owners,
        } : undefined;
        if (acknowledgeDocumentDraft(source.key, source.snapshot, remaining)) {
            // The replacement text is already durable. Only transfer intake
            // after the original writer no longer claims it.
            for (const [owner, original] of source.owners) {
                const current = st.editorConflicts?.get(owner);
                if (written && current && !peerOwners.has(owner) && original.provisionalRefs && typeof original.provisionalRefs === 'object') {
                    current.provisionalRefs = original.provisionalRefs;
                    transfers.set(owner, original.provisionalRefs);
                }
            }
            source.snapshot = JSON.stringify(remaining);
            source.pending = keepPending;
            source.owners = new Map(owners);
        }
    }
    if (transfers.size) {
        // Patch only the transferred counts. A failed metadata write must
        // leave the text durable and the counts available for the next capture.
        const key = documentDraftKey(st.scope, id, tabWriterId);
        const stored = readDocumentDraft(key) as ConflictJournal | undefined;
        if (!ownsDraft(stored) || !Array.isArray(stored?.conflicts)) return;
        const snapshot = JSON.stringify(stored);
        for (const entry of stored.conflicts) {
            if (!entry?.[1]) continue;
            const refs = transfers.get(entry[0]);
            if (refs) entry[1].provisionalRefs = refs;
        }
        if (acknowledgeDocumentDraft(key, snapshot, stored)) {
            for (const [owner, refs] of transfers) publishedIntake.set(toRaw(refs), { key, owner });
        }
    }
}

function syncLocalDraft(id: string, st: DocState, staged: boolean, peerOwners: Set<string>, acknowledgingSave: boolean) {
    let pending = retainedDocuments.get(st.scope);
    const key = documentDraftKey(st.scope, id, tabWriterId);
    if (!staged && !st.editorConflicts?.size) {
        if (pending?.get(id) !== st) return false;
        pending.delete(id);
        if (!pending.size) retainedDocuments.delete(st.scope);
        if (!retainedDocuments.size && typeof window !== 'undefined') window.removeEventListener('beforeunload', guardDrafts);
        writeDocumentDraft(key, undefined, ownsDraft);
        return false;
    }
    if (!pending) {
        if (!retainedDocuments.size && typeof window !== 'undefined') window.addEventListener('beforeunload', guardDrafts);
        pending = new Map();
        retainedDocuments.set(st.scope, pending);
    }
    pending.set(id, st);
    const conflicts = Array.from(st.editorConflicts ?? []).filter(([owner]) => !peerOwners.has(owner));
    if (!staged && !conflicts.length) {
        writeDocumentDraft(key, undefined, ownsDraft);
        return false;
    }
    if (acknowledgingSave && !ownsDraft(readDocumentDraft(key))) return false;
    for (const [, draft] of conflicts) checkConflictIntake(draft);
    const written = writeDocumentDraft(key, {
        writer: tabWriterId,
        baseline: staged ? draftData(st.record) : undefined,
        title: st.pendingTitle, content: draftData(st.pendingContent),
        provisionalRefs: st.provisional && Object.fromEntries(st.provisional),
        conflicts,
    }, ownsDraft);
    for (const [owner, draft] of conflicts) {
        if (!draft.provisionalRefs || typeof draft.provisionalRefs !== 'object') continue;
        const refs = toRaw(draft.provisionalRefs);
        // A quota failure can remove our own stale journal. The live buffer
        // still owns its counts in that case.
        if (written) publishedIntake.set(refs, { key, owner });
        else publishedIntake.delete(refs);
    }
    return written;
}

function readIntake(refs?: Record<string, number>) {
    const counts = new Map(Object.entries(refs ?? {}).filter(([hash, count]) =>
        hash && Number.isSafeInteger(count) && count > 0));
    return counts.size ? counts : undefined;
}

function hasDocumentType(value: unknown): boolean {
    return typeof value === 'object' && value !== null && 'type' in value && value.type === 'doc';
}

function restoreDraft(id: string, st: DocState) {
    const recovered: RecoveredDraft[] = [];
    for (const key of documentDraftKeys(st.scope, id)) {
        const draft = readDocumentDraft(key) as {
            provisionalRefs?: Record<string, number>;
            baseline?: Document; title?: string; content?: TipTapDocument | null;
            conflicts?: [string, EditorConflictDraft | null][];
        } | undefined;
        if (!Array.isArray(draft?.conflicts)) continue;
        const source: RecoveredDraft = { key, snapshot: JSON.stringify(draft), pending: false, owners: new Map() };
        const retain = (owner: string, conflict: EditorConflictDraft) => {
            while (st.editorConflicts?.has(owner)) owner += ':peer';
            (st.editorConflicts ??= new Map()).set(owner, conflict);
            source.owners.set(owner, conflict);
        };
        for (const entry of draft.conflicts) {
            if (!Array.isArray(entry)) continue;
            const [owner, conflict] = entry;
            if (typeof owner === 'string' && typeof conflict?.title === 'string'
                && typeof conflict.baselineTitle === 'string' && hasDocumentType(conflict.content)
                && hasDocumentType(conflict.baselineContent)) retain(owner, conflict);
        }
        const base = draft.baseline;
        if (base?.id === id && typeof base.title === 'string' && (base.content === null || hasDocumentType(base.content))
            && (typeof draft.title === 'string' || draft.content === null || draft.content?.type === 'doc')) {
            if (st.record) {
                const baselineContent = base.content ?? { type: 'doc', content: [] };
                retain(key, { provisionalRefs: draft.provisionalRefs, title: typeof draft.title === 'string' ? draft.title : base.title,
                    content: draft.content === null ? { type: 'doc', content: [] }
                        : draft.content?.type === 'doc' ? draft.content : baselineContent,
                    baselineTitle: base.title, baselineContent });
            } else {
                // Retry against the original baseline, never a newer synced row.
                source.pending = true;
                source.intake = readIntake(draft.provisionalRefs);
                st.record = base;
                if (typeof draft.title === 'string') st.pendingTitle = draft.title;
                if (draft.content === null || draft.content?.type === 'doc') st.pendingContent = draft.content;
                st.status = 'error';
            }
        }
        recovered.push(source);
    }
    recoveredDrafts.set(st, recovered);
    syncDraft(id, st, true);
}

function getDocumentsMap(db = getDb()): Map<string, DocState> {
    const key = documentRecoveryScope(db.name);
    let scope = documentScopes.get(db);
    if (scope?.key !== key) {
        const documents = reactive(new Map<string, DocState>(retainedDocuments.get(key)));
        scope = { key, documents };
        documentScopes.set(db, scope);
        for (const st of documents.values()) saveDatabases.set(st, db);
    }
    return scope.documents;
}

function ensure(id: string, db = getDb()): DocState {
    const documentsMap = getDocumentsMap(db);
    let st = documentsMap.get(id);
    if (!st) {
        st = reactive({ scope: documentRecoveryScope(db.name), record: null, status: 'loading', nextGeneration: 0 }) as DocState;
        restoreDraft(id, st);
        const state = st;
        st.debouncedSave = useDebounceFn(() => {
            pendingSaves.delete(state);
            const origin = saveDatabases.get(state) ?? db;
            if (state.scope === documentRecoveryScope(origin.name)) return flushInDb(origin, id);
            return Promise.resolve();
        }, 750, { maxWait: 5_000 });
        documentsMap.set(id, st);
        saveDatabases.set(st, db);
    }
    return st;
}

function scheduleSave(id: string, db: Or3DB) {
    const st = getDocumentsMap(db).get(id);
    if (!st || !st.debouncedSave) return;
    pendingSaves.add(st);
    st.debouncedSave();
}

/**
 * Purpose:
 * Persist staged title or content updates to storage.
 *
 * Behavior:
 * Coalesces pending changes, updates the record, and reports successful writes.
 *
 * Constraints:
 * - No-op when there is nothing staged
 * - Serializes concurrent flush calls per document
 *
 * Non-Goals:
 * - Validation beyond the document schema
 *
 * @example
 * ```ts
 * await flush(documentId);
 * ```
 */
export async function flush(id: string, db = getDb()) {
    return flushInDb(db, id);
}

/** Called synchronously after capturing the editor transaction that inserted the image. */
export function registerDocumentIntake(id: string, hash: string, db: Or3DB): boolean {
    const st = getDocumentsMap(db).get(id);
    if (!st || st.pendingContent === undefined) return false;
    const counts = st.provisional ??= new Map();
    counts.set(hash, (counts.get(hash) ?? 0) + 1);
    syncDraft(id, st);
    return true;
}

// Keep counts journaled while the write is pending. Only consume the captured
// generation on success, leaving any intake registered during the write intact.
function captureIntake(st: DocState, includeRecovered = true) {
    const local = new Map(st.provisional);
    const counts = new Map(local);
    const sources = includeRecovered ? (recoveredDrafts.get(st) ?? []).filter(source =>
        source.pending && source.intake && JSON.stringify(readDocumentDraft(source.key)) === source.snapshot) : [];
    for (const source of sources) {
        for (const [hash, count] of source.intake!) counts.set(hash, (counts.get(hash) ?? 0) + count);
    }
    return {
        counts: counts.size ? counts : undefined,
        consume() {
            for (const source of sources) source.intake = undefined;
            for (const [hash, count] of local) {
                const remaining = (st.provisional?.get(hash) ?? 0) - count;
                if (remaining > 0) st.provisional!.set(hash, remaining);
                else st.provisional?.delete(hash);
            }
            if (!st.provisional?.size) st.provisional = undefined;
        },
    };
}

async function releaseIntake(db: Or3DB, counts?: Map<string, number>) {
    if (!counts) return;
    for (const [hash, count] of counts) {
        try { await changeRefCount(hash, -count, db); }
        catch (error) { reportError(error, { message: 'Could not release document image intake.' }); }
    }
}

async function flushInDb(db: Or3DB, id: string) {
    const st = getDocumentsMap(db).get(id);
    if (!st || !st.record) return;

    // Wait for the active generation, then persist anything staged while it ran.
    if (st.flushPromise) {
        await st.flushPromise;
        if (st.pendingTitle !== undefined || st.pendingContent !== undefined) {
            return flushInDb(db, id);
        }
        return;
    }

    if (st.pendingTitle === undefined && st.pendingContent === undefined) {
        return; // nothing to persist
    }

    // Cancel any pending debounced save.
    if (st.debouncedSave?.cancel) {
        st.debouncedSave.cancel();
    }
    pendingSaves.delete(st);

    const captured = captureIntake(st);
    const intake = captured.counts;
    const capturedTitleGeneration = st.pendingTitleGeneration;
    const capturedContentGeneration = st.pendingContentGeneration;
    let saveSucceeded = false;
    const didSaveSucceed = (): boolean => saveSucceeded;

    st.flushPromise = (async () => {
        const patch: Partial<Pick<Document, 'title' | 'content'>> = {};
        if (st.pendingTitle !== undefined) patch.title = st.pendingTitle;
        if (st.pendingContent !== undefined) patch.content = st.pendingContent;
        st.status = 'saving';
        try {
            const expected = { title: st.record!.title,
                content: st.record!.content ? JSON.parse(JSON.stringify(st.record!.content)) as TipTapDocument : null };
            const updated = intake
                ? await updateDocumentInDb(db, id, patch, expected, intake)
                : await updateDocumentInDb(db, id, patch, expected);
            if (updated) {
                st.record = updated;
                st.status = 'saved';
                st.lastError = undefined;
                saveSucceeded = true;
            } else {
                st.status = 'error';
            }
        } catch (e) {
            st.status = 'error';
            st.lastError = e;
            reportError(e, { message: 'Document could not be saved locally.', tags: { domain: 'documents' } });
        } finally {
            if (saveSucceeded) captured.consume();
            // Clear only the exact generations that were persisted. New edits
            // made during the write remain staged for the next flush.
            if (
                didSaveSucceed() &&
                st.pendingTitleGeneration === capturedTitleGeneration
            ) {
                st.pendingTitle = undefined;
                st.pendingTitleGeneration = undefined;
            }
            if (
                didSaveSucceed() &&
                st.pendingContentGeneration === capturedContentGeneration
            ) {
                st.pendingContent = undefined;
                st.pendingContentGeneration = undefined;
            }
            st.flushPromise = undefined;
            if (saveSucceeded) {
                // The edit was journaled before saving. A failed write changes
                // no draft fields and must not republish stale text on failure.
                syncDraft(id, st, true);
                for (const listener of saveListeners) {
                    try { listener(db, id); } catch { /* Notification must not affect persistence. */ }
                }
            }
        }
    })();

    await st.flushPromise;
    if (
        didSaveSucceed() &&
        (st.pendingTitle !== undefined || st.pendingContent !== undefined)
    ) {
        return flushInDb(db, id);
    }
}

/**
 * Purpose:
 * Hydrate a document into the shared in-memory cache.
 *
 * Behavior:
 * Loads from storage, updates state, and reports missing records.
 *
 * Constraints:
 * - Emits toast notifications on failure
 *
 * Non-Goals:
 * - Automatically rebasing unsaved changes over concurrent edits
 *
 * @example
 * ```ts
 * const doc = await loadDocument(documentId);
 * ```
 */
export async function loadDocument(id: string, db = getDb()) {
    return readDocument(id, db, false);
}

/** Refresh an open record without flashing its initial loading/saved status. */
export async function refreshDocument(id: string, db = getDb()) {
    return readDocument(id, db, true);
}

async function readDocument(id: string, db: Or3DB, background: boolean) {
    const st = ensure(id, db);
    const previousStatus = st.status;
    const readGeneration = st.readGeneration = (st.readGeneration ?? 0) + 1;
    const recordAtStart = st.record;
    const generationAtStart = st.nextGeneration;
    const hasPendingSave = () => st.pendingTitle !== undefined ||
        st.pendingContent !== undefined || !!st.flushPromise;
    const canAcceptRead = () => st.readGeneration === readGeneration && st.record === recordAtStart &&
        st.nextGeneration === generationAtStart && !hasPendingSave();
    if (!background && !hasPendingSave()) st.status = 'loading';
    try {
        const rec = await getDocumentInDb(db, id);
        // A read is not permission to acknowledge or rebase an unsaved edit.
        // Preserve its conflict baseline, and reject reads older than a save
        // or a new edit made while storage was being read.
        if (!canAcceptRead()) return st.record;
        st.record = rec || null;
        st.status = rec ? (background && previousStatus === 'saved' ? 'saved' : 'idle') : 'unavailable';
        st.lastError = undefined;
    } catch (e) {
        if (!canAcceptRead()) return st.record;
        st.status = 'error';
        st.lastError = e;
        reportError(e, { message: 'Document could not be loaded.', tags: { domain: 'documents' } });
    }
    return st.record;
}

/** Preserve an owned draft as a new document before rebasing its original buffer. */
export async function saveDocumentRecoveryCopy(
    id: string,
    draft: { title: string; content: TipTapDocument },
    options: { conflictOwner?: string; isCurrent: () => boolean },
    db = getDb(),
): Promise<Document> {
    const st = ensure(id, db);
    if (st.flushPromise) await st.flushPromise;
    if (!options.isCurrent()) throw new Error('The document changed. Your draft is still retained.');
    const generation = st.nextGeneration;
    const record = st.record;
    const conflict = options.conflictOwner ? st.editorConflicts?.get(options.conflictOwner) : undefined;
    const title = st.pendingTitle ?? record?.title ?? '';
    const content = st.pendingContent !== undefined ? st.pendingContent : record?.content;
    if (!conflict && (title !== draft.title || JSON.stringify(content) !== JSON.stringify(draft.content))) {
        throw new Error('The draft changed. Your edits are still retained.');
    }
    st.debouncedSave?.cancel();
    pendingSaves.delete(st);
    const captured = conflict ? undefined : captureIntake(st);
    if (conflict) checkConflictIntake(conflict);
    const intake = conflict ? readIntake(conflict.provisionalRefs) : captured?.counts;
    const copy = await createDocumentInDb(db, { title: `${draft.title || 'Untitled'} (recovered copy)`, content: draft.content }, undefined, intake);
    captured?.consume();
    if (conflict) delete conflict.provisionalRefs;
    const latest = await getDocumentInDb(db, id);
    if (!options.isCurrent() || st.nextGeneration !== generation || st.record !== record || st.flushPromise
        || (options.conflictOwner && st.editorConflicts?.get(options.conflictOwner) !== conflict)) {
        throw new Error(`Recovery copy saved as “${copy.title}”. Newer edits remain in the original buffer.`);
    }
    if (!latest) throw new Error(`Recovery copy saved as “${copy.title}”. The original is unavailable.`);
    if (conflict && options.conflictOwner) {
        // This pane owns only its conflicting draft. Shared pending edits belong
        // to the other panes and must remain staged for their normal save path.
        setDocumentEditorConflict(id, options.conflictOwner, undefined, db);
    } else {
        st.pendingTitle = undefined;
        st.pendingContent = undefined;
        st.pendingTitleGeneration = undefined;
        st.pendingContentGeneration = undefined;
        st.nextGeneration++;
        st.readGeneration = (st.readGeneration ?? 0) + 1;
        st.record = latest;
        st.status = 'idle';
        st.lastError = undefined;
        syncDraft(id, st);
    }
    return copy;
}

/** Accept a committed host write only after its existing buffers have been settled. */
export function acceptCommittedDocument(record: Document, db: Or3DB): void {
    const st = ensure(record.id, db);
    if (st.flushPromise || st.pendingTitle !== undefined || st.pendingContent !== undefined) {
        throw new Error('An unsaved document buffer must be reconciled before accepting this change.');
    }
    if (st.debouncedSave?.cancel) st.debouncedSave.cancel();
    pendingSaves.delete(st);
    st.record = record;
    st.status = 'saved';
    st.lastError = undefined;
    syncDraft(record.id, st);
}

/**
 * Purpose:
 * Create a new document and seed its cached state.
 *
 * Behavior:
 * Creates the record, caches it, and marks the state as idle.
 *
 * Constraints:
 * - Emits toast notifications on failure
 *
 * Non-Goals:
 * - Template selection or content generation
 *
 * @example
 * ```ts
 * const doc = await newDocument({ title: 'Plan' });
 * ```
 */
export async function newDocument(initial?: {
    title?: string;
    content?: TipTapDocument | null;
}) {
    try {
        const scope = captureProjectOperation();
        scope.assertCurrent('write');
        const db = scope.db;
        const rec = await createDocumentInDb(db, initial, () => scope.assertCurrent('write'));
        const st = ensure(rec.id, db);
        st.record = rec;
        st.status = 'idle';
        return rec;
    } catch (e) {
        reportError(e, { message: 'Document could not be created.', tags: { domain: 'documents' } });
        throw e;
    }
}

/**
 * Purpose:
 * Stage a title change and schedule a debounced save.
 *
 * Behavior:
 * Updates pending title state and queues a flush.
 *
 * Constraints:
 * - Requires a loaded document record
 *
 * Non-Goals:
 * - Immediate persistence
 *
 * @example
 * ```ts
 * setDocumentTitle(documentId, 'New Title');
 * ```
 */
export function setDocumentTitle(id: string, title: string, db = getDb()) {
    const st = ensure(id, db);
    if (st.record) {
        st.pendingTitle = title;
        st.pendingTitleGeneration = ++st.nextGeneration;
        syncDraft(id, st);
        scheduleSave(id, db);
    }
}

/**
 * Purpose:
 * Stage content changes and schedule a debounced save.
 *
 * Behavior:
 * Updates pending content state and queues a flush.
 *
 * Constraints:
 * - Requires a loaded document record
 *
 * Non-Goals:
 * - Immediate persistence
 *
 * @example
 * ```ts
 * setDocumentContent(documentId, tiptapJson);
 * ```
 */
export function setDocumentContent(id: string, content: TipTapDocument | null, db = getDb()) {
    const st = ensure(id, db);
    if (st.record) {
        st.pendingContent = content;
        st.pendingContentGeneration = ++st.nextGeneration;
        syncDraft(id, st);
        scheduleSave(id, db);
    }
}

export function discardDocumentDraft(id: string, owner: string | undefined, db: Or3DB) {
    const st = ensure(id, db);
    if (owner) return setDocumentEditorConflict(id, owner, undefined, db);
    if (st.flushPromise) return;
    const captured = captureIntake(st);
    captured.consume();
    void releaseIntake(db, captured.counts);
    st.debouncedSave?.cancel();
    pendingSaves.delete(st);
    st.pendingTitle = undefined;
    st.pendingContent = undefined;
    st.pendingTitleGeneration = st.pendingContentGeneration = undefined;
    st.nextGeneration++;
    syncDraft(id, st);
}

/** Retain a competing pane's draft without replacing the shared pending save. */
export function setDocumentEditorConflict(id: string, key: string, draft: EditorConflictDraft | undefined, db = getDb()): void {
    const st = ensure(id, db);
    const previous = st.editorConflicts?.get(key);
    const source = previous && recoveredDrafts.get(st)?.find(item => item.owners.has(key));
    if (draft) {
        if (!source && previous?.provisionalRefs) draft.provisionalRefs = previous.provisionalRefs;
        (st.editorConflicts ??= new Map()).set(key, draft);
        syncDraft(id, st);
    } else if (previous && st.editorConflicts?.delete(key)) {
        checkConflictIntake(previous);
        const refs = source?.owners.get(key)?.provisionalRefs ?? previous.provisionalRefs;
        syncDraft(id, st);
        if (refs && !source?.owners.has(key) && !Array.from(st.editorConflicts.values()).includes(previous))
            void releaseIntake(db, readIntake(refs));
    }
}

/**
 * Purpose:
 * Access the reactive state container for a document.
 *
 * Behavior:
 * Returns existing state or creates it lazily.
 *
 * Constraints:
 * - Creation sets status to loading
 *
 * Non-Goals:
 * - Fetching the record from storage
 *
 * @example
 * ```ts
 * const state = useDocumentState(documentId);
 * ```
 */
export function useDocumentState(id: string, db = getDb()) {
    return getDocumentsMap(db).get(id) || ensure(id, db);
}

/**
 * Purpose:
 * Inspect all cached document states.
 *
 * Behavior:
 * Returns the shared reactive map.
 *
 * Constraints:
 * - Mutating the map directly can break invariants
 *
 * Non-Goals:
 * - Access control or filtering
 *
 * @example
 * ```ts
 * const stateMap = useAllDocumentsState();
 * ```
 */
export function useAllDocumentsState() {
    return getDocumentsMap();
}

// ---- Minimal internal peek helpers for multi-pane hook integration ----
// Whether there are staged (pending) changes that would trigger a save on flush.
/**
 * Internal API.
 *
 * Purpose:
 * Detect whether a document has staged changes.
 *
 * Behavior:
 * Returns true when title or content is pending.
 *
 * Constraints:
 * - Requires state to be present
 *
 * Non-Goals:
 * - Triggering a save
 */
export function __hasPendingDocumentChanges(id: string): boolean {
    const st = getDocumentsMap().get(id);
    return !!(
        st &&
        st.record &&
        (st.pendingTitle !== undefined || st.pendingContent !== undefined)
    );
}

// Read current status (used to confirm a flush produced a saved state).
/**
 * Internal API.
 *
 * Purpose:
 * Read a document status without creating state.
 *
 * Behavior:
 * Returns the status value if the state exists.
 *
 * Constraints:
 * - Returns undefined when not cached
 *
 * Non-Goals:
 * - Loading or initializing state
 */
export function __peekDocumentStatus(
    id: string
): DocState['status'] | undefined {
    return getDocumentsMap().get(id)?.status;
}

// Release a document's in-memory state (after ensuring pending changes flushed).
// This lets GC reclaim large TipTap JSON payloads when switching away.
/**
 * Purpose:
 * Release cached state for a document to reduce memory usage.
 *
 * Behavior:
 * Optionally flushes pending changes, clears cached content, and
 * removes the entry from the state map.
 *
 * Constraints:
 * - Unsaved edits prevent release, including after a failed flush
 *
 * Non-Goals:
 * - Deleting the document record from storage
 *
 * @example
 * ```ts
 * await releaseDocument(documentId, { flush: true });
 * ```
 */
export async function releaseDocument(
    id: string,
    opts: { flush?: boolean; deleteEntry?: boolean } = {},
    db = getDb(),
) {
    // Rename to avoid shadowing the exported flush(id) function above.
    const { flush: shouldFlush = true, deleteEntry = true } = opts;
    const documentsMap = getDocumentsMap(db);
    const st = documentsMap.get(id);
    if (!st || st.editorOwners) return;
    // Cancel any pending debounced save
    if (st.debouncedSave?.cancel) {
        st.debouncedSave.cancel();
    }
    pendingSaves.delete(st);

    if (shouldFlush) {
        try {
            await flushInDb(db, id);
        } catch { /* Silently ignore flush errors during release */ }
    }
    if (!shouldFlush && !st.flushPromise && st.provisional) {
        // The retained draft can still be retried later as a fresh ownership delta.
        const captured = captureIntake(st, false);
        captured.consume();
        syncDraft(id, st);
        await releaseIntake(db, captured.counts);
    }
    // Release is cache eviction, not a user-authorized discard. A failed save
    // or an edit staged while release awaited storage must remain retryable.
    if (documentsMap.get(id) !== st || st.editorOwners || st.flushPromise || st.pendingTitle !== undefined || st.pendingContent !== undefined || st.editorConflicts?.size) {
        return;
    }
    // Null record to drop heavy content reference; then optionally drop entry entirely.
    if (st.record) {
        try {
            // Remove large nested content tree reference if present.
            if (st.record.content) {
                (st.record as { content?: unknown }).content = undefined;
            }
        } catch { /* Silently ignore content cleanup errors */ }
        st.record = null;
    }
    st.pendingTitle = undefined;
    st.pendingContent = undefined;
    st.pendingTitleGeneration = undefined;
    st.pendingContentGeneration = undefined;
    syncDraft(id, st);
    if (deleteEntry) {
        documentsMap.delete(id);
    }
}

/** Keep a pane's buffer alive until its final editor closes, in its originating workspace. */
export function retainDocumentEditor(id: string, db = getDb()): () => Promise<void> {
    const st = ensure(id, db);
    st.editorOwners = (st.editorOwners ?? 0) + 1;
    let released = false;
    return async () => {
        if (released) return;
        released = true;
        st.editorOwners = Math.max(0, (st.editorOwners ?? 1) - 1);
        if (!st.editorOwners) await releaseDocument(id, {}, db);
    };
}

// HMR cleanup: clear all pending timers on module disposal
if (import.meta.hot) {
    import.meta.hot.dispose(() => {
        for (const st of pendingSaves) {
            if (st.debouncedSave?.cancel) {
                st.debouncedSave.cancel();
            }
        }
        if (typeof window !== 'undefined') window.removeEventListener('beforeunload', guardDrafts);
        pendingSaves.clear();
    });
}
