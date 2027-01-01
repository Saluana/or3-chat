import { images, videos, registerFixtures } from '~~/shared/or-media/__tests__/fixtures';
import { Blob as NativeBlob, File as NativeFile } from 'node:buffer';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { stubImageDecoder } from '~~/tests/utils/image-decoder';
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
import { knownImageSize, warmImageSizes } from '../image-sizes';
import { createChatPreviewCache, provideChatPreviews } from '../chat-preview-cache';
import * as files from '~/db/files';
import { clearPrivateCaches } from '~/utils/private-cache-reset';
import MediaCard from '../MediaCard.vue';
import MediaPreview from '../MediaPreview.vue';
import MediaLoading from '../MediaLoading.vue';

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
    // The JPEG headers below have no pixel data. Finish dimension detection
    // without making each saved preview wait for the five-second fallback.
    stubImageDecoder('error');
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
        // A failed refresh of an immutable result must not tear down the image
        // or restart video playback. Make Dexie re-read the same artifact.
        const entry = (await db.kv.toArray()).find(row => row.id.startsWith('tool-result:'))!;
        const reread = vi.spyOn(db.kv, 'get').mockRejectedValueOnce(new DOMException('interrupted', 'AbortError'));
        await db.kv.update(entry.id, { updated_at: entry.updated_at + 1 });
        await vi.waitFor(() => expect(reread.mock.calls.length).toBeGreaterThanOrEqual(2));
        expect(wrapper.getComponent(MediaPreview).element).toBe(preview.element);
        expect(wrapper.find('.waiting').exists()).toBe(false);
        reread.mockRestore();
        if (kind === 'image') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        message.value = { ...settled, sourceThreadId: 'unrelated' };
        await wrapper.vm.$nextTick();
        expect(wrapper.findComponent(MediaPreview).exists()).toBe(false);
        message.value = { ...settled, sourceThreadId: undefined };
        await wrapper.vm.$nextTick();
        expect(wrapper.findComponent(MediaPreview).exists()).toBe(false);
        if (kind === 'image') {
            // If storage stays unavailable, the button must restart the
            // artifact subscription after the automatic retries run out.
            const read = vi.spyOn(db.kv, 'get').mockRejectedValue(new Error('persistent read failure'));
            threadId.value = id;
            await wrapper.vm.$nextTick();
            await vi.advanceTimersByTimeAsync(20001);
            expect(read).toHaveBeenCalledTimes(4);
            read.mockRestore();
            vi.useRealTimers();
            const retry = wrapper.get('button');
            expect(retry.text()).toBe('Reload preview');
            await retry.trigger('click');
        } else threadId.value = id;
        await vi.waitFor(() => expect(wrapper.findComponent(MediaPreview).exists()).toBe(true));
    } finally { wrapper.unmount(); }
});

/** Deliver a card slot's resize on demand, after the test sets its size. */
function stubSlotResize() {
    let deliver: () => void = () => {};
    vi.stubGlobal('ResizeObserver', class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: HTMLElement) {
            if (!target.classList.contains('tool-card-slot')) return;
            deliver = () => this.callback([{ target } as unknown as ResizeObserverEntry], this);
        }
        unobserve() {}
        disconnect() {}
    });
    return () => deliver();
}

