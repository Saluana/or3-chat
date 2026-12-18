import { images, videos, registerFixtures } from '~~/shared/or-media/__tests__/fixtures';
import { Blob as NativeBlob, File as NativeFile } from 'node:buffer';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref, shallowRef } from 'vue';
import { mount } from '@vue/test-utils';
import { testRuntimeConfig } from '~~/tests/setup';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createThread } from '~/db/threads';
import { appendMessage } from '~/db/messages';
import * as policy from '~/core/storage/file-policy';
import * as queue from '~/core/storage/transfer-queue';
import * as offline from '~/composables/auth/offline-workspace';
import { DEFAULT_FILE_POLICY } from '~~/shared/storage/file-policy';
import { createOrRefFile } from '~/db/files';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { appendForegroundToolResult } from '~/utils/chat/transcript-repository';
import { projectTranscriptForUi, storedMessagesToCanonicalTranscript } from '~/utils/chat/transcript';
import { ensureUiMessage } from '~/utils/chat/uiMessages';
import { projectPaneMessages } from '~/composables/core/useMultiPane';
import { createToolCardChatBridge, provideToolCardChatBridge } from '~/composables/chat/tool-card-chat-bridge';
import { registerDeferredBootTask } from '~/utils/deferred-boot';
import ChatToolBlock from '~/components/chat/tool-cards/ChatToolBlock.vue';
import ToolCardSlot from '~/components/chat/tool-cards/ToolCardSlot.vue';
import { saveMedia } from '../runtime';
import { clearReceipt, unsavedFile } from '../recovery';
import { receiptKey } from '../transport';
import { takePreview } from '../preview-cache';
import MediaCard from '../MediaCard.vue';
import MediaPreview from '../MediaPreview.vue';

