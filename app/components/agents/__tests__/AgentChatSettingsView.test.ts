import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentPublicInstance } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import AgentChatSettingsView from '../AgentChatSettingsView.vue';
import { createAgentSession, setAgentSession } from '../../../composables/agents/useAgentSession';
import { THREAD, agentBinding, agentThread, fakeConnector } from '../../../composables/agents/__tests__/fake-connector';

enableAutoUnmount(afterEach);
afterEach(() => setAgentSession(null));

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});

async function open(binding = agentBinding(), isResponsibleDevice = false) {
    const connector = fakeConnector({ binding, threads: [agentThread(), agentThread({ id: 'thread-2' })] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(AgentChatSettingsView, {
        attachTo: document.body,
        props: { threadId: THREAD, isResponsibleDevice },
        global: { stubs: { USwitch: true } },
    });
    return { wrapper, connector, session };
}

const withDashboard = () => {
    const binding = agentBinding();
    return { ...binding, capabilities: { ...binding.capabilities, localDashboardUrl: 'http://127.0.0.1:9119/' } };
};

describe('AgentChatSettingsView', () => {
    it('hides controls the agent does not support', async () => {
        const binding = agentBinding();
        const { wrapper } = await open({ ...binding, capabilities: { ...binding.capabilities, sessionResume: false }, protocol: 'channel' });
        expect(wrapper.find('[data-agent-model]').exists()).toBe(false);
    });

    it('keeps long explanations out of the panel and behind one info button', async () => {
        const { wrapper } = await open();
        expect(wrapper.text()).toContain('Office Mac');
        expect(wrapper.text()).not.toMatch(/separate OR3|\.or3|provider|synced/i);
        const tip = wrapper.get('[data-about]').element.parentElement!;
        expect(tip.getAttribute('text')).toContain('aren’t synced to OR3');
        expect(tip.getAttribute('text')).toContain('permissions on that computer');
    });

    it('keeps the bird awake while busy and shows sleep until both the connector and agent are back', async () => {
        const { wrapper, session } = await open();
        const asleep = () => wrapper.find('.agent-avatar.sleeping .dream').exists();
        const binding = session.state.bindings[0]!;
        session.state.turns[THREAD] = { requestId: 'working', threadId: THREAD, state: 'agent_accepted' };
        await flushPromises();
        expect(asleep()).toBe(false);
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(asleep()).toBe(true);
        expect(wrapper.get('.agent-settings__status').text()).toContain('Reconnecting');
        binding.status = 'offline';
        session.state.status = 'ready';
        await flushPromises();
        expect(asleep()).toBe(true);
        expect(wrapper.get('.agent-settings__status').text()).toContain('Offline');
        binding.status = 'connected';
        await flushPromises();
        expect(asleep()).toBe(false);
        session.state.host!.paused = true;
        await flushPromises();
        expect(asleep()).toBe(true);
    });

    const openclaw = { agentKey: 'openclaw', displayName: 'OpenClaw', protocol: 'channel' } as const;

    it('lets the owner start a new conversation with a connected OpenClaw channel', async () => {
        const { wrapper, connector } = await open(agentBinding(openclaw));
        const button = wrapper.get('[data-new-session]');
        expect(button.attributes('disabled')).toBeUndefined();
        await button.trigger('click');
        await flushPromises();
        expect(connector.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/threads', body: { bindingId: 'binding-1' } }));
    });

    it('holds a new conversation while the channel is offline, and hides it where the connector can’t start one', async () => {
        const offline = await open(agentBinding({ ...openclaw, status: 'offline' }));
        expect(offline.wrapper.get('[data-new-session]').attributes('disabled')).toBeDefined();
        offline.wrapper.unmount();
        const unsupported = await open(agentBinding({ ...openclaw, supportsNewSession: false }));
        expect(unsupported.wrapper.find('[data-new-session]').exists()).toBe(false);
    });

    it('opens agent settings only on the computer that runs the agent', async () => {
        const remote = await open(withDashboard(), false);
        expect(remote.wrapper.find('[data-open-dashboard]').exists()).toBe(false);
        remote.wrapper.unmount();
        const local = await open(withDashboard(), true);
        expect(local.wrapper.find('[data-open-dashboard]').exists()).toBe(true);
    });

    it('returns to the main view on a thread switch and reassures before disconnecting', async () => {
        const { wrapper } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        await wrapper.get('[data-disconnect]').trigger('click');
        expect(wrapper.text()).toMatch(/files/i);
        expect(wrapper.find('[data-confirm-disconnect]').exists()).toBe(true);
        await wrapper.setProps({ threadId: 'thread-2' });
        expect(wrapper.find('[data-disconnect]').exists()).toBe(false);
        expect(wrapper.find('[data-connection]').exists()).toBe(true);
    });

    it('returns focus to the opening row after Back or cancelling a disconnect', async () => {
        const { wrapper, connector } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-back]').element);
        await wrapper.get('[data-disconnect]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-keep-connected]').element);
        await wrapper.get('[data-keep-connected]').trigger('keydown', { key: 'Escape' });
        expect(document.activeElement).toBe(wrapper.get('[data-disconnect]').element);
        expect(connector.calls.some(call => call.method === 'DELETE')).toBe(false);
        await wrapper.get('[data-back]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-connection]').element);
    });

    it('keeps the rename error with the field and restores focus on cancel', async () => {
        const { wrapper, connector } = await open();
        connector.on('PATCH /api/bindings/binding-1', () => { throw Error('offline'); });
        await wrapper.get('[data-rename]').trigger('click');
        const input = wrapper.get<HTMLInputElement>('[aria-label="Agent name"]');
        expect(document.activeElement).toBe(input.element);
        await input.setValue('Workspace');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(input.element.value).toBe('Workspace');
        expect(input.attributes('aria-describedby')).toBe(wrapper.get('form [role="alert"]').attributes('id'));
        await input.trigger('keydown', { key: 'Escape' });
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        expect(document.activeElement).toBe(wrapper.get('[data-rename]').element);
    });

    it('pauses and resumes from one switch', async () => {
        const { wrapper, connector } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        wrapper.getComponent<ComponentPublicInstance>('[data-pause]').vm.$emit('update:modelValue', true);
        await flushPromises();
        expect(connector.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/bindings/binding-1/pause' }));
    });

    it('never writes OR3 model preferences', async () => {
        const before = JSON.stringify({ ...localStorage });
        const { wrapper } = await open();
        await wrapper.get('[data-new-session]').trigger('click');
        await wrapper.get('[data-connection]').trigger('click');
        await wrapper.get('[data-pause]').trigger('click');
        expect(JSON.stringify({ ...localStorage })).toBe(before);
    });
});
