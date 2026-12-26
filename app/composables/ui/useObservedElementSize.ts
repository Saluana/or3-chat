import { useResizeObserver, type MaybeComputedElementRef } from '@vueuse/core';
import { shallowRef } from 'vue';

/**
 * Size of an element, reported by ResizeObserver alone. VueUse's
 * useElementSize also reads computed style and offset size in onMounted, which
 * forces a layout inside the mount. The observer's first report still arrives
 * before that frame paints.
 */
export function useObservedElementSize(
    target: MaybeComputedElementRef,
    initial = { width: 0, height: 0 },
    box: 'content-box' | 'border-box' = 'content-box',
) {
    const width = shallowRef(initial.width);
    const height = shallowRef(initial.height);
    useResizeObserver(target, ([entry]) => {
        if (!entry) return;
        const border = box === 'border-box' ? entry.borderBoxSize[0] : undefined;
        width.value = border?.inlineSize ?? entry.contentRect.width;
        height.value = border?.blockSize ?? entry.contentRect.height;
    }, { box });
    return { width, height };
}
