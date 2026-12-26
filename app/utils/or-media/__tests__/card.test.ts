import { images, videos, registerFixtures } from '~~/shared/or-media/__tests__/fixtures';
import { flushPromises, mount } from '@vue/test-utils';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { beforeEach, expect, it, vi } from 'vitest';
import { mediaPaneKey } from '~/composables/chat/tool-card-chat-bridge';
import MediaCard from '../MediaCard.vue';
import MediaPreview from '../MediaPreview.vue';

beforeEach(() => registerFixtures());

const draft = vi.hoisted(() => vi.fn());
vi.mock('~/composables/chat/useChatInputBridge', () => ({ paneHasMediaTool: () => true, appendHomePrompt: draft }));
const read = vi.hoisted(() => vi.fn());
vi.mock('~/composables/chat/tool-card-chat-bridge', () => ({
    mediaPaneKey: Symbol('mediaPane'),
    useToolCardChatBridge: () => ({ busy: { value: false }, threadId: { value: 'thread' } }),
}));
vi.mock('~/composables/plugins/portable-workspace-files', () => ({ readPortableWorkspaceFile: read }));
vi.mock('~/utils/chat/workspace-access', () => ({ workspaceFilesAvailable: () => true, captureWorkspaceOperation: () => ({ workspaceId: 'space', writable: true, assertCurrent() {} }) }));
vi.mock('~/db/client', () => ({ getActiveWorkspaceId: () => 'space', subscribeActiveWorkspaceDb: () => () => {} }));
vi.mock('~/composables/chat/useWorkspaceToolReceipts', () => ({ useWorkspaceToolReceipts: () => ({ value: [] }) }));
vi.mock('~/db/files', () => ({ getFileBlob: vi.fn() }));
const clear = vi.hoisted(() => vi.fn());
vi.mock('../recovery', async importOriginal => ({ ...await importOriginal<typeof import('../recovery')>(), clearReceipt: clear }));
const takePreview = vi.hoisted(() => vi.fn());
const saveMedia = vi.hoisted(() => vi.fn(async () => 'workspace-file-saved'));
const generate = vi.hoisted(() => vi.fn(async () => new Blob()));
vi.mock('../preview-cache', () => ({ takePreview }));
vi.mock('../runtime', () => ({ saveMedia }));
vi.mock('../transport', () => ({ receiptKey: () => 'key', generate }));
vi.mock('dexie', () => ({ liveQuery: (query: () => void) => ({
    subscribe() { query(); return { unsubscribe: vi.fn() }; },
}) }));

it('passes the originating tool’s actions to the preview on the first render', () => {
    const card = {
        tool: images.tool.name, status: 'complete', messageId: 'message', callId: 'call',
        signal: new AbortController().signal,
        result: { workspaceId: 'space', kind: 'image', fileId: 'workspace-file-image' },
    } as unknown as ToolCardContext;
    takePreview.mockReturnValueOnce({ hash: 'fixture', filename: 'test.png', blob: new Blob() });
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UButton: true, MediaLoading: true, MediaPreview: true,
    } } });
    expect(wrapper.getComponent(MediaPreview).props('actions')).toEqual(images.actions);
    wrapper.unmount();
});

it('does not borrow another video tool to recover a clip', () => {
    generate.mockClear();
    const card = {
        tool: 'inactive_clip', status: 'complete', messageId: 'message', callId: 'call',
        signal: new AbortController().signal,
        result: { workspaceId: 'space', kind: 'video', recovery: 'token', expires: Date.now() + 60000 },
    } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UButton: true, MediaLoading: true, MediaPreview: true,
    } } });
    expect(wrapper.text()).toContain('Enable the original video tool');
    expect(wrapper.find('u-button-stub').exists()).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    wrapper.unmount();
});

it('restores the saved video from card state even when the result still contains a recovery token', async () => {
    const card = {
        tool: videos.tool.name, status: 'complete', messageId: 'message', callId: 'call',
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

it('offers drafts for rejected extensions and avoids replay on unknown outcomes', async () => {
    const card = { tool: videos.tool.name, status: 'error', messageId: 'message', callId: 'rejection',
        signal: new AbortController().signal, args: { action: 'extend', prompt: 'Keep walking' },
        error: 'OpenRouter HTTP 400: aspect_ratio is not supported for extend. Do not retry automatically.',
    } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: {
        provide: { [mediaPaneKey]: () => ({ paneId: 'origin', tabId: 'tab' }) },
        stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } },
    } });
    expect(wrapper.get('summary').text()).toBe('Couldn’t extend video');
    expect(wrapper.get('details').attributes('open')).toBeUndefined();
    const buttons = wrapper.findAll('button');
    await buttons.find(b => b.text() === 'Try another model')!.trigger('click');
    expect(draft).toHaveBeenCalledWith('origin', 'tab', expect.stringContaining('another compatible model'));
    await buttons.find(b => b.text() === 'Generate next scene')!.trigger('click');
    expect(draft).toHaveBeenCalledWith('origin', 'tab', expect.stringContaining('separate clip'));
    expect(generate).not.toHaveBeenCalled();
    await wrapper.setProps({ card: { ...card, error: 'The provider outcome is unknown. Check Files.' } });
    expect(wrapper.text()).not.toContain('Try another model');
    expect(wrapper.text()).not.toContain('Generate next scene');
    wrapper.unmount();
});

