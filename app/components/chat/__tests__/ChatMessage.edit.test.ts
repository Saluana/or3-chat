import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { EditorContent } from '@tiptap/vue-3';
import { expect, it, vi } from 'vitest';
import { serializeError } from '~~/shared/errors';
import ChatMessage from '../ChatMessage.vue';
import MessageEditor from '../MessageEditor.vue';

it.each(['beforeunload', 'unmount'])('recovers the final debounced inline input on %s', async action => {
    const open = async () => {
        const wrapper = mount(defineComponent({
            props: { visible: Boolean },
            setup(props) {
                return () => props.visible ? h(ChatMessage, {
                    message: { id: 'debounced-' + action, text: 'original', role: 'user' }, threadId: 'thread',
                }) : null;
            },
        }), {
            attachTo: document.body,
            props: { visible: true },
            global: { stubs: { LazyChatMessageEditor: MessageEditor, ThreadChildLinks: true, ProjectMessageContext: true } },
        });
        await wrapper.get('button[aria-label="Edit message"]').trigger('click');
        await flushPromises();
        return wrapper;
    };
    const first = await open();
    const editor = first.getComponent(EditorContent).props('editor')!;
    editor.view.focus();
    editor.commands.setContent('<p>last keystroke</p>');
    if (action === 'beforeunload')
        expect(window.dispatchEvent(new Event(action, { cancelable: true }))).toBe(false);
    await first.setProps({ visible: false });
    first.unmount();
    const second = await open();
    try {
        expect(second.getComponent(MessageEditor).props('modelValue')).toBe('last keystroke');
        second.getComponent(MessageEditor).vm.$emit('cancel');
    } finally { second.unmount(); }
});

vi.mock('~/utils/stream-markdown', () => ({ StreamMarkdown: {}, streamMarkdownComponents: {} }));

it('offers Retry only while the empty interrupted reply is eligible', async () => {
    const message = { id: 'empty', role: 'assistant' as const, text: '', error: 'stream_interrupted' };
    const wrapper = mount(ChatMessage, {
        props: { message, canRetry: true },
        global: { stubs: { ThreadChildLinks: true, ProjectMessageContext: true } },
    });
    try {
        expect(wrapper.get('[role="alert"]').text()).toContain('Choose Retry');
        await wrapper.setProps({ canRetry: false });
        expect(wrapper.get('[role="alert"]').text()).toBe('Response interrupted.');
        await wrapper.setProps({ message: { ...message, error: 'stopped' } });
        expect(wrapper.text()).toContain('Response stopped.');
        expect(wrapper.text()).not.toContain('Retry');
    } finally { wrapper.unmount(); }
});

it.each([undefined, 'ERR_RATE_LIMIT', 'ERR_STREAM_FAILURE'] as const)(
    'keeps interruption guidance accurate for %s', async code => {
        const wrapper = mount(ChatMessage, {
            props: {
                message: { id: 'partial', text: 'Incomplete', role: 'assistant', error: 'stream_interrupted',
                    errorEnvelope: code && serializeError(new Error('failure'), { code }) },
                threadId: 'thread', canRetry: false,
            },
            global: { stubs: { ThreadChildLinks: true, ProjectMessageContext: true } },
        });
        try {
            expect(wrapper.text()).toContain('Choose Continue');
            expect(wrapper.text()).not.toMatch(/reply saved|Try sending your message again|or Retry/i);
            expect(wrapper.text().includes('Please wait a moment')).toBe(code === 'ERR_RATE_LIMIT');
            await wrapper.setProps({ canRetry: true });
            expect(wrapper.text()).toContain('or Retry');
        } finally { wrapper.unmount(); }
    },
);

it('places agent activity between reasoning and the answer, including while waiting', async () => {
    const message = { id: 'pending', role: 'assistant' as const, text: '', pending: true };
    const wrapper = mount(ChatMessage, {
        props: { agent: true, message },
        slots: { 'agent-activity': '<div data-activity />' },
        global: { stubs: { ThreadChildLinks: true, ProjectMessageContext: true } },
    });
    try {
        expect(wrapper.find('[data-activity] + .loading-generating').exists()).toBe(true);
        await wrapper.setProps({ message: { ...message, reasoning_text: 'Checking', text: 'Reply' } });
        expect(wrapper.find('.reasoning-accordion-wrapper + [data-activity] + .message-body').exists()).toBe(true);
        expect(wrapper.find('.loading-generating').exists()).toBe(false);
    } finally { wrapper.unmount(); }
});

it.each([false, true])('keeps Copy feedback inside the button (agent=%s)', async agent => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const updated = vi.fn();
    const paneClick = vi.fn();
    vi.useFakeTimers();
    const wrapper = mount(defineComponent({
        render: () => h('div', { onClick: paneClick }, [
            h(ChatMessage, { agent, message: { id: 'a', text: 'Reply', role: 'assistant' }, onVnodeUpdated: updated }),
            h(ChatMessage, { agent, message: { id: 'b', text: 'Next', role: 'user' }, onVnodeUpdated: updated }),
        ]),
    }), {
        global: { stubs: { ThreadChildLinks: true, ProjectMessageContext: true } },
    });
    try {
        await flushPromises();
        updated.mockClear();
        const copy = wrapper.get('.cm-assistant [aria-label="Copy message"]');
        const next = wrapper.get('.cm-user').element;
        await copy.trigger('click');
        await flushPromises();
        expect(writeText).toHaveBeenCalledWith('Reply');
        expect(copy.text()).toContain('Copied');
        expect(paneClick).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1500);
        expect(copy.text()).not.toContain('Copied');
        expect(wrapper.get('.cm-user').element).toBe(next);
        expect(updated).not.toHaveBeenCalled();
    } finally {
        wrapper.unmount();
        vi.useRealTimers();
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
        else Reflect.deleteProperty(navigator, 'clipboard');
    }
});