it('reserves the measured image and toolbar only for the same width on remount', async () => {
    let width = 360;
    let height = 200;
    const measure = stubSlotResize();
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
    const ready = ref(false);
    const component = defineComponent({ setup: () => () => ready.value
        ? h('div', { 'data-media-ready': '' }, [h('img')])
        : h('div', { 'data-media-restoring': '' }) });
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    const intrinsic = vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(768);
    const render = () => mount(ToolCardSlot, { props: {
        binding: { tool: images.tool.name, ownerPluginId: null, source: { kind: 'page',
            module: { component, mount() {} } } },
        message: { id: 'geometry', sourceThreadId: 'thread' },
        call: { id: 'photo', status: 'complete', name: images.tool.name },
    }, global: globalOptions });
    const first = render();
    measure();
    await nextTick();
    expect(first.attributes('data-media-reserved')).toBeUndefined();
    height = 556;
    measure();
    // The real image exactly matches the placeholder. No second resize fires.
    ready.value = true;
    await nextTick();
    first.unmount();
    intrinsic.mockReturnValue(0);
    const broken = render();
    height = 96;
    measure();
    broken.unmount();
    ready.value = false;
    width = 0;
    const again = render();
    try {
        await nextTick();
        expect(again.attributes('data-media-reserved')).toBeUndefined();
        width = 360;
        measure();
        await nextTick();
        expect(again.attributes('data-media-reserved')).toBe('true');
        expect(again.attributes('style')).toContain('--card-reserve: 556px');
        await again.setProps({ message: { id: 'geometry', sourceThreadId: 'other' } });
        expect(again.attributes('data-media-reserved')).toBeUndefined();
        await again.setProps({ message: { id: 'geometry', sourceThreadId: 'thread' } });
        expect(again.attributes('data-media-reserved')).toBe('true');
        width = 680;
        measure();
        await nextTick();
        expect(again.attributes('data-media-reserved')).toBeUndefined();
    } finally { again.unmount(); }
});

it('remembers a shown video but not one that never produced a frame', async () => {
    const measure = stubSlotResize();
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    let height = 254;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
    const frames = vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1280);
    const component = defineComponent({ setup: () => () => h('div', { 'data-media-ready': '' }, [h('video')]) });
    const render = () => mount(ToolCardSlot, { props: {
        binding: { tool: videos.tool.name, ownerPluginId: null, source: { kind: 'page', module: { component, mount() {} } } },
        message: { id: 'clip-geometry', sourceThreadId: 'thread' },
        call: { id: 'clip', status: 'complete', name: videos.tool.name },
    }, global: globalOptions });
    const first = render();
    measure();
    first.unmount();
    frames.mockReturnValue(0);
    height = 64;
    const broken = render();
    measure();
    broken.unmount();
    const again = render();
    try {
        await nextTick();
        expect(again.attributes('data-media-reserved')).toBe('true');
        expect(again.attributes('style')).toContain('--card-reserve: 254px');
    } finally { again.unmount(); }
});

it('holds the previous height of any other card while it mounts, then releases it', async () => {
    vi.useFakeTimers();
    const measure = stubSlotResize();
    const near: Array<() => void> = [];
    vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: IntersectionObserverCallback) {
            near.push(() => callback([{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
                this as unknown as IntersectionObserver));
        }
        observe() {}
        unobserve() {}
        disconnect() {}
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
    let height = 64;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
    const component = defineComponent({ setup: () => () => h('p', 'Forecast') });
    const render = () => mount(ToolCardSlot, { props: {
        binding: { tool: 'weather', ownerPluginId: 'plugin', source: { kind: 'page', module: { component, mount() {} } } },
        message: { id: 'other-card', sourceThreadId: 'thread' },
        call: { id: 'weather', status: 'complete', name: 'weather' },
    }, global: globalOptions });
    const first = render();
    // The empty slot is not worth remembering. Its mounted content is.
    measure();
    near[0]!();
    await nextTick();
    height = 312;
    measure();
    expect(first.attributes('data-card-reserved')).toBeUndefined();
    first.unmount();
    near.length = 0;
    const again = render();
    try {
        await nextTick();
        expect(again.attributes('data-card-reserved')).toBe('true');
        expect(again.attributes('style')).toContain('--card-reserve: 312px');
        near[0]!();
        await nextTick();
        expect(again.attributes('data-card-reserved')).toBe('true');
        await vi.advanceTimersByTimeAsync(600);
        expect(again.attributes('data-card-reserved')).toBeUndefined();
    } finally { again.unmount(); vi.useRealTimers(); }
});

it('mounts a saved image at its true size once the look-ahead has seen it', async () => {
    const scope = operation();
    const blob = new Blob([new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 7])], { type: 'image/jpeg' });
    const fileId = await saveMedia(scope, blob, 'ahead-image');
    const saved = takePreview(scope, 'ahead-image', fileId, 'image');
    await scope.db.file_meta.update(saved!.hash, { width: 1536, height: 1024 });
    const result = { workspaceId: workspace, kind: 'image', fileId };
    const call = { name: images.tool.name, status: 'complete', result: JSON.stringify(result) };
    await warmImageSizes([{ toolCalls: [{ ...call, result: '{' }] }, { toolCalls: [call] }], { startIndex: 0, endIndex: 0 });
    expect(knownImageSize(fileId)).toBeUndefined();
    await warmImageSizes([{ toolCalls: [{ ...call, result: '{' }] }, { toolCalls: [call] }], { startIndex: 0, endIndex: 5 });
    const bridge = createToolCardChatBridge({ threadId: ref('thread'), busy: ref(false), send: vi.fn() });
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        return () => h(MediaCard, { card: { messageId: 'message', callId: 'call', tool: images.tool.name,
            status: 'complete', signal: scope.signal, result } as unknown as import('@or3/plugin-sdk/cards').ToolCardContext });
    } }), { global: globalOptions });
    try {
        // Synchronous: this is the first frame, before any Files read.
        expect(wrapper.getComponent(MediaLoading).props('ratio')).toBe(1.5);
        expect(wrapper.getComponent(MediaLoading).props('imageWidth')).toBe(1536);
    } finally { wrapper.unmount(); }
});

