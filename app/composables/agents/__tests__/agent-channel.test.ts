/** An OpenClaw channel gets the same controls as other agents, but only those its plugin supports. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import AgentComposerControls from '~/components/agents/AgentComposerControls.vue';
import { agentCommandWarning } from '~~/shared/agents/commands';
import type { AgentBinding } from '~~/shared/agents/types';
import type { AgentModelCatalog } from '~~/packages/agent-connector/src/contracts';
import { AgentRequestError } from '../agentTransport';
import { useAgentComposer, type AgentComposerDraft } from '../useAgentComposer';
import { createAgentSession, setAgentSession } from '../useAgentSession';
import { THREAD, agentBinding, fakeConnector } from './fake-connector';

vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
enableAutoUnmount(afterEach);
beforeEach(() => { vi.stubGlobal('useToast', () => ({ add: vi.fn() })); });
afterEach(() => {
    setAgentSession(null);
    vi.unstubAllGlobals();
});

const TYPES = ['image/png', 'text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/pdf'];
function channel(supported: boolean, patch: Partial<AgentBinding> = {}) {
    const binding = agentBinding({ protocol: 'channel', agentKey: 'openclaw', displayName: 'OpenClaw', ...patch });
    Object.assign(binding.capabilities, {
        streaming: supported, cancellation: supported, questions: supported, modelSelection: supported,
        attachments: supported ? { supported, maxBytes: 5 * 1024 * 1024, allowedMimeTypes: TYPES } : { supported },
    });
    return binding;
}
const models = `POST /api/threads/${THREAD}/models`;
const messages = `POST /api/threads/${THREAD}/messages`;
const catalog = (current = 'fast'): AgentModelCatalog => ({
    models: [{ id: 'fast', label: 'Fast' }, { id: 'deep', label: 'Deep' }], currentModelId: current,
    effort: { current: 'low', options: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] },
    commands: [{ name: 'model', description: 'Change the model' }, { name: 'compact', description: 'Shorten context' }],
});

/** The composer's own logic with its controls on screen, without the editor. */
async function open(binding: AgentBinding, reply: () => unknown = () => catalog()) {
    const connector = fakeConnector({ binding });
    connector.on(models, reply);
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const threadId = ref<string>(THREAD);
    const draft = ref<AgentComposerDraft>({ text: '', attachments: [], largeTexts: [] });
    const notify = vi.fn();
    let composer!: ReturnType<typeof useAgentComposer>;
    const wrapper = mount({
        components: { AgentComposerControls },
        setup() {
            composer = useAgentComposer({
                threadId: () => threadId.value, read: () => draft.value, write: value => { draft.value = value; },
                maxFiles: 5, largePasteWords: 600, notify,
            });
            return { composer, THREAD };
        },
        template: '<AgentComposerControls :controller="composer" :thread-id="THREAD" />',
    }, { global: { stubs: {
        UPopover: { template: '<div><slot /></div>' }, UIcon: true, ChatModelMenu: true,
        UButton: { template: '<button><slot /></button>' },
    } } });
    await vi.dynamicImportSettled();
    await flushPromises();
    let seq = 10;
    const turn = async (state: string, patch: object = {}) => {
        connector.emit({ threadId: THREAD, bindingId: binding.id, requestId: 'server-1', timestamp: 2, eventId: `e${++seq}`, seq,
            type: 'turn.state', state, ...patch });
        await flushPromises();
    };
    const send = async (text: string) => {
        draft.value = { ...draft.value, text };
        const result = await composer.send();
        await flushPromises();
        return result;
    };
    const reads = () => connector.calls.filter(call => call.path.endsWith('/models')).length;
    return { connector, session, threadId, draft, notify, composer, wrapper, turn, send, reads };
}

