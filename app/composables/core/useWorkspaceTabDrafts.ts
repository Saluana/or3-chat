import { policyNumber } from '../../../shared/config/operator-policy';
import { readonly, ref, shallowReactive } from 'vue';
import type {
    LargeTextBlock,
    PassageQuote,
    PersistedDraftAttachment,
    PersistedWorkspaceTabDraft,
    UploadedImage,
    WorkspaceDraftComposerSettings,
} from '~/components/chat/chat-input/types';
import { getActiveWorkspaceId, getDb, getWorkspaceDb, type Or3DB, type WorkspaceDraftVersionRow } from '~/db/client';
import { getFileBlob } from '~/db/files';
import { newId } from '~/db/util';
import {
    LEGACY_JOURNAL_PREFIX, JOURNAL_PREFIX, journalStorage, draftJournalWriter,
    parseDraftJournal, type JournalRecord,
    commitDraftVersion, DraftVersionCapacityError, listDraftVersions, readDraftSnapshot,
    removeDraftVersion, type DraftBaseline, type DraftSource,
} from '~/db/workspace-draft-recovery';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';

export interface WorkspaceChatTabDraft {
    version: 1;
    text: string;
    editorJson?: Record<string, unknown>;
    attachments: UploadedImage[];
    /** Saved attachments not yet turned back into live files; resolved by `load`. */
    attachmentRefs?: PersistedDraftAttachment[];
    /** Saved attachments whose bytes are gone, so the user must attach them again. */
    missingAttachments?: PersistedDraftAttachment[];
    /** Original slots of unavailable files. Runtime only, to keep saved references in order. */
    missingAttachmentPositions?: number[];
    largeTextBlocks: LargeTextBlock[];
    quotes?: PassageQuote[];
    composer?: WorkspaceDraftComposerSettings;
    updatedAt: number;
}

/**
 * Whose draft this is: the workspace database, the signed-in account, and the
 * memory key derived from both. Callers capture it when they restore a draft
 * and pass it back, so a late write after a workspace or account change lands
 * with its original owner instead of the new one.
 */
export interface WorkspaceDraftScope {
    readonly key: string;
    readonly accountKey: string;
    readonly db: Or3DB | null;
}

const PERSIST_DEBOUNCE_MS = 400;
/** After a failed write: retry at 2x, 4x, ... the debounce, up to this many times, then wait for the next edit or page hide. */
const MAX_SAVE_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 30_000;
/** Text, editor JSON and pasted blocks together. Larger drafts stay memory-only. */
const MAX_PERSISTED_DRAFT_CHARS = policyNumber('chat.draftRecovery.maxSerializedChars', 500000);

interface DraftEntry {
    scope: WorkspaceDraftScope;
    tabId: string;
    draft: WorkspaceChatTabDraft;
    /** Hydration also caches orphan tabs that no editor has opened. */
    unopened?: boolean;
}

export type SavedDraftVersion = WorkspaceDraftVersionRow & { readonly memoryOnly?: true; readonly retryable?: boolean };
let archiving = 0;
const temporaryVersions = new Map<string, { key: string; row: SavedDraftVersion }>();
const drafts = new Map<string, DraftEntry>();
const discardTimers = new Map<string, ReturnType<typeof setTimeout>>();
const dirty = new Map<string, { scope: WorkspaceDraftScope; tabId: string }>();
/** Independent flushes may overlap; success for one tab cannot acknowledge another. */
const failedDrafts = shallowReactive(new Map<string, 'capacity' | 'save'>());
/** Local receipts keep unchanged large buffers from requesting needless confirmations. */
const durableDrafts = new Map<string, PersistedWorkspaceTabDraft | null>();
const inFlightDrafts = new Map<string, { scope: WorkspaceDraftScope; tabId: string; count: number }>();
const hydrations = new Map<string, { db: Or3DB; promise: Promise<void>; done: boolean; errors: Map<string, unknown> }>();
let persistTimer: ReturnType<typeof setTimeout> | undefined;
const hasPersistTimer = (): boolean => Boolean(persistTimer);
let retryArmed = false;
let failedRounds = 0;
let lifecycleBound = false;
let recoveryChannel: BroadcastChannel | undefined;
/** True while a draft could not be written to local storage. */
const saveFailed = ref(false);
const versionsRevision = ref(0);
// A duplicated tab clones sessionStorage. Identity is always new for this page.
const writerId = newId();
const sequences = new Map<string, number>();
const baselines = new Map<string, DraftBaseline>();
const restoredSources = new Map<string, DraftSource>();
const hintKey = (scope: WorkspaceDraftScope, tab: string) => `or3:draft-restore:${encodeURIComponent(scope.key)}:${encodeURIComponent(tab)}`;
function readHint(scope: WorkspaceDraftScope, tab: string): string | null {
    try { return typeof window === 'undefined' ? null : window.sessionStorage.getItem(hintKey(scope, tab)); } catch { return null; }
}
function writeHint(scope: WorkspaceDraftScope, tab: string, writer: string): void {
    try { window.sessionStorage.setItem(hintKey(scope, tab), writer); } catch { /* Recovery list remains available. */ }
}
function advanceSequence(key: string): number {
    // A replacement or discard can overwrite the last receipt before its
    // promise settles. Undo needs its own journal or confirmed write.
    durableDrafts.delete(key);
    const next = (sequences.get(key) ?? 0) + 1; sequences.set(key, next); return next;
}

