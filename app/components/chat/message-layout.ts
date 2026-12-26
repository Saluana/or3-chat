import { computed, ref } from 'vue';
import { useMediaQuery } from '@vueuse/core';

export const CHAT_MESSAGE_ROW_CLASS =
  "messages-container mx-auto sm:max-w-[768px] px-1.5 pb-6 not-first:group relative w-full min-w-0 break-words";

export const DEFAULT_INPUT_HEIGHT = 140;
export const inputWrapperClass =
    'pointer-events-none absolute inset-x-0 bottom-0 z-10 max-md:z-40';
export const innerInputContainerClass =
    'pointer-events-none flex justify-center md:pr-[11px] px-1 pb-2 max-md:pb-[calc(env(safe-area-inset-bottom)+6px)]';

export function chatBottomPadding(input: number, height: number, mobile: boolean) {
    if (!mobile) return Math.round(input + 84);
    const gap = height ? Math.min(108, Math.max(32, height - input - 120)) : 108;
    return Math.round(input + gap);
}

export function useChatList() {
    // Mount more rows on touch devices to cover fast flings.
    const finePointer = useMediaQuery('(hover: hover) and (pointer: fine)');
    const listProps = computed(() => ({
        estimateHeight: 160,
        overscan: finePointer.value ? 700 : 1200,
        bottomThreshold: 5,
        paddingTop: 28,
    }));
    const atBottom = ref(true);
    const historyNavigation = ref(false);
    const distanceFromBottom = ref(0);
    const hasScrolledPastTop = ref(false);
    // Initial row measurements can report a gap before bottom anchoring settles.
    const jumpDistance = computed(() =>
        historyNavigation.value && !atBottom.value ? distanceFromBottom.value : 0
    );

    function updateScroll(payload: {
        scrollTop: number;
        scrollHeight: number;
        clientHeight: number;
        isAtBottom: boolean;
    }) {
        hasScrolledPastTop.value = payload.scrollTop > 0 && payload.scrollHeight > payload.clientHeight;
        atBottom.value = payload.isAtBottom;
        const nextDistance = payload.scrollHeight - payload.scrollTop - payload.clientHeight;
        if (atBottom.value || distanceFromBottom.value <= 200 || nextDistance <= 200) {
            distanceFromBottom.value = nextDistance;
        }
    }

    return { finePointer, listProps, atBottom, historyNavigation, hasScrolledPastTop, jumpDistance, updateScroll };
}
