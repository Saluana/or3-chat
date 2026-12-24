import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { computed, nextTick, ref } from 'vue';
import { approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import AgentChatPane from '../AgentChatPane.vue';
import AgentComposerNotices from '../AgentComposerNotices.vue';
import type { ApprovalRequest } from '~~/shared/agents/types';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';

vi.unmock('or3-scroll');
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ openAgentThread: vi.fn() }) }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ({ value: 'arrow-down' }) }));
vi.mock('~/components/chat/ChatMessage.vue', () => ({
    default: { props: ['agent', 'message'], template: '<span :data-thinking="message.reasoning_text">{{ message.text || (message.pending ? "Waiting" : "") }}</span>' },
}));
vi.mock('~/components/chat/ChatInputDropper.vue', () => ({
    default: { name: 'ChatInputDropper', emits: ['resize'], methods: { focus() {} }, template: '<div />' },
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
async function openPane(count: number, approvals: ApprovalRequest[] = []) {
    const connector = fakeConnector();
    connector.detail.approvals = approvals;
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
        global: { stubs: { AgentAvatar: true, UButton: { template: '<button><slot /></button>' } } },
    });
    await flushPromises();
    return { wrapper, session, connector };
}

describe('an agent question', () => {
    const question = approvalRequest({
        approvalId: 'ask', kind: 'question', summary: 'What next?',
        form: [{ id: 'next', label: 'What next?', type: 'text', required: true }],
        options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'or3-deny', label: 'Skip', kind: 'deny' }],
    });

    it('hides only the matching question and options in the same assistant reply', async () => {
        const { wrapper, session } = await openPane(2, [{ ...question, requestId: 'old-0',
            form: [{ id: 'next', label: 'What next?', type: 'select', required: true,
                options: ['Wren', 'Puffin'].map(label => ({ label, value: label })) }],
        }]);
        const content = 'Before\n\nWhat next?\n- Wren\n- Puffin\n\nAfter';
        session.state.messages[THREAD] = session.state.messages[THREAD]!.map(row => ({ ...row, content }));
        await flushPromises();
        const first = wrapper.get('[data-msg-id="m-0"]').text();
        expect(first).toContain('Before');
        expect(first).toContain('After');
        expect(first).not.toContain('Wren');
        expect(wrapper.get('[data-msg-id="m-1"]').text()).toContain('Wren');
        expect(wrapper.get('[data-msg-id="question:ask"]').text()).toContain('Wren');
    });

    it('is the last thing in the conversation, and stays there while a reply streams', async () => {
        const { wrapper, connector } = await openPane(3, [question]);
        const ids = () => wrapper.findAll('.chat-message-row').map(row => row.attributes('data-msg-id'));
        expect(ids()).toEqual(['m-0', 'm-1', 'm-2', 'question:ask']);
        const input = wrapper.get<HTMLTextAreaElement>('[data-msg-id="question:ask"] textarea');
        await input.setValue('Half an ans');
        connector.emit({ ...base, type: 'message.delta', eventId: 'more', seq: 4, role: 'assistant', delta: 'Still going' });
        await nextTick();
        expect(ids().at(-1)).toBe('question:ask');
        expect(wrapper.get('[data-msg-id="question:ask"] textarea').element).toBe(input.element);
        expect(input.element.value).toBe('Half an ans');
        expect(wrapper.find('[aria-label="Hermes has a question"]').exists()).toBe(true);
        expect(wrapper.get('header [role=status]').text()).toBe('Hermes has a question');
    });

    it('shows in a chat without messages, and keeps a half-written answer when the owner leaves', async () => {
        const { wrapper, session } = await openPane(0, [question]);
        await wrapper.get('[data-msg-id="question:ask"] textarea').setValue('Half an ans');
        wrapper.unmount();
        const again = mount(AgentChatPane, { attachTo: document.body, props: { recordId: THREAD, paneId: 'pane' },
            global: { stubs: { AgentAvatar: true } } });
        await flushPromises();
        expect(again.get<HTMLTextAreaElement>('[data-msg-id="question:ask"] textarea').element.value).toBe('Half an ans');
        const decide = vi.spyOn(session, 'decide').mockResolvedValue({ ok: true });
        await again.get('[data-msg-id="question:ask"] form').trigger('submit');
        expect(decide).toHaveBeenCalledWith('ask', 'submit', { next: 'Half an ans' });
    });

    it('leaves one line after its reply once it is closed', async () => {
        const done = (patch: Partial<ApprovalRequest>) => ({ ...question, requestId: 'old-0', ...patch });
        const { wrapper } = await openPane(2, [
            done({ approvalId: 'a', status: 'answered', form: undefined, selectedOptionId: 'mon', options: [{ id: 'mon', label: 'Monday', kind: 'answer' }] }),
            done({ approvalId: 'b', status: 'expired' }),
            done({ approvalId: 'c', status: 'answered', detached: true }),
        ]);
        expect(wrapper.findAll('.chat-message-row').map(row => row.attributes('data-msg-id'))).toEqual(['m-0', 'question:a', 'question:b', 'm-1']);
        expect(wrapper.findAll('.agent-answered').map(row => row.text())).toEqual(['What next?Monday', 'What next?Expired']);
        expect(wrapper.find('article').exists()).toBe(false);
    });

    it('stays out of the composer, where permission requests are', async () => {
        const { session } = await openPane(0);
        const approvals = ref([question]);
        const controller = { session, banner: ref(), approvals, blocked: ref(false), pendingCommand: ref(), queue: ref([]),
            binding: computed(() => undefined) } as unknown as ReturnType<typeof useAgentComposer>;
        const notices = mount(AgentComposerNotices, { props: { controller } });
        await flushPromises();
        expect(notices.find('.agent-notices').exists()).toBe(false);
        approvals.value = [question, approvalRequest()];
        await vi.waitFor(() => expect(notices.findAll('article')).toHaveLength(1));
        expect(notices.get('article').attributes('aria-label')).toContain('Permission request');
    });
});

