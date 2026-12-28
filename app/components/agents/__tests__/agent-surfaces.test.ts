/** The hosted app's agent surfaces: connection cards and the admin switch. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import AgentConnectCard from '../AgentConnectCard.vue';
import FeaturesPage from '../../../pages/admin/features.vue';
import AgentConnectDialog from '../AgentConnectDialog.vue';
import { fakeConnector } from '../../../composables/agents/__tests__/fake-connector';
import { createAgentSession, setAgentSession } from '../../../composables/agents/useAgentSession';
enableAutoUnmount(afterEach);
afterEach(() => {
    setAgentSession(null);
    vi.unstubAllGlobals();
});

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
let visible = true;
vi.mock('~/composables/agents/useAgentAccess', async () => {
    const { ref } = await import('vue');
    return { useAgentAccess: () => ({ visible: { get value() { return visible; } }, userEnabled: ref(true), setUserEnabled: vi.fn() }) };
});
vi.mock('~/components/ui/AppModal.vue', () => ({
    default: { props: ['open', 'title'], template: '<div v-if="open"><h2>{{ title }}</h2><slot /></div>' },
}));

const stubs = { AdminConfigEditor: true, USwitch: {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template: '<button role="switch" :aria-checked="String(modelValue)" :disabled="disabled" @click="$emit(\'update:modelValue\', !modelValue)" />',
} };

describe('agent connect card', () => {
    const card = {
        agentKey: 'openclaw',
        profileId: 'default',
        profileLabel: 'Default profile',
        displayName: 'OpenClaw',
        hostName: 'Office Mac',
        status: 'ready' as const,
        workingDirectory: {
            path: '/Users/x/.or3/agent-workspace',
            isDefaultSafeDir: true,
            hostConfirmed: false,
            accessScopeLabel: 'Separate OR3 folder',
        },
        billingAccountSummary: 'Your provider',
        dataDestinationSummary: 'Your model provider',
        effectiveAccessSummary: 'Reads and writes files',
    };
    it('does not connect when opened after opting out', async () => {
        const connector = fakeConnector();
        setAgentSession(createAgentSession({ transport: connector.transport }));
        visible = false;
        try {
            const wrapper = mount(AgentConnectDialog, { props: { open: true }, global: { stubs } });
            await flushPromises();
            expect(connector.calls).toEqual([]);
            expect(wrapper.text()).toContain('Turn on Agents');
            // Turning it on once covers the connector too.
            connector.snapshot.host.userEnabled = false;
            connector.snapshot.catalog = [card];
            connector.on('PATCH /api/host/toggles', () => { connector.snapshot.host.userEnabled = true; });
            visible = true;
            await wrapper.get('button').trigger('click');
            await flushPromises();
            await flushPromises();
            expect(connector.calls.filter(call => JSON.stringify(call).includes('toggles'))).toHaveLength(1);
            expect(wrapper.find('[role=switch]').exists()).toBe(false);
        } finally {
            visible = true;
        }
    });
    it('reports a connector opt-in failure once and clears the error on retry', async () => {
        const connector = fakeConnector();
        connector.snapshot.host.userEnabled = false;
        connector.snapshot.catalog = [card];
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        connector.on('PATCH /api/host/toggles', () => { throw Error('unreachable'); });
        const wrapper = mount(AgentConnectDialog, { props: { open: true }, global: { stubs } });
        await wrapper.get('[role=switch]').trigger('click');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t save');
        connector.on('PATCH /api/host/toggles', () => { connector.snapshot.host.userEnabled = true; });
        await wrapper.get('[role=switch]').trigger('click');
        await flushPromises();
        expect(wrapper.find('[role=alert]').exists()).toBe(false);
        expect(session.state.host?.userEnabled).toBe(true);
    });

    it('gives every agent one row with one action, and keeps the technical facts behind Details', async () => {
        const connector = fakeConnector();
        const agent = (agentKey: string, displayName: string, patch = {}) => ({ ...card, agentKey, displayName, versionWarning: 'Untested version.', ...patch });
        connector.snapshot.catalog = [
            agent('simulated', 'Simulated Agent'),
            agent('hermes', 'Hermes'),
            agent('codex', 'Codex', { status: 'missing_prerequisite', prerequisiteHint: 'Codex is not signed in for this profile.',
                recoveryAction: { kind: 'sign_in', label: 'Sign in with Codex', instructions: 'Then return.', requiresConfirmation: true } }),
            agent('openclaw', 'OpenClaw', { workingDirectory: { ...card.workingDirectory, path: '/Users/x/site', isDefaultSafeDir: false } }),
        ];
        connector.snapshot.bindings[0]!.status = 'offline';
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        const wrapper = mount(AgentConnectDialog, { props: { open: true }, global: { stubs: { ...stubs, UButton: { template: '<button><slot /></button>' } } } });
        await flushPromises();
        const cards = () => wrapper.findAll('article');
        expect(cards().map(row => row.get('h3').text())).toEqual(['OpenClaw', 'Codex', 'Hermes', 'Practice agent']);
        // What the owner agrees to stays in sight: whose account, what it can reach, and a folder of their own.
        expect(cards()[0]!.get('[role=status]').text()).toBe('Uses your OpenClaw account and permissions.');
        expect(cards()[0]!.find('[data-consent]').exists()).toBe(true);
        expect(cards()[1]!.get('[role=status]').text()).toBe('Sign in to use it.');
        expect(cards()[3]!.get('[role=status]').text()).toBe('Try it out. Nothing leaves this computer.');
        for (const row of cards()) expect(row.find('dl').exists()).toBe(false);
        const connected = cards()[2]!;
        expect(connected.get('[role=status]').text()).toContain('Offline');
        await connected.get('[data-details]').trigger('click');
        expect(connected.text()).toContain('Your model provider');
        expect(connected.get('[role=note]').text()).toBe('Untested version.');
        expect(connected.find('[data-connect]').exists()).toBe(false);
        await connected.findAll('button').find(button => button.text() === 'Open chat')!.trigger('click');
        expect(wrapper.emitted('open-thread')).toHaveLength(1);
    });

    it('keeps the empty state out of the first scan and shows progress on a manual retry', async () => {
        const connector = fakeConnector();
        const scan = Promise.withResolvers<unknown>();
        connector.on('POST /api/catalog/detect', () => scan.promise);
        setAgentSession(createAgentSession({ transport: connector.transport }));
        const wrapper = mount(AgentConnectDialog, { props: { open: true }, global: { stubs } });
        await flushPromises();
        expect(wrapper.find('.agent-skeleton').exists()).toBe(true);
        expect(wrapper.text()).not.toContain('No agents here yet');
        scan.resolve({ catalog: [] });
        await flushPromises();
        expect(wrapper.text()).toContain('No agents here yet');
        const retry = Promise.withResolvers<unknown>();
        connector.on('POST /api/catalog/detect', () => retry.promise);
        await wrapper.get('[data-rescan]').trigger('click');
        expect(wrapper.get('[data-rescan]').attributes('disabled')).toBeDefined();
        expect(wrapper.find('.agent-skeleton').exists()).toBe(false);
        retry.resolve({ catalog: [card] });
        await flushPromises();
        expect(wrapper.get('h3').text()).toBe('OpenClaw');
        expect(wrapper.get('[data-rescan]').attributes('disabled')).toBeUndefined();
    });

    it('keeps setup instructions collapsible without starting the agent', async () => {
        const wrapper = mount(AgentConnectCard, { props: {
            card: { ...card, status: 'missing_prerequisite', prerequisiteHint: 'Install OpenClaw first.' },
            userEnabled: true,
        } });
        const setup = wrapper.get('[data-setup]');
        await setup.trigger('click');
        expect(setup.attributes('aria-expanded')).toBe('true');
        expect(wrapper.get('.connect-row__setup').text()).toContain('Install OpenClaw first.');
        await setup.trigger('click');
        expect(setup.attributes('aria-expanded')).toBe('false');
        expect(wrapper.find('.connect-row__setup').exists()).toBe(false);
        expect(wrapper.emitted('connect')).toBeUndefined();
    });

    it('puts keyboard focus on the safe choice during disconnect and restores it on Escape', async () => {
        const wrapper = mount(AgentConnectCard, {
            props: { card: { ...card, connectedBindingId: 'one' }, userEnabled: true, app: true }, attachTo: document.body,
        });
        await wrapper.get('[data-details]').trigger('click');
        await wrapper.get('[data-disconnect]').trigger('click');
        await flushPromises();
        const keep = wrapper.get('[data-keep-connected]');
        expect(document.activeElement).toBe(keep.element);
        await keep.trigger('keydown', { key: 'Escape' });
        await flushPromises();
        expect(document.activeElement).toBe(wrapper.get('[data-disconnect]').element);
        expect(wrapper.emitted('disconnect')).toBeUndefined();
    });

    const warning = 'OpenClaw 2027.1.0 is newer than the version OR3 was reviewed with.';

    it('shows the detected version and its compatibility warning in Details, without blocking Connect', async () => {
        const wrapper = mount(AgentConnectCard, {
            props: { card: { ...card, installedVersion: '2027.1.0', versionWarning: warning }, userEnabled: true },
            global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
        });
        expect(wrapper.find('[role="note"]').exists()).toBe(false);
        await wrapper.get('[data-details]').trigger('click');
        expect(wrapper.get('[data-version]').text()).toBe('2027.1.0');
        expect(wrapper.get('[role="note"]').text()).toBe(warning);
        expect(wrapper.get('[data-connect]').attributes('disabled')).toBeUndefined();
    });

    it('shows neither when the connector reports no version', async () => {
        const wrapper = mount(AgentConnectCard, { props: { card, userEnabled: true } });
        await wrapper.get('[data-details]').trigger('click');
        expect(wrapper.find('[data-version]').exists()).toBe(false);
        expect(wrapper.find('[role="note"]').exists()).toBe(false);
    });
});

describe('admin Features page', () => {
    it('mounts the instance switch with accurate copy and saves through the admin route', async () => {
        const fetcher = vi.fn(async (_url: string, options?: { body?: unknown }) =>
            options ? options.body : { experimentalAgentsEnabled: false });
        vi.stubGlobal('$fetch', fetcher);
        const wrapper = mount(FeaturesPage, { global: { stubs: { ...stubs, AgentRelaySetting: true } } });
        await flushPromises();
        expect(wrapper.text()).toContain('hides Agents for everyone on this server');
        expect(wrapper.text()).toContain('doesn’t stop a connector already running');
        expect(wrapper.text()).not.toContain('ends remote sessions');
        await wrapper.get('[role="switch"]').trigger('click');
        await flushPromises();
        expect(fetcher).toHaveBeenLastCalledWith('/api/admin/agents-policy', {
            method: 'POST',
            headers: { 'x-or3-admin-intent': 'admin' },
            body: { experimentalAgentsEnabled: true },
        });
        expect(wrapper.get('[role="switch"]').attributes('aria-checked')).toBe('true');
    });

    it('says who can change it instead of showing a broken switch', async () => {
        vi.stubGlobal('$fetch', vi.fn().mockRejectedValue(Object.assign(new Error('Forbidden'), { statusCode: 403 })));
        const wrapper = mount(FeaturesPage, { global: { stubs } });
        await flushPromises();
        expect(wrapper.text()).toContain('Only a super admin can see or change this.');
        expect(wrapper.find('[role="switch"]').exists()).toBe(false);
    });
});
