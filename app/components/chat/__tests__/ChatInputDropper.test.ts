import './mock-chat-theme';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import Dexie from 'dexie';
import { File as NativeFile } from 'node:buffer';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { importChatTextAttachment, loadStoredAttachment, persistAttachment, type StoredAttachment } from '../file-upload-utils';
import { config, mount, enableAutoUnmount, flushPromises, type ComponentMountingOptions, type VueWrapper } from '@vue/test-utils';
enableAutoUnmount(afterEach);
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import ChatInputDropper from '../ChatInputDropper.vue';
import { ref } from 'vue';
import { EditorContent, type Editor } from '@tiptap/vue-3';
import type { AnyExtension, JSONContent } from '@tiptap/core';
import Mention from '@tiptap/extension-mention';
import type { SendResult } from '~/utils/chat/types';
import { useWorkspaceTabDrafts } from '~/composables/core/useWorkspaceTabDrafts';
import { clearPanePendingPrompt, getPanePendingPrompt, setPanePendingPrompt } from '~/composables/core/usePanePrompt';
import { programmaticAttachFile, programmaticAttachStoredFile, programmaticInsertReference, programmaticSend } from '~/composables/chat/useChatInputBridge';

const mockEnsureAiSettingsLoaded = vi.fn().mockResolvedValue(undefined);
vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({ settings: ref({ defaultModelVariant: 'off' }), ensureLoaded: mockEnsureAiSettingsLoaded }),
}));

// Mock VueUse core
const mockReset = vi.fn();
const mockFiles = ref<FileList | null>(null);

const mockIsOverDropZone = ref(false);
const mockDropZoneCallbacks = {
    onDrop: (files: File[] | null) => {},
    onEnter: () => {},
    onLeave: () => {}
};

vi.mock('@vueuse/core', async () => {
    const actual = await vi.importActual('@vueuse/core');
    return {
        ...actual,
        useFileDialog: () => ({
            open: () => {},
            reset: mockReset,
            files: mockFiles,
        }),
        useDropZone: (_target: unknown, options?: typeof mockDropZoneCallbacks) => {
            if (options) {
                mockDropZoneCallbacks.onDrop = options.onDrop;
                mockDropZoneCallbacks.onEnter = options.onEnter;
                mockDropZoneCallbacks.onLeave = options.onLeave;
            }
            return {
                isOverDropZone: mockIsOverDropZone
            };
        },
        useDebounceFn: (fn: Function) => fn, // Mock debounce for other parts if needed
    };
});

const sessionRevision = ref(0);
const mockToastAdd = vi.fn();
const mockApiKey = ref('test-key');
const mockProviderConnected = ref(true);
const cloudIntake = vi.hoisted(() => ({ enabled: false, session: null as null | { authenticated: boolean; user: { id: string }; workspace: { id: string }; role: string; authorizationRevision: string; expiresAt: string }, refresh: vi.fn() }));
// Mock other dependencies
vi.mock('#imports', () => ({
    useToast: () => ({ add: mockToastAdd, remove: vi.fn() }),
    useRuntimeConfig: () => ({
        public: {
            ssrAuthEnabled: cloudIntake.enabled,
            openRouter: {},
            limits: {},
        },
    }),
    useUserApiKey: () => ({ apiKey: mockApiKey, connected: mockProviderConnected }),
    useOpenRouterAuth: () => ({ startLogin: vi.fn() }),
    useComposerActions: () => ref([]),
    useModelStore: () => ({ 
        recordRecentModel: vi.fn().mockResolvedValue(undefined),
        catalog: ref([]),
        favoriteModels: ref([]),
        getFavoriteModels: vi.fn().mockResolvedValue([])
    }),
    useAiSettings: () => ({ settings: ref({}) }),
    useIcon: (name: string) => ref(name),
}));

// SSR auth is off in these tests, so the sign-in gate never needs a session.
// Keep the module's other exports: workspace file access reads the cached session.
vi.mock('~/composables/auth/useSessionContext', async (importOriginal) => ({
    ...(await importOriginal<typeof import('~/composables/auth/useSessionContext')>()),
    useSessionContext: () => ({ data: ref(null) }),
    getCachedSessionContext: () => { void sessionRevision.value; return cloudIntake.session; },
    getCachedSessionPayload: () => cloudIntake.session ? { session: cloudIntake.session, appAccessAllowed: true, workspaceItemCapability: 'v1' } : null,
    refreshCachedSessionContext: () => cloudIntake.refresh(),
}));

vi.mock('#app', () => ({
    useNuxtApp: () => ({
        $iconRegistry: { getIcon: () => 'icon-name' }
    })
}));

vi.mock('~/utils/errors', () => ({
    reportError: vi.fn(),
    err: vi.fn()
}));

const attachmentFilter = vi.hoisted(() => ({ apply: undefined as undefined | ((value: unknown) => Promise<unknown>) }));
const beforeSendAction = vi.hoisted(() => ({ apply: undefined as undefined | (() => Promise<void>) }));
const editorExtensionsAction = vi.hoisted(() => ({ apply: undefined as undefined | (() => Promise<void>) }));
const editorExtensionsFilter = vi.hoisted(() => ({ apply: undefined as undefined | ((extensions: unknown) => unknown) }));
vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        doAction: vi.fn(async (name: string) => { if (name === 'ui.chat.editor:action:before_send') await beforeSendAction.apply?.(); if (name === 'editor:request-extensions') await editorExtensionsAction.apply?.(); }),
        applyFilters: vi.fn(async (name: string, value: unknown) => {
            if (name === 'files.attach:filter:input' && attachmentFilter.apply) return attachmentFilter.apply(value);
            if (name === 'ui.chat.editor:filter:extensions' && editorExtensionsFilter.apply) return editorExtensionsFilter.apply(value);
            return value;
        }),
    }),
}));

vi.mock('../file-upload-utils', () => ({
    importChatTextAttachment: vi.fn(),
    loadStoredAttachment: vi.fn(),
    getMaxFileBytes: () => 1024,
    validateFile: () => ({ ok: true, kind: 'image' }),
    persistAttachment: vi.fn().mockResolvedValue({ hash: 'test-hash' })
}));

const ThemedModelCatalogModal = {
    template: '<div class="themed-model-catalog-modal" />',
};
const ThemedSystemPromptsModal = {
    template: '<div class="themed-system-prompts-modal" />',
};
const ThemedModelSelect = {
    template: '<div class="themed-model-select" />',
};

const createThemeMock = () => ({
    activeComponents: {
        value: {
            'model-catalog-modal': ThemedModelCatalogModal,
            'system-prompts-modal': ThemedSystemPromptsModal,
            'model-selector': ThemedModelSelect,
        },
    },
});

function mountComposer(options: ComponentMountingOptions<typeof ChatInputDropper> = {}) {
    return mount(ChatInputDropper, {
        props: { loading: false },
        ...options,
        global: { mocks: { $theme: createThemeMock() }, ...options.global },
    });
}

function mountComposerWithWarnings() {
    return mountComposer({
        global: { stubs: {
            UPopover: { name: 'UPopover', props: ['open'], template: '<div><slot/><slot v-if="open" name="content"/></div>' },
        } },
    });
}

