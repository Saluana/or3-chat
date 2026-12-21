import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { h } from 'vue';
import { useRailDrag } from '../useRailDrag';

it('skips rail geometry while no drag is active', () => {
    const rail = document.createElement('aside');
    const bounds = vi.spyOn(rail, 'getBoundingClientRect');
    const wrapper = mount({
        setup() {
            const drag = useRailDrag({
                keys: () => [], element: () => undefined, rail: () => rail,
                topScroll: () => null, footerScroll: () => null, commit: vi.fn(),
            });
            return () => h('div', drag.dropSlot() ? 'dragging' : 'idle');
        },
    });
    expect(wrapper.text()).toBe('idle');
    expect(bounds).not.toHaveBeenCalled();
    wrapper.unmount();
});
