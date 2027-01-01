import { flushPromises } from '@vue/test-utils';
import { effectScope, ref } from 'vue';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type WorkspaceChatTabDraft } from '~/composables/core/useWorkspaceTabDrafts';
import { CHAT_QUEUE_PREFIX, clearChatQueueSession } from '~/utils/chat/queue-session';
import type { SendResult } from '~/utils/chat/types';
import { useChatQueue, type QueuedSend } from '../useChatQueue';

const complete: SendResult = { status: 'complete', requestId: 'r', userMessageId: 'u', assistantMessageId: 'a' };
const stopped: SendResult = { status: 'aborted', reason: 'aborted', requestId: 'r' };
const draft = (text: string): WorkspaceChatTabDraft => ({
    version: 1, text, updatedAt: 1, attachments: [], largeTextBlocks: [],
    composer: { model: 'test', modelVariant: 'off', thinkingEnabled: false },
});
function pending() {
    let resolve!: (receipt: SendResult) => void;
    const promise = new Promise<SendResult>(done => { resolve = done; });
    return { promise, resolve };
}
function mountQueue(thread = crypto.randomUUID()) {
    const owner = effectScope();
    onTestFinished(() => { owner.stop(); clearChatQueueSession(); });
    const active = ref(true);
    const account = ref('A');
    const send = vi.fn<(entry: QueuedSend) => Promise<SendResult>>().mockResolvedValue(complete);
    const warn = vi.fn();
    const queue = owner.run(() => useChatQueue({
        thread: () => thread,
        scope: () => ({ db: null, key: 'workspace-' + account.value, accountKey: account.value }),
        active: () => active.value,
        send, warn,
    }))!;
    return { ...queue, dispatch: queue.send, active, send, warn, account, thread, close: () => owner.stop() };
}

