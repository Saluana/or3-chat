import { computed, ref, watch } from 'vue';
import { createSharedComposable } from '@vueuse/core';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { isMobile } from '~/state/global';

// A phone's sidebar covers the chat. On desktop, defer to any visible pane
// already showing the connection problem or unlock controls.
const usePromptCount = createSharedComposable(() => ref(0));

export function useLinkedPrompt(showing?: () => boolean) {
    const count = usePromptCount();
    if (showing) {
        const active = useCachedViewActivity();
        watch(() => active.value && showing(), (visible, _, onCleanup) => {
            if (!visible) return;
            count.value++;
            onCleanup(() => { count.value--; });
        }, { immediate: true });
    }
    return computed(() => !isMobile.value && count.value > 0);
}
