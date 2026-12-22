import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { getActiveWorkspaceId, getWorkspaceGeneration } from '~/db/client';
import { delegatedChatJobs, finishDelegatedChat, queueDelegatedChat } from '~/utils/chat/delegated-chat-runtime';
import DelegatedChatRunner from '../DelegatedChatRunner.vue';

const chat = vi.hoisted(() => ({
    abort: vi.fn(),
    ensureHistorySynced: vi.fn(),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
}));
vi.mock('~/composables/chat/useAi', () => ({ useChat: () => chat }));

it.each(['unmounted', 'cancelled'] as const)('interrupts the waiting parent when its child runner is %s during its history read', async (ending) => {
    let finishSync!: () => void;
    chat.abort.mockReset();
    chat.sendMessage.mockReset();
    chat.ensureHistorySynced.mockReturnValue(new Promise<void>(resolve => { finishSync = resolve; }));
    const controller = new AbortController();
    const completion = queueDelegatedChat({
        threadId: 'unmounted-child', workspaceId: getActiveWorkspaceId() ?? 'local',
        workspaceGeneration: getWorkspaceGeneration(), assertOrigin: () => {},
        content: 'A task', model: 'test/model', thinking: false, signal: controller.signal,
    }).then(() => 'completed', error => (error as Error).message);
    const job = delegatedChatJobs().find(item => item.threadId === 'unmounted-child')!;
    const wrapper = mount(DelegatedChatRunner, { props: { job } });
    try {
        expect(chat.ensureHistorySynced).toHaveBeenCalled();
        if (ending === 'unmounted') wrapper.unmount();
        else controller.abort();
        await flushPromises();
        expect(chat.abort).toHaveBeenCalledOnce();
        expect(await Promise.race([completion, Promise.resolve('still running')])).toMatch(/interrupted|cancelled/i);
        expect(delegatedChatJobs().some(item => item.threadId === job.threadId)).toBe(false);
        finishSync();
        await flushPromises();
        expect(chat.sendMessage).not.toHaveBeenCalled();
    } finally {
        if (!wrapper.vm.$.isUnmounted) wrapper.unmount();
        finishDelegatedChat(job, undefined, new Error('Test cleanup'));
        finishSync();
        await completion;
    }
});

it('uses the existing retry path without sending an extra user turn', async () => {
    chat.ensureHistorySynced.mockResolvedValue(undefined);
    chat.retryMessage.mockResolvedValue({ status: 'complete' });
    const result = queueDelegatedChat({ threadId: 'retry-child', workspaceId: getActiveWorkspaceId() ?? 'local',
        workspaceGeneration: getWorkspaceGeneration(), assertOrigin: () => {}, retryMessageId: 'turn',
        content: '', model: 'test/model', thinking: true, reasoningEffort: 'high', signal: new AbortController().signal });
    const wrapper = mount(DelegatedChatRunner, { props: { job: delegatedChatJobs()[0]! } });
    try {
        expect(await result).toMatchObject({ status: 'complete' });
        expect(chat.retryMessage).toHaveBeenCalledWith('turn', 'test/model', { thinking: true, reasoningEffort: 'high' });
        expect(chat.sendMessage).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
});