describe('an OpenClaw channel', () => {
    it('offers its models, commands, Stop and files once the plugin supports them', async () => {
        const { composer, wrapper, session, connector, turn, send, reads } = await open(channel(true));
        expect(wrapper.get('[data-agent-model]').text()).toContain('Fast');
        expect(composer.commands.value?.map(command => command.name)).toEqual(['model', 'compact']);
        expect(composer.fileTypes.value.split(',')).toEqual(expect.arrayContaining(['image/png', 'application/pdf', '.txt']));
        expect(await session.sessionModels(THREAD, { modelId: 'deep' })).toEqual({ ok: true });
        expect(connector.calls.at(-1)?.body).toMatchObject({ modelId: 'deep', bindingGeneration: 1 });

        // Commands such as /model change what the picker shows, so it is read again after each turn.
        const before = reads();
        connector.on(models, () => catalog('deep'));
        await send('/model deep');
        expect(composer.pendingCommand.value).toBeNull();
        expect(composer.showStop.value).toBe(true);
        await turn('completed');
        expect(composer.showStop.value).toBe(false);
        expect(reads()).toBe(before + 1);
        expect(wrapper.get('[data-agent-model]').text()).toContain('Deep');
    });

    it('stays as it was with an older plugin', async () => {
        const { composer, wrapper, session, send, reads } = await open(channel(false));
        expect(wrapper.find('button').exists()).toBe(false);
        expect(wrapper.text()).toBe('');
        expect(reads()).toBe(0);
        expect(await session.sessionModels(THREAD)).toEqual({ ok: false, error: '' });
        expect(composer.commands.value).toBeUndefined();
        expect(composer.fileTypes.value).toBe('.txt,.md,.csv,.json,.log');
        await send('/compact');
        expect(composer.pendingCommand.value).toBeNull();
        expect(composer.working.value).toBe(true);
        expect(composer.showStop.value).toBe(false);
        expect(composer.banner.value).toBeNull();
    });

    it('can be written to while its settings load, and when they cannot', async () => {
        let finish!: (value: unknown) => void;
        const pending = new Promise(resolve => { finish = resolve; });
        const { composer, wrapper, connector, send, session } = await open(channel(true), () => pending);
        expect(composer.blocked.value).toBe(false);
        // Another pane asks for the same thing, so it waits quietly.
        expect(await session.sessionModels(THREAD)).toEqual({ ok: false, error: '' });
        finish(Promise.reject(new AgentRequestError(502)));
        await flushPromises();
        expect(wrapper.get('button').text()).toBe('Models');
        expect(composer.banner.value).toBeNull();
        expect(await send('Hello')).toMatchObject({ status: 'accepted' });
        expect(connector.sends()).toHaveLength(1);
    });

    it('asks before compacting, but not before a change that only affects this chat', async () => {
        expect(agentCommandWarning('model', true, true)).toBeUndefined();
        expect(agentCommandWarning('think', true, true)).toBeUndefined();
        expect(agentCommandWarning('model', true)).toBeTruthy();
        const { composer, connector, send } = await open(channel(true));
        await send('/compact');
        expect(composer.pendingCommand.value?.name).toBe('compact');
        expect(connector.sends()).toHaveLength(0);
        await composer.send(true);
        expect(connector.sends()).toHaveLength(1);
    });

    it('gives a refused command back, whether the refusal comes at once or after sending', async () => {
        const { composer, connector, draft, session, send, turn } = await open(channel(true));
        connector.on(messages, () => { throw new AgentRequestError(422, 'text_command_blocked'); });
        await send('/config set x');
        expect(draft.value.text).toBe('/config set x');
        expect(composer.banner.value).toMatchObject({ kind: 'send_failed', message: expect.stringContaining('can’t be used from OR3') });
        expect(session.state.messages[THREAD]).toEqual([]);

        connector.on(messages, () => ({ turn: { requestId: 'server-1', state: 'dispatched' } }));
        await send('/config set y');
        expect(draft.value.text).toBe('');
        draft.value = { ...draft.value, text: 'Next' };
        await turn('failed', { reason: 'text_command_blocked' });
        expect(draft.value.text).toBe('/config set y\n\nNext');
        expect(composer.banner.value).toBeNull();
        expect(session.state.turns['server-1']?.reason).toContain('can’t be used from OR3');
        // Heard again, for example after reconnecting.
        await turn('failed', { reason: 'text_command_blocked' });
        expect(draft.value.text).toBe('/config set y\n\nNext');
    });

    it('keeps the words of any other failure in the chat only', async () => {
        const { draft, send, turn } = await open(channel(true));
        await send('/status');
        await turn('failed', { reason: 'agent_error' });
        await turn('failed', { reason: 'text_command_blocked' });
        expect(draft.value.text).toBe('');
    });

    it('keeps the draft together until every text import finishes, including a failed one', async () => {
        const { composer, connector, session, draft, notify } = await open(channel(false));
        const hold = vi.spyOn(session, 'holdMessage');
        draft.value.text = 'Use this plan';
        const start = (name: string) => {
            const read = Promise.withResolvers<string>();
            const file = new File(['pending'], name);
            vi.spyOn(file, 'text').mockReturnValue(read.promise);
            return { ...read, done: composer.addFiles([file]) };
        };
        const a = start('plan.md');
        const b = start('notes.txt');
        expect(composer.blocked.value).toBe(true);
        expect(await composer.send()).toEqual({ status: 'rejected', reason: 'busy' });
        composer.sendWhenBack();
        expect(hold).not.toHaveBeenCalled();
        expect(connector.sends()).toHaveLength(0);
        a.resolve('Plan text');
        await a.done;
        expect(composer.readingFiles.value).toBe(true);
        expect(await composer.send()).toEqual({ status: 'rejected', reason: 'busy' });
        b.reject(new Error('Read failed'));
        await b.done;
        expect(notify).toHaveBeenCalledWith('Couldn’t read the file', 'notes.txt');
        expect(composer.blocked.value).toBe(false);
        expect(await composer.send()).toMatchObject({ status: 'accepted' });
        expect(connector.sends()[0]?.body?.text).toBe('Use this plan\n\n[plan.md]\nPlan text');
    });

    it.each(['switch', 'dispose', 'disconnect'])('ignores pending text imports after %s', async mode => {
        const { composer, threadId, session, wrapper, draft, notify } = await open(channel(false));
        const read = Promise.withResolvers<string>();
        const file = new File(['pending'], 'old.md');
        vi.spyOn(file, 'text').mockReturnValue(read.promise);
        const pending = composer.addFiles([file]);
        expect(composer.readingFiles.value).toBe(true);
        if (mode === 'switch') {
            threadId.value = 'other';
            threadId.value = THREAD;
        } else if (mode === 'dispose') wrapper.unmount();
        else session.disconnect();
        expect(composer.readingFiles.value).toBe(false);
        read.resolve('Old content');
        await pending;
        expect(draft.value.largeTexts).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
    });

    it('sends text files as files where the agent opens them, and as text elsewhere', async () => {
        const files = () => [new File(['# Plan'], 'plan.md'), new File(['{}'], 'data.json', { type: 'application/json' })];
        const { composer, connector, draft, send } = await open(channel(true));
        await composer.addFiles(files());
        expect(draft.value.largeTexts).toEqual([]);
        expect(draft.value.attachments.map(({ name, kind, mime }) => [name, kind, mime])).toEqual([
            ['plan.md', 'text', 'text/markdown'], ['data.json', 'text', 'application/json'],
        ]);
        await send('');
        expect(connector.sends()[0]!.body).toMatchObject({ text: '', attachments: [
            { name: 'plan.md', mimeType: 'text/markdown', dataBase64: btoa('# Plan') }, { name: 'data.json' },
        ] });

        for (const binding of [channel(false), agentBinding({ capabilities: channel(true).capabilities })]) {
            const other = await open(binding);
            await other.composer.addFiles(files());
            expect(other.draft.value.attachments).toEqual([]);
            expect(other.draft.value.largeTexts.map(block => block.preview)).toEqual(['plan.md', 'data.json']);
        }
    });

    it('picks up what an updated plugin offers when the agent comes back', async () => {
        const { connector, composer, wrapper } = await open(channel(false, { status: 'offline' }));
        connector.snapshot.bindings = [channel(true)];
        connector.emit({ threadId: THREAD, bindingId: 'binding-1', timestamp: 2, eventId: 'up', seq: 50, type: 'connection.status', status: 'connected' });
        await vi.waitFor(() => expect(wrapper.find('[data-agent-model]').exists()).toBe(true));
        expect(composer.commands.value).toHaveLength(2);
    });
});
