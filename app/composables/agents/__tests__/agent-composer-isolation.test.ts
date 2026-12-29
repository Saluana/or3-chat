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
import { agentClientKind } from '../agentTransport';
import { getDb } from '~/db/client';
import { THREAD, approvalRequest, fakeConnector } from './fake-connector';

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
    it('sends a native retry only after the user confirms', async () => {
        const { wrapper } = mountComposer();
        await flushPromises();
        const api = wrapper.vm.$.exposed as { reviewAgentRetry: () => void };
        api.reviewAgentRetry();
        await flushPromises();
        expect(wrapper.text()).not.toContain('Run /retry');
        session.state.modelCatalogs[THREAD] = { models: [], commands: [{ name: 'retry', description: 'Retry' }] };
        api.reviewAgentRetry();
        await flushPromises();
        expect(connector.sends()).toHaveLength(0);
        await wrapper.get('[role="alert"] button:last-child').trigger('click');
        await vi.waitFor(() => expect(connector.sends()).toHaveLength(1));
        expect(connector.sends()[0]?.body?.text).toBe('/retry');
        wrapper.unmount();
    });

    it('cancels a retry and keeps existing drafts intact', async () => {
        const { wrapper } = mountComposer();
        await flushPromises();
        session.state.modelCatalogs[THREAD] = { models: [], commands: [{ name: 'retry', description: 'Retry' }] };
        const api = wrapper.vm.$.exposed as { reviewAgentRetry: () => void };
        api.reviewAgentRetry();
        await flushPromises();
        expect(connector.sends()).toHaveLength(0);
        expect(wrapper.text()).toContain('Run /retry');
        await wrapper.get('[role="alert"] button').trigger('click');
        await type(wrapper, 'Keep this draft');
        api.reviewAgentRetry();
        await flushPromises();
        expect(wrapper.text()).not.toContain('Run /retry');
        expect(wrapper.get('.ProseMirror').text()).toBe('Keep this draft');
        expect(connector.sends()).toHaveLength(0);
        wrapper.unmount();
    });

    it('sends without any OR3 model, past every plugin, and stores nothing', async () => {
        const { wrapper, onSend } = mountComposer();
        await flushPromises();
        await type(wrapper, 'my private plan');
        await flushPromises();
        expect(session.draft(THREAD)?.text).toBe('my private plan');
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
        expect(session.draft(THREAD)).toBeUndefined();
        expect(plugin.hooks).toEqual([]);
        expect(onSend).not.toHaveBeenCalled();
        expect(wrapper.emitted('send')).toBeUndefined();
        expect(wrapper.emitted('agent-send')?.[0]?.[0]).toEqual({ threadId: THREAD, requestId: 'server-1' });
        expect(wrapper.text()).not.toContain('Spy');
        expect(wrapper.find('.model-selector').exists()).toBe(false);
        expect(JSON.stringify(useWorkspaceTabDrafts().read('tab-1') ?? null)).not.toContain('private plan');
        expect(JSON.stringify({ ...localStorage })).not.toContain('private plan');
    });

    it('swaps Stop for Send while typing, restores Stop after queueing and edits a queued message without touching the draft', async () => {
        const { wrapper } = mountComposer();
        await session.sendMessage(THREAD, { text: 'First' });
        await flushPromises();
        expect(wrapper.find('[aria-label="Stop generation"]').exists()).toBe(true);
        await type(wrapper, 'second thought');
        expect(wrapper.find('[aria-label="Stop generation"]').exists()).toBe(false);
        await wrapper.get('[aria-label="Send after this reply"]').trigger('click');
        await flushPromises();
        expect(connector.sends()).toHaveLength(1);
        expect(wrapper.find('[aria-label="Stop generation"]').exists()).toBe(true);
        expect(wrapper.find('[aria-label="Send after this reply"]').exists()).toBe(false);
        expect(wrapper.get('.agent-queue__text').text()).toBe('second thought');
        await type(wrapper, 'my new draft');
        const originalId = session.state.queue[THREAD]![0]!.id;
        for (const action of ['Cancel', 'Save']) {
            await wrapper.get('[aria-label="Edit queued message"]').trigger('click');
            await flushPromises();
            const editor = wrapper.get<HTMLTextAreaElement>('[aria-label="Queued message"]');
            expect(editor.element.value).toBe('second thought');
            await editor.setValue('updated');
            await wrapper.findAll('.agent-queue button').find(b => b.text() === action)!.trigger('click');
            await flushPromises();
            expect(wrapper.get('.agent-queue__text').text()).toBe(action === 'Cancel' ? 'second thought' : 'updated');
            expect(session.state.queue[THREAD]![0]!.id).toBe(originalId);
            expect(wrapper.get('.ProseMirror').text()).toBe('my new draft');
        }
        expect(connector.calls.some(call => call.method === 'DELETE')).toBe(false);
        expect(plugin.hooks).toEqual([]);
    });

    it('explains an unsupported attachment, keeps the text, and removes only the file', async () => {
        const { wrapper } = mountComposer();
        await flushPromises();
        await type(wrapper, 'look at this');
        // Lazy controls may mount after the editor. Wait for their catalog POST
        // before counting requests caused by selecting the file.
        await vi.waitFor(() => expect(connector.calls.some(
            c => c.method === 'POST' && c.path === `/api/threads/${THREAD}/models`
        )).toBe(true));
        const beforeAttachment = connector.calls.length;
        const input = wrapper.get<HTMLInputElement>('[data-agent-file-input]');
        const file = new File(['x'], 'photo.png', { type: 'image/png' });
        Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        await input.trigger('change');
        await vi.waitFor(() => expect(wrapper.text()).toContain('Attachment can’t be sent'));
        expect(wrapper.find('.agent-banner button').exists()).toBe(false);
        expect(sendButton(wrapper).element.disabled).toBe(true);
        expect(connector.calls.slice(beforeAttachment).some((c) => c.method === 'POST')).toBe(false);

        await wrapper.get('[aria-label="Remove image"]').trigger('click');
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

describe('typed permission replies', () => {
    const decisions = () => connector.calls.filter(call => call.path.endsWith('/resolve'));
    async function open(...requests: ReturnType<typeof approvalRequest>[]) {
        const mounted = mountComposer();
        await flushPromises();
        session.state.approvals = requests;
        await flushPromises();
        return mounted.wrapper;
    }
    async function submit(wrapper: ReturnType<typeof mountComposer>['wrapper']) {
        await sendButton(wrapper).trigger('click');
        await flushPromises();
    }

    it.each([['Yes!', 'yes', 'allowed_once'], ['no thanks', 'no', 'denied']])('takes "%s" as the answer and sends the agent nothing', async (text, optionId, status) => {
        const wrapper = await open(approvalRequest());
        await type(wrapper, text);
        await submit(wrapper);
        expect(decisions()).toHaveLength(1);
        expect(decisions()[0]!.body).toMatchObject({ optionId, target: '/tmp/scratch' });
        expect(session.state.approvals[0]!.status).toBe(status);
        expect(connector.sends()).toHaveLength(0);
        expect(connector.calls.some(call => call.path.endsWith('/queue'))).toBe(false);
        expect(wrapper.get('.ProseMirror').text()).toBe('');
    });

    it('never lets words typed before the request appeared approve it unseen', async () => {
        const wrapper = await open();
        await type(wrapper, 'ok');
        session.state.approvals = [approvalRequest()];
        await flushPromises();
        await submit(wrapper);
        expect(decisions()).toHaveLength(0);
        expect(connector.sends()).toHaveLength(0);
        expect(wrapper.get('.ProseMirror').text()).toBe('ok');
        await submit(wrapper);
        expect(decisions()).toHaveLength(1);
    });

    it('does not approve a request that is scrolled out of view', async () => {
        const wrapper = await open(approvalRequest());
        const showRequest = vi.fn(() => false);
        await wrapper.setProps({ showRequest });
        await type(wrapper, 'yes');
        await submit(wrapper);
        expect(showRequest).toHaveBeenCalledWith('approval-1');
        expect(decisions()).toHaveLength(0);
        expect(connector.sends()).toHaveLength(0);
        showRequest.mockReturnValue(true);
        await submit(wrapper);
        expect(decisions()).toHaveLength(1);
    });

    it.each([
        ['two requests', [approvalRequest(), approvalRequest({ approvalId: 'approval-2' })]],
        ['a question it could answer instead', [approvalRequest(), approvalRequest({
            approvalId: 'question', kind: 'question', options: [{ id: 'a', label: 'Yes', kind: 'answer' }],
        })]],
    ])('leaves %s to the buttons', async (_name, requests) => {
        const wrapper = await open(...requests);
        await type(wrapper, 'yes');
        await submit(wrapper);
        expect(decisions()).toHaveLength(0);
        expect(connector.sends()).toHaveLength(0);
        expect(wrapper.get('.ProseMirror').text()).toBe('yes');
    });

    it('sends anything longer to the agent, and gives the words back when the answer fails', async () => {
        const wrapper = await open(approvalRequest());
        await type(wrapper, 'yes but use the other folder');
        await submit(wrapper);
        expect(decisions()).toHaveLength(0);
        expect(connector.sends()).toHaveLength(1);
        connector.on('POST /api/approvals/approval-1/resolve', () => { throw new Error('offline'); });
        await type(wrapper, 'yes');
        await submit(wrapper);
        expect(wrapper.get('.ProseMirror').text()).toBe('yes');
        expect(connector.sends()).toHaveLength(1);
    });
});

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
        expect(agentClientKind()).toBe('none');
        delete page.__OR3_AGENT_TRUSTED_CLIENT__;
        delete page.__OR3_TRUSTED_AGENT_CLIENT__;
    });
});

