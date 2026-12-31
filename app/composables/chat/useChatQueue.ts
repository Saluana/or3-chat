import { computed, nextTick, onScopeDispose, shallowReactive, shallowRef, watch } from 'vue';
import type { AgentQueuedMessage } from '~~/shared/agents/types';
import type { PersistedWorkspaceTabDraft, UploadedImage } from '~/components/chat/chat-input/types';
import {
    deserializeWorkspaceDraft, resolveDraftAttachment, serializeWorkspaceDraft,
    type WorkspaceChatTabDraft, type WorkspaceDraftScope,
} from '~/composables/core/useWorkspaceTabDrafts';
import { CHAT_QUEUE_PREFIX, chatQueueEdits, chatQueueEpoch } from '~/utils/chat/queue-session';
import { newId } from '~/db/util';
import { getWorkspaceGeneration } from '~/db/client';
import { hasDurableSendAcceptance, type SendResult } from '~/utils/chat/types';

interface Entry {
    id: string;
    state: AgentQueuedMessage['state'];
    draft: PersistedWorkspaceTabDraft;
}

export interface QueuedSend {
    draft: PersistedWorkspaceTabDraft;
    attachments: UploadedImage[];
    current: () => boolean;
    accepted: (result: SendResult) => void;
}

interface Queue {
    key: string;
    items: Entry[];
    epoch: number;
    panes: number;
    editing?: { id: string; pane: symbol; resumed?: boolean };
    owner?: symbol;
    steer?: string;
}

// Panes in one page share a single consumer. A reloaded or duplicated browser
// tab may recover text, but never inherits permission to run a generation.
const queues = new Map<string, Queue>();
function recover(key: string): Entry[] {
    try {
        const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
        if (!Array.isArray(saved)) return [];
        return saved.flatMap((row: Partial<Entry> | null) => {
            if (typeof row?.id !== 'string' || !row.id || !row.draft) return [];
            const restored = deserializeWorkspaceDraft(row.draft);
            if (!restored?.composer?.model || restored.attachmentRefs?.length !== row.draft.attachments.length ||
                restored.largeTextBlocks.some((block: { preview?: unknown; text?: unknown } | null) =>
                    typeof block?.preview !== 'string' || typeof block.text !== 'string')) return [];
            const draft = serializeWorkspaceDraft(restored);
            if (!draft) return [];
            const state = row.state === 'sending' || row.state === 'unsure' ? 'unsure' : 'held';
            return [{ id: row.id, draft, state }];
        });
    } catch { return []; }
}

function describe({ id, draft, state }: Entry) {
    return {
        id, state,
        text: draft.text || draft.quotes?.[0]?.text || '',
        fileNames: [...draft.attachments.map(file => file.name), ...draft.largeTextBlocks.map(block => block.preview)],
    };
}

