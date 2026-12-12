import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import Blank from '../../blank/components/ChatInput.vue';
import Carbon from '../../carbon/components/ChatInput.vue';
import Material from '../../material/components/ChatInput.vue';
import LiquidGlass from '../../liquid-glass/components/ChatInput.vue';

vi.mock('~/components/chat/ChatInputDropper.vue', () => ({
    default: {
        name: 'ChatInputDropper',
        props: ['threadId', 'tabId', 'containerWidth', 'contextRevision'],
        emits: ['send', 'cancel-compaction', 'resize'],
        template: '<button />',
    },
}));

describe('themed chat inputs', () => {
    it.each([
        ['Blank', Blank], ['Carbon', Carbon], ['Material', Material], ['Liquid Glass', LiquidGlass],
    ] as const)('%s forwards identity, send confirmation and composer events exactly once', (_, theme) => {
        const onSend = vi.fn(), onCancelCompaction = vi.fn(), onResize = vi.fn();
        const wrapper = mount(theme, { attrs: {
            threadId: 'thread', tabId: 'draft', containerWidth: 800, contextRevision: 3,
            onSend, onCancelCompaction, onResize,
        } });
        try {
            const input = wrapper.getComponent({ name: 'ChatInputDropper' });
            expect(input.props()).toMatchObject({ threadId: 'thread', tabId: 'draft', containerWidth: 1, contextRevision: 3 });
            const payload = {
                text: 'Hello', attachments: [], editorDoc: { type: 'doc' },
                inspectLossyRequest: true, lossyConfirmation: { id: 'preview' }, registerResult: vi.fn(),
            };
            input.vm.$emit('send', payload);
            input.vm.$emit('cancel-compaction');
            input.vm.$emit('resize', { height: 102 });
            expect(onSend).toHaveBeenCalledOnce();
            expect(onSend.mock.calls[0]![0]).toBe(payload);
            expect(onCancelCompaction).toHaveBeenCalledOnce();
            expect(onResize).toHaveBeenCalledExactlyOnceWith({ height: 102 });
        } finally { wrapper.unmount(); }
    });
});
