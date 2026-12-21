import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { h, shallowRef } from 'vue';
import { useObservedElementSize } from '../useObservedElementSize';

it.each(['content-box', 'border-box'] as const)('tracks %s without reading layout at mount', box => {
    const disconnect = vi.fn();
    let report!: ResizeObserverCallback;
    vi.stubGlobal('ResizeObserver', class {
        constructor(callback: ResizeObserverCallback) { report = callback; }
        observe() {}
        disconnect = disconnect;
    });
    const target = document.createElement('div');
    const read = vi.spyOn(target, 'offsetWidth', 'get');
    const style = vi.spyOn(window, 'getComputedStyle');
    try {
        const wrapper = mount({
            setup() { return useObservedElementSize(shallowRef(target), { width: 90, height: 20 }, box); },
            render: () => h('div'),
        });
        expect(read).not.toHaveBeenCalled();
        expect(style).not.toHaveBeenCalledWith(target);
        expect(wrapper.vm.width).toBe(90);
        report([{
            target, contentRect: new DOMRect(0, 0, 88.5, 32),
            borderBoxSize: [{ inlineSize: 94.5, blockSize: 38 }],
            contentBoxSize: [], devicePixelContentBoxSize: [],
        }], {} as ResizeObserver);
        expect(wrapper.vm.width).toBe(box === 'border-box' ? 94.5 : 88.5);
        expect(wrapper.vm.height).toBe(box === 'border-box' ? 38 : 32);
        wrapper.unmount();
        expect(disconnect).toHaveBeenCalled();
    } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