export function currentWorkspaceDraftScope(): WorkspaceDraftScope {
    let workspaceId = 'local';
    let accountKey = 'local';
    let db: Or3DB | null = null;
    try {
        workspaceId = getActiveWorkspaceId() ?? 'local';
        accountKey = getLocalWorkspaceSession()?.user?.id ?? 'local';
        db = getDb();
    } catch {
        // Storage can be unavailable; drafts then live in memory only.
    }
    return { key: `${workspaceId}\u0000${accountKey}`, accountKey, db };
}

function memoryKey(scope: WorkspaceDraftScope, tabId: string): string {
    return `${scope.key}\u0000${tabId}`;
}

function releaseDraftAttachments(draft: WorkspaceChatTabDraft | undefined): void {
    if (!draft) return;
    const released = new Set<string>();
    for (const attachment of draft.attachments) {
        const url = attachment.url;
        if (!url || !url.startsWith('blob:') || released.has(url)) continue;
        released.add(url);
        try {
            URL.revokeObjectURL(url);
        } catch {
            // Browser lifecycle teardown can already have released the URL.
        }
    }
}

function clearDiscardTimer(key: string): void {
    const timer = discardTimers.get(key);
    if (timer) clearTimeout(timer);
    discardTimers.delete(key);
}

function serializeDraft(draft: WorkspaceChatTabDraft): string | null {
    const attachments: PersistedDraftAttachment[] = [
        ...draft.attachments.flatMap((attachment) =>
            attachment.status === 'ready' && attachment.hash
                ? [{
                    hash: attachment.hash,
                    name: attachment.name,
                    mime: attachment.mime,
                    kind: attachment.kind,
                }]
                : []
        ),
        ...(draft.attachmentRefs ?? []),
    ];
    // Rebuild the original list. Moving unavailable files to the end would turn
    // opening a saved draft into an edit and trigger an unnecessary unload warning.
    draft.missingAttachments?.forEach((file, i) => {
        attachments.splice(draft.missingAttachmentPositions?.[i] ?? attachments.length, 0, file);
    });
    if (!draft.text.trim() && !attachments.length && !draft.largeTextBlocks.length && !draft.quotes?.length
        && typeof draft.composer?.pendingPromptId !== 'string') return null;
    return JSON.stringify({
        version: 1,
        text: draft.text,
        editorJson: draft.editorJson,
        attachments,
        largeTextBlocks: draft.largeTextBlocks,
        quotes: draft.quotes,
        composer: draft.composer,
        updatedAt: draft.updatedAt,
    } satisfies PersistedWorkspaceTabDraft);
}

/** Null means empty; undefined means too large to persist, never a discard. */
function toPersisted(draft: WorkspaceChatTabDraft): PersistedWorkspaceTabDraft | null | undefined {
    const serialized = serializeDraft(draft);
    if (serialized === null) return null;
    if (serialized.length > MAX_PERSISTED_DRAFT_CHARS) return undefined;
    // The round trip also strips Vue proxies, which structured clone rejects.
    return JSON.parse(serialized) as PersistedWorkspaceTabDraft;
}

type UntrustedPersistedDraft = Omit<PersistedWorkspaceTabDraft, 'version' | 'attachments' | 'quotes'> & {
    version?: unknown;
    attachments?: Array<PersistedWorkspaceTabDraft['attachments'][number] | null | undefined>;
    quotes?: Array<PassageQuote | null | undefined>;
};
function fromPersisted(value: UntrustedPersistedDraft | null | undefined): WorkspaceChatTabDraft | null {
    if (
        !value || value.version !== 1 || typeof value.text !== 'string'
        || !Array.isArray(value.attachments) || !Array.isArray(value.largeTextBlocks)
    ) return null;
    return {
        version: 1,
        text: value.text,
        editorJson: value.editorJson,
        attachments: [],
        attachmentRefs: value.attachments.filter((ref): ref is PersistedWorkspaceTabDraft['attachments'][number] => typeof ref?.hash === 'string' && Boolean(ref.hash)),
        largeTextBlocks: value.largeTextBlocks,
        quotes: Array.isArray(value.quotes) ? value.quotes.filter((q): q is PassageQuote =>
            typeof q?.id === 'string' && typeof q.text === 'string' && typeof q.comment === 'string') : undefined,
        composer: value.composer,
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
    };
}

/**
 * IndexedDB writes begun while a page unloads are routinely dropped, so every
 * draft change is also journaled synchronously to localStorage. The journal is
 * merged when drafts load and removed once IndexedDB confirms the same change.
 */
