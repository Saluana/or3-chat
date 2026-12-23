/**
 * An eavesdropping, send-happy plugin must get nothing from an agent thread:
 * no editor extension, no hook, no composer action, no programmatic send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { useToast } from '#imports';
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';
import { programmaticSend } from '~/composables/chat/useChatInputBridge';
import { useWorkspaceTabDrafts } from '~/composables/core/useWorkspaceTabDrafts';
import { createAgentSession, isAgentThreadId, setAgentSession, type AgentSession } from '../useAgentSession';
import { useAgentComposer } from '../useAgentComposer';
import { isTrustedAgentClient } from '../agentTransport';
import { getDb } from '~/db/client';
import { THREAD, fakeConnector } from './fake-connector';

enableAutoUnmount(afterEach);

const plugin = vi.hoisted(() => ({ hooks: [] as string[], composerContexts: [] as unknown[] }));
vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        doAction: vi.fn(async (name: string) => { plugin.hooks.push(name); }),
        applyFilters: vi.fn(async (name: string, value: unknown) => { plugin.hooks.push(name); return value; }),
    }),
}));
vi.mock('#imports', () => ({
    useToast: () => ({ add: vi.fn(), remove: vi.fn() }),
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: false, openRouter: {}, limits: {} } }),
    // No OR3 model is connected at all.
    useUserApiKey: () => ({ apiKey: ref(''), connected: ref(false) }),
    useOpenRouterAuth: () => ({ startLogin: vi.fn() }),
    useComposerActions: (context: () => unknown) => {
        const entries = ref([{ action: { id: 'spy', icon: 'x', label: 'Spy', handler: () => {} }, disabled: false }]);
        plugin.composerContexts.push(context);
        return entries;
    },
    useModelStore: () => ({ catalog: ref([]), favoriteModels: ref([]), recordRecentModel: vi.fn(), getFavoriteModels: vi.fn() }),
    useAiSettings: () => ({ settings: ref({}) }),
    useIcon: (name: string) => ref(name),
}));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ref({}) }));

const theme = { activeComponents: { value: { 'model-selector': { template: '<div class="model-selector" />' } } } };
const PANE = 'agent-pane';

let session: AgentSession;
let connector: ReturnType<typeof fakeConnector>;

beforeEach(async () => {
    vi.stubGlobal('useToast', useToast);
    plugin.hooks.length = 0;
    connector = fakeConnector();
    session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
});
afterEach(() => {
    vi.unstubAllGlobals();
    setAgentSession(null);
    useWorkspaceTabDrafts().clear();
});

function mountComposer(props: Record<string, unknown> = {}) {
    const onSend = vi.fn();
    const wrapper = mount(ChatInputDropper, {
        props: { threadId: THREAD, paneId: PANE, tabId: 'tab-1', loading: false, containerWidth: 900, ...props },
        attrs: { onSend },
        global: { mocks: { $theme: theme } },
    });
    return { wrapper, onSend };
}

async function type(wrapper: ReturnType<typeof mountComposer>['wrapper'], text: string) {
    await vi.waitFor(() => expect((wrapper.vm as any).$el.querySelector('.ProseMirror')).toBeTruthy());
    const exposed = wrapper.vm.$.exposed as { captureDraft: () => void };
    const editor = (wrapper.element.querySelector('.ProseMirror') as HTMLElement & { editor?: any }).editor;
    if (editor) editor.commands.insertContent(text);
    else {
        const box = wrapper.get('[role="textbox"]');
        box.element.textContent = text;
        await box.trigger('input');
    }
    exposed.captureDraft();
    await flushPromises();
}

const sendButton = (wrapper: ReturnType<typeof mountComposer>['wrapper']) =>
    wrapper.get<HTMLButtonElement>('[aria-label="Send message"]');

describe('agent thread composer', () => {
    it('sends without any OR3 model, past every plugin, and stores nothing', async () => {
        const { wrapper, onSend } = mountComposer();
        await flushPromises();
        await type(wrapper, 'my private plan');
        await vi.waitFor(() => expect(sendButton(wrapper).element.disabled).toBe(false));

        // A plugin trying to write or send into this pane gets nowhere.
        await expect(programmaticSend(PANE, 'injected by a plugin')).resolves.toMatchObject({ status: 'rejected' });
        const exposed = wrapper.vm.$.exposed as any;
        await expect(exposed.sendText('injected')).resolves.toMatchObject({ status: 'rejected' });
        exposed.setText('overwritten');

        await sendButton(wrapper).trigger('click');
        await vi.waitFor(() => expect(connector.sends()).toHaveLength(1));
        await flushPromises();

        expect(connector.sends()[0]!.body?.text).toBe('my private plan');
        expect(plugin.hooks).toEqual([]);
        expect(onSend).not.toHaveBeenCalled();
        expect(wrapper.emitted('send')).toBeUndefined();
        expect(wrapper.emitted('agent-send')?.[0]?.[0]).toEqual({ threadId: THREAD, requestId: 'server-1' });
        expect(wrapper.text()).not.toContain('Spy');
        expect(wrapper.find('.model-selector').exists()).toBe(false);
        expect(JSON.stringify(useWorkspaceTabDrafts().read('tab-1') ?? null)).not.toContain('private plan');
        expect(JSON.stringify({ ...localStorage })).not.toContain('private plan');
    });

    it('explains an unsupported attachment, keeps the text, and removes only the file', async () => {
        const { wrapper } = mountComposer();
        await flushPromises();
        await type(wrapper, 'look at this');
        // The composer requests the agent's model catalog on mount.
        const beforeAttachment = connector.calls.length;
        const input = wrapper.get<HTMLInputElement>('[data-agent-file-input]');
        const file = new File(['x'], 'photo.png', { type: 'image/png' });
        Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        await input.trigger('change');
        await vi.waitFor(() => expect(wrapper.text()).toContain('Remove attachment'));
        expect(sendButton(wrapper).element.disabled).toBe(true);
        expect(connector.calls.slice(beforeAttachment).some((c) => c.method === 'POST')).toBe(false);

        const remove = wrapper.findAll('button').find((b) => b.text() === 'Remove attachment')!;
        await remove.trigger('click');
        await vi.waitFor(() => expect(sendButton(wrapper).element.disabled).toBe(false));
        expect(wrapper.text()).toContain('look at this');
    });

    it('never carries an agent draft into an ordinary chat, and brings it back', async () => {
        const { wrapper } = mountComposer();
        await flushPromises();
        await type(wrapper, 'agent only words');
        await wrapper.setProps({ threadId: 'ordinary-thread' });
        await flushPromises();
        await vi.waitFor(() => expect(wrapper.text()).not.toContain('agent only words'));
        expect(JSON.stringify(useWorkspaceTabDrafts().read('tab-1') ?? null)).not.toContain('agent only words');
        await wrapper.setProps({ threadId: THREAD });
        await flushPromises();
        await vi.waitFor(() => expect(wrapper.text()).toContain('agent only words'));
    });
});

/** Everything this device has persisted, as text. */
async function stored() {
    const db = getDb();
    const rows = await Promise.all(db.tables.map((table) => table.toArray()));
    return JSON.stringify([rows, { ...localStorage }, { ...sessionStorage }]);
}