describe('agent transcript', () => {
    it('offers an empty replacement session after a failed resume', async () => {
        const { wrapper, connector } = await openPane(1);
        connector.emit({ ...base, type: 'turn.state', state: 'failed', reason: 'session_resume_failed', seq: 2, eventId: 'failed' });
        await nextTick();
        expect(wrapper.get('[role=alert]').text()).toContain('won’t remember');
        const button = wrapper.get('[role=alert] button');
        expect(button.text()).toBe('Start fresh session');
        connector.on(`POST /api/threads/${THREAD}/fresh-session`, () => ({ thread: { id: 'new' } }));
        await button.trigger('click');
        await flushPromises();
        expect(connector.calls.find(c => c.path.endsWith('/fresh-session'))?.body).toEqual({});
    });

    it('waits for a hidden tab to become visible before marking a reply read', async () => {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const { session, connector } = await openPane(0);
        connector.emit({ ...base, type: 'message.complete', seq: 1, eventId: 'reply', messageId: 'a', role: 'assistant', content: 'Hi' });
        expect(session.unreadCount.value).toBe(1);
        expect(connector.calls.some(c => c.body?.markRead)).toBe(false);
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        await flushPromises();
        expect(session.unreadCount.value).toBe(0);
        expect(connector.calls.some(c => c.body?.markRead)).toBe(true);
    });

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

    it('streams thinking into the reply, keeps it afterwards, and still shows it when no reply came', async () => {
        const { wrapper, session, connector } = await openPane(0);
        await session.sendMessage(THREAD, { text: 'Question' });
        const think = (seq: number, delta: string) =>
            connector.emit({ ...base, type: 'reasoning.delta', eventId: 'think-' + seq, seq, delta });
        await flushPromises();
        const thinking = (id: string) => wrapper.get(`[data-msg-id="${id}"] [data-thinking]`).attributes('data-thinking');
        expect(wrapper.find('[data-msg-id="stream:server-1"] [data-thinking]').exists()).toBe(false);
        think(1, 'First, ');
        think(2, 'look.');
        await nextTick();
        expect(thinking('stream:server-1')).toBe('First, look.');
        connector.emit({ ...base, type: 'message.complete', eventId: 'done', seq: 3, role: 'assistant', messageId: 'a', content: 'Answer' });
        connector.emit({ ...base, type: 'turn.state', eventId: 'end', seq: 4, state: 'completed' });
        await nextTick();
        expect(thinking('a')).toBe('First, look.');
        const failed = { ...base, requestId: 'server-2' };
        connector.emit({ ...failed, type: 'message.complete', eventId: 'u2', seq: 5, role: 'user', messageId: 'u2', content: 'Again' });
        connector.emit({ ...failed, type: 'reasoning.delta', eventId: 't2', seq: 6, delta: 'Unfinished' });
        connector.emit({ ...failed, type: 'turn.state', eventId: 'f2', seq: 7, state: 'failed' });
        await nextTick();
        expect(wrapper.get('[data-msg-id="u2"]').text()).toContain('Unfinished');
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
        const messages = session.state.messages[THREAD];
        connector.emit({ ...base, type: 'message.delta', eventId: 'more', seq: 3, role: 'assistant', delta: 'tial' });
        await nextTick();
        expect(session.state.messages[THREAD]).toBe(messages);
        expect(wrapper.get(stream).text()).toBe('Partial');
        expect(wrapper.get(stream).element).toBe(row.element);
        connector.emit({ ...base, type: 'message.complete', eventId: 'done', seq: 4, role: 'assistant', messageId: 'answer', content: 'Partial answer' });
        await flushPromises();
        expect(wrapper.findAll('.chat-message-row').map(row => row.text())).toEqual(['Question', 'Partial answer']);
        expect(wrapper.find(stream).exists()).toBe(false);
    });
});
