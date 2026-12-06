import { ref } from 'vue';
import { createSharedComposable, useEventListener } from '@vueuse/core';

/** Phone taps browse a SelectMenu without opening the keyboard until Search is tapped. */
export const useSelectMenuSearchFocus = createSharedComposable(() => {
    const suppressAutofocus = ref(false);
    const target = () => import.meta.client ? document : undefined;
    const isListboxTrigger = (event: Event) => event.target instanceof Element
        && Boolean(event.target.closest('button[aria-haspopup="listbox"][data-slot="base"]'));

    useEventListener(target, 'pointerdown', (event: PointerEvent) => {
        if (!isListboxTrigger(event)) return;
        suppressAutofocus.value = event.pointerType === 'touch' && !matchMedia('(min-width: 768px)').matches;
    }, { capture: true, passive: true });
    useEventListener(target, 'keydown', (event: KeyboardEvent) => {
        if (isListboxTrigger(event)) suppressAutofocus.value = false;
    }, { capture: true });
    useEventListener(target, 'click', (event: MouseEvent) => {
        if (event.detail === 0 && !('pointerType' in event && event.pointerType === 'touch') && isListboxTrigger(event)) {
            // Assistive technology (or keyboard activation) can click without a pointerdown.
            suppressAutofocus.value = false;
        }
    }, { capture: true, passive: true });

    function searchInput<T extends object>(options: T): T & { autofocus?: boolean } {
        return suppressAutofocus.value ? { ...options, autofocus: false } : options;
    }

    return { searchInput, suppressAutofocus };
});