let workspace: string;
let auth: boolean;
const globalOptions = { stubs: {
    UButton: { template: '<button><slot /></button>' }, UTooltip: { inheritAttrs: false, template: '<slot />' },
    UIcon: true, UModal: true, MediaLoading: true, ResponsiveSettingsSurface: true, UPopover: true,
} };
beforeEach(() => registerFixtures());
beforeEach(async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    auth = testRuntimeConfig.value.public.ssrAuthEnabled as boolean;
    testRuntimeConfig.value.public.ssrAuthEnabled = false;
    setHookEngine(createTypedHookEngine(createHookEngine()));
    workspace = crypto.randomUUID();
    await setActiveWorkspaceDb(workspace).open();
    vi.stubGlobal('Blob', NativeBlob);
    vi.stubGlobal('File', NativeFile);
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('URL', class extends URL {
        static override createObjectURL() { return 'blob:' + crypto.randomUUID(); }
        static override revokeObjectURL() {}
    });
});
afterEach(async () => {
    const db = getDb();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
    testRuntimeConfig.value.public.ssrAuthEnabled = auth;
    setHookEngine(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
function operation(threadId = 'thread') {
    return captureWorkspaceOperation({ workspaceId: workspace, subject: null, threadId,
        messageId: 'message', callId: 'call', requestId: 'request', abortSignal: new AbortController().signal });
}
const mb = 1024 * 1024;
function video(size: number) {
    return new Blob(['0000ftypisom', new Uint8Array(size - 12)], { type: 'video/mp4' });
}

it.each(['image', 'video'] as const)('restores a generated %s from Files and the foreground artifact in a reused fork card', async kind => {
    const db = getDb();
    const { id } = await createThread({ title: 'Original' });
    const scope = operation(id);
    const name = (kind === 'video' ? videos : images).tool.name;
    const call = { id: 'call', name, args: '{}', status: 'pending' as const };
    const assistant = await appendMessage({ thread_id: id, role: 'assistant', data: { content: '', tool_calls: [call] } });
    const key = receiptKey(scope, assistant.id, call.id);
    const blob = kind === 'video' ? video(21 * mb)
        : new Blob([new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1])], { type: 'image/jpeg' });
    if (kind === 'video') await expect(createOrRefFile(blob, 'upload.mp4')).rejects.toMatchObject({ code: 'ERR_FILE_TOO_LARGE' });
    const fileId = await saveMedia(scope, blob, key, kind === 'video' ? 'Clip studio' : 'Picture studio');
    expect(unsavedFile(scope, key)).toBeUndefined();
    const post = await db.posts.get(fileId);
    expect(post?.title).toMatch(kind === 'video' ? /^Clip studio-.*\.mp4$/ : /^Picture studio-.*\.jpeg$/);
    const [hash] = JSON.parse(post!.file_hashes!) as [string];
    expect(await db.file_meta.get(hash)).toMatchObject({ mime_type: blob.type, size_bytes: blob.size, kind: kind === 'video' ? 'file' : 'image' });
    expect((await db.file_blobs.get(hash))?.blob.size).toBe(blob.size);
    expect(takePreview(scope, key, fileId, kind)?.blob).toBe(blob);
    await appendForegroundToolResult({ threadId: id, turnId: 'turn', parentAssistantId: assistant.id,
        call: { id: call.id, type: 'function', function: { name, arguments: '{}' } },
        status: 'complete', durableResult: JSON.stringify({ workspaceId: workspace, kind, fileId }) });
    expect(await db.kv.count()).toBeGreaterThan(0);
    const rows = await db.messages.where('thread_id').equals(id).sortBy('index');
    const recent = ensureUiMessage(projectPaneMessages('fork', rows)[0]!);
    expect(recent.sourceThreadId).toBe(id);
    expect(recent.toolCalls?.[0]?.result).toMatch(/^or3-tool-result:/);
    const settled = projectTranscriptForUi(storedMessagesToCanonicalTranscript(rows))[0]!;
    expect(settled.sourceThreadId).toBe(id);
    const message = shallowRef(recent);
    const threadId = ref<string | null>(null);
    const bridge = createToolCardChatBridge({ threadId, busy: ref(true), send: vi.fn() });
    const binding = { tool: name, ownerPluginId: null, source: { kind: 'page' as const, readSavedResult: true as const,
        module: { component: MediaCard, mount() {} } } };
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        return () => h(ToolCardSlot, { binding, message: message.value, call: message.value.toolCalls![0]! });
    } }), { global: globalOptions });
    try {
        const original = wrapper.getComponent(MediaCard).element as Element;
        threadId.value = 'fork';
        await vi.waitFor(() => expect(wrapper.findComponent(MediaPreview).exists()).toBe(true));
        message.value = settled;
        await wrapper.vm.$nextTick();
        expect(wrapper.getComponent(MediaCard).element).toBe(original);
        const preview = wrapper.getComponent(MediaPreview);
        expect(preview.props('fileId')).toBe(fileId);
        const restored = preview.props('blob');
        expect(restored.size).toBe(blob.size);
        expect(await restored.slice(0, 12).arrayBuffer()).toEqual(await blob.slice(0, 12).arrayBuffer());
        await wrapper.get(kind === 'video' ? 'video' : 'img').trigger(kind === 'video' ? 'loadedmetadata' : 'load');
        expect(wrapper.find('.waiting').exists()).toBe(false);
        if (kind === 'image') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        message.value = { ...settled, sourceThreadId: 'unrelated' };
        await wrapper.vm.$nextTick();
        expect(wrapper.findComponent(MediaPreview).exists()).toBe(false);
        message.value = { ...settled, sourceThreadId: undefined };
        await wrapper.vm.$nextTick();
        expect(wrapper.findComponent(MediaPreview).exists()).toBe(false);
        if (kind === 'image') {
            // A transient KV read failure leaves no file ID to retry. In that
            // case the button must restart the artifact subscription itself.
            const read = vi.spyOn(db.kv, 'get').mockRejectedValueOnce(new Error('temporary read failure'));
            threadId.value = id;
            await wrapper.vm.$nextTick();
            await vi.advanceTimersByTimeAsync(20001);
            expect(read).toHaveBeenCalled();
            vi.useRealTimers();
            const retry = wrapper.get('button');
            expect(retry.text()).toBe('Reload preview');
            await retry.trigger('click');
        } else threadId.value = id;
        await vi.waitFor(() => expect(wrapper.findComponent(MediaPreview).exists()).toBe(true));
    } finally { wrapper.unmount(); }
});

