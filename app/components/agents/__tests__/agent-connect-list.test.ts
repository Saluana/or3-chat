/** Several agents of one product in the Add agent dialog, against a made-up connector. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import AgentConnectDialog from '../AgentConnectDialog.vue';
import { agentBinding, agentThread, fakeConnector } from '../../../composables/agents/__tests__/fake-connector';
import { AgentRequestError } from '../../../composables/agents/agentTransport';
import { createAgentSession, setAgentSession } from '../../../composables/agents/useAgentSession';
import type { DetectedAgentCard } from '~~/shared/agents/types';

enableAutoUnmount(afterEach);
afterEach(() => setAgentSession(null));

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
vi.mock('~/composables/agents/useAgentAccess', async () => {
    const { ref } = await import('vue');
    return { useAgentAccess: () => ({ visible: ref(true), userEnabled: ref(true), setUserEnabled: vi.fn() }) };
});
vi.mock('~/components/ui/AppModal.vue', () => ({
    default: { props: ['open', 'title'], template: '<div v-if="open"><h2>{{ title }}</h2><slot /></div>' },
}));

const card = (patch: Partial<DetectedAgentCard> = {}): DetectedAgentCard => ({
    agentKey: 'openclaw', profileId: 'default', profileLabel: 'Default profile', displayName: 'OpenClaw', hostName: 'Office Mac', status: 'ready',
    workingDirectory: { path: '/Users/x/.or3/agent-workspace', isDefaultSafeDir: true, hostConfirmed: false, accessScopeLabel: '' },
    billingAccountSummary: '', dataDestinationSummary: '', effectiveAccessSummary: '', ...patch,
});
const research = card({ profileId: 'default/research', agentName: 'Research', avatar: 'data:image/png;base64,AAAA' });
const writer = card({ profileId: 'default/writer', agentName: 'Writer' });
const three = [card(), research, writer];

/** Answers each connect when told to, and remembers what was added. */
async function open(catalog: DetectedAgentCard[], bindings = [] as ReturnType<typeof agentBinding>[]) {
    const connector = fakeConnector();
    Object.assign(connector.snapshot, { catalog, bindings, threads: [] });
    const refused = new Map<string, string>();
    const gates: (() => void)[] = [];
    const slow = { on: false, most: 0, now: 0 };
    connector.on('POST /api/bindings', async body => {
        const { agentKey, profileId } = body as { agentKey: string; profileId: string };
        slow.most = Math.max(slow.most, ++slow.now);
        if (slow.on) await new Promise<void>(resolve => gates.push(resolve));
        slow.now--;
        if (refused.has(profileId)) throw new AgentRequestError(409, refused.get(profileId));
        const found = catalog.find(item => item.agentKey === agentKey && item.profileId === profileId)!;
        const binding = agentBinding({ id: `b-${profileId}`, agentKey, profileId, displayName: found.agentName ?? found.displayName, avatar: found.avatar });
        connector.snapshot.bindings.push(binding);
        return { binding };
    });
    connector.on('POST /api/threads', body => {
        const thread = agentThread({ id: 'thread-new', bindingId: (body as { bindingId: string }).bindingId });
        connector.snapshot.threads.push(thread);
        return { thread };
    });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(AgentConnectDialog, {
        props: { open: true }, attachTo: document.body,
        global: { stubs: { USwitch: true, UButton: { template: '<button type="button"><slot /></button>' } } },
    });
    await flushPromises();
    const connects = () => connector.calls.filter(call => call.path === '/api/bindings').map(call => call.body!.profileId);
    return { connector, session, wrapper, refused, slow, gates, connects,
        titles: () => wrapper.findAll('h3').map(item => item.text()),
        picks: () => wrapper.findAll('[data-pick]').map(item => item.get('.connect-group__name').text()),
        boxes: () => wrapper.findAll<HTMLInputElement>('[data-pick] input'),
        add: () => wrapper.get('[data-add-agents]'),
        submit: async () => { await wrapper.get('form').trigger('submit'); await flushPromises(); } };
}