it('separates assistant instructions and provider diagnostics from the user’s next step', async () => {
    const card = {
        tool: videos.tool.name, status: 'error', messageId: 'message', callId: 'call',
        signal: new AbortController().signal,
        error: 'meta/muse-video-2 — OpenRouter HTTP 400: generate_audio cannot be set to false for this model because it always generates audio. Do not retry automatically.',
    } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UIcon: true, UButton: { template: '<button><slot /></button>' },
    } } });
    expect(wrapper.get('summary').text()).toBe('Video unavailable');
    expect(wrapper.get('details').attributes('open')).toBeUndefined();
    expect(wrapper.get('details').text()).toContain('always includes sound');
    expect(wrapper.get('details').text()).toContain('HTTP 400');
    expect(wrapper.text()).not.toContain('Do not retry');
    await wrapper.setProps({ card: { ...card,
        error: 'Invalid tool arguments: / Property "prompt" does not match schema.; /prompt String is too long (4443 > 4000).' } });
    expect(wrapper.get('summary').text()).toBe('Video · Prompt too long');
    expect(wrapper.text()).toContain('4,443 characters. The limit is 4,000.');
    expect(wrapper.text()).toContain('No generation request was sent');
    expect(wrapper.text()).not.toContain('Files');
    await wrapper.setProps({ card: { ...card, tool: images.tool.name, error: 'Invalid tool arguments: /action Invalid value.' } });
    expect(wrapper.get('summary').text()).toBe('Image · Invalid settings');
    expect(wrapper.text()).toContain('/action Invalid value');
    expect(wrapper.text()).not.toContain('Files');
    await wrapper.setProps({ card: { ...card, tool: images.tool.name,
        error: 'Attach the file or include its saved file ID in your message before running this tool.' } });
    expect(wrapper.get('summary').text()).toBe('Image · Missing attachment');
    expect(wrapper.text()).toContain('No generation request was sent');
    expect(wrapper.text()).not.toContain('Check Files');
    await wrapper.setProps({ card: { ...card, error: 'Connection closed while waiting for a result.' } });
    expect(wrapper.get('details').text()).toContain('may have gone through');
    expect(wrapper.get('details button').text()).toBe('Open Files');
    await wrapper.setProps({ card: { ...card, error: 'Duplicate generation, previous failure or reply limit. Do not retry.' } });
    expect(wrapper.get('summary').text()).toBe('Video · Duplicate skipped');
    expect(wrapper.text()).toContain('No second video request was sent.');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
});

it('identifies pre-submission failures in current and legacy replies', async () => {
    const card = { tool: videos.tool.name, status: 'error', signal: new AbortController().signal } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UIcon: true, UButton: { template: '<button><slot /></button>' },
    } } });
    for (const reason of [
        'Describe the image or edit.', 'Describe the video or edit.',
        'Choose a source video to edit or extend. Use firstFrame to animate an image.', 'Choose a source image to edit.',
        'Use just the source clip for video edits or extensions.', 'Choose a first frame before adding a last frame.',
        'Choose either frame images or reference files.', 'Choose a firstFrame image or references. Omit source for a new video.',
        'Use videoReference for guidance or choose edit or extend for a source video.',
        'Open a chat with Workspace Files enabled.', 'Open the originating chat.', 'Generation superseded.',
        'No generation request was sent. A new host check failed.',
    ]) {
        for (const error of [reason, 'model — ' + reason + ' Do not retry automatically.']) {
            await wrapper.setProps({ card: { ...card, error } });
            expect(wrapper.text()).toContain('No generation request was sent.');
            expect(wrapper.text()).not.toContain('may have gone through');
            expect(wrapper.text()).not.toContain('Open Files');
            expect(wrapper.find('[role="alert"]').exists()).toBe(true);
        }
    }
    wrapper.unmount();
});

it.each([false, true])('clears the receipt only after successful card persistence (ok=%s)', async ok => {
    generate.mockClear();
    saveMedia.mockClear();
    clear.mockClear();
    const pending = Promise.withResolvers<{ ok: boolean }>();
    const setState = vi.fn(() => pending.promise);
    const card = { tool: videos.tool.name, status: 'complete', messageId: 'message', callId: 'call',
        signal: new AbortController().signal, setState,
        result: { workspaceId: 'space', kind: 'video', recovery: 'token', expires: Date.now() + 60000 },
    } as unknown as ToolCardContext;
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        UButton: { template: '<button><slot /></button>' }, MediaLoading: true, MediaPreview: true,
    } } });
    await wrapper.get('button').trigger('click');
    await vi.waitFor(() => expect(setState).toHaveBeenCalledOnce());
    expect(generate).toHaveBeenCalledWith(videos, {}, {}, expect.anything(), 'key', 'token', {});
    expect(saveMedia).toHaveBeenCalledWith(expect.anything(), expect.any(Blob), 'key', videos.label);
    expect(clear).not.toHaveBeenCalled();
    pending.resolve({ ok });
    await flushPromises();
    expect(clear).toHaveBeenCalledTimes(ok ? 1 : 0);
    expect(wrapper.text().includes('Video saved in Files. Could not update this reply.')).toBe(!ok);
    expect(read).toHaveBeenCalledWith(expect.anything(), 'workspace-file-saved');
    wrapper.unmount();
});
