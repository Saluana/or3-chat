<script setup lang="ts">
import { computed } from 'vue';
import { useDialogFocus } from '~/composables/ui/useDialogFocus';
import { useVisibleDialogFrame } from '~/composables/ui/useDialogViewport';

const props = defineProps<{ title: string; editing?: boolean; busy?: boolean; fullscreen?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const frame = useVisibleDialogFrame();
const focus = useDialogFocus(() => ({
    onOpenAutoFocus(event) {
        const field = (event.target as HTMLElement)?.querySelector<HTMLElement>('[data-initial-focus]');
        if (field) {
            event.preventDefault();
            field.focus();
        }
    },
}));
const content = computed(() => {
    const visible = frame.value;
    if (!visible || (visible.width >= 640 && !props.fullscreen)) return focus.value;
    // Convert the keyboard-obscured area to the zoomed dialog's local units.
    const inset = Math.max(0, visible.layoutHeight - visible.height - visible.top);
    return { ...focus.value, style: {
        '--sheet-bottom': `calc(${inset}px / var(--app-ui-zoom, 1))`,
        '--sheet-height': `calc(${visible.height}px / var(--app-ui-zoom, 1))`,
    } };
});
</script>

<template>
    <UModal :open="true" :title="title" :close="false" :content="content"
        :dismissible="!editing && !busy"
        :ui="{
            overlay: 'bg-[var(--md-dialog-backdrop)]!',
            content: 'project-resource-sheet ' + (fullscreen ? 'resource-fullscreen' : ''),
            header: 'sr-only!', body: 'p-0! min-h-0 overflow-y-auto',
        }"
        @update:open="!$event && emit('close')">
        <template #body>
            <div class="resource-body" @keydown.esc.stop.prevent="!busy && emit('close')">
                <header class="flex items-center gap-2 mb-3">
                    <UButton v-if="editing" label="Cancel" variant="ghost" color="neutral" :disabled="busy" @click="emit('close')" />
                    <h2 class="text-base font-semibold min-w-0 truncate flex-1" :class="{ 'text-center': editing }">{{ title }}</h2>
                    <slot name="action" />
                    <UButton v-if="!editing" icon="i-lucide-x" aria-label="Close" square variant="ghost" color="neutral" @click="emit('close')" />
                </header>
                <slot />
            </div>
        </template>
    </UModal>
</template>

<style>
.project-resource-sheet[data-slot="content"] {
    width: min(30rem, 94vw);
    color: var(--md-on-surface);
    background: var(--md-menu-surface, var(--md-surface));
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    overflow: hidden;
    border: none;
    box-shadow: var(--app-elevation-medium);
}
.project-resource-sheet .resource-body { padding: 1rem; }
.project-resource-sheet .resource-body > header { color: var(--md-on-surface); }
@media (max-width: 639px) {
    .project-resource-sheet[data-slot="content"] {
        top: auto !important;
        bottom: var(--sheet-bottom, 0px) !important;
        translate: -50% 0 !important;
        width: calc(100dvw / var(--app-ui-zoom, 1)) !important;
        max-width: none !important;
        max-height: var(--sheet-height, 90dvh) !important;
        border-bottom-left-radius: 0;
        border-bottom-right-radius: 0;
    }
    .project-resource-sheet .resource-body { padding: .75rem 1rem calc(1rem + env(safe-area-inset-bottom)); }
}
.project-resource-sheet.resource-fullscreen[data-slot="content"] {
    top: auto !important;
    bottom: var(--sheet-bottom, 0px) !important;
    translate: -50% 0 !important;
    width: calc(100dvw / var(--app-ui-zoom, 1)) !important;
    height: var(--sheet-height, calc(100dvh / var(--app-ui-zoom, 1))) !important;
    max-width: none !important;
    max-height: none !important;
    border-radius: 0;
    padding-top: env(safe-area-inset-top);
}
</style>
