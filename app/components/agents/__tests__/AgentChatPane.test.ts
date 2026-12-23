import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import AgentChatPane from '../AgentChatPane.vue';

vi.unmock('or3-scroll');
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ openAgentThread: vi.fn() }) }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ({ value: 'arrow-down' }) }));
vi.mock('~/components/chat/ChatMessage.vue', () => ({
    default: { props: ['agent', 'message'], template: '<span>{{ message.text || (message.pending ? "Waiting" : "") }}</span>' },
}));
vi.mock('~/components/chat/ChatInputDropper.vue', () => ({
    default: { name: 'ChatInputDropper', emits: ['resize'], template: '<div />' },
}));

enableAutoUnmount(afterEach);
beforeEach(() => {
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!;
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
        return this.classList.contains('or3-scroll') ? 800 : clientHeight.call(this);
    });
});
afterEach(() => {
    setAgentSession(null);
    vi.restoreAllMocks();
});

const base = { threadId: THREAD, bindingId: 'binding-1', requestId: 'server-1', timestamp: 1 };
async function openPane(count: number) {
    const connector = fakeConnector();
    connector.detail.messages = Array.from({ length: count }, (_, index) => ({
        ...base, type: 'message.complete', eventId: 'event-' + index, seq: index + 1,
        requestId: 'old-' + index, messageId: 'm-' + index, role: 'assistant', content: 'Reply ' + index,
    }));
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(AgentChatPane, {
        attachTo: document.body,
        props: { recordId: THREAD, paneId: 'pane' },
        global: { stubs: { AgentAvatar: true, UButton: { template: '<button />' } } },
    });
    await flushPromises();
    return { wrapper, session, connector };
}

describe('agent transcript', () => {
    it('windows long threads, reserves space for the composer and offers a jump after scrolling up', async () => {
        const { wrapper } = await openPane(250);
        const list = wrapper.getComponent({ name: 'Or3Scroll' });
        expect(wrapper.findAll('.chat-message-row').length).toBeLessThan(40);
        expect(wrapper.get('[data-msg-id="m-249"]').text()).toBe('Reply 249');
        expect(list.props('contentKey')).toBe(THREAD);
        wrapper.getComponent({ name: 'ChatInputDropper' }).vm.$emit('resize', { height: 210 });
        await nextTick();
        expect(list.props('paddingBottom')).toBe(294);
        const button = wrapper.get('[aria-label="Scroll to bottom"]');
        expect(button.isVisible()).toBe(false);
        await list.trigger('wheel', { deltaY: -500 });
        list.vm.$emit('scroll', { scrollTop: 100, scrollHeight: 3000, clientHeight: 800, isAtBottom: false });
        await nextTick();
        expect(button.isVisible()).toBe(true);
        const api = list.vm.$.exposed as { scrollToBottom: () => void };
        const jump = vi.spyOn(api, 'scrollToBottom');
        await button.trigger('click');
        expect(jump).toHaveBeenCalledOnce();
    });

    it('keeps one reply as the pending row streams, then reconciles the saved message IDs', async () => {
        const { wrapper, session, connector } = await openPane(0);
        expect(wrapper.text()).toContain('Message Hermes');
        await session.sendMessage(THREAD, { text: 'Question' });
        await flushPromises();
        const stream = '[data-msg-id="stream:server-1"]';
        const row = wrapper.get(stream);
        expect(row.text()).toBe('Waiting');
        connector.emit({ ...base, type: 'message.complete', eventId: 'prompt', seq: 1, role: 'user', messageId: 'prompt', content: 'Question' });
        connector.emit({ ...base, type: 'message.delta', eventId: 'start', seq: 2, role: 'assistant', delta: 'Par' });
        await nextTick();
        expect(wrapper.get(stream).text()).toBe('Par');
        expect(wrapper.get(stream).element).toBe(row.element);
        connector.emit({ ...base, type: 'message.complete', eventId: 'done', seq: 3, role: 'assistant', messageId: 'answer', content: 'Partial answer' });
        await flushPromises();
        expect(wrapper.findAll('.chat-message-row').map(row => row.text())).toEqual(['Question', 'Partial answer']);
        expect(wrapper.find(stream).exists()).toBe(false);
    });
});