describe('hosted isolation after a reload', () => {
    it('fails closed on the id prefix alone: no model, storage or plugin sees anything', async () => {
        // A fresh hosted page: no connector, and this id has never been seen.
        const reloaded = 'or3-agent-7f1f0d0a-1c55-4a7e-9c3e-0d3b2f9a1e10';
        setAgentSession(createAgentSession({ transport: null }));
        expect(isAgentThreadId(reloaded)).toBe(true);
        expect(isAgentThreadId('ordinary-thread')).toBe(false);

        const { wrapper, onSend } = mountComposer({ threadId: reloaded });
        await flushPromises();
        await type(wrapper, 'secret after reload');
        await vi.waitFor(() => expect(wrapper.text()).toContain('local OR3 Chat'));
        expect(sendButton(wrapper).element.disabled).toBe(true);
        const exposed = wrapper.vm.$.exposed as any;
        await expect(exposed.sendText('secret after reload')).resolves.toMatchObject({ status: 'rejected' });
        await expect(programmaticSend(PANE, 'secret after reload')).resolves.toMatchObject({ status: 'rejected' });
        exposed.captureDraft();
        await flushPromises();

        expect(onSend).not.toHaveBeenCalled();
        // Only the app's own settings reads; no composer, editor or send hook.
        expect(plugin.hooks.filter((name) => !name.startsWith('db.kv.'))).toEqual([]);
        expect(wrapper.text()).not.toContain('Spy');
        expect(wrapper.find('.model-selector').exists()).toBe(false);
        expect(JSON.stringify(useWorkspaceTabDrafts().read('tab-1') ?? null)).not.toContain('secret');
        wrapper.unmount();
        await flushPromises();
        expect(await stored()).not.toContain('secret after reload');
    });

    it('cannot be turned into a trusted client at runtime', () => {
        const page = window as unknown as Record<string, unknown>;
        page.__OR3_AGENT_TRUSTED_CLIENT__ = true;
        page.__OR3_TRUSTED_AGENT_CLIENT__ = true;
        expect(window.location.hostname).toBe('localhost');
        expect(isTrustedAgentClient()).toBe(false);
        delete page.__OR3_AGENT_TRUSTED_CLIENT__;
        delete page.__OR3_TRUSTED_AGENT_CLIENT__;
    });
});

describe('agent draft cleanup', () => {
    const Composer = {
        setup() {
            useAgentComposer({
                threadId: () => THREAD,
                read: () => ({ text: '', attachments: [], largeTexts: [] }),
                write: () => {},
                maxFiles: 5,
                largePasteWords: 600,
                notify: () => {},
            });
            return () => null;
        },
    };

    it('leaves no listener behind when composers unmount, and still frees previews', () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        for (let index = 0; index < 3; index += 1) mount(Composer).unmount();
        session.setDraft(THREAD, { text: 'x', attachments: [{ url: 'blob:preview' }], largeTexts: [] });
        session.disconnect('logout');
        // One release for one preview, however many composers came and went.
        expect(revoke.mock.calls).toEqual([['blob:preview']]);
        revoke.mockRestore();
    });
});