describe('several agents of one product', () => {
    it('shows a distinct product logo for each local provider in Add agent', async () => {
        const view = await open([card(), card({ agentKey: 'codex', displayName: 'Codex' }), card({ agentKey: 'hermes', displayName: 'Hermes' })]);
        expect(view.wrapper.findAll('[data-provider-logo] .local')).toHaveLength(3);
        expect(view.wrapper.findAll('[data-provider-logo]').map(el => el.attributes('data-provider-logo'))).toEqual(['openclaw', 'codex', 'hermes']);
        expect(view.wrapper.find('.agent-avatar').exists()).toBe(false);
    });
    it('shows progress on the agent being connected and blocks duplicate connection attempts', async () => {
        const view = await open([card(), card({ agentKey: 'codex', displayName: 'Codex' })]);
        view.slow.on = true;
        const buttons = view.wrapper.findAll('[data-connect]');
        await buttons[0]!.trigger('click');
        expect(buttons[0]!.attributes('loading')).toBe('true');
        expect(buttons[1]!.attributes('loading')).not.toBe('true');
        expect(buttons[1]!.attributes('disabled')).toBeDefined();
        view.gates.shift()!();
        await flushPromises();
        expect(buttons[1]!.attributes('disabled')).toBeUndefined();
    });

    it('offers individual agents first and lets the user select a subset', async () => {
        const view = await open(three);
        expect(view.titles()).toEqual(['OpenClaw']);
        expect(view.wrapper.text()).toContain('3 agents');
        const button = view.wrapper.get<HTMLElement>('[data-open-list]');
        button.element.focus();
        await button.trigger('click');
        await flushPromises();
        expect(button.attributes('aria-expanded')).toBe('true');
        expect(button.attributes('aria-controls')).toBe(view.wrapper.get('form').attributes('id'));
        expect(view.picks()).toEqual(['OpenClaw', 'Research', 'Writer']);
        expect(view.boxes()).toHaveLength(0);
        expect(document.activeElement).toBe(view.wrapper.get('[data-pick]').element);
        expect(view.add().text()).toBe('Add all (3)');
        await view.wrapper.get('[data-select-multiple]').trigger('click');
        await flushPromises();
        expect(view.boxes().every(box => !box.element.checked)).toBe(true);
        expect(document.activeElement).toBe(view.boxes()[0]!.element);
        expect(view.wrapper.findAll('[data-pick] img')).toHaveLength(1);
        expect(view.wrapper.findAll('[data-pick] [data-provider-logo="openclaw"]')).toHaveLength(2);
        await view.boxes()[1]!.setValue(true);
        expect(view.add().text()).toBe('Add Research');
        await view.boxes()[1]!.setValue(false);
        expect(view.add().attributes('disabled')).toBeDefined();
        await view.submit();
        expect(view.connects()).toEqual([]);
        // Escape closes the list and gives the keyboard back.
        view.boxes()[0]!.element.focus();
        await view.wrapper.get('form').trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(view.wrapper.find('form').exists()).toBe(false);
        expect(button.attributes('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(view.wrapper.get('[data-open-list]').element);
    });

    it('adds them without moving anything, then shows each as a row to open', async () => {
        const view = await open(three);
        await view.wrapper.get('[data-open-list]').trigger('click');
        view.slow.on = true;
        await view.submit();
        view.gates.shift()!();
        await flushPromises();
        await view.session.refresh();
        await flushPromises();
        // One is connected already, but the list keeps every row until all have answered.
        expect(view.picks()).toHaveLength(3);
        expect(view.titles()).toEqual(['OpenClaw']);
        expect(view.wrapper.findAll('[data-pick]:disabled')).toHaveLength(3);
        expect(view.wrapper.get('[role=status]').text()).toBe('Adding 3 agents…');
        view.gates.splice(0).forEach(go => go());
        await flushPromises();
        expect(view.titles()).toEqual(['OpenClaw', 'Research', 'Writer']);
        expect(view.wrapper.find('form').exists()).toBe(false);
        expect(view.wrapper.get('[role=status]').text()).toBe('Added 3 agents.');
        expect(view.wrapper.emitted('open-thread')).toBeUndefined();
        expect(document.activeElement?.getAttribute('aria-label')).toBe('Open chat with OpenClaw');
        await view.wrapper.findAll('article')[1]!.findAll('button').at(-1)!.trigger('click');
        await flushPromises();
        expect(view.wrapper.emitted('open-thread')).toEqual([['thread-new']]);
    });

    it('opens the chat when only one is added', async () => {
        const view = await open(three);
        await view.wrapper.get('[data-open-list]').trigger('click');
        await view.wrapper.get('button[aria-label="Connect Research"]').trigger('click');
        await flushPromises();
        expect(view.connects()).toEqual(['default/research']);
        expect(view.wrapper.emitted('open-thread')).toEqual([['thread-new']]);
        expect(view.connector.snapshot.threads[0]!.bindingId).toBe('b-default/research');
    });

    it('keeps what worked and leaves only the failed ones to try again', async () => {
        const view = await open(three);
        view.refused.set('default/writer', 'agent_offline');
        await view.wrapper.get('[data-open-list]').trigger('click');
        await view.submit();
        expect(view.titles()).toEqual(['OpenClaw', 'Research', '1 more in OpenClaw']);
        expect(view.picks()).toEqual(['Writer']);
        expect(view.wrapper.get('[data-pick]').text()).toContain('It’s offline. Start it, then try again.');
        expect(view.add().text()).toBe('Try again');
        expect(document.activeElement).toBe(view.add().element);
        view.refused.clear();
        await view.submit();
        expect(view.titles()).toEqual(['OpenClaw', 'Research', 'Writer']);
        expect(view.wrapper.emitted('open-thread')).toBeUndefined();
    });

    it('goes a few at a time, and unticks a long list with one press', async () => {
        const many = Array.from({ length: 64 }, (_, index) => card({ profileId: `default/a${index}`, agentName: `Agent ${index}` }));
        const view = await open(many);
        await view.wrapper.get('[data-open-list]').trigger('click');
        await view.wrapper.get('[data-select-multiple]').trigger('click');
        await view.wrapper.get('[data-tick-all]').trigger('click');
        expect(view.boxes().every(box => box.element.checked)).toBe(true);
        await view.wrapper.get('[data-tick-all]').trigger('click');
        expect(view.boxes().some(box => box.element.checked)).toBe(false);
        expect(view.wrapper.get('[data-tick-all]').text()).toBe('Select all');
        await view.wrapper.get('[data-tick-all]').trigger('click');
        expect(view.add().text()).toBe('Add 64 agents');
        await view.submit();
        await vi.waitFor(() => expect(view.connector.snapshot.bindings).toHaveLength(64));
        expect(view.slow.most).toBeLessThanOrEqual(4);
        expect(new Set(view.connects()).size).toBe(64);
    });

    it('offers one made later, and never adds it by itself', async () => {
        const catalog = [card()];
        const view = await open(catalog, [agentBinding({ id: 'claw', agentKey: 'openclaw', displayName: 'OpenClaw' })]);
        expect(view.titles()).toEqual(['OpenClaw']);
        catalog.push(research, writer);
        await view.wrapper.setProps({ open: false });
        await view.wrapper.setProps({ open: true });
        expect(view.titles()).toEqual(['OpenClaw']);
        await flushPromises();
        expect(view.titles()).toEqual(['OpenClaw', '2 more in OpenClaw']);
        expect(view.connects()).toEqual([]);
        await view.wrapper.get('[data-open-list]').trigger('click');
        expect(view.picks()).toEqual(['Research', 'Writer']);
        expect(view.add().text()).toBe('Add all (2)');
    });

    it('shows one that isn’t ready with its own button and no tick box', async () => {
        const hermes = (profileId: string, patch = {}) => card({ agentKey: 'hermes', displayName: 'Hermes', profileId, profileLabel: profileId, ...patch });
        const catalog = [hermes('default'), hermes('home'), hermes('work', {
            status: 'missing_prerequisite', recoveryAction: { kind: 'sign_in', label: 'Sign in', instructions: '', methodId: 'browser', requiresConfirmation: true },
        })];
        const view = await open(catalog);
        await view.wrapper.get('[data-open-list]').trigger('click');
        expect(view.picks()).toEqual(['Hermes', 'Hermes · home']);
        expect(view.add().text()).toBe('Add all (2)');
        const waiting = view.wrapper.get('form article');
        expect(waiting.get('h3').text()).toBe('Hermes · work');
        expect(waiting.find('input').exists()).toBe(false);
        view.connector.on('POST /api/sign-in', () => { Object.assign(catalog[2]!, { status: 'ready', recoveryAction: undefined }); return { ok: true }; });
        await waiting.get('[data-sign-in]').trigger('click');
        await flushPromises();
        expect(view.connector.calls.find(call => call.path === '/api/sign-in')!.body).toEqual({ agentKey: 'hermes', profileId: 'work' });
        expect(view.picks()).toEqual(['Hermes', 'Hermes · home', 'Hermes · work']);
        expect(view.add().text()).toBe('Add all (3)');
    });

    it('keeps the order of the products while agents are added', async () => {
        const view = await open([...three, card({ agentKey: 'codex', displayName: 'Codex' })]);
        await view.wrapper.get('[data-open-list]').trigger('click');
        await view.submit();
        expect(view.titles()).toEqual(['OpenClaw', 'Research', 'Writer', 'Codex']);
    });
});