it('fades in an image that finishes on screen instead of restoring it silently', async () => {
    const scope = operation();
    const blob = new Blob([new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1])], { type: 'image/jpeg' });
    const fileId = await saveMedia(scope, blob, 'fresh-image');
    takePreview(scope, 'fresh-image', fileId, 'image');
    const bridge = createToolCardChatBridge({ threadId: ref('thread'), busy: ref(false), send: vi.fn() });
    const card = shallowRef({ messageId: 'message', callId: 'call', tool: images.tool.name, status: 'running',
        signal: scope.signal } as unknown as import('@or3/plugin-sdk/cards').ToolCardContext);
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        provideChatPreviews(ref('thread'));
        return () => h(MediaCard, { card: card.value });
    } }), { global: globalOptions });
    try {
        const surface = wrapper.getComponent(MediaLoading).element;
        card.value = { ...card.value, status: 'complete', result: { workspaceId: workspace, kind: 'image', fileId } };
        await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true));
        // The generation surface stays as it was until the picture replaces it.
        expect(wrapper.getComponent(MediaLoading).element).toBe(surface);
        expect(wrapper.find('.restoring').exists()).toBe(false);
        await wrapper.get('img').trigger('load');
        expect(wrapper.find('[data-media-ready]').exists()).toBe(true);
        expect(wrapper.findComponent(MediaLoading).exists()).toBe(false);
        expect(wrapper.find('.media-result.warm').exists()).toBe(false);
    } finally { wrapper.unmount(); }
});

it.each(['image', 'video'] as const)('keeps the same %s element on session refresh and drops it on access loss', async kind => {
    const db = getDb();
    const blob = kind === 'video' ? video(64)
        : new Blob([new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1])], { type: 'image/jpeg' });
    const scope = operation();
    const fileId = await saveMedia(scope, blob, 'refresh-' + kind);
    takePreview(scope, 'refresh-' + kind, fileId, kind);
    const session = shallowRef<offline.OfflineWorkspace | null>({ workspaceId: workspace, workspaceName: 'Local',
        userId: 'owner', role: 'owner', workspaceItemCapability: 'v1' });
    vi.spyOn(offline, 'getOfflineWorkspace').mockImplementation(() => session.value);
    testRuntimeConfig.value.public.ssrAuthEnabled = true;
    const bridge = createToolCardChatBridge({ threadId: ref('thread'), busy: ref(false), send: vi.fn() });
    const card = { messageId: 'message', callId: 'call', tool: (kind === 'image' ? images : videos).tool.name,
        status: 'complete', signal: scope.signal, result: { workspaceId: workspace, kind, fileId } };
    const read = vi.spyOn(db.posts, 'get').mockRejectedValueOnce(new DOMException('interrupted', 'AbortError'));
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        return () => h(MediaCard, { card: card as import('@or3/plugin-sdk/cards').ToolCardContext });
    } }), { global: globalOptions });
    try {
        const selector = kind === 'image' ? 'img' : 'video';
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(true));
        expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
        const media = wrapper.get(selector);
        const src = media.attributes('src');
        await media.trigger(kind === 'image' ? 'load' : 'loadedmetadata');
        read.mockClear();
        session.value = { ...session.value!, workspaceName: 'Renamed' };
        await wrapper.vm.$nextTick();
        expect(wrapper.get(selector).element).toBe(media.element);
        expect(wrapper.get(selector).attributes('src')).toBe(src);
        expect(wrapper.find('.waiting').exists()).toBe(false);
        expect(read).not.toHaveBeenCalled();
        // A real deletion must still invalidate the mounted preview.
        await db.posts.update(fileId, { deleted: true });
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(false));
        await db.posts.update(fileId, { deleted: false });
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(true));
        session.value = null;
        await wrapper.vm.$nextTick();
        expect(wrapper.find(selector).exists()).toBe(false);
    } finally { wrapper.unmount(); }
});

