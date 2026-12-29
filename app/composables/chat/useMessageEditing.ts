/**
 * @module composables/chat/useMessageEditing
 *
 * **Purpose**
 * Provides a lightweight composable for editing chat messages (user or assistant).
 * Manages edit state (draft, original), save operations, and DB persistence. Designed
 * to be used per-message in UI components (not singleton).
 *
 * **Responsibilities**
 * - Track editing state (editing/saving flags)
 * - Maintain draft and original text values
 * - Save content deltas into the originating workspace's current message row
 * - Update message object in-place after save (for UI sync)
 * - Support both `Ref<EditableMessage>` and plain object sources
 *
 * **Non-responsibilities**
 * - Does NOT re-render message history (caller must watch message object)
 * - Does NOT handle optimistic updates (save is committed before UI reflects)
 * - Does NOT emit hooks (future enhancement if needed)
 * - Does NOT authorize server operations
 *
 * **State Lifecycle**
 * - `beginEdit()` captures original text and enters edit mode
 * - `draft` ref is bound to UI input (editable by user)
 * - `cancelEdit()` discards changes and exits edit mode
 * - `saveEdit()` persists to DB, updates message object, and exits edit mode
 * - Each composable instance is isolated (not singleton)
 *
 * **Message Object Support**
 * - Accepts `EditableMessage` (plain object or Ref)
 * - Reads from `message.content` or `message.text` (fallback chain)
 * - Writes to both `content` and `text` fields on save for renderer compatibility
 * - Supports reactive message sources (e.g., streaming tail → finalized message)
 *
 * **Error Handling Contract**
 * - If message ID is missing, `saveEdit()` returns early (no-op)
 * - If message not found in DB, throws `Error('Message not found')`
 * - **Caller must catch and handle save errors** (e.g., show toast, log, etc.)
 * - `saving` flag is always reset in finally block (guaranteed cleanup)
 * - Empty drafts are treated as cancel (no save)
 *
 * **UI Expectations**
 * - UI should bind `draft` ref to input field
 * - UI should display loading state via `saving` ref
 * - **UI should catch save errors from `saveEdit()` and show user feedback**
 * - UI should disable cancel/save buttons when `saving` is true
 */

import { ref, shallowRef, watch, isRef, getCurrentScope, onScopeDispose, type Ref } from 'vue';
import { useRuntimeConfig } from '#imports';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getDb, getWorkspaceGeneration } from '~/db/client';
import { messageEditBaseline, patchMessageInDb, StaleMessageEditError, type MessageEditBaseline } from '~/db/messages';
import { newId } from '~/db/util';
import { moveToolOffsets } from '~/utils/chat/assistant-message-parts';

/**
 * How a `saveEdit()` call ended:
 * - `saved`: changed text was persisted
 * - `unchanged`: text matches the original; nothing was written
 * - `cancelled`: empty draft; the edit was discarded
 * - `ignored`: nothing ran (a save is in progress, or there is no message id)
 */
export type EditSaveOutcome = 'saved' | 'unchanged' | 'cancelled' | 'ignored';

export interface EditableMessage {
    id?: string;
    text?: string;
    content?: string;
    edited?: boolean;
    sourceThreadId?: string;
    thread_id?: string;
    clock?: number;
    updated_at?: number;
}

// Panes in this page must not adopt a live writer's recovery entry. Once its
// scope closes, an unfinished edit is available for recovery as usual.
const activeDraftWriters = new Set<string>();

type EditableMessageSource =
    | EditableMessage
    | Ref<EditableMessage | undefined>
    | undefined;

/**
 * Composable for editing a chat message.
 *
 * **Behavior**
 * - Returns reactive state for editing UI (editing flag, draft text, saving flag)
 * - Provides functions to begin/cancel/save edit operations
 * - Supports reactive message sources (Ref or plain object)
 *
 * **Usage**
 * ```ts
 * const { editing, draft, saving, beginEdit, cancelEdit, saveEdit } = useMessageEditing(message);
 * // bind draft to input, call beginEdit/cancelEdit/saveEdit on user actions
 * ```
 *
 * @param message - Message to edit (EditableMessage, Ref<EditableMessage>, or undefined)
 * @param threadId - Conversation fallback for projected messages
 * @param onStorageError - Report unavailable local recovery once per edit
 * @returns Object with reactive state and control functions
 */
