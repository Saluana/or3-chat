import { flushPromises, mount } from '@vue/test-utils';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { expect, it, vi } from 'vitest';
import MediaCard from '../MediaCard.vue';

const read = vi.hoisted(() => vi.fn());
vi.mock('~/composables/chat/tool-card-chat-bridge', () => ({
    useToolCardChatBridge: () => ({ threadId: { value: 'thread' } }),
}));
vi.mock('~/composables/plugins/portable-workspace-files', () => ({ readPortableWorkspaceFile: read }));
vi.mock('~/utils/chat/workspace-access', () => ({ captureWorkspaceOperation: () => ({ workspaceId: 'space' }) }));
vi.mock('~/db/client', () => ({ getActiveWorkspaceId: () => 'space', subscribeActiveWorkspaceDb: () => () => {} }));
vi.mock('~/db/files', () => ({ getFileBlob: vi.fn() }));
vi.mock('../transport', () => ({ receiptKey: () => 'key' }));
vi.mock('dexie', () => ({ liveQuery: (query: () => void) => ({
    subscribe() { query(); return { unsubscribe: vi.fn() }; },
}) }));

it('restores the saved video from card state even when the result still contains a recovery token', async () => {
    const card = {
        tool: 'generate_video', status: 'complete', messageId: 'message', callId: 'call',
        signal: new AbortController().signal,
        result: { workspaceId: 'space', kind: 'video', recovery: 'token', expires: Date.now() + 60000 },
        state: { workspaceId: 'space', recoveredFileId: 'workspace-file-recovered' },
    } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UButton: { template: '<button><slot /></button>' }, MediaLoading: true, MediaPreview: true,
    } } });
    await flushPromises();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'space' }), 'workspace-file-recovered');
    expect(wrapper.text()).not.toContain('Retrieve existing video');
    read.mockClear();
    await wrapper.setProps({ card: { ...card, state: { workspaceId: 'other', recoveredFileId: 'workspace-file-other' } } });
    expect(read).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Retrieve existing video');
    wrapper.unmount();
});