it.each(['image', 'video'] as const)('reuses %s pixels on virtual remount but checks visibility and thread identity', async kind => {
    const scope = operation();
    const blob = kind === 'video' ? video(64)
        : new Blob([new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1])], { type: 'image/jpeg' });
    const fileId = await saveMedia(scope, blob, 'scroll-' + kind);
    const saved = takePreview(scope, 'scroll-' + kind, fileId, kind);
    if (kind === 'image') await scope.db.file_meta.update(saved!.hash, { width: 768, height: 1024 });
    const load = vi.spyOn(files, 'getFileBlob');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const threadId = ref('thread');
    const visible = ref(true);
    const bridge = createToolCardChatBridge({ threadId, busy: ref(false), send: vi.fn() });
    const card = { messageId: 'message', callId: 'call', tool: (kind === 'image' ? images : videos).tool.name,
        status: 'complete', signal: scope.signal, result: { workspaceId: workspace, kind, fileId } };
    const wrapper = mount(defineComponent({ setup() {
        provideToolCardChatBridge(bridge);
        provideChatPreviews(threadId);
        return () => visible.value ? h(MediaCard, { card: card as import('@or3/plugin-sdk/cards').ToolCardContext }) : null;
    } }), { global: globalOptions });
    try {
        const selector = kind === 'image' ? 'img' : 'video';
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(true));
        // Both kinds hold their box and control row from the first frame.
        expect(wrapper.find('[data-media-restoring]').exists()).toBe(true);
        expect(wrapper.find('.or3-loading-delay').exists()).toBe(false);
        if (kind === 'image') {
            expect(wrapper.getComponent(MediaLoading).props('ratio')).toBe(0.75);
            expect(wrapper.getComponent(MediaLoading).props('imageWidth')).toBe(768);
            expect(wrapper.find('[data-image-frame]').exists()).toBe(false);
            // A loaded picture stays behind its placeholder until it is decoded.
            let decoded!: () => void;
            Object.assign(wrapper.get(selector).element, {
                decode: () => new Promise<void>(resolve => { decoded = resolve; }) });
            await wrapper.get(selector).trigger('load');
            expect(wrapper.find('[data-media-ready]').exists()).toBe(false);
            decoded();
            await flushPromises();
            expect(wrapper.find('[data-media-ready]').exists()).toBe(true);
            expect(wrapper.find('[data-media-restoring]').exists()).toBe(false);
        }
        const src = wrapper.get(selector).attributes('src');
        expect(src).toMatch(/^blob:/);
        expect(load).toHaveBeenCalledTimes(1);
        // With missing dimensions, use the same frame for loading and display.
        if (kind === 'image') await scope.db.file_meta.update(saved!.hash, { width: 0 });
        for (let i = 0; i < 3; i++) {
            visible.value = false;
            await nextTick();
            expect(revoke).not.toHaveBeenCalledWith(src);
            visible.value = true;
            await vi.waitFor(() => expect(wrapper.find(selector).attributes('src')).toBe(src));
            expect(wrapper.find('.warm').exists()).toBe(true);
            expect(wrapper.find('[data-image-frame]').exists()).toBe(kind === 'image');
            if (kind === 'image') {
                expect(wrapper.getComponent(MediaLoading).props('ratio')).toBe(1);
                expect(wrapper.getComponent(MediaPreview).props('frameRatio')).toBe(1);
                await wrapper.get('img').trigger('error');
                expect(wrapper.find('[data-image-frame]').exists()).toBe(false);
                expect(wrapper.text()).toContain('Preview unavailable');
            }
        }
        expect(load).toHaveBeenCalledTimes(1);
        visible.value = false;
        await nextTick();
        await scope.db.posts.update(fileId, { deleted: true });
        visible.value = true;
        await nextTick();
        await scope.db.posts.get(fileId);
        await nextTick();
        expect(wrapper.find(selector).exists()).toBe(false);
        await scope.db.posts.update(fileId, { deleted: false });
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(true));
        visible.value = false;
        await nextTick();
        threadId.value = 'other';
        expect(revoke).toHaveBeenCalledWith(src);
        visible.value = true;
        await vi.waitFor(() => expect(wrapper.find(selector).exists()).toBe(true));
        const other = wrapper.get(selector).attributes('src');
        expect(other).not.toBe(src);
        clearPrivateCaches();
        expect(revoke).toHaveBeenCalledWith(other);
    } finally { wrapper.unmount(); }
});