it('keeps an oversized video playable and downloadable until the unsaved copy is discarded', async () => {
    const scope = operation();
    const key = receiptKey(scope, 'message', 'call');
    await expect(saveMedia(scope, video(50 * mb + 1), key)).rejects.toThrow(/Download the unsaved/);
    expect(await getDb().posts.count()).toBe(0);
    const bridge = createToolCardChatBridge({ threadId: ref('thread'), busy: ref(false), send: vi.fn() });
    const card = { messageId: 'message', callId: 'call', tool: videos.tool.name, status: 'error', signal: scope.signal };
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        return () => h(MediaCard, { card: card as import('@or3/plugin-sdk/cards').ToolCardContext });
    } }), { global: globalOptions });
    try {
        await vi.waitFor(() => expect(wrapper.get('video[controls][playsinline]').attributes('src')).toMatch(/^blob:/));
        expect(wrapper.get('button').text()).toBe('Download unsaved video');
        expect(wrapper.get('button').attributes('href')).toBe(wrapper.get('video').attributes('src'));
        expect(wrapper.get('[role="alert"]').text()).toContain('Not saved');
    } finally { wrapper.unmount(); clearReceipt(key); }
});

it.each(['image', 'video'] as const)('reveals an already loaded %s once per source', async kind => {
    if (kind === 'image') {
        vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
        vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(64);
    } else vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(1);
    const wrapper = mount(MediaPreview, { props: { kind, blob: new Blob(['fixture']), filename: 'test',
        fileId: 'workspace-file-test', scope: operation(), model: '' }, global: globalOptions });
    try {
        await vi.waitFor(() => expect(wrapper.emitted('ready')).toHaveLength(1));
        if (kind === 'video') for (const event of ['loadedmetadata', 'loadeddata', 'canplay']) await wrapper.get('video').trigger(event);
        expect(wrapper.emitted('ready')).toHaveLength(1);
        await wrapper.setProps({ blob: new Blob(['next']) });
        await vi.waitFor(() => expect(wrapper.emitted('ready')).toHaveLength(2));
    } finally { wrapper.unmount(); }
});

it('uses a named File only for direct Cloud transfer and preserves the verified handoff', async () => {
    vi.spyOn(policy, 'isCloudFileStorageEnabled').mockReturnValue(true);
    vi.spyOn(policy, 'loadFilePolicy').mockResolvedValue({ ...DEFAULT_FILE_POLICY, maxCachedFileBytes: 1 });
    const uploadDirect = vi.fn(async (meta: import('~/db/schema').FileMeta) => ({ ...meta, storage_id: 'uploaded' }));
    vi.spyOn(queue, 'getStorageTransferQueue').mockReturnValue({ getWorkspaceId: () => workspace, uploadDirect } as
        unknown as ReturnType<typeof queue.getStorageTransferQueue>);
    const scope = operation();
    const blob = video(64);
    const id = await saveMedia(scope, blob, 'direct');
    expect(uploadDirect).toHaveBeenCalledWith(expect.anything(), expect.any(File), expect.anything(), expect.anything());
    expect(await getDb().file_blobs.count()).toBe(0);
    expect(takePreview(scope, 'direct', id, 'video')?.blob).toBe(blob);
});

it('caps generated media at a lower verified offline workspace limit', async () => {
    vi.spyOn(offline, 'getOfflineWorkspace').mockReturnValue({ workspaceId: workspace, workspaceName: 'Offline',
        userId: 'owner', role: 'owner', workspaceItemCapability: 'v1' });
    vi.spyOn(policy, 'isCloudFileStorageConfigured').mockReturnValue(true);
    vi.spyOn(policy, 'getVerifiedFilePolicy').mockReturnValue({ ...DEFAULT_FILE_POLICY, maxUploadBytes: 32 });
    try {
        await expect(saveMedia(operation(), video(64), 'limited')).rejects.toThrow(/Download the unsaved/);
        expect(await getDb().posts.count()).toBe(0);
    } finally { clearReceipt('limited'); }
});

it('boots tools on demand when a restored artifact has no registered renderer', async () => {
    const boot = vi.fn();
    const dispose = registerDeferredBootTask('tools', boot);
    const wrapper = mount(ChatToolBlock, { props: { message: { id: 'message', sourceThreadId: 'thread' },
        toolCalls: [{ id: 'call', name: images.tool.name, status: 'complete', result: 'or3-tool-result:v1/thread/fixture' }] },
        global: { stubs: { ToolCallIndicator: true } } });
    try {
        await Promise.resolve();
        expect(boot).toHaveBeenCalledOnce();
    } finally { wrapper.unmount(); dispose(); }
});