const MAX_JOURNAL_CHARS = policyNumber('chat.draftRecovery.maxJournalChars', 100000);
function journalKey(scope: WorkspaceDraftScope, tabId: string, sequence = sequences.get(memoryKey(scope, tabId)) ?? 0): string {
    return `${JOURNAL_PREFIX}${encodeURIComponent(scope.key)}:${encodeURIComponent(tabId)}:${writerId}:${sequence}`;
}
// A new page has a unique writer. Remember its last successful journal even
// across failed setItem calls, so typing never needs to scan all localStorage.
const lastJournal = new Map<string, string>();
function writeJournal(scope: WorkspaceDraftScope, tabId: string, draft: PersistedWorkspaceTabDraft | null): void {
    writeHint(scope, tabId, writerId);
    const storage = journalStorage();
    if (!storage || !scope.db) return;
    try {
        const key = memoryKey(scope, tabId);
        const source = restoredSources.get(key);
        const record: JournalRecord = { tabId, updatedAt: draft?.updatedAt ?? Date.now(), draft,
            writerId, sequence: sequences.get(key) ?? 0, source,
            baseline: source === 'legacy' ? baselines.get(key) : undefined };
        const serialized = JSON.stringify(record);
        if (serialized.length > MAX_JOURNAL_CHARS) return;
        const next = journalKey(scope, tabId);
        const previous = lastJournal.get(key);
        storage.setItem(next, serialized);
        lastJournal.set(key, next);
        if (previous && previous !== next) storage.removeItem(previous);
    } catch { /* Native persistence still runs; unload guard checks the exact journal. */ }
}
function clearJournalCoveredBy(scope: WorkspaceDraftScope, tabId: string, sequence: number,
    savedDraft: PersistedWorkspaceTabDraft | null): void {
    const storage = journalStorage();
    if (!storage) return;
    try {
        const prefix = `${JOURNAL_PREFIX}${encodeURIComponent(scope.key)}:${encodeURIComponent(tabId)}:${writerId}:`;
        const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((key): key is string => !!key?.startsWith(prefix));
        for (const key of keys) {
            const raw = storage.getItem(key); if (!raw) continue;
            const record = JSON.parse(raw) as JournalRecord;
            if (record.writerId === writerId && record.tabId === tabId && Number.isSafeInteger(record.sequence)
                && record.sequence! <= sequence && key === journalKey(scope, tabId, record.sequence)
                && (record.sequence! < sequence || JSON.stringify(record.draft) === JSON.stringify(savedDraft))
                && (record.draft === null || fromPersisted(record.draft)) && storage.getItem(key) === raw) {
                storage.removeItem(key);
            }
        }
    } catch { /* Unknown records remain available for recovery. */ }
}
interface JournalEntry {
    key: string;
    raw: string;
    record: JournalRecord;
}
function readJournals(scope: WorkspaceDraftScope, errors: Map<string, unknown>): JournalEntry[] {
    const storage = journalStorage(); if (!storage) return [];
    const prefixes = [JOURNAL_PREFIX, LEGACY_JOURNAL_PREFIX].map(prefix => `${prefix}${encodeURIComponent(scope.key)}:`);
    const results = new Map<string, JournalEntry>();
    const older: JournalEntry[] = [];
    for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index); if (!key) continue;
        const prefix = prefixes.find(prefix => key.startsWith(prefix)); if (!prefix) continue;
        let tabId: string;
        try { tabId = decodeURIComponent(key.slice(prefix.length).split(':')[0]!); }
        catch { continue; } // Unknown keys remain untouched and cannot own a valid tab.
        try {
            const raw = storage.getItem(key); if (raw === null) continue;
            const { record, writerKey } = parseDraftJournal(raw, key, prefix, tabId);
            // Storage enumeration order is unspecified. Older clients left one
            // immutable key per edit, including clears, even when IDB was full.
            if (writerKey) {
                const previous = results.get(writerKey);
                if (previous && previous.record.sequence! >= record.sequence!) {
                    older.push({ key, raw, record });
                    continue;
                }
                if (previous) older.push(previous);
                results.set(writerKey, { key, raw, record });
            } else {
                results.set(key, { key, raw, record });
            }
        } catch (error) {
            // Keep unread bytes protected without blocking every other chat.
            errors.set(tabId, error);
        }
    }
    // Never mutate Storage while enumerating it. A higher immutable sequence
    // covers these edits even when the database cannot import the head yet.
    for (const { key, raw, record } of older) {
        try {
            if (!errors.has(record.tabId) && storage.getItem(key) === raw) storage.removeItem(key);
        } catch { /* Re-evaluate on the next load. */ }
    }
    return [...results.values()];
}

interface DraftSaveResult {
    saved: boolean;
    full?: boolean;
    persisted?: PersistedWorkspaceTabDraft | null;
}

/** Return the confirmed snapshot, or a rejected write to retain for retry. */
async function persist(scope: WorkspaceDraftScope, tabId: string): Promise<DraftSaveResult> {
    let db = scope.db;
    if (!db) return { saved: true };
    // Eviction or history rebind may close a mounted composer's handle.
    // A restored handle can acknowledge that same account/workspace only.
    if (!db.isOpen()) {
        const restoredDb = db.name.startsWith('or3-db-')
            ? getWorkspaceDb(db.name.slice('or3-db-'.length)) : hydrations.get(scope.key)?.db;
        if (restoredDb?.isOpen() && restoredDb.name === db.name) db = restoredDb;
    }
    const key = memoryKey(scope, tabId);
    const flight = inFlightDrafts.get(key) ?? { scope, tabId, count: 0 };
    flight.count++;
    inFlightDrafts.set(key, flight);
    try {
        const entry = drafts.get(key);
        const persisted = entry ? toPersisted(entry.draft) : null;
        if (persisted === undefined) return { saved: false };
        const sequence = sequences.get(key) ?? advanceSequence(key);
        const receipt = await commitDraftVersion(db, { account: scope.accountKey, tab: tabId,
            writer: writerId, sequence, draft: persisted, baseline: baselines.get(key), source: restoredSources.get(key) });
        if (!receipt.superseded && sequence === sequences.get(key)) {
            baselines.set(key, receipt.baseline);
            restoredSources.delete(key);
            if (matchesCurrentDraftReceipt(key, receipt.persisted)) durableDrafts.set(key, receipt.persisted);
        }
        clearJournalCoveredBy(scope, tabId, sequence, receipt.persisted);
        notifyVersionsChanged(db, scope.accountKey);
        return { saved: !receipt.superseded, persisted: receipt.persisted };
    } catch (error) {
        console.warn('[tab-drafts] Draft was not saved to local storage', error);
        return { saved: false, full: error instanceof DraftVersionCapacityError };
    } finally {
        flight.count--;
        if (flight.count === 0 && inFlightDrafts.get(key) === flight) inFlightDrafts.delete(key);
    }
}

