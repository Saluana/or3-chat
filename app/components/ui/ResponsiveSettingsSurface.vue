<template>
    <component :is="surface" v-model:open="open" v-bind="surfaceProps">
        <slot />
        <template #content>
            <div
                v-if="mobile"
                class="chat-settings-sheet-handle flex h-8 w-full shrink-0 cursor-grab items-center justify-center active:cursor-grabbing"
                aria-hidden="true"
                v-bind="handleProps"
            >
                <span class="h-1 w-10 rounded-full bg-[color:var(--md-on-surface-variant)]/40" />
            </div>
            <slot name="content" />
        </template>
    </component>
</template>

<script setup lang="ts">
import { computed, resolveComponent, watch } from 'vue';
import type { FocusOutsideEvent, PointerDownOutsideEvent } from 'reka-ui';
import { useBottomSheetDrag } from '~/composables/ui/useBottomSheetDrag';

const props = defineProps<{
    mobile: boolean;
    title: string;
    description: string;
    popoverClass?: string;
    fitContent?: boolean;
    manualFocusReturn?: boolean;
    /** Anchors the desktop popover to an element when it has no trigger slot. */
    reference?: HTMLElement;
}>();
const open = defineModel<boolean>('open', { required: true });
const popover = resolveComponent('UPopover');
const slideover = resolveComponent('USlideover');
const surface = computed(() => props.mobile ? slideover : popover);
const { offset, isDragging, handleProps, reset } = useBottomSheetDrag(open, () => { open.value = false; });

function guardOutside(event: PointerDownOutsideEvent | FocusOutsideEvent) {
    const pointer = event.detail.originalEvent;
    // Mirroring may emit an off-page root sentinel before the real touch.
    if (pointer instanceof PointerEvent && pointer.target === document.documentElement &&
        pointer.clientX === -1 && pointer.clientY === -1) event.preventDefault();
}

// iOS 26 Safari tints its status bar from the fixed overlay at the top edge and
// keeps that grey after the overlay leaves; this app's root never scrolls to
// resample it. A brief page-surface strip at the edge (over the header's own
// surface padding) makes Safari take the page colour again.
function resampleStatusBarTint() {
    if (!navigator.maxTouchPoints || !CSS.supports('-webkit-touch-callout', 'none')) return;
    const strip = document.createElement('div');
    strip.setAttribute('aria-hidden', 'true');
    strip.style.cssText = 'position:fixed;inset:0 0 auto;height:12px;'
        + 'background:var(--md-surface);pointer-events:none;z-index:2147483647';
    document.body.append(strip);
    setTimeout(() => strip.remove(), 500);
}

function guardReturn(event: Event) {
    if (props.manualFocusReturn) event.preventDefault();
}

const surfaceProps = computed(() => props.mobile ? {
    side: 'bottom' as const,
    title: props.title,
    description: props.description,
    content: {
        style: { translate: `0 ${offset.value}px` },
        'data-dragging': isDragging.value || undefined,
        onInteractOutside: guardOutside,
        onCloseAutoFocus: guardReturn,
    },
    ui: {
        overlay: 'bg-black/40',
        content: (props.fitContent ? 'h-auto max-h-[min(72svh,720px)] ' : 'h-[min(88svh,720px)] ') + 'chat-settings-sheet divide-y-0 overflow-hidden rounded-t-[var(--md-border-radius-large,24px)] bg-[color:var(--md-surface)] pb-[env(safe-area-inset-bottom)]',
    },
    'onAfter:leave': () => { reset(); resampleStatusBarTint(); },
} : {
    class: props.popoverClass,
    reference: props.reference,
    content: { onCloseAutoFocus: guardReturn, side: 'top' as const, collisionPadding: 16, 'aria-label': props.title },
    ui: {
        content: 'data-[state=open]:animate-[fade-in_100ms_var(--ease-out)] data-[state=closed]:animate-[fade-out_100ms_var(--ease-out)] motion-reduce:data-[state=open]:animate-none motion-reduce:data-[state=closed]:animate-none',
    },
});

// A breakpoint change replaces the overlay and its focus scope.
watch(() => props.mobile, () => { open.value = false; });
</script>