export function useChatQueue(options: {
    thread: () => string | undefined;
    scope: () => WorkspaceDraftScope;
    active: () => boolean;
    send: (queued: QueuedSend) => Promise<SendResult>;
    warn: (message: string) => void;
}) {
    const queue = shallowRef<Queue>();
    const owner = Symbol();
    let activeRun: symbol | undefined;
    const key = () => {
        const thread = options.thread();
        return thread ? CHAT_QUEUE_PREFIX + JSON.stringify([options.scope().key, thread]) : undefined;
    };
    const items = computed(() => queue.value?.items.map(describe) ?? []);
    const editing = computed(() => {
        const q = queue.value;
        if (q?.editing?.pane !== owner) return;
        const entry = q.items.find(item => item.id === q.editing?.id);
        const edit = chatQueueEdits.get(q.key);
        return entry && { ...describe(entry), text: edit?.id === entry.id ? edit.text : entry.draft.text,
            quotes: entry.draft.quotes, resumed: q.editing.resumed };
    });
    // Persist before clearing the composer or making a request. A failed write
    // must leave the draft in its original location.
    function save(q: Queue, entries: Entry[], settling = false) {
        if (q.epoch !== chatQueueEpoch.value || queues.get(q.key) !== q) return false;
        try {
            if (entries.length) sessionStorage.setItem(q.key, JSON.stringify(entries));
            else sessionStorage.removeItem(q.key);
            q.items = entries;
            return true;
        } catch {
            // A dispatched turn has already settled. A storage failure cannot
            // leave the live row sending or undo a durable chat receipt. The
            // old session snapshot recovers sending rows as unsure on reload.
            if (settling) q.items = entries;
            options.warn('Couldn’t save the queue in this tab. Check browser storage.');
            return false;
        }
    }
    function hold(q = queue.value) {
        if (!q) return;
        q.owner = undefined;
        q.steer = undefined;
        // Recovery always treats waiting entries as held.
        q.items = q.items.map(item => item.state === 'waiting' ? { ...item, state: 'held' } : item);
    }
    // A send already admitted to the pipeline can publish its receipt after
    // the last pane closes. A newly mounted pane must see that same receipt.
    function forgetUnused(q: Queue) {
        if (!q.panes && queues.get(q.key) === q &&
            (q.epoch !== chatQueueEpoch.value || !q.items.some(row => row.state === 'sending'))) queues.delete(q.key);
    }
    function release() {
        const q = queue.value;
        if (!q) return;
        queue.value = undefined;
        if (q.owner === owner || (q.editing?.pane === owner && chatQueueEdits.has(q.key))) hold(q);
        if (q.editing?.pane === owner) q.editing = undefined;
        q.panes--;
        forgetUnused(q);
    }
    watch([key, chatQueueEpoch], ([id, epoch]) => {
        release();
        if (!id) return;
        const existing = queues.get(id);
        const q = existing?.epoch === epoch ? existing : shallowReactive<Queue>({ key: id, epoch, items: recover(id), panes: 0 });
        queues.set(id, q);
        q.panes++;
        queue.value = q;
    }, { immediate: true, flush: 'sync' });
    watch(options.active, active => {
        if (!active && queue.value?.owner === owner) hold();
    }, { flush: 'sync' });
    // Only an active pane may reclaim the unfinished editor. Never turn the
    // buffer into a queued send until the user explicitly saves it.
    watch([queue, options.active, () => queue.value?.editing], () => {
        const q = queue.value;
        if (!q || q.editing || !options.active()) return;
        const edit = chatQueueEdits.get(q.key);
        if (edit && q.items.some(row => row.id === edit.id && row.state !== 'sending')) {
            q.editing = { id: edit.id, pane: owner, resumed: true };
        }
    }, { immediate: true, flush: 'sync' });
    onScopeDispose(release);

    // A resolved send promise, never a change in the loading flag, advances
    // the queue. Stop invalidates the run even if completion wins the race.
    async function run(q: Queue, turn?: Promise<SendResult>, manual?: Entry) {
        if (q.owner || !options.active()) return;
        const token = Symbol();
        const generation = getWorkspaceGeneration();
        q.owner = owner;
        const db = options.scope().db;
        const current = () => queue.value === q && q.owner === owner && activeRun === token &&
            options.active() && key() === q.key && getWorkspaceGeneration() === generation && options.scope().db === db;
        activeRun = token;
        let sending: Entry | undefined;
        let uncertain = false;
        try {
            let result = await turn;
            for (;;) {
                await nextTick();
                if (!current()) return;
                const item = manual ?? q.items.find(item => item.state === 'waiting');
                manual = undefined;
                if (!item || !q.items.includes(item) || q.editing?.id === item.id) return;
                if (result && result.status !== 'complete' && !(q.steer === item.id && result.status === 'aborted')) return;
                q.steer = undefined;
                const outgoing: Entry = { ...item, state: 'sending' };
                if (!save(q, q.items.map(row => row === item ? outgoing : row))) return;
                sending = outgoing;
                const files = await Promise.all(item.draft.attachments.map(file =>
                    db && resolveDraftAttachment(db, file, false)));
                if (!current()) return;
                const attachments = files.filter((file): file is UploadedImage => !!file);
                if (attachments.length !== files.length) {
                    options.warn('A queued attachment is unavailable. Attach the file again.');
                    return;
                }
                const accepted = (receipt: SendResult) => {
                    if (sending !== outgoing || !hasDurableSendAcceptance(receipt)) return;
                    // A persisted turn owns its own retry, even after navigation.
                    sending = undefined;
                    if (!save(q, q.items.filter(row => row !== outgoing), true) && current()) hold(q);
                };
                uncertain = true;
                result = await options.send({ draft: item.draft, attachments, current, accepted });
                uncertain = result.status === 'detached' || result.status === 'accepted';
                accepted(result);
                if (q.items.includes(outgoing)) {
                    if (current()) options.warn(uncertain ? 'Check the chat before sending this message again.'
                        : ('error' in result && result.error) || 'Queued message was not sent.');
                    return;
                }
            }
        } catch {
            if (current()) options.warn('Couldn’t confirm the queued message. Check the chat before sending again.');
        } finally {
            if (sending) save(q, q.items.map(row => row === sending
                ? { ...row, state: uncertain ? 'unsure' : 'held' } : row), true);
            forgetUnused(q);
            if (q.owner === owner && activeRun === token) hold(q);
        }
    }

    function enqueue(draft: WorkspaceChatTabDraft, reply: Promise<SendResult>, steer = false) {
        const q = queue.value;
        if (!q || !options.active() || (q.owner && q.owner !== owner) || q.steer) return false;
        const saved = serializeWorkspaceDraft(draft);
        if (!saved || saved.attachments.length !== draft.attachments.length) {
            options.warn('This draft can’t be queued. Send it after the reply.');
            return false;
        }
        const entry: Entry = { id: newId(), state: 'waiting', draft: saved };
        if (!save(q, steer ? [entry, ...q.items] : [...q.items, entry])) return false;
        if (steer) q.steer = entry.id;
        if (!q.owner) void run(q, reply);
        return true;
    }

    // Use the current run's completion receipt, just like steering from the composer.
    function prioritize(id: string) {
        const q = queue.value;
        if (!q || q.owner !== owner || !options.active() || q.editing || q.steer ||
            q.items.some(row => row.state === 'sending')) return false;
        const item = q.items.find(row => row.id === id && row.state === 'waiting');
        if (!item || !save(q, [item, ...q.items.filter(row => row !== item)])) return false;
        q.steer = id;
        return true;
    }

    function send(id: string) {
        const q = queue.value;
        const item = q?.items.find(entry => entry.id === id);
        if (!q || !item || q.editing || q.items.some(row => row.state === 'sending') ||
            (item.state !== 'held' && item.state !== 'unsure')) return;
        void run(q, undefined, item);
    }

    function edit(id: string) {
        const q = queue.value;
        if (q && !q.editing && q.items.some(item => item.id === id && item.state !== 'sending'))
            q.editing = { id, pane: owner };
    }
    function updateEdit(id: string, text: string) {
        const q = queue.value;
        if (!q || q.editing?.pane !== owner || q.editing.id !== id || q.epoch !== chatQueueEpoch.value) return;
        const entry = q.items.find(row => row.id === id);
        if (!entry) return;
        if (text === entry.draft.text) chatQueueEdits.delete(q.key);
        else chatQueueEdits.set(q.key, { id, text });
    }
    function finishEdit(text?: string) {
        const q = queue.value;
        if (!q || q.editing?.pane !== owner) return;
        const entry = q.items.find(item => item.id === q.editing?.id);
        if (entry && text !== undefined && text !== entry.draft.text) {
            // Apply the same size limit as enqueue and recovery before
            // replacing the only saved copy of this follow-up.
            const draft = serializeWorkspaceDraft({
                ...entry.draft, text, editorJson: undefined,
                attachments: [], attachmentRefs: entry.draft.attachments,
            });
            if (!draft) {
                options.warn('Couldn’t save the queued edit. Try a shorter message.');
                return;
            }
            if (!save(q, q.items.map(item => item === entry ? { ...item, draft } : item))) return;
        }
        chatQueueEdits.delete(q.key);
        q.editing = undefined;
    }
    function remove(id: string) {
        const q = queue.value;
        if (!q) return;
        const index = q.items.findIndex(row => row.id === id);
        const item = q.items[index];
        if (!item || q.editing || item.state === 'sending' || !save(q, q.items.filter(row => row !== item))) return;
        if (q.steer === id) hold(q);
        return () => {
            if (q !== queue.value || q.items.some(row => row.id === id)) return;
            const copy = q.items.slice();
            copy.splice(index, 0, { ...item, state: item.state === 'unsure' ? 'unsure' : 'held' });
            save(q, copy);
        };
    }
    return { items, editing, enqueue, prioritize, send, edit, updateEdit, finishEdit, remove, stop: () => hold(),
        editingElsewhere: computed(() => !!queue.value?.editing && queue.value.editing.pane !== owner),
        steering: computed(() => !!queue.value?.steer) };
}