function markDirty(scope: WorkspaceDraftScope, tabId: string): void {
    if (!scope.db) return;
    dirty.set(memoryKey(scope, tabId), { scope, tabId });
    // A fresh edit restarts the retry cycle and pulls a pending retry forward.
    if (persistTimer && !retryArmed) return;
    if (persistTimer) clearTimeout(persistTimer);
    retryArmed = false;
    failedRounds = 0;
    persistTimer = setTimeout(() => void flushWorkspaceTabDrafts(), PERSIST_DEBOUNCE_MS);
}

function matchesCurrentDraftReceipt(key: string, persisted: PersistedWorkspaceTabDraft | null | undefined): boolean {
    const current = drafts.get(key)?.draft;
    return JSON.stringify(current ? toPersisted(current) : null) === JSON.stringify(persisted);
}

function updateSaveFailure(key: string, result: DraftSaveResult): void {
    if (!result.saved) {
        failedDrafts.set(key, result.full ? 'capacity' : 'save');
    } else if (matchesCurrentDraftReceipt(key, result.persisted)) {
        // An older save or discard cannot acknowledge a later failed edit.
        failedDrafts.delete(key);
    }
}

/** Write every pending draft now (also runs when the page is hidden). Failed writes stay pending and are retried. */
export async function flushWorkspaceTabDrafts(): Promise<void> {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = undefined;
    retryArmed = false;
    const batch = [...dirty.values()];
    dirty.clear();
    const outcomes = await Promise.all(
        batch.map(async (entry) => ({ entry, ...await persist(entry.scope, entry.tabId) }))
    );
    const failed = outcomes.filter((outcome) => !outcome.saved);
    for (const outcome of outcomes) {
        const { scope, tabId } = outcome.entry;
        updateSaveFailure(memoryKey(scope, tabId), outcome);
    }
    saveFailed.value = failedDrafts.size > 0;
    if (!failed.length) {
        if (batch.length && !failedDrafts.size) {
            failedRounds = 0;
        }
        return;
    }
    for (const { entry } of failed) {
        const key = memoryKey(entry.scope, entry.tabId);
        if (!dirty.has(key)) dirty.set(key, entry);
    }
    failedRounds += 1;
    if (failedRounds <= MAX_SAVE_RETRIES && !hasPersistTimer()) {
        retryArmed = true;
        persistTimer = setTimeout(
            () => void flushWorkspaceTabDrafts(),
            Math.min(MAX_RETRY_DELAY_MS, PERSIST_DEBOUNCE_MS * 2 ** failedRounds)
        );
    }
}

function notifyVersionsChanged(db: Or3DB, account: string): void {
    versionsRevision.value++;
    try { recoveryChannel?.postMessage({ db: db.name, account }); }
    catch { /* Cross-page notification cannot invalidate a confirmed database write. */ }
}

function bindPageLifecycle(): void {
    if (lifecycleBound || typeof window === 'undefined') return;
    lifecycleBound = true;
    if (typeof BroadcastChannel !== 'undefined') {
        recoveryChannel = new BroadcastChannel('or3:draft-recovery:v1');
        recoveryChannel.onmessage = () => { versionsRevision.value++; };
    }
    window.addEventListener('storage', event => { if (event.key?.startsWith('or3:tab-draft-journal:')) versionsRevision.value++; });
    window.addEventListener('pagehide', () => void flushWorkspaceTabDrafts());
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void flushWorkspaceTabDrafts();
    });
}