function rejectUnavailableSend(payload: { registerResult(result: Promise<SendResult>): void }) {
    payload.registerResult(Promise.resolve({ status: 'rejected', reason: 'unavailable' }));
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

async function waitForSendEnabled(wrapper: VueWrapper): Promise<void> {
    // Tool preferences load from IndexedDB independently of Vue ticks and draft settings.
    await vi.waitFor(() => {
        expect(wrapper.get<HTMLButtonElement>('[aria-label="Send message"]').element.disabled).toBe(false);
    });
}

async function clearDraftFixtures(): Promise<void> {
    // These fixtures delete their entire workspace DB. Settle local draft
    // discards first, so cleanup cannot strand writes against a closed handle.
    useWorkspaceTabDrafts().clear();
    await flushPromises();
    await useWorkspaceTabDrafts().flush();
    await flushPromises();
}

describe('ChatInputDropper', () => {
    it('exposes draft capture and card send options through the component ref', () => {
        const wrapper = mountComposer();
        const exposed = wrapper.vm.$.exposed as Pick<InstanceType<typeof ChatInputDropper>, 'captureDraft' | 'getSendOptions'>;
        expect(exposed.captureDraft).toBeTypeOf('function');
        expect(exposed.getSendOptions()).toHaveProperty('model');
    });


    it('keeps the trigger through pointerdown and focus, then opens settings on the first click', async () => {
        const wrapper = mountComposer({
            attachTo: document.body,
            props: { loading: false, paneId: 'settings-trigger' },
        });
        const trigger = wrapper.get('button[aria-label="Settings"]');
        expect(trigger.attributes('aria-haspopup')).toBe('dialog');
        expect(trigger.attributes('aria-expanded')).toBe('false');
        const focusedWhileClosed = vi.fn();
        wrapper.element.addEventListener('focusin', (event: Event) => {
            if (event.target !== trigger.element && wrapper.findComponent(ResponsiveSettingsSurface).exists()) {
                focusedWhileClosed(event.target, wrapper.getComponent(ResponsiveSettingsSurface).props('open'));
            }
        });
        for (const event of ['pointerenter', 'pointerdown', 'focus']) {
            await trigger.trigger(event);
            expect(wrapper.get('button[aria-label="Settings"]').element).toBe(trigger.element);
            expect(wrapper.findComponent(ResponsiveSettingsSurface).exists()).toBe(false);
        }
        await trigger.trigger('click');
        await wrapper.vm.$nextTick();
        const surface = wrapper.getComponent(ResponsiveSettingsSurface);
        expect(focusedWhileClosed).toHaveBeenCalledWith(wrapper.get('.chat-input-settings-btn button').element, false);
        expect(surface.props('open')).toBe(true);
        surface.vm.$emit('update:open', false);
        await wrapper.vm.$nextTick();
        expect(surface.props('open')).toBe(false);
        wrapper.unmount();
    });

    // A file picker can outlive the access token. Renew cached authorization,
    // but never admit bytes after sign-out, a viewer downgrade or a workspace move.
    it.each(['renew', 'sign-out', 'viewer', 'workspace'] as const)('handles expired cloud attachment authorization after %s recovery', async transition => {
        const workspace = `expired-intake-${crypto.randomUUID()}`;
        const other = `expired-destination-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        cloudIntake.enabled = true;
        cloudIntake.session = { authenticated: true, user: { id: 'qa-owner' }, workspace: { id: workspace },
            role: 'owner', authorizationRevision: 'qa-1', expiresAt: new Date(Date.now() - 1000).toISOString() };
        cloudIntake.refresh.mockImplementation(async () => {
            if (transition === 'sign-out') cloudIntake.session = null;
            else {
                cloudIntake.session = { ...cloudIntake.session!, expiresAt: new Date(Date.now() + 60000).toISOString(),
                    role: transition === 'viewer' ? 'viewer' : 'owner' };
                if (transition === 'workspace') setActiveWorkspaceDb(other);
            }
        });
        const actual = await vi.importActual<typeof import('../file-upload-utils')>('../file-upload-utils');
        const att = { file: new NativeFile(['%PDF-1.4 disposable'], 'expired.pdf', { type: 'application/pdf' }) as unknown as File,
            name: 'expired.pdf', status: 'pending' as 'pending' | 'ready' | 'error', kind: 'pdf' };
        try {
            await actual.persistAttachment(att);
            expect(att.status).toBe(transition === 'renew' ? 'ready' : 'error');
            expect(await db.file_meta.count()).toBe(transition === 'renew' ? 1 : 0);
            expect(await db.posts.count()).toBe(transition === 'renew' ? 1 : 0);
            if (transition === 'workspace') expect(await getDb().file_meta.count()).toBe(0);
        } finally {
            cloudIntake.enabled = false; cloudIntake.session = null;
            await clearDraftFixtures();
            setActiveWorkspaceDb(null);
            for (const id of [workspace, other]) { evictWorkspaceDb(id); await Dexie.delete(`or3-db-${id}`); }
        }
    });
    it.each(['renew', 'sign-out', 'other-user', 'viewer', 'workspace', 'canceled', 'unavailable'] as const)(
        'handles expired CSV picker authorization after %s',
        async (transition) => {
            const workspace = `expired-csv-${crypto.randomUUID()}`;
            const destination = `expired-csv-destination-${crypto.randomUUID()}`;
            const db = setActiveWorkspaceDb(workspace); await db.open();
            const signal = new AbortController();
            const csv = 'item,count\nbricks,38\nmulch,15\n';
            cloudIntake.enabled = true;
            cloudIntake.session = {
                authenticated: true, user: { id: 'qa-owner' }, workspace: { id: workspace },
                role: 'owner', authorizationRevision: 'qa-1', expiresAt: new Date(Date.now() - 1000).toISOString(),
            };
            cloudIntake.refresh.mockImplementation(async () => {
                if (transition === 'unavailable') throw new Error('Could not refresh session');
                if (transition === 'canceled') signal.abort();
                cloudIntake.session = transition === 'sign-out' ? null : {
                    ...cloudIntake.session!,
                    user: { id: transition === 'other-user' ? 'other-owner' : 'qa-owner' },
                    workspace: { id: transition === 'workspace' ? destination : workspace },
                    role: transition === 'viewer' ? 'viewer' : 'owner',
                    expiresAt: new Date(Date.now() + 60000).toISOString(),
                };
                if (transition === 'workspace') setActiveWorkspaceDb(destination);
            });
            try {
                const actual = await vi.importActual<typeof import('../file-upload-utils')>('../file-upload-utils');
                const operation = actual.importChatTextAttachment(
                    new NativeFile([csv], 'counts.csv', { type: 'text/csv' }) as unknown as File,
                    { signal: signal.signal, assertCurrent: () => {
                        signal.signal.throwIfAborted();
                        if (getDb() !== db) throw new Error('Attachment intake owner changed');
                    } }
                );
                if (transition === 'renew') {
                    await expect(operation).resolves.toMatchObject({ title: 'counts.csv', content: csv });
                    expect(await db.posts.count()).toBe(1);
                    expect(await db.file_meta.count()).toBe(1);
                } else {
                    await expect(operation).rejects.toThrow();
                    expect(await db.posts.count()).toBe(0);
                    expect(await db.file_meta.count()).toBe(0);
                    if (transition === 'workspace') expect(await getDb().file_meta.count()).toBe(0);
                }
                expect(cloudIntake.refresh).toHaveBeenCalledTimes(1);
            } finally {
                cloudIntake.enabled = false; cloudIntake.session = null;
                await clearDraftFixtures();
                setActiveWorkspaceDb(null);
                for (const id of [workspace, destination]) { evictWorkspaceDb(id); await Dexie.delete(`or3-db-${id}`); }
            }
        }
    );
    it.each(['workspace', 'unmount', 'draft-discard', 'tab', 'remove'] as const)('stops selected-file intake on %s while the first filter is pending', async (transition) => {
        const workspace = `attachment-source-${crypto.randomUUID()}`;
        const other = `attachment-destination-${crypto.randomUUID()}`;
        const source = setActiveWorkspaceDb(workspace); await source.open();
        const actual = await vi.importActual<typeof import('../file-upload-utils')>('../file-upload-utils');
        const persisted = deferred<void>();
        vi.mocked(persistAttachment).mockImplementation(async (...args) => {
            await actual.persistAttachment(...args); persisted.resolve();
        });
        const entered = deferred<void>(); const gate = deferred<void>();
        attachmentFilter.apply = async value => { entered.resolve(); await gate.promise; return value; };
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:owned-preview');
        const revoke = vi.spyOn(URL, 'revokeObjectURL');
        const wrapper = mountComposer({
            props: { loading: false, ...(transition === 'draft-discard' || transition === 'tab' ? { tabId: 'source-tab' } : {}) },
        });
        try {
            await wrapper.vm.$nextTick();
            const files = [new NativeFile(['%PDF-1.4 first'], 'first.pdf', { type: 'application/pdf' }),
                new NativeFile(['%PDF-1.4 second'], 'second.pdf', { type: 'application/pdf' })];
            mockFiles.value = files as unknown as FileList;
            await entered.promise;
            expect(create).toHaveBeenCalledTimes(2);
            expect(wrapper.emitted('image-add')).toHaveLength(2);
            if (transition === 'workspace') setActiveWorkspaceDb(other);
            else if (transition === 'tab') await wrapper.setProps({ tabId: 'destination-tab' });
            else if (transition === 'remove') {
                await wrapper.get('button[aria-label="Remove image"]').trigger('click');
            }
            else {
                wrapper.unmount();
                if (transition === 'draft-discard') {
                    expect(useWorkspaceTabDrafts().read('source-tab')?.attachments).toHaveLength(2);
                    useWorkspaceTabDrafts().discard('source-tab');
                }
            }
            gate.resolve(); await persisted.promise; await flushPromises();
            expect(create).toHaveBeenCalledTimes(2);
            expect(persistAttachment).toHaveBeenCalledTimes(2);
            if (transition === 'remove') {
                await vi.waitFor(async () => expect(await getDb().file_meta.count()).toBe(1));
                expect((await getDb().file_meta.toArray())[0]?.name).toBe('second.pdf');
                return;
            }
            expect(await getDb().file_meta.count()).toBe(0);
            expect(await getDb().posts.count()).toBe(0);
            if (transition === 'unmount' || transition === 'draft-discard') expect(revoke).toHaveBeenCalledWith('blob:owned-preview');
        } finally {
            gate.resolve(); wrapper.unmount(); await flushPromises();
            create.mockRestore(); revoke.mockRestore();
            await clearDraftFixtures();
            setActiveWorkspaceDb(null);
            for (const id of [workspace, other]) { evictWorkspaceDb(id); await Dexie.delete(`or3-db-${id}`); }
        }
    });
    beforeEach(() => {
        const previous = config.global.stubs;
        config.global.stubs = { ...previous, UTextarea: true, USlideover: true };
        onTestFinished(() => { config.global.stubs = previous; });
        vi.clearAllMocks();
        cloudIntake.enabled = false;
        cloudIntake.session = null;
        mockApiKey.value = 'test-key';
        mockProviderConnected.value = true;
        attachmentFilter.apply = undefined;
        beforeSendAction.apply = undefined;
        editorExtensionsAction.apply = undefined;
        editorExtensionsFilter.apply = undefined;
        vi.mocked(persistAttachment).mockResolvedValue(undefined);
        mockFiles.value = null;
        mockIsOverDropZone.value = false;
        mockEnsureAiSettingsLoaded.mockResolvedValue(undefined);
        useWorkspaceTabDrafts().clear();
    });

    it('recovers unfinished queue typing after switching chats without sending or changing the saved message', async () => {
        const previous = process.client; process.client = true;
        const reply = deferred<SendResult>();
        const threadId = crypto.randomUUID();
        const noticesTarget = document.createElement('div');
        const wrapper = mountComposer({
            props: { noticesTarget, loading: true, streaming: true, threadId, queueAfter: reply.promise },
        });
        const field = () => noticesTarget.querySelector<HTMLTextAreaElement>('[aria-label="Queued message"]');
        try {
            await flushPromises();
            (wrapper.vm as unknown as { setText(text: string): void }).setText('Original follow-up');
            await vi.waitFor(() => expect(wrapper.get<HTMLButtonElement>('[aria-label="Send after this reply"]').element.disabled).toBe(false));
            await wrapper.get('[aria-label="Send after this reply"]').trigger('click');
            await vi.waitFor(() => expect(noticesTarget.textContent).toContain('Original follow-up'));
            noticesTarget.querySelector<HTMLButtonElement>('[aria-label="Edit queued message"]')!.click();
            await flushPromises();
            field()!.value = 'Long correction in progress';
            field()!.dispatchEvent(new Event('input', { bubbles: true }));
            await wrapper.setProps({ threadId: 'different', streaming: false, loading: false, queueAfter: undefined });
            expect(field()).toBeNull();
            reply.resolve({ status: 'complete', requestId: 'first', userMessageId: 'u', assistantMessageId: 'a' });
            await flushPromises();
            await wrapper.setProps({ threadId });
            expect(field()?.value).toBe('Long correction in progress');
            expect(wrapper.emitted('send')).toBeUndefined();
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await flushPromises();
            expect(noticesTarget.textContent).toContain('Original follow-up');
            expect(noticesTarget.querySelector('[data-status="held"]')).not.toBeNull();
            noticesTarget.querySelector<HTMLButtonElement>('[aria-label="Remove queued message"]')!.click();
        } finally {
            wrapper.unmount(); process.client = previous;
        }
    });

    it('never injects a queued follow-up into a new conversation during an asynchronous send hook', async () => {
        const client = process.client;
        process.client = true;
        const entered = deferred<void>(), hook = deferred<void>(), reply = deferred<SendResult>();
        const threadId = crypto.randomUUID();
        const noticesTarget = document.createElement("div");
        const wrapper = mountComposer({
            props: { noticesTarget, loading: true, streaming: true, threadId, queueAfter: reply.promise },
        });
        try {
            const vm = wrapper.vm as unknown as { setText(text: string): void };
            await flushPromises();
            const stopVisible = () => wrapper.find('[aria-label="Stop generation"]').exists();
            expect(stopVisible()).toBe(true);
            vm.setText('Draft');
            await vi.waitFor(() => expect(stopVisible()).toBe(false));
            vm.setText('');
            await vi.waitFor(() => expect(stopVisible()).toBe(true));
            vm.setText('Do this next');
            await vi.waitFor(() => expect(wrapper.get<HTMLButtonElement>('[aria-label="Send after this reply"]').element.disabled).toBe(false));
            expect(stopVisible()).toBe(false);
            await wrapper.get('[aria-label="Send after this reply"]').trigger('click');
            await vi.waitFor(() => expect(stopVisible()).toBe(true));
            expect(noticesTarget.textContent).toContain('Do this next');
            beforeSendAction.apply = async () => { entered.resolve(); await hook.promise; };
            await wrapper.setProps({ loading: false, streaming: false, queueAfter: undefined });
            reply.resolve({ status: 'complete', requestId: 'first', userMessageId: 'one', assistantMessageId: 'two' });
            await entered.promise;
            await wrapper.setProps({ threadId: 'another-chat' });
            vm.setText('This belongs here');
            hook.resolve();
            await flushPromises();
            expect(wrapper.emitted('send')).toBeUndefined();
            expect(noticesTarget.hasChildNodes()).toBe(false);
            await wrapper.setProps({ threadId });
            expect(noticesTarget.textContent).toContain('Do this next');
            noticesTarget.querySelector<HTMLButtonElement>('[aria-label="Remove queued message"]')?.click();
        } finally { hook.resolve(); wrapper.unmount(); process.client = client; }
    });

    it('keeps Stop as the only send control for a stream without its own completion promise', async () => {
        const wrapper = mountComposer({ props: { loading: true, streaming: true, threadId: 'reattached' } });
        const vm = wrapper.vm as unknown as { setText(text: string): void; triggerSend(): Promise<SendResult> };
        vm.setText('Keep my draft');
        await flushPromises();
        expect(wrapper.find('[aria-label="Stop generation"]').exists()).toBe(true);
        expect(wrapper.find('[aria-label="Send after this reply"]').exists()).toBe(false);
        expect(await vm.triggerSend()).toMatchObject({ status: 'rejected', reason: 'busy' });
        expect(wrapper.emitted('send')).toBeUndefined();
    });

    it('sends a queued file-only draft as one reference without changing the next draft', async () => {
        const previous = process.client;
        process.client = true;
        const reply = deferred<SendResult>();
        const importFile = vi.mocked(importChatTextAttachment);
        importFile.mockResolvedValue({ id: 'notes-id', title: 'notes.md' } as Awaited<ReturnType<typeof importChatTextAttachment>>);
        const wrapper = mountComposer({
            props: { loading: true, streaming: true, threadId: crypto.randomUUID(), queueAfter: reply.promise },
            attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>): void }) =>
                payload.registerResult(Promise.resolve({ status: 'complete', requestId: 'queued', userMessageId: 'u', assistantMessageId: 'a' })) },
        });
        try {
            await flushPromises();
            mockFiles.value = [new NativeFile(['Some notes'], 'notes.md', { type: 'text/markdown' })] as unknown as FileList;
            await vi.waitFor(() => expect(wrapper.get<HTMLButtonElement>('[aria-label="Send after this reply"]').element.disabled).toBe(false));
            const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; setText(text: string): void };
            expect(await vm.triggerSend()).toMatchObject({ status: 'accepted', requestId: 'queued' });
            vm.setText('Another draft');
            await wrapper.setProps({ loading: false, streaming: false, queueAfter: undefined });
            reply.resolve({ status: 'complete', requestId: 'first', userMessageId: 'one', assistantMessageId: 'two' });
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            const sent = wrapper.emitted('send')![0]![0];
            expect(sent.text).toBe('@notes.md');
            expect(sent.largeTexts).toEqual([]);
            const doc: JSONContent | undefined = sent.editorDoc;
            expect(doc?.content?.flatMap(row => row.content ?? [])).toEqual([
                { type: 'mention', attrs: { source: 'file', id: 'notes-id', label: 'notes.md' } },
            ]);
            expect(wrapper.get('[aria-label="Message input"]').text()).toContain('Another draft');
        } finally {
            wrapper.unmount();
            importFile.mockReset();
            process.client = previous;
        }
    });

    it('waits for every picked CSV before sending the prompt and pasted block', async () => {
        const client = process.client;
        process.client = true;
        editorExtensionsFilter.apply = value => [...value as AnyExtension[], Mention];
        const last = deferred<void>();
        const importFile = vi.mocked(importChatTextAttachment);
        importFile.mockImplementation(async file => {
            if (file.name === 'second.csv') await last.promise;
            return { id: file.name, title: file.name } as Awaited<ReturnType<typeof importChatTextAttachment>>;
        });
        const wrapper = mountComposer({ props: { loading: false, paneId: 'csv-pane', threadId: 'existing-chat' } });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent('Compare rows');
            const paste = new Event('paste', { bubbles: true, cancelable: true });
            Object.assign(paste, { clipboardData: {
                items: [], getData: (type: string) => type === 'text/plain' ? 'notes '.repeat(700) : '',
            } });
            editor.view.dom.dispatchEvent(paste);
            await waitForSendEnabled(wrapper);
            const names = ['first.csv', 'second.csv'];
            mockFiles.value = names.map(name => new NativeFile(['a,b'], name, { type: 'text/csv' })) as unknown as FileList;
            await vi.waitFor(() => expect(importFile).toHaveBeenCalledTimes(2));
            const send = wrapper.get<HTMLButtonElement>('[aria-label="Send message"]');
            expect(send.element.disabled).toBe(true);
            expect(send.attributes('aria-busy')).toBe('true');
            send.element.click();
            editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await flushPromises();
            expect(mockToastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'Files are still uploading' }));
            expect(wrapper.emitted('send')).toBeUndefined();

            last.resolve();
            await waitForSendEnabled(wrapper);
            expect(wrapper.emitted('send')).toBeUndefined();
            expect(editor.getText()).toBe('Compare rows');
            for (const name of names) expect(wrapper.find(`[aria-label="Remove ${name}"]`).exists()).toBe(true);
            await send.trigger('click');
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            const payload = wrapper.emitted('send')![0]![0];
            expect(payload.text).toContain('Compare rows');
            expect(payload.largeTexts).toHaveLength(1);
            const doc: JSONContent | undefined = payload.editorDoc;
            const mentions = doc?.content?.flatMap(row => row.content ?? []).filter(node => node.type === 'mention');
            expect(mentions?.map(node => node.attrs?.label)).toEqual(names);
            expect(mentions?.every(node => node.attrs?.source === 'file')).toBe(true);
            await waitForSendEnabled(wrapper);
            expect(editor.getText()).toBe('Compare rows');
            await wrapper.get('[aria-label="Remove first.csv"]').trigger('click');
            await send.trigger('click');
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(2));
            const retry = wrapper.emitted('send')![1]![0];
            expect(retry.text).toBe('Compare rows\n\n@second.csv');
            expect(JSON.stringify(retry.editorDoc)).not.toContain('first.csv');
            expect(retry.largeTexts).toHaveLength(1);
        } finally {
            last.resolve();
            importFile.mockReset();
            wrapper.unmount();
            process.client = client;
        }
    });

    it.each(['accepted', 'rejected', 'busy'] as const)('preserves the entire draft when a plugin send is %s', async outcome => {
        const client = process.client; process.client = true;
        editorExtensionsFilter.apply = value => [...value as AnyExtension[], Mention];
        vi.mocked(persistAttachment).mockImplementation(async att => {
            att.status = 'ready'; att.hash = 'saved-pdf'; att.kind = 'pdf';
        });
        const wrapper = mountComposer({
            props: { loading: false, paneId: 'plugin-draft-pane', tabId: 'plugin-draft-tab', threadId: 'existing-chat' },
            attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>): void }) => {
                payload.registerResult(Promise.resolve(outcome === 'accepted'
                    ? { status: 'complete', requestId: 'plugin-send', userMessageId: 'u1', assistantMessageId: 'a1' }
                    : { status: 'rejected', reason: 'filtered' }));
            } },
        });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await vi.waitFor(() => expect(useWorkspaceTabDrafts().isLoaded('plugin-draft-tab')).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
                { type: 'mention', attrs: { id: 'my-file', label: 'My saved file' } },
                { type: 'text', text: ' My unfinished question' },
            ] }] });
            const vm = wrapper.vm as unknown as { attachFile(file: File): Promise<boolean>; captureDraft(): void; largeTextBlocks: unknown[] };
            await vm.attachFile(new File(['%PDF'], 'my.pdf', { type: 'application/pdf' }));
            const paste = new Event('paste', { bubbles: true, cancelable: true });
            Object.defineProperty(paste, 'clipboardData', { value: {
                items: [], getData: (type: string) => type === 'text/plain' ? 'private '.repeat(600) : '',
            } });
            editor.view.dom.dispatchEvent(paste);
            await flushPromises(); vm.captureDraft();
            const original = editor.getJSON();
            const draft = useWorkspaceTabDrafts().read('plugin-draft-tab');
            expect(draft?.attachments).toHaveLength(1);
            expect(draft?.largeTextBlocks).toHaveLength(1);
            await waitForSendEnabled(wrapper);
            if (outcome === 'busy') await wrapper.setProps({ loading: true });
            const result = await programmaticSend('plugin-draft-pane', '<b>Plugin request</b>');
            expect(result).toMatchObject(outcome === 'accepted'
                ? { status: 'complete' }
                : { status: 'rejected', reason: outcome === 'busy' ? 'busy' : 'filtered' });
            if (outcome !== 'busy') expect(wrapper.emitted('send')?.at(-1)?.[0]).toMatchObject({
                text: '<b>Plugin request</b>', attachments: [], images: [], largeTexts: [],
                editorDoc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '<b>Plugin request</b>' }] }] },
            });
            else expect(wrapper.emitted('send')).toBeUndefined();
            expect(editor.getJSON()).toEqual(original);
            vm.captureDraft();
            expect(useWorkspaceTabDrafts().read('plugin-draft-tab')).toMatchObject({
                text: draft!.text, editorJson: draft!.editorJson,
                attachments: draft!.attachments, largeTextBlocks: draft!.largeTextBlocks,
            });
        } finally { wrapper.unmount(); process.client = client; }
    });

    it('retains structured mentions, formatting and selection when a large paste becomes an attachment', async () => {
        const client = process.client;
        process.client = true;
        editorExtensionsFilter.apply = value => [
            ...(value as AnyExtension[]).map(extension => extension.name === 'starterKit'
                ? extension.configure({ bold: {} }) : extension),
            Mention,
        ];
        const wrapper = mountComposer();
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
                { type: 'mention', attrs: { id: 'retained-file', label: 'Retained file' } },
                { type: 'text', text: ' Read this', marks: [{ type: 'bold' }] },
            ] }] });
            editor.commands.setTextSelection(3);
            const original = editor.getJSON();
            const selection = editor.state.selection.toJSON();
            const event = new Event('paste', { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'clipboardData', { value: {
                items: [], getData: (type: string) => type === 'text/plain' ? 'word '.repeat(600) : '',
            } });
            editor.view.dom.dispatchEvent(event);
            await flushPromises();
            expect(event.defaultPrevented).toBe(true);
            expect((wrapper.vm as unknown as { largeTextBlocks: Array<{ wordCount: number }> })
                .largeTextBlocks[0]?.wordCount).toBe(600);
            expect(editor.getJSON()).toEqual(original);
            expect(editor.state.selection.toJSON()).toEqual(selection);
            const inline = wrapper.findAll('button').find(button => button.text() === 'Show in text field');
            await inline!.trigger('click');
            await flushPromises();
            expect(editor.getText()).toContain('word '.repeat(600) + 'Read this');
            expect(editor.state.doc.firstChild?.firstChild?.attrs.id).toBe('retained-file');
            expect(editor.state.doc.firstChild?.lastChild?.marks[0]?.type.name).toBe('bold');
        } finally {
            wrapper.unmount();
            process.client = client;
        }
    });

    it.each(['tab', 'workspace', 'account'] as const)('does not submit into another owner after a held before-send hook and %s transition', async transition => {
        const client = process.client; process.client = true;
        const entered = deferred<void>(); const gate = deferred<void>();
        beforeSendAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer({
            props: { loading: false, tabId: 'source-tab', threadId: 'source' },
            attrs: { onSend: (payload: { registerResult: (result: Promise<SendResult>) => void }) => payload.registerResult(Promise.resolve({ status: 'rejected', reason: 'busy' })) },
        });
        try {
            await flushPromises();
            const vm = wrapper.vm as unknown as { setText: (text: string) => void; triggerSend: () => Promise<SendResult> };
            vm.setText('Source-only draft');
            await waitForSendEnabled(wrapper);
            const send = vm.triggerSend(); await entered.promise;
            if (transition === 'tab') await wrapper.setProps({ tabId: 'destination-tab', threadId: 'destination' });
            else if (transition === 'workspace') setActiveWorkspaceDb(`composer-destination-${crypto.randomUUID()}`);
            else {
                cloudIntake.session = { authenticated: true, user: { id: 'new-account' }, workspace: { id: 'local' },
                    role: 'owner', authorizationRevision: '1', expiresAt: new Date(Date.now() + 60000).toISOString() };
                sessionRevision.value++;
            }
            gate.resolve(); await send;
            expect(wrapper.emitted('send')).toBeUndefined();
        } finally {
            gate.resolve(); wrapper.unmount(); cloudIntake.session = null; sessionRevision.value++;
            setActiveWorkspaceDb(null); process.client = client;
        }
    });
    it('submits the clicked draft while preserving edits made during a held before-send hook', async () => {
        const client = process.client; process.client = true;
        const entered = deferred<void>(); const gate = deferred<void>();
        beforeSendAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'source' },
            attrs: { onSend: (payload: { registerResult: (result: Promise<SendResult>) => void }) => payload.registerResult(Promise.resolve({ status: 'accepted', requestId: 'clicked', userMessageId: 'clicked' })) },
        });
        try {
            await flushPromises();
            const vm = wrapper.vm as unknown as { setText: (text: string) => void; triggerSend: () => Promise<SendResult> };
            vm.setText('Clicked draft');
            await waitForSendEnabled(wrapper);
            const send = vm.triggerSend(); await entered.promise;
            vm.setText('Next unsent draft'); gate.resolve(); await send;
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({ text: 'Clicked draft' });
            beforeSendAction.apply = undefined;
        editorExtensionsAction.apply = undefined;
            await vm.triggerSend();
            expect(wrapper.emitted('send')?.[1]?.[0]).toMatchObject({ text: 'Next unsent draft' });
        } finally { gate.resolve(); wrapper.unmount(); process.client = client; }
    });

    // Real composer restoration must not turn a cached inherited choice into
    // durable user intent or replace a choice already saved for this chat.
    it.each(['inherited', 'explicit'] as const)('restores text without replacing the %s chat model from a stale tab draft', async (choice) => {
        vi.stubGlobal('process', { ...process, client: true });
        localStorage.clear();
        const workspace = `model-draft-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const { createThreadInDb } = await import('~/db/threads');
        const { saveProjectSettings } = await import('~/db/project-workspace');
        const { captureProjectOperation } = await import('~/utils/projects/context');
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        const { setKvByName } = await import('~/db/kv');
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0, created_at: 1, updated_at: 1, deleted: false });
        await saveProjectSettings(captureProjectOperation(), 'project',
            { ...defaultProjectSettings(), default_model: 'fixture/current-default' }, null);
        const thread = await createThreadInDb(db, { title: 'Draft', project_id: 'project' });
        if (choice === 'explicit') await setKvByName('chat-model:' + thread.id,
            JSON.stringify({ model: 'fixture/explicit', variant: 'nitro' }), db);
        useWorkspaceTabDrafts().write('model-tab', { version: 1, text: 'Keep this draft', attachments: [], largeTextBlocks: [],
            composer: { model: 'fixture/stale-default', modelVariant: 'online', thinkingEnabled: false,
                imageSettings: { quality: 'medium', numResults: 1, size: '1024x1024' } }, updatedAt: Date.now() });
        const wrapper = mountComposer({
            props: { loading: false, tabId: 'model-tab', threadId: thread.id },
            attrs: { onSend: rejectUnavailableSend },
        });
        try {
            await vi.waitFor(() => {
                expect(wrapper.emitted('model-change')?.at(-1)?.[0])
                    .toBe(choice === 'explicit' ? 'fixture/explicit:nitro' : 'fixture/current-default');
                expect(wrapper.get<HTMLButtonElement>('[aria-label="Send message"]').element.disabled).toBe(false);
            });
            await (wrapper.vm as unknown as { triggerSend: () => Promise<SendResult> }).triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({ text: 'Keep this draft',
                model: choice === 'explicit' ? 'fixture/explicit' : 'fixture/current-default',
                modelVariant: choice === 'explicit' ? 'nitro' : 'off' });
            const preference = await db.kv.where('name').equals('chat-model:' + thread.id).first();
            expect(preference?.value).toBe(choice === 'explicit' ? JSON.stringify({ model: 'fixture/explicit', variant: 'nitro' }) : undefined);
        } finally {
            wrapper.unmount(); await flushPromises(); vi.unstubAllGlobals();
            await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
        }
    });

    it.each(['normal', 'idle', 'pagehide', 'edit'] as const)('restores a saved version into the composer and preserves its current draft (%s)', async mode => {
        // This fixture expects a reasoning model even when the offline catalog
        // is empty. Leave the actual effort selection and draft capture intact.
        const reasoning = await import('~~/shared/openrouter/reasoning');
        const support = vi.spyOn(reasoning, 'modelSupportsReasoning').mockReturnValue(true);
        onTestFinished(() => support.mockRestore());
        const previous = process.client; process.client = true;
        const workspace = `draft-restore-choice-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const drafts = useWorkspaceTabDrafts();
        drafts.write('other', { version: 1, text: 'previous version', attachments: [], largeTextBlocks: [], updatedAt: Date.now() });
        await drafts.flush();
        const row = (await drafts.listVersions()).find(version => version.tab_id === 'other')!;
        const wrapper = mountComposer({ props: { loading: false, tabId: 'here' } });
        try {
            const vm = wrapper.vm as unknown as { setText: (text: string) => void; captureDraft: () => void;
                $: { setupState: { draftRestoration: Promise<void>; restoreSavedVersion: (version: typeof row) => Promise<void> } } };
            // Start with a hydrated composer so the fallback editor cannot change
            // the document representation during a timestamp-only recapture.
            await vm.$.setupState.draftRestoration;
            await vi.waitFor(() => expect(wrapper.getComponent(EditorContent).props('editor')!.isInitialized).toBe(true));
            vm.setText('live draft');
            await waitForSendEnabled(wrapper);
            // The editor and reasoning setting load on their own time, and either one changes the draft.
            await vi.waitFor(() => {
                vm.captureDraft();
                expect(drafts.read('here')).toMatchObject({ editorJson: { type: 'doc' }, composer: { reasoningEffort: 'medium' } });
            });
            const recovery = await import('~/db/workspace-draft-recovery');
            const commit = recovery.commitDraftVersion;
            let selected = row;
            if (mode !== 'normal') {
                await commit(db, { account: row.account_key, tab: 'closed', writer: crypto.randomUUID(),
                    sequence: 1, draft: row.draft, archiveOnly: true });
                selected = (await drafts.listVersions()).find(version => version.tab_id === 'closed')!;
                expect(drafts.isComposerVersion(selected)).toBe(false);
            }
            if (mode === 'idle') {
                const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 1000);
                try { vm.captureDraft(); } finally { clock.mockRestore(); }
                await drafts.flush();
                const saved = (await drafts.listVersions()).find(version => version.tab_id === 'here')?.draft;
                expect(saved?.text).toBe('live draft');
                expect(saved?.editorJson).toEqual(wrapper.getComponent(EditorContent).props('editor')!.getJSON());
            }
            const restore = () => vm.$.setupState.restoreSavedVersion(selected);
            const spy = vi.spyOn(recovery, 'commitDraftVersion').mockImplementation(async (database, input) => {
                const receipt = await commit(database, input);
                if (input.archiveOnly && mode === 'pagehide') {
                    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
                    try { window.dispatchEvent(new Event('pagehide')); } finally { clock.mockRestore(); }
                }
                if (input.archiveOnly && mode === 'edit') vm.setText('new edit');
                return receipt;
            });
            try {
                if (mode === 'edit') {
                    await expect(restore()).rejects.toThrow('Your current draft changed');
                    spy.mockImplementation(async (database, input) => {
                        if (input.archiveOnly) throw new Error('archive unavailable');
                        return commit(database, input);
                    });
                    await expect(restore()).rejects.toThrow('archive unavailable');
                    expect(drafts.read('here')?.text).toBe('new edit');
                    spy.mockImplementation(commit);
                }
                await restore();
            } finally { spy.mockRestore(); }
            expect(drafts.hasSaveFailure('here')).toBe(false);
            const versions = await drafts.listVersions();
            expect(versions).toContainEqual(selected);
            if (mode === 'edit') expect(versions.map(version => version.draft?.text)).toContain('new edit');
            expect(drafts.read('here')?.text).toBe('previous version');
            expect(versions.map(version => version.draft?.text)).toContain('live draft');
            expect(wrapper.emitted('send')).toBeUndefined();
        } finally {
            wrapper.unmount(); await clearDraftFixtures();
            await drafts.listVersions(); // Drain queued discards before switching workspaces.
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
            process.client = previous;
        }
    });

    it('publishes edits as soon as delayed settings settle, even with the editor already mounted', async () => {
        const settings = deferred<void>();
        const previous = process.client;
        process.client = true;
        const drafts = useWorkspaceTabDrafts();
        const wrapper = mountComposer();
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            mockEnsureAiSettingsLoaded.mockReturnValue(settings.promise);
            const tabId = 'draft-while-settings-load';
            await wrapper.setProps({ tabId });
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent('typed during restore', { emitUpdate: true });
            settings.resolve();
            await flushPromises();
            expect(drafts.read(tabId)?.text).toBe('typed during restore');
        } finally {
            settings.resolve();
            wrapper.unmount();
            await clearDraftFixtures();
            process.client = previous;
        }
    });

    it('captures a fresh source draft when tab navigation overlaps asynchronous composer settings restoration', async () => {
        const settings = deferred<void>();
        mockEnsureAiSettingsLoaded.mockReturnValue(settings.promise);
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'source' },
            attrs: { onSend: rejectUnavailableSend },
        });
        try {
            await wrapper.setProps({ tabId: 'source-tab' });
            expect(mockEnsureAiSettingsLoaded).toHaveBeenCalled();
            (wrapper.vm as unknown as { setText: (text: string) => void }).setText('Fresh source draft');
            await wrapper.setProps({ tabId: 'child-tab', threadId: 'child' });
            expect(useWorkspaceTabDrafts().read('source-tab')?.text).toBe('Fresh source draft');
            settings.resolve();
            await wrapper.setProps({ tabId: 'source-tab', threadId: 'source' });
            await waitForSendEnabled(wrapper);
            await (wrapper.vm as unknown as { triggerSend: () => Promise<SendResult> }).triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({ text: 'Fresh source draft' });
        } finally {
            settings.resolve();
            wrapper.unmount();
        }
    });

    it('keeps the destination unsent tab variant when an earlier settings restoration finishes', async () => {
        const settings = deferred<void>();
        mockEnsureAiSettingsLoaded.mockReturnValue(settings.promise);
        useWorkspaceTabDrafts().write('child-tab', {
            version: 1,
            text: 'Child draft',
            attachments: [],
            largeTextBlocks: [],
            composer: {
                model: 'scripted',
                modelVariant: 'nitro',
                thinkingEnabled: false,
                imageSettings: { quality: 'medium', numResults: 1, size: '1024x1024' },
            },
            updatedAt: Date.now(),
        });
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'source' },
            attrs: { onSend: rejectUnavailableSend },
        });
        try {
            await wrapper.setProps({ tabId: 'source-tab' });
            expect(mockEnsureAiSettingsLoaded).toHaveBeenCalled();
            await wrapper.setProps({ tabId: 'child-tab', threadId: undefined });
            settings.resolve();
            await settings.promise;
            await waitForSendEnabled(wrapper);
            await (wrapper.vm as unknown as { triggerSend: () => Promise<SendResult> }).triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({
                text: 'Child draft',
                modelVariant: 'nitro',
            });
        } finally {
            settings.resolve();
            wrapper.unmount();
        }
    });

    it('processes files when file dialog selection changes', async () => {
        const wrapper = mountComposer();

        const file = new File(['test'], 'test.png', { type: 'image/png' });
        const fileList = {
            0: file,
            length: 1,
            item: (index: number) => file
        } as unknown as FileList;

        mockFiles.value = fileList;
        // Wait for watcher
        await wrapper.vm.$nextTick();

        // Check if file was added to attachments
        // accessible via wrapper.vm.uploadedImages or checking emitted events if any
        // The component emits 'image-add'
        const emitted = wrapper.emitted('image-add');
        expect(emitted).toBeTruthy();
        expect(emitted![0]![0]).toMatchObject({
            name: 'test.png',
            status: 'pending'
        });
        
        expect(mockReset).toHaveBeenCalled();
    });

    it('handles drop events via useDropZone', async () => {
        const wrapper = mountComposer();

        const file = new File(['drop'], 'drop.png', { type: 'image/png' });

        // Simulate drop via the mock callback captured from useDropZone
        mockDropZoneCallbacks.onDrop([file]);
        
        await wrapper.vm.$nextTick();
        
        const emitted = wrapper.emitted('image-add');
        expect(emitted).toBeTruthy();
        expect(emitted![0]![0]).toMatchObject({
            name: 'drop.png'
        });
    });

    it('updates isDragging state on enter/leave', async () => {
        const wrapper = mountComposer();

        mockIsOverDropZone.value = true;
        // The component watches isOverDropZone
        await wrapper.vm.$nextTick();
        
        // We can check if isDragging ref is true. 
        // Since isDragging isn't exposed directly, we can check the class on root element
        // or check internal state if we exposed it or imply it.
        // The root div has class 'border-primary' when isDragging is true
        
        const root = wrapper.find('[data-chat-input]');
        expect(root.classes()).toContain('border-primary');

        mockIsOverDropZone.value = false;
        await wrapper.vm.$nextTick();
        expect(root.classes()).not.toContain('border-primary');
    });

    it('asks to reconnect before asking for a provider key and preserves the draft', async () => {
        const client = process.client; process.client = true;
        const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
        mockApiKey.value = '';
        mockProviderConnected.value = false;
        const wrapper = mountComposerWithWarnings();
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            const draft = 'Keep these notes while the connection is down.';
            (wrapper.vm as unknown as { setText: (value: string) => void }).setText(draft);
            await flushPromises();
            const send = wrapper.get<HTMLButtonElement>('[aria-label="Send message"]');
            expect(send.element.disabled).toBe(false);
            expect(wrapper.find('[aria-label="Chat warnings"]').exists()).toBe(true);
            expect(wrapper.text()).not.toContain('Offline.');
            await send.trigger('click');
            await flushPromises();

            expect(wrapper.text()).toContain('Offline. Keep drafting here');
            expect(mockToastAdd).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Message not sent' }));
            expect(mockToastAdd).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Connect to OpenRouter' }));
            expect(wrapper.emitted('send')).toBeUndefined();
            expect(editor.getText()).toBe(draft);

            online.mockReturnValue(true);
            window.dispatchEvent(new Event('online'));
            await flushPromises();
            await send.trigger('click');
            await flushPromises();

            expect(mockToastAdd).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Connect to OpenRouter' }));
            expect(wrapper.emitted('send')).toBeUndefined();
            expect(editor.getText()).toBe(draft);
        } finally {
            wrapper.unmount();
            online.mockRestore();
            process.client = client;
        }
    });

    it('keeps text typed while an older send was being prepared, even if it is retyped to the submitted text', async () => {
        const accepted = deferred<SendResult>();
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'test-thread', tabId: 'revision-tab' },
            attrs: { onSend: (payload: { registerResult: (terminal: Promise<SendResult>, acceptance: Promise<SendResult>) => void }) => {
                payload.registerResult(Promise.resolve({ status: 'accepted', requestId: 'old', userMessageId: 'old' }), accepted.promise);
            } },
        });
        const vm = wrapper.vm as unknown as { setText: (text: string) => void; triggerSend: () => Promise<SendResult> };
        try {
            await flushPromises();
            vm.setText('Same words');
            await waitForSendEnabled(wrapper);
            const send = vm.triggerSend();
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            // The user keeps writing while the first request is still being admitted,
            // and ends up with text identical to what was submitted.
            vm.setText('Same words, and more');
            vm.setText('Same words');
            accepted.resolve({ status: 'accepted', requestId: 'old', userMessageId: 'old' });
            await send;
            await flushPromises();

            await vm.triggerSend();
            expect(wrapper.emitted('send')).toHaveLength(2);
            expect(wrapper.emitted('send')?.[1]?.[0]).toMatchObject({ text: 'Same words' });
        } finally {
            accepted.resolve({ status: 'accepted', requestId: 'old', userMessageId: 'old' });
            wrapper.unmount();
        }
    });

    it('accepts typing during history load and requires a fresh send once ready', async () => {
        const client = process.client; process.client = true;
        const wrapper = mountComposer({ props: { historyLoading: true, threadId: 'test-thread' } });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            const vm = wrapper.vm as unknown as {
                triggerSend: () => Promise<SendResult>;
                sendText: (text: string) => Promise<SendResult>;
            };
            expect(editor.isEditable).toBe(true);
            editor.commands.insertContent('Early draft');
            await flushPromises();
            const send = wrapper.get<HTMLButtonElement>('[aria-label="Send message"]');
            expect(send.element.disabled).toBe(true);
            expect(await vm.triggerSend()).toMatchObject({ status: 'rejected', reason: 'busy' });
            expect(await vm.sendText('Plugin')).toMatchObject({ status: 'rejected', reason: 'busy' });
            await wrapper.setProps({ historyLoading: false });
            await flushPromises();
            expect(wrapper.emitted('send')).toBeUndefined();
            expect(editor.getText()).toBe('Early draft');
            expect(send.element.disabled).toBe(false);
            await vm.triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({ text: 'Early draft' });
        } finally {
            wrapper.unmount();
            process.client = client;
        }
    });

    it.each(['loading draft', 'ready draft', 'switched tab', 'read failed'] as const)(
        'reserves a saved image while the original is being read (%s)', async scenario => {
            const previous = process.client; process.client = true;
            const tabId = crypto.randomUUID(), paneId = crypto.randomUUID();
            const drafts = useWorkspaceTabDrafts();
            const blobRead = deferred<undefined>();
            const reading = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => blobRead.promise as never);
            const image = deferred<StoredAttachment>();
            vi.mocked(loadStoredAttachment).mockReturnValueOnce(image.promise);
            vi.mocked(persistAttachment).mockImplementation(async file => {
                file.hash = 'selected'; file.status = 'ready';
            });
            drafts.write(tabId, {
                version: 1, text: 'Describe this', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
                attachmentRefs: [{ hash: 'held', name: 'held.png', mime: 'image/png', kind: 'image' }],
            });
            const wrapper = mountComposer({ props: { loading: false, tabId, paneId } });
            const selected = { file: new File(['photo'], 'selected.png', { type: 'image/png' }),
                meta: { name: 'selected.png' } } as StoredAttachment;
            try {
                await vi.waitFor(() => expect(reading).toHaveBeenCalled());
                const ready = async () => {
                    blobRead.resolve(undefined);
                    await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).props('editor')?.getText()).toBe('Describe this'));
                    await waitForSendEnabled(wrapper);
                };
                if (scenario !== 'loading draft') await ready();
                const adding = programmaticAttachStoredFile(paneId, { id: 'selected', workspaceId: 'local', generation: 0 });
                await vi.waitFor(() => expect(loadStoredAttachment).toHaveBeenCalledOnce());
                if (scenario === 'loading draft') {
                    blobRead.resolve(undefined);
                    await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).props('editor')?.getText()).toBe('Describe this'));
                }
                const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; setText(text: string): void };
                if (scenario === 'read failed') {
                    image.reject(new Error('Original unavailable'));
                    expect((await adding).status).toBe('unavailable');
                    await waitForSendEnabled(wrapper);
                    expect(drafts.read(tabId)?.text).toBe('Describe this');
                    return;
                }
                if (scenario === 'ready draft') {
                    await vm.triggerSend();
                    expect(wrapper.emitted('send')).toBeUndefined();
                } else if (scenario === 'switched tab') {
                    await wrapper.setProps({ tabId: 'other' });
                    vm.setText('Other draft');
                    await waitForSendEnabled(wrapper);
                }
                image.resolve(selected);
                if (scenario === 'switched tab') {
                    expect((await adding).status).toBe('unavailable');
                    expect(persistAttachment).not.toHaveBeenCalled();
                    return;
                }
                expect((await adding).status).toBe('ready');
                await waitForSendEnabled(wrapper);
                expect(drafts.read(tabId)).toMatchObject({ text: 'Describe this', attachments: [{ hash: 'selected' }] });
            } finally {
                blobRead.resolve(undefined); image.resolve(selected); reading.mockRestore(); wrapper.unmount();
                drafts.discard(tabId); drafts.discard('other'); process.client = previous;
            }
        }
    );

    it.each(['stored', 'local'] as const)('merges a fast %s image after the older draft blob finishes', async kind => {
        const previous = process.client; process.client = true;
        const tabId = crypto.randomUUID(), paneId = crypto.randomUUID();
        const drafts = useWorkspaceTabDrafts();
        const blobRead = deferred<{ hash: string; blob: Blob }>();
        const reading = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => blobRead.promise as never);
        const file = new File(['selected'], 'selected.png', { type: 'image/png' });
        const selected = { file, meta: { name: file.name } } as StoredAttachment;
        if (kind === 'stored') vi.mocked(loadStoredAttachment).mockResolvedValueOnce(selected);
        vi.mocked(persistAttachment).mockImplementationOnce(async attachment => {
            attachment.hash = 'selected'; attachment.status = 'ready';
        });
        drafts.write(tabId, {
            version: 1, text: 'Original notes', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
            attachmentRefs: [{ hash: 'original', name: 'original.png', mime: 'image/png', kind: 'image' }],
        });
        const wrapper = mountComposer({ props: { loading: false, tabId, paneId } });
        const release = () => blobRead.resolve({ hash: 'original', blob: new Blob(['original'], { type: 'image/png' }) });
        try {
            await vi.waitFor(() => expect(reading).toHaveBeenCalled());
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const adding = kind === 'stored' ? programmaticAttachStoredFile(paneId, selected) : programmaticAttachFile(paneId, file);
            await flushPromises();
            release();
            expect((await adding).status).toBe('ready');
            await waitForSendEnabled(wrapper);
            expect(drafts.read(tabId)).toMatchObject({
                text: 'Original notes', attachments: [{ hash: 'original' }, { hash: 'selected' }],
            });
            await (wrapper.vm as unknown as { triggerSend(): Promise<SendResult> }).triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({
                text: 'Original notes', attachments: [{ hash: 'original' }, { hash: 'selected' }],
            });
        } finally {
            release(); reading.mockRestore(); wrapper.unmount(); drafts.discard(tabId); process.client = previous;
        }
    });

    it.each(['same tab', 'switched tab'])('waits for the saved draft before adding a Files reference (%s)', async scenario => {
        const previous = process.client; process.client = true;
        editorExtensionsFilter.apply = value => [...value as AnyExtension[], Mention];
        const tabId = crypto.randomUUID();
        const paneId = crypto.randomUUID();
        const drafts = useWorkspaceTabDrafts();
        const blobRead = deferred<undefined>();
        const reading = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => blobRead.promise as never);
        drafts.write(tabId, {
            version: 1, text: 'Unsent notes', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
            attachmentRefs: [{ hash: 'held-blob', name: 'held.png', mime: 'image/png', kind: 'image' }],
        });
        const wrapper = mountComposer({ props: { loading: false, tabId, paneId } });
        try {
            await vi.waitFor(() => expect(reading).toHaveBeenCalled());
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const reference = { id: 'notes', source: 'document' as const, label: 'Notes' };
            const adding = programmaticInsertReference(paneId, reference);
            await flushPromises();
            if (scenario === 'switched tab') await wrapper.setProps({ tabId: 'other' });
            blobRead.resolve(undefined);
            const result = await adding;
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            if (scenario === 'switched tab') {
                expect(result.status).toBe('unavailable');
                expect(editor.getText()).toBe('');
                expect(drafts.read(tabId)?.text).toBe('Unsent notes');
            } else {
                expect(result.status).toBe('ready');
                expect(editor.getText()).toContain('Unsent notes');
                expect(drafts.read(tabId)?.text).toContain('Unsent notes');
                expect(JSON.stringify(editor.getJSON())).toContain('"type":"mention"');
            }
        } finally {
            blobRead.resolve(undefined); reading.mockRestore(); wrapper.unmount();
            drafts.discard(tabId); drafts.discard('other'); editorExtensionsFilter.apply = undefined; process.client = previous;
        }
    });

    it('keeps text typed while a saved draft is still loading instead of replacing it', async () => {
        const client = process.client; process.client = true;
        const blobRead = deferred<undefined>();
        const reading = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => blobRead.promise as never);
        // A saved attachment forces the asynchronous load path, which we hold open.
        useWorkspaceTabDrafts().write('loading-tab', {
            version: 1, text: 'saved text', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
            attachmentRefs: [{ hash: 'held-blob', name: 'held.png', mime: 'image/png', kind: 'image' }],
        });
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'test-thread', tabId: 'loading-tab' },
            attrs: { onSend: rejectUnavailableSend },
        });
        const vm = wrapper.vm as unknown as { setText: (text: string) => void; triggerSend: () => Promise<SendResult> };
        try {
            await vi.waitFor(() => expect(reading).toHaveBeenCalled());
            vm.setText('typed while loading');
            blobRead.resolve(undefined);
            await flushPromises();

            await vm.triggerSend();
            expect(wrapper.emitted('send')?.[0]?.[0]).toMatchObject({ text: 'typed while loading' });
            // What the user typed, not the older saved text, is what gets saved.
            await vi.waitFor(() => expect(useWorkspaceTabDrafts().read('loading-tab')?.text).toBe('typed while loading'));
        } finally {
            blobRead.resolve(undefined);
            reading.mockRestore();
            wrapper.unmount();
            useWorkspaceTabDrafts().discard('loading-tab');
            process.client = client;
        }
    });

    it.each(['new choice', 'existing thread'] as const)('preserves the %s when a saved draft finishes loading', async (scenario) => {
        const client = process.client; process.client = true;
        const tabId = `prompt-loading-${scenario}`;
        const blobRead = deferred<undefined>();
        const reading = vi.spyOn(getDb().file_blobs, 'get').mockImplementation(() => blobRead.promise as never);
        const drafts = useWorkspaceTabDrafts();
        drafts.write(tabId, {
            version: 1, text: 'saved text', attachments: [], largeTextBlocks: [], updatedAt: Date.now(),
            attachmentRefs: [{ hash: 'held-blob', name: 'held.png', mime: 'image/png', kind: 'image' }],
            composer: { pendingPromptId: 'old-prompt', model: '', modelVariant: 'off', thinkingEnabled: false,
                imageSettings: { quality: 'medium', numResults: 1, size: '1024x1024' } },
        });
        const wrapper = mountComposer({
            props: { loading: false, tabId, ...(scenario === 'existing thread' ? { threadId: 'saved-thread' } : {}) },
        });
        try {
            await vi.waitFor(() => expect(reading).toHaveBeenCalled());
            if (scenario === 'new choice') setPanePendingPrompt(tabId, 'new-prompt');
            blobRead.resolve(undefined);
            await flushPromises();
            if (scenario === 'new choice') {
                expect(getPanePendingPrompt(tabId)).toBe('new-prompt');
                await vi.waitFor(() => expect(drafts.read(tabId)?.composer?.pendingPromptId).toBe('new-prompt'));
            } else {
                expect(getPanePendingPrompt(tabId)).toBeUndefined();
            }
        } finally {
            blobRead.resolve(undefined); reading.mockRestore(); wrapper.unmount();
            drafts.discard(tabId); clearPanePendingPrompt(tabId); process.client = client;
        }
    });

    it('clears outgoing account text before waiting for the next account’s draft', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-account-hydration-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const tabId = 'same-tab';
        const gate = deferred<void>(); const entered = deferred<void>();
        const session = (id: string) => ({ authenticated: true, user: { id }, workspace: { id: workspace },
            role: 'owner', authorizationRevision: '1', expiresAt: new Date(Date.now() + 60000).toISOString() });
        cloudIntake.session = session('account-a'); sessionRevision.value++;
        const drafts = useWorkspaceTabDrafts();
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            (wrapper.vm as unknown as { setText(text: string): void }).setText('Private account A text');
            await vi.waitFor(() => expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('Private account A text'));
            window.dispatchEvent(new Event('pagehide')); await drafts.flush();
            vi.spyOn(db.workspace_tab_drafts, 'where').mockReturnValueOnce({ equals: () => ({
                toArray: async () => { entered.resolve(); await gate.promise; return []; },
            }) } as never);
            cloudIntake.session = session('account-b'); sessionRevision.value++;
            await entered.promise;
            expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('');
            wrapper.getComponent(EditorContent).props('editor')!.commands.undo();
            expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('');
            gate.resolve();
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            cloudIntake.session = session('account-a'); sessionRevision.value++;
            await vi.waitFor(() => expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('Private account A text'));
        } finally {
            gate.resolve(); wrapper.unmount(); cloudIntake.session = null; sessionRevision.value++;
            await clearDraftFixtures(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace);
            await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('keeps each account’s unsent prompt separate when the same tab changes account', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-prompt-accounts-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const tabId = 'same-tab';
        const session = (id: string) => ({ authenticated: true, user: { id }, workspace: { id: workspace },
            role: 'owner', authorizationRevision: '1', expiresAt: new Date(Date.now() + 60000).toISOString() });
        cloudIntake.session = session('account-a'); sessionRevision.value++;
        const drafts = useWorkspaceTabDrafts();
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            setPanePendingPrompt(tabId, 'account-a-prompt');
            window.dispatchEvent(new Event('pagehide')); await drafts.flush();
            cloudIntake.session = session('account-b'); sessionRevision.value++;
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            expect(getPanePendingPrompt(tabId)).toBeUndefined();
            setPanePendingPrompt(tabId, 'account-b-prompt');
            window.dispatchEvent(new Event('pagehide')); await drafts.flush();
            cloudIntake.session = session('account-a'); sessionRevision.value++;
            await vi.waitFor(() => expect(getPanePendingPrompt(tabId)).toBe('account-a-prompt'));
            cloudIntake.session = session('account-b'); sessionRevision.value++;
            await vi.waitFor(() => expect(getPanePendingPrompt(tabId)).toBe('account-b-prompt'));
        } finally {
            wrapper.unmount(); clearPanePendingPrompt(tabId); cloudIntake.session = null; sessionRevision.value++;
            await clearDraftFixtures(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace);
            await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('keeps undo inside the draft of the open tab', async () => {
        const previous = process.client; process.client = true;
        const drafts = useWorkspaceTabDrafts();
        const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
        for (const text of ['First draft', 'Second draft']) drafts.write(text, { version: 1, text, editorJson: doc(text),
            attachments: [], largeTextBlocks: [], updatedAt: Date.now() });
        const wrapper = mountComposer({ props: { loading: false, tabId: 'First draft' } });
        const editor = () => wrapper.getComponent(EditorContent).props('editor')!;
        try {
            await vi.waitFor(() => expect(editor().getText()).toBe('First draft'));
            editor().commands.undo();
            expect(editor().getText()).toBe('First draft');
            editor().commands.insertContent('!');
            await wrapper.setProps({ tabId: 'Second draft' });
            await vi.waitFor(() => expect(editor().getText()).toBe('Second draft'));
            editor().commands.undo();
            expect(editor().getText()).toBe('Second draft');
            editor().commands.insertContent('?');
            editor().commands.undo();
            expect(editor().getText()).toBe('Second draft');
        } finally {
            wrapper.unmount(); await clearDraftFixtures(); process.client = previous;
        }
    });

    it.each([
        ['text only', undefined],
        ['content from a mark and node this editor lacks', { type: 'doc', content: [{ type: 'paragraph', content: [
            { type: 'text', text: 'if (a <b> c)', marks: [{ type: 'underline' }] }, { type: 'hardBreak' }, { type: 'text', text: 'next line' },
        ] }, { type: 'paragraph', content: [{ type: 'mention', attrs: { label: 'Notes' } }, { type: 'retiredChip' }] }] }],
    ])('restores a saved draft of %s without losing lines or markup', async (_name, editorJson) => {
        const previous = process.client; process.client = true;
        const drafts = useWorkspaceTabDrafts();
        const text = 'if (a <b> c)\nnext line\n\nNotes';
        drafts.write('blank', { version: 1, text: '', attachments: [], largeTextBlocks: [], updatedAt: Date.now() });
        drafts.write('literal', { version: 1, text, editorJson, attachments: [], largeTextBlocks: [], updatedAt: Date.now() });
        const wrapper = mountComposer({ props: { loading: false, tabId: 'blank' } });
        const editor = () => wrapper.getComponent(EditorContent).props('editor')!;
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await wrapper.setProps({ tabId: 'literal' });
            await vi.waitFor(() => expect(editor().getText()).toBe(text));
        } finally {
            wrapper.unmount(); await clearDraftFixtures(); process.client = previous;
        }
    });

    it('places programmatic text literally, keeping its line breaks', async () => {
        const previous = process.client; process.client = true;
        const wrapper = mountComposer({ props: { loading: false, threadId: 'literal-text' } });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            const vm = wrapper.vm as unknown as { setText(text: string): void };
            for (const text of ['Compare Array<T> & Set<T>\n- one\n- two\n\nThen <b>explain</b>', 'a\n\n\nb', '']) {
                vm.setText(text);
                expect(editor.getText()).toBe(text);
            }
        } finally {
            wrapper.unmount(); process.client = previous;
        }
    });

    it('saves the composer immediately when the page is hidden, without waiting for the capture debounce', async () => {
        const wrapper = mountComposer({ props: { loading: false, threadId: 'test-thread', tabId: 'hide-tab' } });
        const vm = wrapper.vm as unknown as { setText: (text: string) => void };
        try {
            await flushPromises();
            vm.setText('typed just before reload');
            // No debounce has fired yet, exactly as when a reload follows a keystroke.
            window.dispatchEvent(new Event('pagehide'));
            expect(useWorkspaceTabDrafts().read('hide-tab')?.text).toBe('typed just before reload');
            await vi.waitFor(async () => expect((await getDb().workspace_tab_drafts.toArray())
                .some((row) => row.tab_id === 'hide-tab' && row.draft.text === 'typed just before reload')).toBe(true));
        } finally {
            wrapper.unmount();
            useWorkspaceTabDrafts().discard('hide-tab');
        }
    });

    it('cannot discard the unread saved row while editor initialization is held before draft restoration', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-before-initialize-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open(); const tabId = 'uninitialized-draft-tab';
        const drafts = useWorkspaceTabDrafts(); const account = drafts.scope().accountKey; const id = `${account}\u0000${tabId}`;
        const text = 'Saved buffer before delayed editor initialization';
        await db.workspace_tab_drafts.put({ id, account_key: account, tab_id: tabId, updated_at: Date.now(),
            draft: { version: 1, text, attachments: [], largeTextBlocks: [], updatedAt: Date.now() } });
        const entered = deferred<void>(); const gate = deferred<void>();
        editorExtensionsAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await entered.promise;
            expect(wrapper.findComponent(EditorContent).exists()).toBe(false);
            window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
            await drafts.flush();
            expect((await db.workspace_tab_drafts.get(id))?.draft.text).toBe(text);
            gate.resolve(); await flushPromises();
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await vi.waitFor(() => expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe(text));
        } finally {
            gate.resolve(); editorExtensionsAction.apply = undefined; wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); process.client = previous;
        }
    });

    async function mountDuringEditorStartup() {
        const previous = process.client;
        process.client = true;
        const gate = deferred<void>();
        const entered = deferred<void>();
        editorExtensionsAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer({ attachTo: document.body });
        await entered.promise;
        return {
            wrapper,
            input: wrapper.get<HTMLElement>('[contenteditable="true"]'),
            resume: gate.resolve,
            dispose() {
                gate.resolve();
                editorExtensionsAction.apply = undefined;
                wrapper.unmount();
                process.client = previous;
            },
        };
    }

    it('starts a mention typed during startup with the composer app available to the popover', async () => {
        const { wrapper, input, resume, dispose } = await mountDuringEditorStartup();
        const started = vi.fn();
        editorExtensionsFilter.apply = value => [...value as AnyExtension[], Mention.configure({
            suggestion: { render: () => ({
                onStart({ editor, query }) {
                    // Capture at first render. EditorContent also sets this after mounting.
                    started(query, (editor as Editor).appContext?.app === wrapper.vm.$.appContext.app);
                },
            }) },
        })];
        try {
            input.element.textContent = '@Orchid';
            await input.trigger('input');
            resume();
            await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
            expect(started).toHaveBeenCalledWith('Orchid', true);
            expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('@Orchid');
        } finally {
            dispose();
        }
    });

    it('keeps paragraph breaks and the backward selection when the rich editor takes over', async () => {
        const { wrapper, input, resume, dispose } = await mountDuringEditorStartup();
        // ProseMirror scrolls to the focused selection. jsdom has no layout.
        const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
        const needsRects = !Range.prototype.getClientRects;
        if (needsRects) Object.defineProperty(Range.prototype, 'getClientRects', {
            configurable: true, value: () => [new DOMRect(0, 0, 1, 20)],
        });
        try {
            input.element.focus();
            input.element.innerHTML = '<p>First</p><p>Next line</p>';
            await input.trigger('input');
            const line = input.element.lastChild!.firstChild!;
            document.getSelection()!.setBaseAndExtent(line, 4, line, 0);
            resume();
            await vi.waitFor(() => {
                const editor = wrapper.getComponent(EditorContent).props('editor')!;
                expect(editor.getText({ blockSeparator: '\n' })).toBe('First\nNext line');
                expect(editor.state.selection).toMatchObject({ anchor: 12, head: 8 });
            });
        } finally {
            dispose();
            if (needsRects) Reflect.deleteProperty(Range.prototype, 'getClientRects');
            scroll.mockRestore();
        }
    });

    it('does not reclaim the selection from an assistant passage on editor startup', async () => {
        const { wrapper, input, resume, dispose } = await mountDuringEditorStartup();
        const passage = document.createElement('p');
        passage.textContent = 'local markets';
        document.body.append(passage);
        try {
            input.element.focus();
            document.getSelection()!.selectAllChildren(passage);
            resume();
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            expect(document.getSelection()?.toString()).toBe('local markets');
        } finally {
            dispose();
            passage.remove();
        }
    });

    it('leaves an active IME candidate in the native editor until composition ends', async () => {
        const { wrapper, input, resume, dispose } = await mountDuringEditorStartup();
        try {
            await input.trigger('compositionstart');
            input.element.innerHTML = '<p>にほんご</p>';
            await input.trigger('input');
            // A candidate-confirmation keydown can lack the composing flag.
            const confirm = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
            input.element.dispatchEvent(confirm);
            expect(confirm.defaultPrevented).toBe(false);
            resume();
            await flushPromises();
            expect(wrapper.findComponent(EditorContent).exists()).toBe(false);
            input.element.innerHTML = '<p>日本語</p>';
            await input.trigger('compositionend');
            await input.trigger('input');
            await vi.waitFor(() => {
                expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe('日本語');
            }, { timeout: 2000 });
        } finally {
            dispose();
        }
    });

    it('clears the outgoing fallback text when the destination tab has no draft', async () => {
        const previous = process.client; process.client = true;
        const gate = deferred<void>();
        editorExtensionsAction.apply = () => gate.promise;
        const wrapper = mountComposer({ props: { loading: false, tabId: 'outgoing' } });
        try {
            const drafts = useWorkspaceTabDrafts();
            await vi.waitFor(() => expect(drafts.isLoaded('outgoing')).toBe(true));
            const input = wrapper.get('[contenteditable="true"]');
            input.element.textContent = 'Outgoing draft';
            await input.trigger('input');
            await wrapper.setProps({ tabId: 'empty-destination' });
            await vi.waitFor(() => expect(drafts.isLoaded('empty-destination')).toBe(true));
            gate.resolve();
            await vi.waitFor(() => expect(wrapper.getComponent(EditorContent).props('editor')!.getText()).toBe(''));
        } finally {
            gate.resolve(); wrapper.unmount(); await clearDraftFixtures(); process.client = previous;
        }
    });

    it('retains editor JSON when a tab prop restores text before the held editor is constructed', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-early-tab-restore-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open(); const tabId = 'early-tab-restore';
        const drafts = useWorkspaceTabDrafts(); const account = drafts.scope().accountKey; const id = `${account}\u0000${tabId}`;
        const text = 'Structured buffer before delayed editor initialization';
        const editorJson = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
        await db.workspace_tab_drafts.put({ id, account_key: account, tab_id: tabId, updated_at: Date.now(),
            draft: { version: 1, text, editorJson, attachments: [], largeTextBlocks: [], updatedAt: Date.now() } });
        const entered = deferred<void>(); const gate = deferred<void>();
        editorExtensionsAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer();
        try {
            await entered.promise; await wrapper.setProps({ tabId }); await flushPromises();
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            await flushPromises();
            expect(wrapper.findComponent(EditorContent).exists()).toBe(false);
            window.dispatchEvent(new Event('beforeunload', { cancelable: true })); await drafts.flush();
            expect((await db.workspace_tab_drafts.get(id))?.draft.editorJson).toEqual(editorJson);
            gate.resolve(); await flushPromises();
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            expect(wrapper.getComponent(EditorContent).props('editor')!.getJSON()).toEqual(editorJson);
        } finally {
            gate.resolve(); editorExtensionsAction.apply = undefined; wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('keeps storage failure details behind the warning icon until removal', async () => {
        vi.mocked(persistAttachment).mockImplementationOnce(async attachment => { attachment.status = 'error'; });
        const wrapper = mountComposerWithWarnings();
        try {
            mockFiles.value = [new NativeFile(['synthetic rejected bytes'], 'rejected.png', { type: 'image/png' })] as unknown as FileList;
            await flushPromises();
            expect(wrapper.find('[role="alert"]').exists()).toBe(false);
            expect(wrapper.find('.chat-input-compatibility-btn').exists()).toBe(true);
            expect(wrapper.get<HTMLButtonElement>('[aria-label="Send message"]').element.disabled).toBe(true);
            wrapper.getComponent({ name: 'UPopover' }).vm.$emit('update:open', true);
            await flushPromises();
            expect(wrapper.get('[role="alert"]').text()).toContain('Attachments could not be saved: rejected.png');
            await wrapper.get('[aria-label="Remove image"]').trigger('click');
            expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        } finally { wrapper.unmount(); }
    });

    it('persists an attachment that becomes ready after the pending draft was already flushed', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-delayed-attachment-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open(); const tabId = 'delayed-attachment-tab';
        const drafts = useWorkspaceTabDrafts(); const gate = deferred<void>(); const entered = deferred<void>();
        vi.mocked(persistAttachment).mockImplementationOnce(async attachment => {
            entered.resolve(); await gate.promise;
            attachment.hash = 'synthetic-ready-hash'; attachment.status = 'ready';
        });
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            (wrapper.vm as unknown as { setText: (text: string) => void }).setText('Delayed attachment buffer');
            mockFiles.value = [new NativeFile(['synthetic delayed bytes'], 'delayed.png', { type: 'image/png' })] as unknown as FileList;
            await entered.promise;
            window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
            await drafts.flush();
            expect((await db.workspace_tab_drafts.toArray())[0]?.draft.attachments).toHaveLength(0);
            gate.resolve(); await flushPromises();
            await vi.waitFor(async () => expect((await db.workspace_tab_drafts.toArray())[0]?.draft.attachments).toHaveLength(1));
        } finally {
            gate.resolve(); wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('captures a final editor change before an earlier bubbling unload guard and removes its listener', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-unload-capture-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open(); const tabId = 'unload-capture-tab';
        const drafts = useWorkspaceTabDrafts(); let captured = '';
        const observer = () => { captured = drafts.read(tabId)?.text ?? ''; };
        window.addEventListener('beforeunload', observer);
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await flushPromises();
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            (wrapper.vm as unknown as { setText: (text: string) => void }).setText('Final edit inside the capture debounce');
            window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
            expect(drafts.read(tabId)?.text).toBe('Final edit inside the capture debounce');
            expect(captured).toBe('Final edit inside the capture debounce');
            wrapper.unmount(); await clearDraftFixtures();
            captured = '';
            window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
            expect(captured).toBe('');
        } finally {
            window.removeEventListener('beforeunload', observer); wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
            process.client = previous;
        }
    });

    it.each(['unmount', 'pagehide', 'resolve'])('keeps typing during delayed draft hydration on %s', async action => {
        const previous = process.client; process.client = true;
        const workspace = `draft-delayed-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const drafts = useWorkspaceTabDrafts(); const tabId = 'delayed';
        const account = drafts.scope().accountKey; const id = account + '\u0000' + tabId;
        const row = { id, account_key: account, tab_id: tabId, updated_at: 1,
            draft: { version: 1 as const, text: 'older', attachments: [], largeTextBlocks: [], updatedAt: 1 } };
        await db.workspace_tab_drafts.put(row);
        const gate = deferred<void>(); const entered = deferred<void>();
        vi.spyOn(db.workspace_tab_drafts, 'where').mockReturnValueOnce({ equals: () => ({
            toArray: async () => { entered.resolve(); await gate.promise; return [row]; },
        }) } as never);
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await entered.promise;
            (wrapper.vm as unknown as { setText: (text: string) => void }).setText('new input');
            if (action === 'unmount') wrapper.unmount();
            if (action === 'pagehide') window.dispatchEvent(new Event('pagehide'));
            if (action !== 'resolve') expect(drafts.read(tabId)?.text).toBe('new input');
            gate.resolve();
            await vi.waitFor(() => expect(drafts.read(tabId)?.text).toBe('new input'));
            await drafts.flush();
            expect((await db.workspace_tab_drafts.get(id))?.draft.text).toBe('new input');
            // The user typed before seeing the older text. This is an independent draft.
            expect((await drafts.listVersions()).map(version => version.draft?.text)).toContain('older');
        } finally {
            gate.resolve(); wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
            process.client = previous;
        }
    });

    it('keeps the saved row when interrupted hydration is followed by leaving the empty composer', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-read-fault-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const tabId = 'read-fault-tab';
        const account = useWorkspaceTabDrafts().scope().accountKey;
        const id = `${account}\u0000${tabId}`;
        await db.workspace_tab_drafts.put({ id, account_key: account, tab_id: tabId,
            updated_at: Date.now(), draft: { version: 1, text: 'Saved buffer before failed restore',
                attachments: [], largeTextBlocks: [], updatedAt: Date.now() } });
        const imports = await import('#imports'); const add = vi.fn();
        vi.spyOn(imports, 'useToast').mockReturnValue({ add, remove: vi.fn() } as never);
        vi.spyOn(db.workspace_tab_drafts, 'where').mockReturnValue({ equals: () => ({
            toArray: () => Promise.reject(new DOMException('Synthetic draft read aborted', 'AbortError')),
        }) } as never);
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        try {
            await flushPromises();
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await vi.waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft could not be restored' })));
            await flushPromises();
            // A TipTap empty-document update advances its revision without adding user text.
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.emit('update', { editor, transaction: editor.state.tr, appendedTransactions: [] });
            window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
            wrapper.unmount();
            await useWorkspaceTabDrafts().flush();
            expect((await db.workspace_tab_drafts.get(id))?.draft.text).toBe('Saved buffer before failed restore');
        } finally {
            wrapper.unmount(); await clearDraftFixtures(); vi.restoreAllMocks();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
            process.client = previous;
        }
    });

    it('applies a retry result despite an empty editor transaction while the saved row is loading', async () => {
        const previous = process.client; process.client = true;
        const workspace = `draft-retry-empty-${crypto.randomUUID()}`;
        const db = setActiveWorkspaceDb(workspace); await db.open(); const tabId = 'retry-empty-tab';
        const account = useWorkspaceTabDrafts().scope().accountKey; const id = `${account}\u0000${tabId}`;
        const row = { id, account_key: account, tab_id: tabId, updated_at: Date.now(), draft: { version: 1 as const,
            text: 'Saved retry buffer survives empty editor updates', attachments: [], largeTextBlocks: [], updatedAt: Date.now() } };
        await db.workspace_tab_drafts.put(row);
        const imports = await import('#imports'); const add = vi.fn();
        vi.spyOn(imports, 'useToast').mockReturnValue({ add, remove: vi.fn() } as never);
        const interrupted = vi.spyOn(db.workspace_tab_drafts, 'where').mockReturnValue({ equals: () => ({
            toArray: () => Promise.reject(new DOMException('Synthetic interrupted retry read', 'AbortError')),
        }) } as never);
        const wrapper = mountComposer({ props: { loading: false, tabId } });
        let finishRead: (() => void) | undefined;
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            await vi.waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft could not be restored' })));
            await flushPromises(); interrupted.mockRestore();
            vi.spyOn(db.workspace_tab_drafts, 'where').mockReturnValueOnce({ equals: () => ({
                toArray: () => new Promise(resolve => { finishRead = () => resolve([row]); }),
            }) } as never);
            const notice = add.mock.calls.filter(([value]) => value.title === 'Draft could not be restored').at(-1)![0];
            notice.actions[0].onClick(); await vi.waitFor(() => expect(finishRead).toBeDefined());
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.emit('update', { editor, transaction: editor.state.tr, appendedTransactions: [] });
            finishRead!(); await flushPromises();
            await vi.waitFor(() => expect(editor.getText()).toBe(row.draft.text));
            expect((await db.workspace_tab_drafts.get(id))?.draft.text).toBe(row.draft.text);
        } finally {
            finishRead?.(); wrapper.unmount(); await clearDraftFixtures(); vi.restoreAllMocks();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('tells the user when a draft cannot be saved, keeps retrying, and clears the notice once it is', async () => {
        const client = process.client; process.client = true;
        const imports = await import('#imports');
        const add = vi.fn(); const remove = vi.fn();
        vi.spyOn(imports, 'useToast').mockReturnValue({ add, remove } as never);
        const failing = vi.spyOn(getDb().workspace_tab_drafts, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'));
        const wrapper = mountComposer({ props: { loading: false, threadId: 'test-thread', tabId: 'quota-tab' } });
        const vm = wrapper.vm as unknown as { setText: (text: string) => void };
        const drafts = useWorkspaceTabDrafts();
        try {
            await flushPromises();
            vm.setText('cannot be stored yet');
            await vi.waitFor(() => expect(drafts.read('quota-tab')?.text).toBe('cannot be stored yet'));
            await drafts.flush();
            await vi.waitFor(() => expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft could not be saved' })));
            const noticeId = add.mock.calls.find(([notice]) => notice.title === 'Draft could not be saved')![0].id;
            add.mockClear(); remove.mockClear();
            await wrapper.setProps({ tabId: 'healthy-chat' });
            await flushPromises();
            expect(remove).toHaveBeenCalledWith(noticeId);
            expect(add.mock.calls.some(([notice]) => notice.title === 'Draft could not be saved')).toBe(false);
            await wrapper.setProps({ tabId: 'quota-tab' });
            await flushPromises();
            expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Draft could not be saved' }));

            failing.mockRestore();
            remove.mockClear();
            await drafts.flush();
            await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(noticeId));
            expect((await getDb().workspace_tab_drafts.toArray()).some((row) => row.tab_id === 'quota-tab')).toBe(true);
        } finally {
            failing.mockRestore();
            wrapper.unmount();
            drafts.discard('quota-tab');
            await drafts.flush();
            vi.restoreAllMocks();
            process.client = client;
        }
    });

    it.each(['', 'new draft'])('recovers a lost prompt without replacing newer text (%s)', async newer => {
        const terminal = deferred<SendResult>();
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'test-thread' },
            attrs: { onSend: (payload: { registerResult(t: Promise<SendResult>, a: Promise<SendResult>): void }) => {
                payload.registerResult(terminal.promise, Promise.resolve({ status: 'accepted', requestId: 'r', userMessageId: 'u' }));
            } },
        });
        const vm = wrapper.vm as unknown as { setText(text: string): void; triggerSend(): Promise<SendResult> };
        vm.setText('original prompt');
        await waitForSendEnabled(wrapper);
        const pending = vm.triggerSend();
        await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
        await wrapper.vm.$nextTick();
        if (newer) vm.setText(newer);
        terminal.resolve({ status: 'failed', requestId: 'r', reason: 'stream_error', error: 'missing', recoverPrompt: true });
        await pending;
        expect(wrapper.emitted('send')).toHaveLength(1);
        await waitForSendEnabled(wrapper);
        await vm.triggerSend();
        expect(wrapper.emitted('send')?.[1]?.[0]).toMatchObject({ text: newer || 'original prompt' });
        wrapper.unmount();
    });

    it.each(['', 'My prompt'])('recovers quotes and pasted blocks with a missing turn (%s)', async text => {
        const previous = process.client; process.client = true;
        const tabId = crypto.randomUUID();
        const drafts = useWorkspaceTabDrafts();
        const quotes = [{ id: 'q', text: 'A passage', comment: 'My annotation' }];
        const largeTextBlocks = [{ id: 'p', text: 'Pasted notes', preview: 'Pasted', previewFull: 'Pasted notes', wordCount: 2 }];
        drafts.write(tabId, { version: 1, text, quotes, largeTextBlocks, attachments: [], updatedAt: Date.now() });
        const terminal = deferred<SendResult>();
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'lost-turn', tabId },
            attrs: { onSend: (payload: { registerResult(t: Promise<SendResult>, a: Promise<SendResult>): void }) => {
                payload.registerResult(terminal.promise, Promise.resolve({ status: 'accepted', requestId: 'r', userMessageId: 'u' }));
            } },
        });
        try {
            await waitForSendEnabled(wrapper);
            const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; captureDraft(): void };
            const pending = vm.triggerSend();
            await vi.waitFor(() => expect(drafts.peek(tabId)).toBeUndefined());
            terminal.resolve({ status: 'failed', requestId: 'r', reason: 'stream_error', error: 'missing', recoverPrompt: true });
            await pending;
            expect(wrapper.emitted('send')).toHaveLength(1);
            vm.captureDraft();
            expect(drafts.read(tabId)).toMatchObject({ text, quotes, largeTextBlocks });
        } finally {
            wrapper.unmount(); drafts.discard(tabId); process.client = previous;
        }
    });

    it.each(['before acceptance', 'during streaming', 'ordinary failure', 'workspace', 'unmount', 'deleted'] as const)(
        'keeps the next draft and archives a confirmed missing turn only (%s)', async timing => {
            const previous = process.client; process.client = true;
            const workspace = crypto.randomUUID();
            const db = setActiveWorkspaceDb(workspace); await db.open();
            const drafts = useWorkspaceTabDrafts();
            const tabId = crypto.randomUUID();
            const admission = deferred<SendResult>(), terminal = deferred<SendResult>();
            const other = crypto.randomUUID();
            let destination: typeof db | undefined;
            const wrapper = mountComposer({
                props: { loading: false, tabId, threadId: 'lost-turn' },
                attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>, accepted: Promise<SendResult>): void }) =>
                    payload.registerResult(terminal.promise, admission.promise) },
            });
            try {
                await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
                await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
                const editor = wrapper.getComponent(EditorContent).props('editor')!;
                editor.commands.setContent('<p><strong>Original</strong> request</p>');
                const original = editor.getJSON();
                await waitForSendEnabled(wrapper);
                const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; captureDraft(): void };
                const send = vm.triggerSend();
                await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
                if (timing === 'before acceptance') editor.commands.setContent('Next draft');
                admission.resolve({ status: 'accepted', requestId: 'r', userMessageId: 'u' });
                if (timing !== 'before acceptance') {
                    await vi.waitFor(() => expect(drafts.peek(tabId)).toBeUndefined());
                    editor.commands.setContent('Next draft');
                }
                vm.captureDraft();
                await drafts.flush();
                // The turn was confirmed missing before the error hook awaited.
                const failure: SendResult = { status: 'failed', requestId: 'r', userMessageId: 'u',
                    reason: 'stream_error', error: 'failed', recoverPrompt: timing !== 'ordinary failure' ? true : undefined };
                if (timing === 'workspace' || timing === 'deleted') {
                    if (timing === 'deleted') await db.threads.put({ id: 'lost-turn', title: 'Deleted',
                        created_at: 1, updated_at: 1, clock: 1, deleted: true,
                        pinned: false, forked: false, status: 'active' });
                    destination = setActiveWorkspaceDb(other); await destination.open();
                }
                if (timing === 'unmount') wrapper.unmount();
                terminal.resolve(failure);
                await send;
                if (destination) {
                    expect(await drafts.listVersions()).toHaveLength(0);
                    setActiveWorkspaceDb(workspace);
                }
                if (timing !== 'unmount') expect(editor.getText()).toBe('Next draft');
                expect(drafts.read(tabId)?.text).toBe('Next draft');
                const copies = (await drafts.listVersions()).filter(row => row.tab_id === tabId && !drafts.isComposerVersion(row));
                if (timing === 'ordinary failure' || timing === 'deleted') expect(copies).toHaveLength(0);
                else expect(copies.map(row => row.draft)).toMatchObject([{ text: 'Original request', editorJson: original }]);
                if (timing !== 'unmount') expect(wrapper.emitted('send')).toHaveLength(1);
            } finally {
                if (timing !== 'unmount') wrapper.unmount();
                await clearDraftFixtures(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace);
                evictWorkspaceDb(other); if (destination) await Dexie.delete(destination.name);
                await Dexie.delete(db.name); process.client = previous;
            }
        }
    );

    it('recovers a lost prompt with its mentions and line spacing', async () => {
        const previous = process.client; process.client = true;
        editorExtensionsFilter.apply = value => [...value as AnyExtension[], Mention];
        const terminal = deferred<SendResult>();
        const wrapper = mountComposer({
            props: { loading: false, threadId: 'recover-mentions' },
            attrs: { onSend: (payload: { registerResult(t: Promise<SendResult>, a: Promise<SendResult>): void }) => {
                payload.registerResult(terminal.promise, Promise.resolve({ status: 'accepted', requestId: 'r', userMessageId: 'u' }));
            } },
        });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent({ type: 'doc', content: [
                { type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'notes', label: 'Notes' } }, { type: 'text', text: ' first' }] },
                { type: 'paragraph', content: [{ type: 'text', text: 'second' }] },
            ] });
            const submitted = editor.getJSON();
            await waitForSendEnabled(wrapper);
            const pending = (wrapper.vm as unknown as { triggerSend(): Promise<SendResult> }).triggerSend();
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            await vi.waitFor(() => expect(editor.getText()).toBe(''));
            terminal.resolve({ status: 'failed', requestId: 'r', reason: 'stream_error', error: 'missing', recoverPrompt: true });
            await pending;
            expect(editor.getJSON()).toEqual(submitted);
        } finally {
            wrapper.unmount(); editorExtensionsFilter.apply = undefined; process.client = previous;
        }
    });

    it.each(['accepted', 'rejected', 'edited', 'thrown', 'switched', 'returned'] as const)(
        'clears the editor and photo together before the send hook and protects the draft on %s', async outcome => {
            const client = process.client; process.client = true;
            const hook = deferred<void>();
            const acceptance = deferred<SendResult>();
            beforeSendAction.apply = () => hook.promise;
            vi.mocked(persistAttachment).mockImplementationOnce(async file => {
                file.hash = 'saved-photo'; file.status = 'ready';
            });
            const tabId = 'optimistic-' + outcome;
            const wrapper = mountComposer({
                props: { loading: false, tabId, threadId: 'thread' },
                attrs: { onSend: (payload: { registerResult(t: Promise<SendResult>, a: Promise<SendResult>): void }) => {
                    payload.registerResult(Promise.resolve({ status: 'accepted', requestId: 'r', userMessageId: 'u' }), acceptance.promise);
                } },
                global: { stubs: { transitionGroup: false } },
            });
            const drafts = useWorkspaceTabDrafts();
            try {
                await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
                const editor = wrapper.getComponent(EditorContent).props('editor')!;
                const vm = wrapper.vm as unknown as { attachFile(file: File): Promise<boolean>; triggerSend(): Promise<SendResult>; captureDraft(): void };
                editor.commands.setContent('<p><strong>Photo</strong> draft</p>');
                const original = editor.getJSON();
                await vm.attachFile(new File(['photo'], 'photo.png', { type: 'image/png' }));
                await waitForSendEnabled(wrapper);
                const thumbnail = '.chat-input-attachment-image-container';
                expect(wrapper.find(thumbnail).exists()).toBe(true);
                const sending = vm.triggerSend();
                await wrapper.vm.$nextTick();
                expect(editor.getText()).toBe('');
                expect(wrapper.find(thumbnail).exists()).toBe(false);
                vm.captureDraft();
                expect(drafts.read(tabId)?.text).toBe('Photo draft');
                hook.resolve();
                await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
                expect(wrapper.emitted('send')![0]![0]).toMatchObject({
                    text: 'Photo draft', editorDoc: original, attachments: [{ hash: 'saved-photo' }],
                });
                if (outcome === 'switched' || outcome === 'returned') await wrapper.setProps({ tabId: 'another-draft' });
                if (outcome === 'returned') {
                    await wrapper.setProps({ tabId });
                    await flushPromises();
                }
                if (outcome === 'edited' || outcome === 'switched') editor.commands.setContent('New draft');
                if (outcome === 'thrown') acceptance.reject(new Error('Send interrupted'));
                else acceptance.resolve(outcome === 'accepted' || outcome === 'returned'
                    ? { status: 'accepted', requestId: 'r', userMessageId: 'u' }
                    : { status: 'rejected', reason: 'filtered' });
                await sending;
                await flushPromises();
                if (outcome === 'rejected' || outcome === 'thrown') {
                    expect(editor.getJSON()).toEqual(original);
                    expect(wrapper.find(thumbnail).exists()).toBe(true);
                } else {
                    expect(editor.getText()).toBe(outcome === 'accepted' || outcome === 'returned' ? '' : 'New draft');
                    expect(wrapper.find(thumbnail).exists()).toBe(false);
                    if (outcome === 'accepted') expect(drafts.read(tabId)?.text).toBeFalsy();
                    if (outcome === 'switched') expect(drafts.read(tabId)?.text).toBe('Photo draft');
                }
            } finally {
                beforeSendAction.apply = undefined;
                hook.resolve();
                acceptance.resolve({ status: 'rejected', reason: 'filtered' });
                wrapper.unmount(); drafts.discard(tabId); drafts.discard('another-draft');
                process.client = client;
            }
        }
    );

    it.each(['filtered', 'accepted', 'full'] as const)('keeps an overlapping send with its original workspace during admission (%s)', async outcome => {
        const previous = process.client; process.client = true;
        const workspace = crypto.randomUUID(); const other = crypto.randomUUID();
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const drafts = useWorkspaceTabDrafts();
        const tabId = crypto.randomUUID();
        const gate = deferred<void>(); const entered = deferred<void>();
        if (outcome !== 'accepted') beforeSendAction.apply = async () => { entered.resolve(); await gate.promise; };
        const wrapper = mountComposer({
            props: { loading: false, tabId, threadId: 'source' },
            attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>): void }) => {
                entered.resolve();
                payload.registerResult(gate.promise.then(() => ({ status: 'accepted', requestId: 'sent', userMessageId: 'turn' })));
            } },
        });
        let destination: typeof db | undefined;
        try {
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            const vm = wrapper.vm as unknown as { setText(text: string): void; triggerSend(): Promise<SendResult>; captureDraft(): void };
            vm.setText('Original unsent message');
            await waitForSendEnabled(wrapper);
            if (outcome === 'full') {
                vm.captureDraft(); await drafts.flush();
                const { draftVersionId } = await import('~/db/workspace-draft-recovery');
                const account = drafts.scope().accountKey;
                await db.workspace_draft_versions.bulkPut(Array.from({ length: 199 }, (_, i) => ({
                    id: draftVersionId(account, 'another', String(i)), account_key: account,
                    tab_id: 'another', writer_id: String(i), sequence: 1, updated_at: i, kind: 'version' as const,
                    draft: { version: 1 as const, text: String(i), attachments: [], largeTextBlocks: [], updatedAt: i },
                })));
                expect(await drafts.listVersions()).toHaveLength(200);
            }
            const send = vm.triggerSend(); await entered.promise;
            vm.setText('Next draft'); vm.captureDraft(); await drafts.flush();
            destination = setActiveWorkspaceDb(other); await destination.open();
            gate.resolve(); await send;
            expect(await drafts.listVersions()).toHaveLength(0);
            setActiveWorkspaceDb(workspace);
            expect(drafts.read(tabId)?.text).toBe('Next draft');
            const versions = (await drafts.listVersions()).filter(row => row.tab_id === tabId);
            expect(versions.filter(row => drafts.isComposerVersion(row)).map(row => row.draft?.text)).toContain('Next draft');
            expect(versions.filter(row => !drafts.isComposerVersion(row)).map(row => row.draft?.text))
                .toEqual(outcome === 'accepted' ? [] : ['Original unsent message']);
            if (outcome === 'full') {
                const pending = versions.find(row => row.memoryOnly)!;
                expect(pending.memoryOnly).toBe(true);
                expect(drafts.needsUnloadConfirmation()).toBe(true);
                await expect(drafts.retryUnsent(pending)).rejects.toThrow(/full/);
                const rows = await drafts.listVersions();
                expect(rows).toContain(pending);
                await drafts.discardVersion(rows.find(row => row.tab_id === 'another')!);
                await drafts.retryUnsent(pending);
                const saved = await drafts.listVersions();
                expect(saved).toHaveLength(200);
                expect(saved.some(row => row.memoryOnly)).toBe(false);
                expect(saved.filter(row => row.tab_id === tabId).map(row => row.draft?.text).sort())
                    .toEqual(['Next draft', 'Original unsent message']);
                expect(drafts.read(tabId)?.text).toBe('Next draft');
            }
        } finally {
            gate.resolve(); beforeSendAction.apply = undefined; wrapper.unmount(); await clearDraftFixtures();
            setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); evictWorkspaceDb(other);
            await Dexie.delete(db.name); if (destination) await Dexie.delete(destination.name); process.client = previous;
        }
    });

    it('can export a rejected oversized paste after further edits without replacing the current draft', async () => {
        const previous = process.client; process.client = true;
        const workspace = crypto.randomUUID(); const tabId = crypto.randomUUID();
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const drafts = useWorkspaceTabDrafts();
        const admission = deferred<SendResult>();
        const downloads = await import('~/utils/download-blob');
        const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
        const wrapper = mountComposer({
            props: { loading: false, tabId, threadId: 'oversized' },
            attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>): void }) => payload.registerResult(admission.promise) },
        });
        try {
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent('Review the paste');
            const content = 'pasted notes '.repeat(40000) + 'last line';
            const paste = new Event('paste', { bubbles: true, cancelable: true });
            Object.assign(paste, { clipboardData: { items: [], getData: (type: string) => type === 'text/plain' ? content : '' } });
            editor.view.dom.dispatchEvent(paste); await waitForSendEnabled(wrapper);
            const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; captureDraft(): void };
            const send = vm.triggerSend();
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            editor.commands.setContent('New draft'); vm.captureDraft();
            admission.resolve({ status: 'rejected', reason: 'context_full' }); await send;
            expect(mockToastAdd.mock.calls.some(([value]) => value.actions?.some((a: { label: string }) => a.label === 'Retry save'))).toBe(false);
            mockToastAdd.mockClear();
            editor.commands.setContent('New draft edited'); vm.captureDraft(); await drafts.flush();
            expect((await db.workspace_draft_versions.toArray()).some(row => row.draft?.text === 'Review the paste')).toBe(false);
            const { default: Page } = await import('../ChatSettingsDraftsPage.vue');
            const page = mount(Page, { global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
                props: { restoreVersion: vi.fn() } });
            const button = (label: string) => page.findAll('button').find(item => item.text() === label);
            await vi.waitFor(() => expect(button('Download draft')).toBeDefined());
            expect(button('Restore')).toBeUndefined();
            await button('Download draft')!.trigger('click');
            const blob = download.mock.calls[0]![0];
            const json = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error);
                reader.readAsText(blob);
            });
            const exported = JSON.parse(json);
            expect(exported.text).toBe('Review the paste');
            expect(exported.largeTextBlocks[0].text === content).toBe(true);
            expect(editor.getText()).toBe('New draft edited');
            await button('Discard copy')!.trigger('click'); await button('Confirm discard')!.trigger('click');
            await vi.waitFor(() => expect(button('Download draft')).toBeUndefined());
            expect((await drafts.listVersions()).some(row => row.memoryOnly)).toBe(false);
            expect(drafts.read(tabId)?.text).toBe('New draft edited');
            page.unmount();
        } finally {
            download.mockRestore(); wrapper.unmount(); await clearDraftFixtures(); setActiveWorkspaceDb(null);
            evictWorkspaceDb(workspace); await Dexie.delete(db.name); process.client = previous;
        }
    });

    it.each(['rejected', 'accepted', 'retry'] as const)('preserves the next draft and archives only unsent work when typing overlaps admission (%s)', async outcome => {
        const previous = process.client; process.client = true;
        const workspace = crypto.randomUUID();
        const db = setActiveWorkspaceDb(workspace); await db.open();
        const drafts = useWorkspaceTabDrafts();
        const tabId = crypto.randomUUID();
        const admission = deferred<SendResult>();
        const wrapper = mountComposer({
            props: { loading: false, tabId, threadId: 'slow-admission' },
            attrs: { onSend: (payload: { registerResult(result: Promise<SendResult>): void }) => payload.registerResult(admission.promise) },
        });
        try {
            await vi.waitFor(() => expect(drafts.isLoaded(tabId)).toBe(true));
            await vi.waitFor(() => expect(wrapper.findComponent(EditorContent).exists()).toBe(true));
            const editor = wrapper.getComponent(EditorContent).props('editor')!;
            editor.commands.setContent('<p><strong>First</strong> message</p>');
            const original = editor.getJSON();
            await waitForSendEnabled(wrapper);
            const vm = wrapper.vm as unknown as { triggerSend(): Promise<SendResult>; captureDraft(): void };
            const send = vm.triggerSend();
            await vi.waitFor(() => expect(wrapper.emitted('send')).toHaveLength(1));
            editor.commands.setContent('New draft');
            vm.captureDraft();
            await drafts.flush();
            if (outcome === 'retry') {
                const recovery = await import('~/db/workspace-draft-recovery');
                const fault = vi.spyOn(recovery, 'commitDraftVersion').mockRejectedValueOnce(new Error('Storage full'));
                onTestFinished(() => fault.mockRestore());
            }
            admission.resolve(outcome !== 'accepted' ? { status: 'rejected', reason: 'context_full' }
                : { status: 'accepted', requestId: 'r', userMessageId: 'u' });
            await send;
            if (outcome === 'retry') {
                const notice = mockToastAdd.mock.calls.find(([value]) => value.title === 'Couldn’t save the earlier message');
                expect(notice).toBeDefined();
                await notice![0].actions[0].onClick();
            }
            await drafts.flush();
            expect(editor.getText()).toBe('New draft');
            expect(drafts.read(tabId)?.text).toBe('New draft');
            const copies = (await drafts.listVersions()).filter(row => row.tab_id === tabId && !drafts.isComposerVersion(row));
            if (outcome === 'accepted') expect(copies).toHaveLength(0);
            else expect(copies.map(row => row.draft)).toMatchObject([{ text: 'First message', editorJson: original }]);
            expect(wrapper.emitted('send')).toHaveLength(1);
        } finally {
            wrapper.unmount(); await clearDraftFixtures(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace);
            await Dexie.delete(db.name); process.client = previous;
        }
    });

    it('discards the saved draft after durable acceptance without waiting for the stream', async () => {
        const terminal = deferred<SendResult>();
        const accepted = deferred<SendResult>();
        let sentText = '';
        const wrapper = mountComposer({
            props: {
                loading: false,
                threadId: 'test-thread',
            },
            attrs: {
                onSend: (payload: {
                    text: string;
                    registerResult: (
                        terminalResult: Promise<SendResult>,
                        durableAcceptance: Promise<SendResult>
                    ) => void;
                }) => {
                    sentText = payload.text;
                    payload.registerResult(terminal.promise, accepted.promise);
                },
            },
        });
        const vm = wrapper.vm as unknown as {
            setText: (text: string) => void;
            triggerSend: () => Promise<SendResult>;
        };
        vm.setText('Bro');
        await waitForSendEnabled(wrapper);

        let terminalSettled = false;
        const send = vm.triggerSend().then((result) => {
            terminalSettled = true;
            return result;
        });
        await vi.waitFor(() => {
            expect(wrapper.emitted('send')).toHaveLength(1);
        });
        expect(sentText).toBe('Bro');

        accepted.resolve({
            status: 'accepted',
            requestId: 'request-1',
            userMessageId: 'user-1',
        });
        await Promise.resolve();
        await wrapper.vm.$nextTick();
        await expect(vm.triggerSend()).resolves.toMatchObject({
            status: 'rejected',
            reason: 'filtered',
        });
        expect(wrapper.emitted('send')).toHaveLength(1);
        expect(terminalSettled).toBe(false);

        terminal.resolve({
            status: 'complete',
            requestId: 'request-1',
            userMessageId: 'user-1',
            assistantMessageId: 'assistant-1',
        });
        await expect(send).resolves.toMatchObject({ status: 'complete' });
        wrapper.unmount();
    });
});