describe('ordinary chat follow-ups', () => {
    it('recovers valid rows beside damaged drafts without automatically sending anything', async () => {
        const thread = crypto.randomUUID();
        sessionStorage.setItem(CHAT_QUEUE_PREFIX + JSON.stringify(['workspace-A', thread]), JSON.stringify([
            null, { id: 'invalid', draft: { ...draft('missing file'), attachments: [null] } },
            { id: 'valid', draft: draft('saved'), state: 'waiting' },
            { id: 'interrupted', draft: draft('check first'), state: 'sending' },
        ]));
        const q = mountQueue(thread);
        await flushPromises();
        expect(q.items.value.map(row => [row.text, row.state])).toEqual([['saved', 'held'], ['check first', 'unsure']]);
        expect(q.send).not.toHaveBeenCalled();
    });

    it('waits for completion after durable acceptance, including messages added during the next reply', async () => {
        const q = mountQueue();
        const first = pending(), second = pending();
        q.send.mockImplementationOnce(entry => {
            entry.accepted({ status: 'accepted', requestId: 'r', userMessageId: 'saved' });
            return second.promise;
        });
        q.enqueue(draft('one'), first.promise);
        q.enqueue(draft('two'), first.promise);
        expect(q.send).not.toHaveBeenCalled();
        first.resolve(complete);
        await flushPromises();
        expect(q.items.value.map(row => row.text)).toEqual(['two']);
        q.enqueue(draft('three'), second.promise);
        second.resolve(complete);
        await flushPromises();
        expect(q.send.mock.calls.map(([item]) => item.draft.text)).toEqual(['one', 'two', 'three']);
        expect(q.items.value).toHaveLength(0);
    });

    it('holds the original file tile and reports a rejected file lookup', async () => {
        const q = mountQueue();
        const file = { id: 'tile', fileId: 'saved', text: '@notes.md', preview: 'notes.md', previewFull: 'notes.md', wordCount: 1 };
        const error = 'Couldn’t read an attached file.';
        q.send.mockResolvedValueOnce({ status: 'rejected', reason: 'unavailable', error });
        q.enqueue({ ...draft('Read'), largeTextBlocks: [file] }, Promise.resolve(complete));
        await flushPromises();
        expect(q.warn).toHaveBeenCalledWith(error);
        expect(q.items.value).toMatchObject([{ text: 'Read', state: 'held', fileNames: ['notes.md'] }]);
        q.dispatch(q.items.value[0]!.id);
        await flushPromises();
        expect(q.send.mock.calls[1]?.[0].draft.largeTextBlocks).toEqual([file]);
    });

    it('steers only on a confirmed stop, then sends older queued drafts in order', async () => {
        const q = mountQueue();
        const first = pending();
        q.enqueue(draft('later'), first.promise);
        q.enqueue(draft('now'), first.promise, true);
        expect(q.send).not.toHaveBeenCalled();
        first.resolve(stopped);
        await flushPromises();
        expect(q.send.mock.calls.map(([item]) => item.draft.text)).toEqual(['now', 'later']);
    });

    it('only prioritizes once and holds both messages when the stop is unconfirmed', async () => {
        const q = mountQueue();
        const first = pending();
        q.enqueue(draft('later'), first.promise);
        q.enqueue(draft('now'), first.promise);
        const id = q.items.value[1]!.id;
        expect(q.prioritize(id)).toBe(true);
        expect(q.prioritize(id)).toBe(false);
        first.resolve({ status: 'detached', reason: 'detached', requestId: 'r' });
        await flushPromises();
        expect(q.send).not.toHaveBeenCalled();
        expect(q.items.value.map(row => [row.text, row.state])).toEqual([['now', 'held'], ['later', 'held']]);
    });

    it('never hands permission to interrupt to another row after removing a steer', async () => {
        const q = mountQueue();
        const first = pending();
        q.enqueue(draft('later'), first.promise);
        q.enqueue(draft('now'), first.promise, true);
        const undo = q.remove(q.items.value[0]!.id);
        first.resolve(stopped);
        await flushPromises();
        undo?.();
        undo?.();
        expect(q.send).not.toHaveBeenCalled();
        expect(q.items.value.map(row => row.state)).toEqual(['held', 'held']);
    });

    it.each(['stopped', 'failed', 'detached', 'accepted', 'account', 'inactive', 'stop won', 'editing'])(
        'holds follow-ups on %s', async reason => {
            const q = mountQueue();
            const first = pending();
            q.enqueue(draft('unsent'), first.promise);
            if (reason === 'stop won') q.stop();
            if (reason === 'editing') q.edit(q.items.value[0]!.id);
            if (reason === 'inactive') q.active.value = false;
            if (reason === 'account') {
                q.account.value = 'B';
                expect(q.items.value).toEqual([]);
                q.account.value = 'A';
            }
            first.resolve(reason === 'stopped' ? stopped :
                reason === 'failed' ? { status: 'failed', reason: 'stream_error', requestId: 'r', error: 'oops' } :
                reason === 'detached' ? { status: 'detached', reason: 'detached', requestId: 'r' } :
                reason === 'accepted' ? { status: 'accepted', requestId: 'r' } : complete);
            await flushPromises();
            expect(q.send).not.toHaveBeenCalled();
            expect(q.items.value[0]?.state).toBe('held');
        });

    it('transfers a dirty queue edit once, preserving the original until Save and clearing it on sign-out', async () => {
        const a = mountQueue();
        const reply = pending();
        a.enqueue(draft('original'), reply.promise);
        const id = a.items.value[0]!.id;
        a.edit(id);
        a.updateEdit(id, 'unfinished');
        const peer = mountQueue(a.thread);
        expect(peer.editing.value).toBeUndefined();
        a.account.value = 'B';
        expect(a.editing.value).toBeUndefined();
        expect(peer.editing.value?.text).toBe('unfinished');
        expect(peer.items.value[0]?.text).toBe('original');
        reply.resolve(complete); await flushPromises();
        expect(a.send).not.toHaveBeenCalled();
        expect(peer.send).not.toHaveBeenCalled();
        peer.finishEdit('revised');
        expect(peer.items.value[0]?.text).toBe('revised');
        peer.edit(id);
        peer.updateEdit(id, 'only while signed in');
        peer.close();
        const restored = mountQueue(a.thread);
        expect(restored.editing.value?.text).toBe('only while signed in');
        const key = CHAT_QUEUE_PREFIX + JSON.stringify(['workspace-A', a.thread]);
        const saved = sessionStorage.getItem(key)!;
        expect(saved).not.toContain('only while signed in');
        restored.close();
        clearChatQueueSession();
        sessionStorage.setItem(key, saved);
        const login = mountQueue(a.thread);
        expect(login.editing.value).toBeUndefined();
        expect(login.items.value[0]?.text).toBe('revised');
    });

    it('requires manual send after remount, preserves quoted text and prevents duplicate consumers', async () => {
        const q = mountQueue();
        const first = pending();
        const quote = { id: 'a', text: 'This paragraph', comment: 'Why?' };
        q.enqueue({ ...draft('explain'), quotes: [quote] }, first.promise);
        q.close();
        const a = mountQueue(q.thread), b = mountQueue(q.thread);
        first.resolve(complete);
        await flushPromises();
        expect(q.send).not.toHaveBeenCalled();
        const row = a.items.value[0]!;
        expect(row.state).toBe('held');
        a.edit(row.id);
        expect(b.editing.value).toBeUndefined();
        a.finishEdit('rephrase');
        a.dispatch(row.id);
        b.dispatch(row.id);
        await flushPromises();
        expect(a.send.mock.calls[0]?.[0].draft).toMatchObject({ text: 'rephrase', quotes: [quote] });
        expect(b.send).not.toHaveBeenCalled();
        expect(b.items.value).toHaveLength(0);
    });

    it.each(['accepted', 'uncertain', 'logout'])('handles a late %s reply across remounts', async reason => {
        const q = mountQueue();
        const followUp = pending();
        q.send.mockReturnValueOnce(followUp.promise);
        q.enqueue(draft('first'), Promise.resolve(complete));
        await flushPromises();
        expect(q.send).toHaveBeenCalledOnce();
        q.close();
        const b = mountQueue(q.thread);
        if (reason === 'logout') clearChatQueueSession();
        followUp.resolve(reason === 'accepted' ? complete : { status: 'detached', reason: 'detached', requestId: 'r' });
        await flushPromises();
        const rows = reason === 'uncertain' ? ['unsure'] : [];
        expect(b.items.value.map(row => row.state)).toEqual(rows);
        b.close();
        expect(mountQueue(q.thread).items.value.map(row => row.state)).toEqual(rows);
    });

    it.each(['saved', 'refused', 'unknown'] as const)('releases a %s follow-up if storage fails after dispatch', async outcome => {
        const q = mountQueue();
        const reply = pending();
        q.send.mockReturnValueOnce(reply.promise);
        q.enqueue(draft('first'), Promise.resolve(complete));
        q.enqueue(draft('second'), Promise.resolve(complete));
        await flushPromises();
        const outgoing = q.items.value[0]!;
        expect(outgoing.state).toBe('sending');
        const failure = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
        try {
            if (outcome === 'saved') q.send.mock.calls[0]![0].accepted(complete);
            reply.resolve(outcome === 'saved' ? complete : outcome === 'unknown'
                ? { status: 'detached', reason: 'detached', requestId: 'r' }
                : { status: 'failed', reason: 'stream_error', requestId: 'r', error: 'refused' });
            await flushPromises();
            expect(q.items.value.map(row => [row.text, row.state])).toEqual(outcome === 'saved'
                ? [['second', 'held']]
                : [['first', outcome === 'unknown' ? 'unsure' : 'held'], ['second', 'held']]);
            expect(q.warn).toHaveBeenCalledWith(expect.stringContaining('storage'));
            if (outcome === 'saved') expect(q.warn).toHaveBeenCalledOnce();
        } finally { failure.mockRestore(); }
        q.dispatch(outgoing.id);
        await flushPromises();
        expect(q.send).toHaveBeenCalledTimes(outcome === 'saved' ? 1 : 2);
    });

    it('keeps an oversized queue edit open and the original recoverable across remounts', async () => {
        const q = mountQueue();
        const first = pending();
        q.enqueue(draft('original'), first.promise);
        const id = q.items.value[0]!.id;
        first.resolve(stopped);
        await flushPromises();
        q.edit(id);
        q.finishEdit('x'.repeat(500_000));
        const openEditor = q.editing.value?.id;
        q.close();
        const restored = mountQueue(q.thread);
        expect(restored.items.value).toMatchObject([{ id, text: 'original', state: 'held' }]);
        expect(openEditor).toBe(id);
        expect(q.warn).toHaveBeenCalledOnce();
        restored.edit(id);
        restored.finishEdit('shorter');
        restored.close();
        expect(mountQueue(q.thread).items.value).toMatchObject([{ id, text: 'shorter' }]);
    });

    it('fails closed if the queue cannot be saved', async () => {
        const q = mountQueue();
        const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
        try {
            expect(q.enqueue(draft('must stay in composer'), Promise.resolve(complete))).toBe(false);
            expect(q.warn).toHaveBeenCalledOnce();
            expect(q.items.value).toEqual([]);
        } finally { fail.mockRestore(); }
    });
});
