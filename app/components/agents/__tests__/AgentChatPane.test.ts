import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { agentBinding, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import AgentChatPane from '../AgentChatPane.vue';
import type { ApprovalRequest } from '~~/shared/agents/types';

vi.unmock('or3-scroll');
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ openAgentThread: vi.fn(), started: { value: undefined } }) }));
vi.mock('~/composables/useThemeResolver', () => ({ useThemeOverrides: () => ({ value: {} }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ({ value: 'arrow-down' }) }));
vi.mock('~/components/chat/ChatMessage.vue', () => ({
    default: { props: ['agent', 'message'], template: '<span v-if="message.reasoning_text" :data-thinking="message.reasoning_text" /><slot name="agent-activity" /><span data-test-message>{{ message.text || (message.pending ? "Waiting" : "") }}</span><slot name="agent-receipt" />' },
}));
vi.mock('~/components/chat/ChatInputDropper.vue', () => ({
    default: { name: 'ChatInputDropper', props: ['noticesTarget', 'showRequest'], emits: ['resize'], methods: { focus() {} }, template: '<div />' },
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
async function openPane(count: number, approvals: ApprovalRequest[] = [], binding = agentBinding()) {
    const connector = fakeConnector({ binding });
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

    it('takes focus to the latest request without sending an answer', async () => {
        const { wrapper, session } = await openPane(2, [approvalRequest(), question]);
        expect(wrapper.get('main').attributes('data-or3-agent-thread')).toBe(THREAD);
        await wrapper.get('main').trigger('keydown', { code: 'Period', metaKey: true, shiftKey: true });
        expect(document.activeElement).toBe(wrapper.get('[data-msg-id="question:ask"] .approval').element);
        expect(session.state.approvals.every(item => item.status === 'pending')).toBe(true);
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

    it('shows turn details only once when one request produces multiple replies', async () => {
        const { wrapper, session } = await openPane(2, [{ ...question, requestId: 'old-0', status: 'answered' }]);
        session.state.reasoning['old-0'] = 'Thinking';
        session.state.activityByRequest['old-0'] = [
            { seq: 1, toolCallId: 'read', toolName: 'read', summary: 'Read notes', status: 'completed' },
        ];
        session.state.messages[THREAD] = session.state.messages[THREAD]!.map(row => ({ ...row, requestId: 'old-0' }));
        await flushPromises();
        const details = '[data-thinking], .tool-call-indicator, .agent-answered';
        expect(wrapper.get('[data-msg-id="m-0"]').findAll(details)).toHaveLength(3);
        expect(wrapper.get('[data-msg-id="m-1"]').findAll(details)).toHaveLength(0);
        expect(wrapper.findAll('[data-test-message]').map(item => item.text())).toEqual(['Reply 0', 'Reply 1']);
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
        expect(wrapper.get('main').attributes('aria-label')).toBe('Hermes');
        expect(wrapper.find('main > header').exists()).toBe(false);
        expect(wrapper.get('main > [role=status]').text()).toBe('Hermes has a question');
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

    it('keeps each closed question and answer together before the corresponding reply', async () => {
        const done = (patch: Partial<ApprovalRequest>) => ({ ...question, requestId: 'old-0', ...patch });
        const { wrapper } = await openPane(2, [
            done({ approvalId: 'a', status: 'answered', form: undefined, selectedOptionId: 'mon', options: [{ id: 'mon', label: 'Monday', kind: 'answer' }] }),
            done({ approvalId: 'b', status: 'expired' }),
            done({ approvalId: 'c', status: 'answered', detached: true }),
        ]);
        expect(wrapper.findAll('.chat-message-row').map(row => row.attributes('data-msg-id'))).toEqual(['m-0', 'm-1']);
        const reply = wrapper.get('[data-msg-id="m-0"]');
        expect(reply.findAll('dt, dd, [data-test-message]').map(row => row.text()))
            .toEqual(['What next?', 'Monday', 'What next?', 'Expired', 'Reply 0']);
        expect(wrapper.find('article').exists()).toBe(false);
    });

    it('shares the end of the conversation with permission requests, and nothing sits in the composer', async () => {
        const { wrapper } = await openPane(2, [approvalRequest(), question]);
        const ids = () => wrapper.findAll('.chat-message-row').map(row => row.attributes('data-msg-id'));
        expect(ids()).toEqual(['m-0', 'm-1', 'approval:approval-1', 'question:ask']);
        expect(wrapper.get('[data-msg-id="approval:approval-1"] article').attributes('aria-label')).toContain('Permission request');
        const composer = wrapper.getComponent({ name: 'ChatInputDropper' });
        expect(composer.find('article').exists()).toBe(false);
        expect(composer.element.contains(composer.props('noticesTarget'))).toBe(false);
        expect(wrapper.get('main > [role=status]').text()).toBe('Hermes needs your permission');
    });

    it('lets a typed reply count only while the request can be seen', async () => {
        const { wrapper } = await openPane(1, [approvalRequest()]);
        const composer = wrapper.getComponent({ name: 'ChatInputDropper' });
        let top = 100;
        let cardHeight = 200;
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return this.classList.contains('approval') ? new DOMRect(0, top, 600, cardHeight) : new DOMRect(0, 0, 800, 800);
        });
        const showRequest = composer.props('showRequest') as (id: string) => boolean;
        const hint = wrapper.get('.approval__meta > span');
        await wrapper.get('.or3-scroll').trigger('scroll');
        expect(hint.classes()).not.toContain('invisible');
        expect(showRequest('approval-1')).toBe(true);
        top = 700;
        expect(showRequest('approval-1')).toBe(false);
        // The buttons are visible, but the action above them has scrolled away.
        top = -300;
        cardHeight = 850;
        expect(showRequest('approval-1')).toBe(false);
        top = 100;
        cardHeight = 200;
        const target = wrapper.get('.approval__target').element;
        Object.defineProperty(target, 'scrollHeight', { value: 500 });
        expect(showRequest('approval-1')).toBe(false);
        await wrapper.get('.or3-scroll').trigger('scroll');
        expect(hint.classes()).toContain('invisible');
        expect(showRequest('other')).toBe(false);
    });
});

describe('agent transcript', () => {
    it('offers an empty replacement session after a failed resume', async () => {
        const { wrapper, connector } = await openPane(1);
        connector.emit({ ...base, type: 'turn.state', state: 'failed', reason: 'session_resume_failed', seq: 2, eventId: 'failed' });
        await nextTick();
        expect(wrapper.get('[role=alert]').text()).toContain('won’t remember');
        const button = wrapper.get('[role=alert] button');
        expect(button.text()).toBe('Start a new chat');
        connector.on(`POST /api/threads/${THREAD}/fresh-session`, () => ({ thread: { id: 'new' } }));
        await button.trigger('click');
        await flushPromises();
        expect(connector.calls.find(c => c.path.endsWith('/fresh-session'))?.body).toEqual({});
    });

    it('displays a split reply without acknowledging it until the pane gains focus', async () => {
        const { wrapper, session, connector } = await openPane(0);
        await wrapper.setProps({ focused: false });
        connector.emit({ ...base, type: 'message.complete', seq: 1, eventId: 'reply', messageId: 'a', role: 'assistant', content: 'Split reply' });
        document.dispatchEvent(new Event('visibilitychange'));
        await flushPromises();
        expect(wrapper.text()).toContain('Split reply');
        expect(session.unreadCount.value).toBe(1);
        expect(connector.calls.some(c => c.body?.markRead)).toBe(false);
        await wrapper.setProps({ focused: true });
        await flushPromises();
        expect(session.unreadCount.value).toBe(0);
        expect(connector.calls.filter(c => c.body?.markRead)).toHaveLength(1);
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
        expect(wrapper.get('[data-msg-id="m-249"] [data-test-message]').text()).toBe('Reply 249');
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
        connector.emit({ ...failed, type: 'tool.activity', eventId: 'tool', seq: 7, toolCallId: 't', toolName: 'read', summary: 'Read notes', status: 'failed' });
        connector.emit({ ...failed, type: 'turn.state', eventId: 'f2', seq: 8, state: 'failed' });
        await nextTick();
        const fallback = wrapper.get('[data-msg-id="u2"]');
        expect(fallback.text()).toContain('Unfinished');
        expect(fallback.findAll('.tool-call-indicator')).toHaveLength(1);
    });

    it('retries unavailable history without suggesting a new conversation', async () => {
        const connector = fakeConnector();
        connector.snapshot.threads[0]!.updatedAt++;
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        const path = `GET /api/threads/${THREAD}/messages`;
        connector.on(path, () => { throw new Error('timeout'); });
        const wrapper = mount(AgentChatPane, {
            props: { recordId: THREAD, paneId: 'pane' },
            global: { stubs: { AgentAvatar: true, UButton: { template: '<button><slot /></button>' } } },
        });
        await flushPromises();
        expect(wrapper.text()).not.toContain('Message Hermes');
        expect(wrapper.text()).toContain('Couldn’t load this conversation.');
        connector.on(path, () => ({ messages: [], turns: [], approvals: [], queue: [], partials: [] }));
        await wrapper.findAll('button').find(button => button.text() === 'Try again')!.trigger('click');
        await flushPromises();
        expect(wrapper.text()).toContain('Message Hermes');
        expect(wrapper.text()).not.toContain('Couldn’t load');
    });

    it('looks like a conversation, not a new chat, while one with a past is read', async () => {
        const connector = fakeConnector();
        connector.snapshot.threads[0]!.updatedAt = connector.snapshot.threads[0]!.createdAt + 1;
        let answer!: (value: unknown) => void;
        const session = createAgentSession({ transport: connector.transport });
        setAgentSession(session);
        await session.connect();
        connector.on(`GET /api/threads/${THREAD}/messages`, () => new Promise(done => { answer = done; }));
        const wrapper = mount(AgentChatPane, { props: { recordId: THREAD, paneId: 'pane' }, global: { stubs: { AgentAvatar: true } } });
        await flushPromises();
        expect(wrapper.text()).toContain('Loading conversation…');
        expect(wrapper.text()).not.toContain('Message Hermes');
        answer({ messages: [], turns: [], approvals: [], queue: [], partials: [] });
        await flushPromises();
        expect(wrapper.text()).toContain('Message Hermes');
    });

    it('keeps one reply as the pending row streams, then reconciles the saved message IDs', async () => {
        const { wrapper, session, connector } = await openPane(0);
        expect(wrapper.text()).toContain('Message Hermes');
        expect(wrapper.get('[data-folder-choose]').text()).toBe('OR3 folder');
        await session.sendMessage(THREAD, { text: 'Question' });
        await flushPromises();
        expect(wrapper.find('[data-folder-choose]').exists()).toBe(false);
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
        expect(wrapper.findAll('.chat-message-row').map(row => row.get('[data-test-message]').text())).toEqual(['Question', 'Partial answer']);
        expect(wrapper.find(stream).exists()).toBe(false);
    });

    it('shows a channel reply live, then puts the finished one in its place without drawing it again', async () => {
        const { wrapper, session, connector } = await openPane(0, [], agentBinding({ protocol: 'channel', agentKey: 'openclaw', displayName: 'OpenClaw' }));
        await session.sendMessage(THREAD, { text: 'Question' });
        let seq = 0;
        const emit = async (event: object) => {
            connector.emit({ ...base, eventId: 'c' + ++seq, seq, ...event });
            await flushPromises();
        };
        const rows = () => wrapper.findAll('.chat-message-row').map(row => row.attributes('data-msg-id'));
        await emit({ type: 'message.complete', role: 'user', messageId: 'prompt', content: 'Question' });
        const row = wrapper.get('[data-msg-id="stream:server-1"]').element;
        await emit({ type: 'reasoning.delta', delta: 'Hm.' });
        await emit({ type: 'tool.activity', toolCallId: 't1', toolName: 'read', summary: 'Read notes', status: 'running' });
        await emit({ type: 'message.delta', role: 'assistant', delta: 'Draft' });
        expect(row.querySelector('[data-test-message]')?.textContent).toBe('Draft');
        expect(row.querySelector('[data-thinking] + .tool-call-indicator + [data-test-message]')).not.toBeNull();
        expect(row.querySelector('time')).toBeNull();
        expect(row.querySelector('[data-thinking]')?.getAttribute('data-thinking')).toBe('Hm.');
        expect(wrapper.text()).toContain('Read notes');
        await emit({ type: 'question.prompt', question: approvalRequest({ approvalId: 'ask', requestId: 'server-1', kind: 'question',
            summary: 'Which one?', form: [{ id: 'q', label: 'Which one?', type: 'text', required: true }],
            options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'skip', label: 'Skip', kind: 'deny' }] }) });
        expect(rows()).toEqual(['prompt', 'stream:server-1', 'question:ask']);
        await emit({ type: 'approval.resolved', approvalId: 'ask', status: 'answered', resolvedAt: 3 });
        await emit({ type: 'message.complete', role: 'assistant', messageId: 'answer', content: 'Final' });
        expect(wrapper.get('[data-msg-id="answer"]').element).toBe(row);
        expect(row.querySelector('[data-thinking] + .tool-call-indicator + dl + [data-test-message]')?.textContent).toBe('Final');
        expect(wrapper.findAll('.tool-call-indicator')).toHaveLength(1);
        expect(row.querySelector('time')?.dateTime).toBe(new Date(base.timestamp).toISOString());
        await emit({ type: 'turn.state', state: 'completed' });
        // A later read of the saved history changes nothing on screen.
        connector.detail.messages = [
            { ...base, eventId: 'c1', seq: 1, type: 'message.complete', role: 'user', messageId: 'prompt', content: 'Question' },
            { ...base, eventId: 'c7', seq: 7, type: 'message.complete', role: 'assistant', messageId: 'answer', content: 'Final',
                media: [{ id: 'm1', name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 3 }] },
        ];
        connector.detail.lastEventId = 8;
        await session.openThread(THREAD);
        await flushPromises();
        expect(wrapper.get('[data-msg-id="answer"]').element).toBe(row);
        expect(rows()).toEqual(['prompt', 'answer']);
    });
});