it('evicts least recently used idle URLs, accounts for bytes and skips oversized files', async () => {
    const cache = createChatPreviewCache();
    try {
        const item = new Blob(['x'], { type: 'image/png' });
        for (let i = 0; i < 8; i++) (await cache.acquire(String(i), 'image', item))!.release();
        (await cache.acquire('0', 'image'))!.release();
        (await cache.acquire('8', 'image', item))!.release();
        expect(await cache.acquire('1', 'image')).toBeUndefined();
        const active = await cache.acquire('0', 'image');
        expect(active?.warm).toBe(true);
        expect(await cache.acquire('0', 'video')).toBeUndefined();
        const large = video(17 * 1024 * 1024);
        (await cache.acquire('a', 'video', large))!.release();
        (await cache.acquire('b', 'video', large))!.release();
        expect(await cache.acquire('a', 'video')).toBeUndefined();
        expect(await cache.acquire('big', 'video', new Blob([large, large], { type: large.type }))).toBeUndefined();
        expect((await cache.acquire('0', 'image'))?.cachedUrl).toBe(active?.cachedUrl);
        active!.release();
    } finally { cache.clear(); }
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

it.each([true, false])('takes a video still from a painted frame when the browser reports one (%s)', async reportsFrames => {
    const draw = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AA==');
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1280);
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(720);
    const prototype = HTMLVideoElement.prototype as Partial<HTMLVideoElement>;
    const original = [prototype.requestVideoFrameCallback, prototype.cancelVideoFrameCallback] as const;
    const frames = new Map<number, () => void>();
    const cancel = vi.fn((id: number) => { frames.delete(id); });
    let id = 0;
    prototype.requestVideoFrameCallback = reportsFrames
        ? callback => { frames.set(++id, () => callback(0, {} as VideoFrameCallbackMetadata)); return id; } : undefined;
    prototype.cancelVideoFrameCallback = cancel;
    const poster: { src?: string; ratio?: number } = {};
    const wrapper = mount(MediaPreview, { props: { kind: 'video', blob: new Blob(['fixture']), cachedUrl: 'blob:one', poster, filename: 'test',
        fileId: 'workspace-file-test', scope: operation(), model: '' }, global: globalOptions });
    try {
        await nextTick();
        // Drawing here freezes WebKit for a second and saves a blank picture.
        await wrapper.get('video').trigger('loadeddata');
        expect(draw).toHaveBeenCalledTimes(reportsFrames ? 0 : 1);
        await wrapper.setProps({ cachedUrl: 'blob:two' });
        for (const paint of frames.values()) paint();
        expect(draw).toHaveBeenCalledTimes(1);
        expect(poster).toEqual({ src: 'data:image/jpeg;base64,AA==', ratio: 1280 / 720 });
        if (reportsFrames) expect(cancel).toHaveBeenCalledWith(1);
    } finally {
        wrapper.unmount();
        [prototype.requestVideoFrameCallback, prototype.cancelVideoFrameCallback] = original;
        vi.restoreAllMocks();
    }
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