/** Loads this account's saved drafts once per workspace database; memory edits win. */
async function hydrate(scope: WorkspaceDraftScope, requestedTab: string): Promise<void> {
    const db = scope.db;
    if (!db) return;
    const existing = hydrations.get(scope.key);
    if (existing?.db === db && !(existing.done && existing.errors.has(requestedTab))) {
        await existing.promise;
        if (existing.errors.has(requestedTab)) throw existing.errors.get(requestedTab);
        return;
    }
    const entry = { db, promise: Promise.resolve(), done: false, errors: new Map<string, unknown>() };
    entry.promise = (async () => {
        try {
            const rows = await db.workspace_tab_drafts
                .where('account_key').equals(scope.accountKey).toArray();
            const states = await db.workspace_draft_versions.where('account_key').equals(scope.accountKey).toArray();
            const journalChoices = new Map<string, { draft: PersistedWorkspaceTabDraft | null; source: DraftSource }>();
            // Import every independent journal before cleanup. Clock ties/age cannot authorize loss.
            for (const { key: journalStorageKey, raw, record } of readJournals(scope, entry.errors)) {
                if (entry.errors.has(record.tabId)) continue;
                const recordWriter = draftJournalWriter(record, raw);
                const hint = readHint(scope, record.tabId);
                const selected = hint === recordWriter || (!hint && !journalChoices.has(record.tabId));
                let receipt: { persisted: PersistedWorkspaceTabDraft | null; superseded: boolean };
                let imported = true;
                try {
                    receipt = await commitDraftVersion(db, { account: scope.accountKey, tab: record.tabId,
                        writer: recordWriter, sequence: record.sequence ?? 1, draft: record.draft,
                        baseline: record.baseline, source: record.source, archiveOnly: recordWriter !== writerId && !selected });
                } catch (error) {
                    if (!(error instanceof DraftVersionCapacityError)) console.warn('[tab-drafts] Journal archive deferred', error);
                    // Archive failures are write limits, not read failures. Keep
                    // the journal intact and restore its bytes without importing.
                    imported = false;
                    receipt = { persisted: record.draft, superseded: false };
                }
                if (!receipt.superseded && selected) {
                    journalChoices.set(record.tabId, { draft: receipt.persisted,
                        source: { writer: recordWriter, sequence: record.sequence ?? 1 } });
                    writeHint(scope, record.tabId, recordWriter);
                }
                // v2 keys include sequence and are immutable. Legacy mutable keys remain untouched.
                try {
                    const storage = journalStorage();
                    if (imported && journalStorageKey.startsWith(JOURNAL_PREFIX) && storage?.getItem(journalStorageKey) === raw) storage.removeItem(journalStorageKey);
                } catch { /* Already archived; retaining a journal is safe to retry. */ }
            }
            const { versions, baselineFor } = await readDraftSnapshot(db, scope.accountKey);
            const tabs = new Set([...rows.map(row => row.tab_id), ...versions.map(row => row.tab_id), ...journalChoices.keys()]);
            const hints = new Map<string, string | null>();
            for (const tabId of tabs) {
                const key = memoryKey(scope, tabId);
                if (drafts.has(key) || dirty.has(key) || inFlightDrafts.has(key) || entry.errors.has(tabId)) continue;
                hints.set(tabId, readHint(scope, tabId));
            }
            // A discarded tab still has a sequence floor. Match each hint once,
            // preferring the first sorted version over a retired writer.
            const hintedByTab = new Map<string, WorkspaceDraftVersionRow>();
            function matchHint(row: WorkspaceDraftVersionRow) {
                if (hints.get(row.tab_id) === row.writer_id && !hintedByTab.has(row.tab_id)) hintedByTab.set(row.tab_id, row);
            }
            for (const row of versions) matchHint(row);
            for (const row of states) if (row.kind === 'retired') matchHint(row);
            for (const tabId of hints.keys()) {
                const key = memoryKey(scope, tabId);
                const hinted = hintedByTab.get(tabId);
                const baseline = baselineFor(tabId);
                baselines.set(key, baseline);
                const journal = journalChoices.get(tabId);
                const value = journal ? journal.draft : hinted ? hinted.draft : baseline.canonical?.draft;
                if (value !== undefined) durableDrafts.set(key, value);
                const restored = value ? fromPersisted(value) : null;
                if (restored) {
                    drafts.set(key, { scope, tabId, draft: restored, unopened: true });
                    const head = hinted ?? baseline.state;
                    const source = head && JSON.stringify(head.draft) === JSON.stringify(value)
                        ? { writer: head.writer_id, sequence: head.sequence } : 'legacy';
                    restoredSources.set(key, journal?.source ?? source);
                }
            }
            versionsRevision.value++;
        } catch (error) {
            hydrations.delete(scope.key);
            console.warn('[tab-drafts] Saved drafts could not be read', error);
            throw error;
        }
        entry.done = true;
    })();
    hydrations.set(scope.key, entry);
    await entry.promise;
    if (entry.errors.has(requestedTab)) throw entry.errors.get(requestedTab);
}

async function resolveAttachment(
    db: Or3DB,
    ref: PersistedDraftAttachment,
    preview = true
): Promise<UploadedImage | null> {
    const [blob, meta] = await Promise.all([getFileBlob(ref.hash, db), db.file_meta.get(ref.hash)]);
    if (!blob || meta?.deleted) return null;
    const mime = ref.mime || blob.type;
    const file = new File([blob], ref.name, { type: mime });
    let url = '';
    try {
        if (preview) url = URL.createObjectURL(file);
    } catch {
        // Preview is optional; the file itself is what gets sent.
    }
    return { file, url, name: ref.name, hash: ref.hash, status: 'ready', meta, mime, kind: ref.kind };
}

function samePersistedContent(a: PersistedWorkspaceTabDraft | null, b: PersistedWorkspaceTabDraft | null): boolean {
    // Re-capturing an unchanged editor advances its timestamp, not its user data.
    return JSON.stringify(a ? { ...a, updatedAt: 0 } : null) ===
        JSON.stringify(b ? { ...b, updatedAt: 0 } : null);
}

function hasUnsavedAttachments(draft: WorkspaceChatTabDraft | undefined): boolean {
    return draft?.attachments.some(item => item.status !== 'ready' || !item.hash) ?? false;
}

