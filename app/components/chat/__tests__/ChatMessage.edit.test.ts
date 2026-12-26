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