describe('agent draft cleanup', () => {
    it.each(['unsupported type', 'combined size'])('keeps valid files when removing a file for %s', async reason => {
        const rules = session.state.bindings[0]!.capabilities.attachments;
        Object.assign(rules, { supported: true, maxBytes: 5, allowedMimeTypes: ['image/png'] });
        const { wrapper } = mountComposer();
        await type(wrapper, 'Keep this');
        const input = wrapper.get<HTMLInputElement>('[data-agent-file-input]');
        const good = new File(['ok'], 'screenshot', { type: 'image/png' });
        const extra = reason === 'unsupported type'
            ? new File(['bad'], 'screenshot', { type: 'image/webp' })
            : new File(['four'], 'second.png', { type: 'image/png' });
        vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        Object.defineProperty(input.element, 'files', { value: [good, extra], configurable: true });
        await input.trigger('change');
        await vi.waitFor(() => expect(wrapper.find('.agent-banner').exists()).toBe(true));
        expect(wrapper.find('.agent-banner button').exists()).toBe(false);
        if (reason === 'combined size')
            expect(wrapper.get('.agent-banner__detail').text()).toBe('Attachments for Hermes must total 1 KB or less.');
        await wrapper.findAll('[aria-label="Remove image"]')[1]!.trigger('click');
        await vi.waitFor(() => expect(wrapper.find('.agent-banner').exists()).toBe(false));
        expect(wrapper.findAll('.chat-input-attachment-image').map(img => img.attributes('src'))).toEqual(['blob:first']);
        expect(wrapper.text()).toContain('Keep this');
        expect(sendButton(wrapper).element.disabled).toBe(false);
    });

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

    it.each(['', 'New draft'])('saves a rejected send after unmount in front of "%s"', async newer => {
        let reject!: (result: { outcome: 'rejected' }) => void;
        vi.spyOn(session, 'sendMessage').mockImplementation(() => new Promise(resolve => { reject = resolve; }));
        let send!: ReturnType<typeof useAgentComposer>['send'];
        const wrapper = mount({
            setup() {
                let text = 'Recover me';
                send = useAgentComposer({
                    threadId: () => THREAD, read: () => ({ text, attachments: [], largeTexts: [] }),
                    write: draft => { text = draft.text; }, maxFiles: 5, largePasteWords: 600, notify: vi.fn(),
                }).send;
                return () => null;
            },
        });
        const pending = send();
        wrapper.unmount();
        if (newer) session.setDraft(THREAD, { text: newer, attachments: [], largeTexts: [] });
        reject({ outcome: 'rejected' });
        await pending;
        expect(session.draft(THREAD)?.text).toBe(newer ? `Recover me\n\n${newer}` : 'Recover me');
    });

    it.each(['', 'New text'])('returns a rejected send to a reopened composer containing "%s"', async typed => {
        let reject!: (result: { outcome: 'rejected' }) => void;
        vi.spyOn(session, 'sendMessage').mockImplementation(() => new Promise(resolve => { reject = resolve; }));
        const open = (text: string) => {
            let composer!: ReturnType<typeof useAgentComposer>;
            const wrapper = mount({
                setup() {
                    composer = useAgentComposer({
                        threadId: () => THREAD, read: () => ({ text, attachments: [], largeTexts: [] }),
                        write: draft => { text = draft.text; }, maxFiles: 5, largePasteWords: 600, notify: vi.fn(),
                    });
                    return () => null;
                },
            });
            return { wrapper, composer, text: () => text };
        };
        const first = open('Recover me');
        const pending = first.composer.send();
        first.wrapper.unmount();
        const second = open(typed);
        reject({ outcome: 'rejected' });
        await pending;
        await flushPromises();
        expect(second.text()).toBe(typed ? `Recover me\n\n${typed}` : 'Recover me');
        second.wrapper.unmount();
    });

    it('keeps both a rejected message and what was typed after it, and can undo a removal', async () => {
        let reject!: (result: { outcome: 'rejected' }) => void;
        vi.spyOn(session, 'sendMessage').mockImplementation(() => new Promise(resolve => { reject = resolve; }));
        const focus = vi.fn();
        let text = 'First thought';
        let composer!: ReturnType<typeof useAgentComposer>;
        const wrapper = mount({ setup() {
            composer = useAgentComposer({ threadId: () => THREAD, read: () => ({ text, attachments: [], largeTexts: [] }),
                write: draft => { text = draft.text; }, maxFiles: 5, largePasteWords: 600, notify: vi.fn(), focus });
            return () => null;
        } });
        const pending = composer.send();
        text = 'Second thought';
        reject({ outcome: 'rejected' });
        await pending;
        expect(text).toBe('First thought\n\nSecond thought');
        expect(focus).not.toHaveBeenCalled();
        text = '';
        vi.spyOn(session, 'takeQueued').mockResolvedValue({ ok: true, text: 'Queued', files: [] });
        const undo = await composer.removeQueued('q');
        expect(text).toBe('');
        undo!();
        expect([text, focus.mock.calls.length]).toEqual(['Queued', 1]);
        await composer.editQueued('q');
        expect([text, focus.mock.calls.length]).toEqual(['Queued', 1]);
        wrapper.unmount();
    });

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