/** Pending writes need confirmation only when neither a receipt nor the synchronous journal protects their bytes. */
function needsUnloadConfirmation(): boolean {
    if (archiving || temporaryVersions.size) return true;
    const pending = new Map<string, { scope: WorkspaceDraftScope; tabId: string }>(dirty);
    for (const [key, entry] of drafts) pending.set(key, entry);
    for (const [key, flight] of inFlightDrafts) pending.set(key, flight);
    for (const [key, { scope, tabId }] of pending) {
        try {
            const draft = drafts.get(key)?.draft;
            if (hasUnsavedAttachments(draft)) return true;
            const current = draft ? toPersisted(draft) : null;
            if (current === undefined) return true;
            const durable = durableDrafts.get(key);
            if (durable !== undefined && samePersistedContent(current, durable)) continue;
            const raw = journalStorage()?.getItem(journalKey(scope, tabId));
            const record = raw ? JSON.parse(raw) as JournalRecord : null;
            if (record?.tabId === tabId && record.writerId === writerId && record.sequence === sequences.get(key) &&
                (record.draft === null || fromPersisted(record.draft)) && samePersistedContent(current, record.draft)) continue;
            return true;
        } catch {
            return true;
        }
    }
    return false;
}

/**
 * Unsent composer drafts per tab. Memory is the fast path; drafts also persist
 * to the workspace database (local only, never synchronized) so they survive a
 * reload. Attachments are stored as hash references to the bytes already kept
 * in `file_blobs`.
 */
