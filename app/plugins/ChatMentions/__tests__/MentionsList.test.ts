import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import MentionsList from '../MentionsList.vue';

vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('') }));
vi.mock('../useChatMentions', () => ({ mentionResultsPerGroup: () => 5 }));
vi.mock('~/components/search/PaletteImageThumb.vue', () => ({ default: { template: '<span />' } }));

it('keeps IME confirmation and navigation out of both mention keyboard paths', () => {
    const command = vi.fn();
    const wrapper = mount(MentionsList, {
        props: { items: [{ id: 'a', label: '東京', source: 'chat' }], command },
        global: { stubs: { UIcon: true } },
    });
    try {
        const input = wrapper.get('input').element;
        for (const key of ['Enter', 'ArrowDown', 'ArrowUp']) {
            for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
                const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
                input.dispatchEvent(event);
                expect(event.defaultPrevented).toBe(false);
                expect(wrapper.vm.onKeyDown({ event })).toBe(false);
            }
        }
        expect(command).not.toHaveBeenCalled();
        const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
        input.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(wrapper.vm.onKeyDown({ event })).toBe(true);
        expect(command).toHaveBeenCalledTimes(2);
    } finally { wrapper.unmount(); }
});
