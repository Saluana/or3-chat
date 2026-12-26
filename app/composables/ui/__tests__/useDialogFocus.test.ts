import { mount } from '@vue/test-utils';
import { h } from 'vue';
import { expect, it, vi } from 'vitest';
import { useDialogFocus } from '../useDialogFocus';

it('tabs through the summary and only visits license text when expanded', async () => {
    const wrapper = mount({
        setup() {
            const content = useDialogFocus();
            return () => h('div', { onKeydown: content.value.onKeydown }, [
                h('button', 'In plan'),
                h('details', [
                    h('summary', 'License'),
                    h('pre', { tabindex: 0 }, 'License text'),
                ]),
                h('button', { role: 'checkbox' }, 'Approve'),
            ]);
        },
    }, { attachTo: document.body });
    try {
        // Even collapsed content can report a layout box in Chromium.
        for (const element of (wrapper.element as HTMLElement).querySelectorAll<HTMLElement>('*')) {
            element.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
            element.scrollIntoView = vi.fn();
        }
        const tab = async (selector: string, shiftKey = false) => {
            await wrapper.trigger('keydown', { key: 'Tab', shiftKey });
            expect(document.activeElement).toBe(wrapper.get(selector).element);
        };
        wrapper.get('button').element.focus();
        await tab('summary');
        await tab('[role="checkbox"]');
        await tab('summary', true);
        wrapper.get('details').element.open = true;
        await tab('pre');
        await tab('[role="checkbox"]');
        await tab('pre', true);
    } finally {
        wrapper.unmount();
    }
});
