/** Choosing the working folder before a chat's first message. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import AgentFolderControl from '../AgentFolderControl.vue';
import AgentChatSettingsView from '../AgentChatSettingsView.vue';
import { AgentRequestError } from '~/composables/agents/agentTransport';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import type { AgentBinding } from '~~/shared/agents/types';

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});
enableAutoUnmount(afterEach);
afterEach(() => setAgentSession(null));

const path = '/Users/x/site';
const site = { path, isDefaultSafeDir: false, hostConfirmed: true, accessScopeLabel: 'Your folder' };
const route = (id = THREAD) => `POST /api/threads/${id}/folder`;
const UButton = { props: ['loading'], template: '<button :data-loading="loading"><slot /></button>' };
const global = { stubs: { UButton, UIcon: true, USwitch: true, UTooltip: { template: '<span><slot /></span>' } } };

async function open(patch: Partial<AgentBinding> = {}, thread = agentThread()) {
    const connector = fakeConnector({ binding: agentBinding(patch), threads: [thread, agentThread({ id: 'thread-2' })] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const props = (id: string) => ({ thread: session.state.threads.find(t => t.id === id)!, binding: session.state.bindings[0]! });
    const wrapper = mount(AgentFolderControl, { props: props(THREAD), global });
    return { wrapper, connector, session, props };
}
const choose = '[data-folder-choose]';

describe('AgentFolderControl', () => {
    it('names the folder, keeps the path in its title, and follows a choice and a reset', async () => {
        const { wrapper, connector } = await open();
        const button = wrapper.get(choose);
        expect(button.text()).toBe('OR3 folder');
        expect(button.attributes('title')).toContain('/Users/x/.or3/agent-workspace');
        expect(wrapper.text()).not.toContain('/Users/x');
        expect(wrapper.find('[data-folder-default]').exists()).toBe(false);
        connector.on(route(), () => ({ thread: agentThread({ infoSeq: 5, workingDirectory: site }) }));
        await button.trigger('click');
        await flushPromises();
        expect(connector.calls.find(call => call.path.endsWith('/folder'))!.body).not.toHaveProperty('path');
        expect(button.text()).toBe('site');
        expect(button.attributes('title')).toContain(path);
        await wrapper.get('[data-folder-default]').trigger('click');
        await flushPromises();
        expect(connector.calls.filter(call => call.path.endsWith('/folder')).at(-1)!.body).toMatchObject({ choice: 'default' });
    });

    it('appears only while an ACP chat has not started', async () => {
        const { wrapper, session } = await open();
        await session.sendMessage(THREAD, { text: 'Hi' });
        await flushPromises();
        expect(wrapper.find(choose).exists()).toBe(false);
        expect((await open({ protocol: 'channel' })).wrapper.find(choose).exists()).toBe(false);
        expect((await open({}, agentThread({ remoteSessionId: 'started' }))).wrapper.find(choose).exists()).toBe(false);
    });

    it('still names the folder offline, but waits to change it', async () => {
        const { wrapper, session } = await open();
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(wrapper.get(choose).text()).toBe('OR3 folder');
        expect(wrapper.get(choose).attributes('disabled')).toBeDefined();
    });

    it('explains a failure, and offers the command where no picker can open', async () => {
        const { wrapper, connector } = await open();
        connector.on(route(), () => { throw new AgentRequestError(500); });
        await wrapper.get(choose).trigger('click');
        await flushPromises();
        expect(wrapper.get('[role=alert]').text()).toContain('Couldn’t change the folder');
        expect(wrapper.find('code').exists()).toBe(false);
        connector.on(route(), () => { throw new AgentRequestError(409, 'folder_dialog_unavailable', 'No picker here.'); });
        await wrapper.get(choose).trigger('click');
        await flushPromises();
        expect(wrapper.get('code').text()).toBe('or3-agent-connector folder PATH');
    });

    it('keeps an open picker, and its failure, with the chat that opened it', async () => {
        const { wrapper, connector, props } = await open();
        let fail!: () => void;
        connector.on(route(), () => new Promise((_, reject) => { fail = () => reject(new AgentRequestError(500)); }));
        const settings = mount(AgentChatSettingsView, { props: { threadId: THREAD }, global });
        await wrapper.get(choose).trigger('click');
        expect(wrapper.get(choose).text()).toBe('Choose on Office Mac…');
        expect(wrapper.get('[role=status]').text()).toContain('Office Mac');
        // The same chat's settings can't open a second picker.
        expect(settings.get(choose).attributes('disabled')).toBeDefined();
        await wrapper.setProps(props('thread-2'));
        expect(wrapper.get(choose).attributes('disabled')).toBeUndefined();
        fail();
        await flushPromises();
        expect(wrapper.find('[role=alert]').exists()).toBe(false);
        await wrapper.setProps(props(THREAD));
        expect(wrapper.get(choose).text()).toBe('OR3 folder');
    });
});