export function useWorkspaceTabDrafts() {
    bindPageLifecycle();

    // Send completion may inspect a closed tab without undoing its scheduled disposal.
    function peek(tabId: string | undefined, scope = currentWorkspaceDraftScope()) {
        return tabId ? drafts.get(memoryKey(scope, tabId))?.draft : undefined;
    }

    function read(
        tabId: string | undefined,
        scope = currentWorkspaceDraftScope()
    ): WorkspaceChatTabDraft | undefined {
        if (!tabId) return undefined;
        const key = memoryKey(scope, tabId);
        clearDiscardTimer(key);
        const entry = drafts.get(key);
        if (entry) entry.unopened = false;
        return entry?.draft;
    }

    /** True when `read` already reflects everything saved, so a caller need not wait for `load`. */
    function isLoaded(
        tabId: string | undefined,
        scope = currentWorkspaceDraftScope()
    ): boolean {
        if (!tabId || !scope.db) return true;
        const hydration = hydrations.get(scope.key);
        if (hydration?.db !== scope.db || !hydration.done) return false;
        if (hydration.errors.has(tabId)) return false;
        return !drafts.get(memoryKey(scope, tabId))?.draft.attachmentRefs?.length;
    }

    /** Like `read`, but first restores saved drafts and turns attachment references back into files. */
    async function load(
        tabId: string | undefined,
        scope = currentWorkspaceDraftScope()
    ): Promise<WorkspaceChatTabDraft | undefined> {
        if (!tabId) return undefined;
        const key = memoryKey(scope, tabId);
        // Reopening cancels a scheduled discard. A close during the read still wins.
        clearDiscardTimer(key);
        await hydrate(scope, tabId);
        const entry = drafts.get(key);
        if (entry) entry.unopened = false;
        const refs = entry?.draft.attachmentRefs;
        if (!entry || !refs?.length || !scope.db) {
            if (!entry && !dirty.has(key) && !inFlightDrafts.has(key)) durableDrafts.set(key, null);
            return entry?.draft;
        }

        // A rejected read is not evidence that the bytes are missing. Wait for
        // every read so partial preview URLs can be released before retrying.
        const results = await Promise.allSettled(refs.map(ref => resolveAttachment(scope.db!, ref)));
        const resolved = results.map(result => result.status === 'fulfilled' ? result.value : null);
        const releaseResolvedUrls = () => {
            for (const attachment of resolved) {
                if (attachment?.url.startsWith('blob:')) URL.revokeObjectURL(attachment.url);
            }
        };
        const current = drafts.get(key);
        if (current !== entry) {
            // Edited or discarded while the files loaded: the newer state owns the result.
            releaseResolvedUrls();
            return current?.draft;
        }
        const failed = results.find(result => result.status === 'rejected');
        if (failed?.status === 'rejected') {
            releaseResolvedUrls();
            throw failed.reason;
        }
        const missing = resolved.flatMap((file, index) => file ? [] : [index]);
        const next: WorkspaceChatTabDraft = {
            ...entry.draft,
            attachments: [...entry.draft.attachments, ...resolved.filter((item): item is UploadedImage => !!item)],
            attachmentRefs: undefined,
            missingAttachments: missing.length ? missing.map(i => refs[i]!) : undefined,
            missingAttachmentPositions: missing.length ? missing.map(i => entry.draft.attachments.length + i) : undefined,
        };
        drafts.set(key, { ...entry, draft: next });
        return next;
    }

    /** Text typed before restoration did not replace a draft the user saw. */
    function preserveUnreadVersion(tabId: string, scope: WorkspaceDraftScope): void {
        restoredSources.delete(memoryKey(scope, tabId));
    }

    function write(
        tabId: string | undefined,
        draft: WorkspaceChatTabDraft,
        scope = currentWorkspaceDraftScope()
    ): void {
        if (!tabId) return;
        const key = memoryKey(scope, tabId);
        clearDiscardTimer(key);
        const persisted = toPersisted(draft);
        const durable = durableDrafts.get(key);
        if (persisted !== undefined && durable !== undefined && !dirty.has(key) && !inFlightDrafts.has(key)
            && !failedDrafts.has(key) && samePersistedContent(persisted, durable)) {
            // Restore can flush this sequence again. Keep its exact timestamp
            // while refreshing runtime details such as attachment previews.
            drafts.set(key, { scope, tabId, draft: durable ? { ...draft, updatedAt: durable.updatedAt } : draft });
            return;
        }
        drafts.set(key, { scope, tabId, draft });
        advanceSequence(key);
        if (persisted !== undefined) writeJournal(scope, tabId, persisted);
        markDirty(scope, tabId);
    }

    function discard(
        tabId: string | undefined,
        scope = currentWorkspaceDraftScope()
    ): WorkspaceChatTabDraft | undefined {
        if (!tabId) return undefined;
        const key = memoryKey(scope, tabId);
        clearDiscardTimer(key);
        const draft = drafts.get(key)?.draft;
        drafts.delete(key);
        dirty.delete(key);
        advanceSequence(key);
        writeJournal(scope, tabId, null);
        releaseDraftAttachments(draft);
        // Deleted right away: a pending debounce must not resurrect it. A failed delete is retried.
        void persist(scope, tabId).then(result => {
            updateSaveFailure(key, result);
            if (!result.saved) markDirty(scope, tabId);
            saveFailed.value = failedDrafts.size > 0;
        });
        return draft;
    }

    /** Keep a closed tab's in-memory composer alive only long enough for Undo. */
    function discardAfter(
        tabId: string | undefined,
        delayMs = 6_000,
        scope = currentWorkspaceDraftScope()
    ): void {
        if (!tabId) return;
        const key = memoryKey(scope, tabId);
        if (!drafts.has(key)) return;
        clearDiscardTimer(key);
        discardTimers.set(
            key,
            setTimeout(() => discard(tabId, scope), Math.max(0, delayMs))
        );
    }

    function clear(): void {
        if (temporaryVersions.size) {
            temporaryVersions.clear();
            versionsRevision.value++;
        }
        for (const { scope, tabId } of [...drafts.values()]) discard(tabId, scope);
    }

    async function listVersions(scope = currentWorkspaceDraftScope()): Promise<SavedDraftVersion[]> {
        const stored = scope.db ? await listDraftVersions(scope.db, scope.accountKey) : [];
        const temporary = [...temporaryVersions.values()].filter(item => item.key === scope.key).map(item => item.row);
        return [...temporary.reverse(), ...stored];
    }
    /** Keep a rejected submission separate from the newer draft in this tab. */
    async function archiveUnsent(tabId: string, submitted: WorkspaceChatTabDraft, scope: WorkspaceDraftScope) {
        // Admission can finish while another workspace is active. This local-only
        // alternative belongs exclusively to the captured account and DB handle.
        const serialized = serializeDraft(submitted);
        if (serialized === null) return;
        const draft = JSON.parse(serialized) as PersistedWorkspaceTabDraft;
        const current = peek(tabId, scope);
        const id = newId();
        function retain(retryable: boolean) {
            const row: SavedDraftVersion = {
                id, account_key: scope.accountKey, tab_id: tabId, writer_id: id, sequence: 1,
                kind: 'version', updated_at: draft.updatedAt, draft, memoryOnly: true, retryable,
            };
            temporaryVersions.set(id, { key: scope.key, row });
            versionsRevision.value++;
            return row;
        }
        if (serialized.length > MAX_PERSISTED_DRAFT_CHARS) return retain(false);
        if (!scope.db || hasUnsavedAttachments(submitted)) throw new Error('Could not save the unsent message.');
        const live = current && toPersisted(current);
        if (live && samePersistedContent(draft, live)) return;
        archiving++;
        try {
            await commitDraftVersion(scope.db, { account: scope.accountKey, tab: tabId,
                writer: id, sequence: 1, draft, archiveOnly: true });
        } catch {
            // The view that initiated the send may already be gone. Keep the
            // same writer ID across retries so late receipts cannot duplicate it.
            return retain(true);
        } finally { archiving--; }
        notifyVersionsChanged(scope.db, scope.accountKey);
    }

    async function retryUnsent(row: SavedDraftVersion) {
        const scope = currentWorkspaceDraftScope();
        const entry = temporaryVersions.get(row.id);
        if (!row.retryable || !entry || entry.key !== scope.key || entry.row !== row ||
            !scope.db || row.account_key !== scope.accountKey || !row.draft) throw new Error('Draft changed.');
        await commitDraftVersion(scope.db, { account: scope.accountKey, tab: row.tab_id,
            writer: row.writer_id, sequence: row.sequence, draft: row.draft, archiveOnly: true });
        temporaryVersions.delete(row.id);
        notifyVersionsChanged(scope.db, scope.accountKey);
    }

    async function restoreVersion(tabId: string, version: WorkspaceDraftVersionRow, scope = currentWorkspaceDraftScope(), isCurrent: () => boolean = () => true): Promise<void> {
        if (!scope.db || version.account_key !== scope.accountKey) throw new Error('Draft account changed.');
        if (hasUnsavedAttachments(drafts.get(memoryKey(scope, tabId))?.draft)) {
            throw new Error('Wait for your attachments to finish saving, or remove the failed files, before restoring another draft.');
        }
        const key = memoryKey(scope, tabId);
        const live = () => { const draft = drafts.get(key)?.draft; return draft ? toPersisted(draft) : null; };
        const before = live();
        // Autosave may capture the same draft again meanwhile; only a real change stops the restore.
        // A draft too large to save (undefined) can't be archived first, so it stops it too.
        const same = (now: ReturnType<typeof live>) => now !== undefined && before !== undefined && samePersistedContent(now, before);
        // Matching content can also be a failed undo. Never replace an
        // unsaved edit just because it looks like the archived draft.
        const changed = () => !isCurrent() || failedDrafts.has(key) || dirty.has(key) || inFlightDrafts.has(key)
            || hasUnsavedAttachments(drafts.get(key)?.draft) || !same(live());
        markDirty(scope, tabId); await flushWorkspaceTabDrafts();
        const snapshot = live();
        if (snapshot === undefined || !same(snapshot) || !samePersistedContent(snapshot, durableDrafts.get(key) ?? null) || failedDrafts.has(key)) {
            throw new Error('Your current draft changed or could not be saved. Retry before restoring another version.');
        }
        // Copy, never move/delete the selected alternative. Recheck the displayed version.
        const fresh = (await listDraftVersions(scope.db, scope.accountKey)).find(row => row.id === version.id);
        if (JSON.stringify(fresh) !== JSON.stringify(version)) throw new Error('This saved draft changed. Review it again.');
        if (changed()) {
            throw new Error('Your current draft changed. Review saved versions again.');
        }
        // Selection intentionally replaces this writer's head: archive the live buffer first.
        if (snapshot) await commitDraftVersion(scope.db, { account: scope.accountKey, tab: tabId,
            writer: newId(), sequence: 1, draft: snapshot, archiveOnly: true });
        if (changed()) {
            throw new Error('Your current draft changed. Review saved versions again.');
        }
        const restored = version.draft ? fromPersisted(version.draft) : null;
        if (restored) write(tabId, { ...restored, updatedAt: Date.now() }, scope);
        else discard(tabId, scope);
        await flushWorkspaceTabDrafts();
        if (failedDrafts.has(key)) throw new Error('The selected draft could not be saved. It remains available in saved versions.');
    }
    function isRestoredVersion(key: string, version: WorkspaceDraftVersionRow) {
        const source = restoredSources.get(key);
        return source === 'legacy' ? version.id.startsWith('canonical:')
            : source?.writer === version.writer_id && source.sequence === version.sequence;
    }

    function isComposerVersion(version: WorkspaceDraftVersionRow, scope = currentWorkspaceDraftScope()): boolean {
        const key = memoryKey(scope, version.tab_id);
        return (version.writer_id === writerId || isRestoredVersion(key, version)) && Boolean(
            (drafts.has(key) && !drafts.get(key)?.unopened) || dirty.has(key) || inFlightDrafts.has(key));
    }

    async function discardVersion(version: SavedDraftVersion, scope = currentWorkspaceDraftScope()): Promise<void> {
        if (version.memoryOnly) {
            const entry = temporaryVersions.get(version.id);
            if (entry?.key !== scope.key || entry.row !== version) throw new Error('Draft changed.');
            temporaryVersions.delete(version.id);
            versionsRevision.value++;
            return;
        }
        if (!scope.db) throw new Error('Browser storage is unavailable.');
        if (isComposerVersion(version, scope)) {
            throw new Error('Clear this draft in its editor and wait for its save before discarding the saved version.');
        }
        await removeDraftVersion(scope.db, scope.accountKey, version);
        const key = memoryKey(scope, version.tab_id);
        if (drafts.get(key)?.unopened && isRestoredVersion(key, version)) {
            drafts.delete(key);
            restoredSources.delete(key);
            durableDrafts.delete(key);
        }
        notifyVersionsChanged(scope.db, scope.accountKey);
    }

    return {
        read, peek, load, isLoaded, preserveUnreadVersion, write, discard, discardAfter, clear, listVersions, archiveUnsent, retryUnsent, restoreVersion, discardVersion, isComposerVersion,
        versionsRevision: readonly(versionsRevision),
        hasSaveFailure: (tabId: string | undefined, scope = currentWorkspaceDraftScope()) =>
            Boolean(tabId && failedDrafts.has(memoryKey(scope, tabId))),
        isArchiveFull: (tabId?: string, scope = currentWorkspaceDraftScope()) =>
            tabId ? failedDrafts.get(memoryKey(scope, tabId)) === 'capacity'
                : [...failedDrafts].some(([key, reason]) => reason === 'capacity' && key.startsWith(scope.key + '\u0000')),
        writerId,
        scope: currentWorkspaceDraftScope,
        flush: flushWorkspaceTabDrafts,
        needsUnloadConfirmation,
        /** True while a draft could not be written to local storage (it is kept in memory and retried). */
        saveFailed: readonly(saveFailed),
    };
}

export {
    toPersisted as serializeWorkspaceDraft,
    fromPersisted as deserializeWorkspaceDraft,
    resolveAttachment as resolveDraftAttachment,
};
