<script setup lang="ts">
import { Comment, Fragment, computed, useSlots, type VNode } from 'vue';
import type { ModalProps } from '@nuxt/ui';
import { useIcon } from '~/composables/useIcon';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';

defineOptions({ inheritAttrs: false });

const slots = useSlots();

function flattenSlotVNodes(nodes: VNode[]): VNode[] {
    const out: VNode[] = [];
    for (const node of nodes) {
        if (node.type === Comment) continue;
        if (node.type === Fragment && Array.isArray(node.children)) {
            out.push(...flattenSlotVNodes(node.children as VNode[]));
        } else {
            out.push(node);
        }
    }
    return out;
}

const footerButtonsOnly = computed(() => {
    const raw = slots.footer?.();
    if (!raw?.length) return false;
    const nodes = flattenSlotVNodes(raw);
    return nodes.length > 0 && nodes.every((node) => {
        if (node.type === 'button') return true;
        if (typeof node.type === 'object' && node.type !== null) {
            const name = (node.type as { name?: string; __name?: string }).name
                || (node.type as { name?: string; __name?: string }).__name;
            return name === 'UButton' || name === 'Button';
        }
        return false;
    });
});

const props = withDefaults(defineProps<{
    open: boolean;
    title: string;
    size?: 'sm' | 'md' | 'lg' | 'workspace';
    contained?: boolean;
    closeLabel?: string;
    ui?: ModalProps['ui'];
    content?: ModalProps['content'];
}>(), { size: 'sm' });

const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const closeIcon = useIcon('ui.close');
const dialogContent = useDialogFocus(
    () => props.content,
    () => props.size === 'workspace' ? 'workspace' : 'center',
    { keepPhoneHeight: true },
);
// A contained dialog leaves neighboring controls available and lets its caller restore focus.
const containedContent = computed<ModalProps['content']>(() => ({
    ...props.content,
    onInteractOutside(event) {
        props.content?.onInteractOutside?.(event);
        event.preventDefault();
    },
    onCloseAutoFocus(event) {
        props.content?.onCloseAutoFocus?.(event);
        event.preventDefault();
    },
}));
const widths = {
    sm: 'max-w-[560px]',
    md: 'max-w-[700px]',
    lg: 'max-w-[880px]',
    workspace: 'max-w-[1280px]',
};

// Themes own the surface; the shared shell owns spacing and geometry.
// The scrim only dims: a full-viewport backdrop blur flashes while content scrolls.
const modalUi = computed<ModalProps['ui']>(() => ({
    ...props.ui,
    overlay: [props.ui?.overlay, 'bg-[var(--md-dialog-backdrop)]!'].filter(Boolean).join(' '),
    content: [
        props.ui?.content,
        'app-modal h-auto overflow-hidden rounded-[var(--md-border-radius-large,var(--md-border-radius))] ring-0 divide-y-0 border-[length:var(--md-border-width)] border-[color:var(--md-border-color)] bg-[var(--md-menu-surface,var(--md-surface))] text-[var(--md-on-surface)]',
        props.size === 'workspace' && 'app-modal--workspace',
        props.contained ? 'static! translate-none! w-full max-w-full max-h-full!' : 'w-[calc(100dvw-2rem)] max-h-[calc(100dvh-2rem)]!',
        !props.contained && widths[props.size],
        !props.contained && props.size === 'workspace' && 'h-[min(800px,calc(100dvh-2rem))] max-sm:w-[calc(100dvw/var(--app-ui-zoom,1))] max-sm:h-[calc(100dvh/var(--app-ui-zoom,1))] max-sm:max-w-none max-sm:max-h-[calc(100dvh/var(--app-ui-zoom,1))]! max-sm:rounded-none max-sm:border-0 max-sm:pt-[env(safe-area-inset-top)]',
    ].filter(Boolean).join(' '),
    header: [props.ui?.header, 'relative flex shrink-0 items-center justify-between gap-4 min-h-0! px-6! py-5! bg-transparent! text-[var(--md-on-surface)]!'].filter(Boolean).join(' '),
    wrapper: 'min-w-0 flex-1',
    title: [props.ui?.title, 'line-clamp-2 wrap-anywhere text-[20px]! font-semibold! leading-7! text-[var(--md-on-surface)]!'].filter(Boolean).join(' '),
    description: 'sr-only!',
    close: 'relative! top-auto! end-auto! size-[44px]! min-h-[44px]! min-w-[44px]! shrink-0 p-0! flex items-center justify-center shadow-none! [&_[data-slot=leadingIcon]]:size-5!',
    body: [props.ui?.body, props.size === 'workspace'
        ? 'min-h-0 min-w-0 flex-1 overflow-hidden! p-0! border-0!'
        : 'min-h-0 min-w-0 px-6! pt-7! pb-6! border-0!'].filter(Boolean).join(' '),
    footer: [
        props.ui?.footer,
        footerButtonsOnly.value && 'app-modal-footer--buttons-only',
        'flex shrink-0 items-center justify-end gap-2.5! px-6! pt-1! pb-6! border-0!',
    ].filter(Boolean).join(' '),
}));
</script>