export function useMessageEditing(message: EditableMessageSource, threadId?: () => string | undefined,
    onStorageError?: (error: unknown) => void) {
    // Support passing a Ref so caller can swap underlying message object (e.g., streaming tail -> finalized)
    const getMessage = (): EditableMessage | undefined =>
        isRef(message) ? message.value : message;
    const editing = ref(false);
    const draft = ref('');
    const original = ref('');
    const saving = ref(false);
    let disposed = false;
    function guardPendingSave(event: BeforeUnloadEvent) {
        event.preventDefault();
        event.returnValue = '';
    }
    function removeUnloadGuard() {
        if (typeof window !== 'undefined') window.removeEventListener('beforeunload', guardPendingSave);
    }
    const scoped = !!getCurrentScope();
    let writeKey = '';
    if (scoped) onScopeDispose(() => {
        disposed = true;
        activeDraftWriters.delete(writeKey);
        removeUnloadGuard();
    });
    // Capture scalar authorization fields: session objects may update in place.
    const identity = () => {
        const session = getLocalWorkspaceSession();
        return JSON.stringify([session?.authenticated, session?.user?.id,
            session?.workspace?.id, session?.role, session?.authorizationRevision]);
    };
    let origin: { db: ReturnType<typeof getDb>; generation: number; identity: string; id?: string } | undefined;
    const assertCurrent = () => {
        const session = getLocalWorkspaceSession();
        if (disposed || !origin || origin.db !== getDb()
            || origin.generation !== getWorkspaceGeneration() || origin.identity !== identity()
            || origin.id !== getMessage()?.id) throw new Error('The originating message is no longer available.');
        if (useRuntimeConfig().public.ssrAuthEnabled === true
            && (!session?.authenticated || !['owner', 'editor'].includes(session.role ?? '')
                || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()))) {
            throw new Error('Workspace write access is no longer available.');
        }
    };

    const conflict = shallowRef<MessageEditBaseline>();
    let baseline: MessageEditBaseline | undefined;
    let reading: Promise<void> | undefined;
    let key = '';
    let journal: string | null = null;
    let storageFailed = false;
    function reportStorageError(error: unknown) {
        if (!storageFailed) onStorageError?.(error);
        storageFailed = true;
    }

    function clearDraft() {
        activeDraftWriters.delete(writeKey);
        try {
            if (key && journal && localStorage.getItem(key) === journal) localStorage.removeItem(key);
        } catch (error) { reportStorageError(error); }
        journal = null;
    }

    function persistDraft(refreshBaseline = false) {
        if (!editing.value || disposed || !origin || origin.identity !== identity()
            || origin.db !== getDb() || origin.generation !== getWorkspaceGeneration()
            || origin.id !== getMessage()?.id) return;
        if (draft.value === original.value) {
            clearDraft();
            if (!saving.value) removeUnloadGuard();
            return;
        }
        if (typeof window !== 'undefined') window.addEventListener('beforeunload', guardPendingSave);
        if (!writeKey) return;
        try {
            // A delayed baseline read must not replace another tab's newer draft
            // or recreate one that was explicitly cleared while the read waited.
            const next = JSON.stringify({ text: draft.value, original: original.value, baseline });
            if (refreshBaseline) {
                if (storageFailed) return;
                const current = localStorage.getItem(key);
                if (current !== journal) {
                    // Another reader may have filled in exactly the same revision.
                    // Only adopt that snapshot so Save or Cancel can retire it.
                    if (journal && current === next) journal = current;
                    return;
                }
            }
            if (next === journal) return;
            // Two editors can resume the same snapshot. Write privately before
            // retiring the exact snapshot shown to this editor.
            // A guarded baseline-only refresh keeps older keys in place.
            const target = refreshBaseline ? key : writeKey;
            localStorage.setItem(target, next);
            if (key !== target) clearDraft();
            if (scoped && target === writeKey) activeDraftWriters.add(target);
            key = target;
            journal = next;
        } catch (error) {
            reportStorageError(error);
            // Never advertise outdated typing as current after a quota error.
            // A recovered snapshot stays intact if its replacement failed.
            if (key === writeKey && !refreshBaseline) clearDraft();
        }
    }
    watch(draft, () => persistDraft(), { flush: 'sync' });

    function beginEdit() {
        if (editing.value) return;
        const m = getMessage() || {};
        const owner = { db: getDb(), generation: getWorkspaceGeneration(), identity: identity(), id: m.id };
        origin = owner;
        const { clock, updated_at } = m;
        const base = typeof m.content === 'string' ? m.content : m.text ?? '';
        original.value = draft.value = base;
        baseline = conflict.value = undefined;
        journal = null;
        key = writeKey = '';
        storageFailed = false;
        const account = getLocalWorkspaceSession()?.user?.id ?? null;
        function restore(thread: string) {
            const scope = [account, owner.db.name, thread, owner.id];
            const prefix = 'or3:message-edit:v1:';
            const legacy = prefix + JSON.stringify(scope);
            const sessionPrefix = legacy.slice(0, -1) + ',';
            key = writeKey = prefix + JSON.stringify([...scope, newId()]);
            if (draft.value !== base) return;
            try {
                // Offer one draft at a time in stable order, including old keys.
                const candidates = [legacy];
                for (let i = 0; i < localStorage.length; i++) {
                    const candidate = localStorage.key(i);
                    if (candidate?.startsWith(sessionPrefix) && !activeDraftWriters.has(candidate)) candidates.push(candidate);
                }
                for (const candidate of candidates.sort()) {
                    const raw = localStorage.getItem(candidate);
                    if (!raw) continue;
                    let saved: Record<string, unknown> | null;
                    try {
                        saved = JSON.parse(raw) as Record<string, unknown> | null;
                    } catch { continue; } // A corrupt entry must not hide other drafts.
                    if (typeof saved?.text !== 'string' || typeof saved.original !== 'string') continue;
                    key = candidate;
                    journal = raw;
                    original.value = saved.original;
                    baseline = saved.baseline && typeof saved.baseline === 'object'
                        ? saved.baseline as MessageEditBaseline : undefined;
                    draft.value = saved.text;
                    return;
                }
            } catch (error) { reportStorageError(error); }
        }
        const thread = m.sourceThreadId ?? m.thread_id ?? threadId?.();
        if (thread && m.id) restore(thread);
        editing.value = true;
        if (draft.value !== original.value && typeof window !== 'undefined') window.addEventListener('beforeunload', guardPendingSave);
        // UI projections may omit clocks. Start the read at edit entry, never at submit.
        reading = m.id ? owner.db.messages.get(m.id).then(row => {
            if (!row || row.deleted || disposed || !editing.value || origin !== owner) return;
            assertCurrent();
            if (!key) restore(row.thread_id);
            if (baseline) return;
            const revision = messageEditBaseline(row);
            baseline = {
                ...revision,
                thread_id: thread ?? row.thread_id,
                clock: clock ?? row.clock,
                updated_at: updated_at ?? row.updated_at,
                content: typeof revision.content === 'string' ? original.value : revision.content,
            };
            persistDraft(true);
        }).catch(() => { /* A missing baseline blocks the save. */ }) : undefined;
    }

    function confirmVersion() {
        if (!conflict.value || saving.value) return;
        baseline = conflict.value;
        conflict.value = undefined;
        persistDraft();
    }

    /**
     * Cancels edit mode.
     *
     * **Behavior**
     * - Discards draft changes
     * - Exits edit mode (sets `editing` to false)
     * - No-op if currently saving
     */
    function cancelEdit() {
        if (saving.value) return;
        clearDraft();
        removeUnloadGuard();
        editing.value = false;
        draft.value = '';
        original.value = '';
    }

    /**
     * Saves the edited message to DB.
     *
     * **Behavior**
     * - Validates message ID exists
     * - Trims draft text; treats empty as cancel (no write)
     * - Text identical to the original exits edit mode without a write
     * - Loads existing message from DB
     * - Patches `data.content` on the latest live row with a live parent thread
     * - Updates message object in-place (both `content` and `text` fields)
     * - Exits edit mode on success
     *
     * **Error Handling**
     * - Throws `Error('Message not found')` if DB record missing
     * - **Caller must catch and handle errors** (e.g., show toast)
     * - `saving` flag is reset in finally block (guaranteed cleanup)
     *
     * @returns How the call ended; only `saved` changed the stored text
     * @throws {Error} If message not found in DB
     */
    // Deleted targets are not retryable; the code selects accurate user copy.
    const notFound = (message: string) => Object.assign(new Error(message), { code: 'ERR_NOT_FOUND' as const });
    async function saveEdit(): Promise<EditSaveOutcome> {
        if (saving.value) return 'ignored';
        const m = getMessage();
        const id = m?.id;
        if (!id) return 'ignored';
        const trimmed = draft.value.trim();
        if (!trimmed) {
            cancelEdit();
            return 'cancelled';
        }
        if (trimmed === original.value.trim()) {
            cancelEdit();
            return 'unchanged';
        }
        try {
            saving.value = true;
            assertCurrent();
            if (typeof window !== 'undefined') window.addEventListener('beforeunload', guardPendingSave);
            const db = origin!.db;
            await reading;
            assertCurrent();
            if (!baseline) throw notFound('Message not found');
            const existing = await db.messages.get(id);
            assertCurrent();
            if (!existing || existing.deleted) throw notFound('Message not found');
            const { content: savedText, tool_calls: savedCalls } = (existing.data ?? {}) as Record<string, unknown>;
            const toolCalls = typeof savedText === 'string' && Array.isArray(savedCalls) && savedCalls.length
                ? moveToolOffsets(savedCalls, savedText, trimmed) : undefined;
            // The transaction callback can find newer content while the patch waits.
            const latest = { unchanged: false };
            const saved = await patchMessageInDb(db, id, { data: { content: trimmed, edit_id: newId(),
                ...(toolCalls ? { tool_calls: toolCalls } : {}) } }, undefined,
                current => {
                    assertCurrent();
                    if (!current || current.deleted || current.thread_id !== existing.thread_id) return false;
                    // Tool state that changed while this edit was prepared has positions for the old text.
                    if (JSON.stringify((current.data as Record<string, unknown> | null)?.tool_calls) !== JSON.stringify(savedCalls))
                        throw new StaleMessageEditError(messageEditBaseline(current));
                    latest.unchanged = (current.data as Record<string, unknown> | null)?.content === trimmed;
                    return !latest.unchanged;
                }, undefined, { edit: baseline, tables: ['threads'], assertCurrent: async () => {
                    assertCurrent();
                    const thread = await db.threads.get(existing.thread_id);
                    assertCurrent();
                    if (!thread || thread.deleted) throw notFound('Conversation not found');
                } });
            if (saved || latest.unchanged) clearDraft();
            if (latest.unchanged) {
                editing.value = false;
                return 'unchanged';
            }
            if (!saved) throw notFound('Message not found');
            // A committed write can outlive its presentation owner.
            const current = getMessage();
            if (disposed || current?.id !== id || origin?.db !== getDb()
                || origin.generation !== getWorkspaceGeneration() || origin.identity !== identity()) return 'saved';
            const content = (saved.data as Record<string, unknown> | null)?.content;
            editing.value = false;
            draft.value = typeof content === 'string' ? content : trimmed;
            // If live history already replaced this projection, it owns the visible text.
            if (current === m) {
                m.content = draft.value;
                m.text = draft.value;
                m.edited = true;
            }
            return 'saved';
        } catch (error) {
            if (error instanceof StaleMessageEditError) conflict.value = error.latest;
            throw error;
        } finally {
            saving.value = false;
            if (!editing.value || draft.value === original.value) removeUnloadGuard();
        }
    }
    return {
        editing,
        draft,
        original,
        saving,
        conflict,
        confirmVersion,
        beginEdit,
        cancelEdit,
        saveEdit,
    };
}
