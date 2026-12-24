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
    return { useAgentAccess: () => ({ visible: ref(visible), userEnabled: ref(true), setUserEnabled: vi.fn() }) };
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
            expect(wrapper.text()).toContain('Enable Agents');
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

    const warning = 'OpenClaw 2027.1.0 is newer than the version OR3 was reviewed with.';

    it('shows the detected version and its compatibility warning without blocking Connect', () => {
        const wrapper = mount(AgentConnectCard, {
            props: { card: { ...card, installedVersion: '2027.1.0', versionWarning: warning }, userEnabled: true },
            global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
        });
        expect(wrapper.get('[data-version]').text()).toBe('2027.1.0');
        expect(wrapper.get('[role="note"]').text()).toBe(warning);
        expect(wrapper.get('[data-connect]').attributes('disabled')).toBeUndefined();
    });

    it('shows neither when the connector reports no version', () => {
        const wrapper = mount(AgentConnectCard, { props: { card, userEnabled: true } });
        expect(wrapper.find('[data-version]').exists()).toBe(false);
        expect(wrapper.find('[role="note"]').exists()).toBe(false);
    });
});

describe('admin Features page', () => {
    it('mounts the instance switch with accurate copy and saves through the admin route', async () => {
        const fetcher = vi.fn(async (_url: string, options?: { body?: unknown }) =>
            options ? options.body : { experimentalAgentsEnabled: false });
        vi.stubGlobal('$fetch', fetcher);
        const wrapper = mount(FeaturesPage, { global: { stubs } });
        await flushPromises();
        expect(wrapper.text()).toContain('hides Agents for everyone on this OR3');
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