<template>
    <UModal
        v-bind="contained ? { ...$attrs, modal: false, portal: false, overlay: false, scrollable: false, fullscreen: false, transition: false, dismissible: true } : $attrs"
        :open="open"
        :title="title"
        :close-icon="closeIcon"
        :close="true"
        :ui="modalUi"
        :content="contained ? containedContent : dialogContent"
        @update:open="emit('update:open', $event)"
    >
        <template v-if="$slots.title" #title><slot name="title" /></template>
        <template v-if="closeLabel" #close="{ ui }">
            <UButton
                :icon="closeIcon"
                color="neutral"
                variant="ghost"
                :aria-label="closeLabel"
                data-slot="close"
                :class="ui.close({ class: modalUi?.close })"
            />
        </template>
        <template v-if="$slots.actions" #actions>
            <slot name="actions" />
        </template>
        <template #body>
            <slot />
        </template>
        <template v-if="$slots.footer" #footer>
            <slot name="footer" />
        </template>
    </UModal>
</template>

<style>
.app-modal {
    box-shadow: var(--app-elevation-high, 0 20px 64px rgb(15 23 42 / 0.16));
}

.app-modal [data-slot='body'] {
    overscroll-behavior: contain;
    overflow-wrap: anywhere;
}

.app-modal [data-slot='footer'],
.app-modal [data-slot='footer'] > div {
    flex-wrap: wrap;
    min-width: 0;
}

@layer utilities {
.app-modal > [data-slot='header'] {
    padding: 20px 24px !important;
    border-bottom: var(--md-border-width) solid var(--md-border-color) !important;
    align-items: center;
}

@media (max-width: 767px), (pointer: coarse) {
    .app-modal { --app-modal-touch-size: calc(44px / var(--app-ui-zoom, 1)); }
    /* Switches, radio buttons, and controls whose full label row is the touch target, keep their painted size. */
    .app-modal[role=dialog] button:not([role='switch'], [role='radio'], .app-modal-row-target) {
        min-height: var(--app-modal-touch-size) !important;
    }
    .app-modal [data-slot='close'] {
        width: var(--app-modal-touch-size) !important;
        height: var(--app-modal-touch-size) !important;
        min-width: var(--app-modal-touch-size) !important;
        padding: 0 !important;
    }
    .app-modal [data-slot='footer'] button {
        max-width: 100%;
        white-space: normal;
    }
}

.app-modal[data-compact-viewport] [data-slot='header'] { padding: 16px !important; gap: 8px; }
.app-modal[data-compact-viewport]:not(.app-modal--workspace) > [data-slot='body'] { padding: 16px !important; }
.app-modal[data-compact-viewport] [data-slot='footer'] { padding: 4px 16px max(16px, var(--dialog-safe-area-bottom, env(safe-area-inset-bottom))) !important; }

@media (max-width: 639px), (max-height: 500px) {
    .app-modal [data-slot='header'] {
        padding: 16px !important;
        gap: 8px;
    }
    .app-modal:not(.app-modal--workspace) > [data-slot='body'] {
        padding: 16px !important;
    }
    .app-modal [data-slot='footer'] {
        padding: 4px 16px max(16px, var(--dialog-safe-area-bottom, env(safe-area-inset-bottom))) !important;
    }
}

.app-modal [data-slot='label'] {
    margin-bottom: 0;
    padding-inline: 0;
}
}
</style>
