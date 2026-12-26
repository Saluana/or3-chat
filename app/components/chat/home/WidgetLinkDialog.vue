<script setup lang="ts">
import { computed, ref, resolveComponent } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import { useBottomSheetDrag } from '~/composables/ui/useBottomSheetDrag';

const props = defineProps<{ destination: string }>();
const emit = defineEmits<{ close: [] }>();
const host = computed(() => new URL(props.destination).hostname);
const mobile = useMediaQuery('(max-width: 767px)');
const modal = resolveComponent('UModal');
const sheet = resolveComponent('USlideover');
const open = ref(true);
const dismiss = () => { open.value = false; };
const { offset, isDragging, handleProps } = useBottomSheetDrag(open, dismiss);
const surface = computed(() => mobile.value ? {
    side: 'bottom',
    content: { style: { translate: `0 ${offset.value}px` }, 'data-dragging': isDragging.value || undefined },
    ui: { content: 'chat-settings-sheet h-auto max-h-[85svh] rounded-t-[var(--md-border-radius-large,24px)] pb-[env(safe-area-inset-bottom)] divide-y-0' },
} : {
    ui: { content: 'max-w-[26rem] rounded-[var(--md-border-radius-large,20px)] divide-y-0' },
});
</script>

<template>
    <component :is="mobile ? sheet : modal" v-model:open="open" v-bind="surface"
        title="Open external link?" :description="`This link opens ${host} in a new tab outside OR3.`"
        @after:leave="emit('close')">
        <template #content>
            <div v-if="mobile" v-bind="handleProps" aria-hidden="true"
                class="chat-settings-sheet-handle flex h-8 shrink-0 items-center justify-center">
                <span class="h-1 w-10 rounded-full bg-(--md-on-surface-variant)/40" />
            </div>
            <div class="min-w-0 overflow-y-auto px-6 pb-6 pt-6 max-md:pt-1 text-(--md-on-surface)">
                <h2 class="text-xl font-semibold tracking-tight">Open external link?</h2>
                <p class="mt-1.5 text-sm leading-5 text-(--md-on-surface-variant)">
                    This site will open in a new tab outside OR3.
                </p>
                <div class="my-5 flex items-center gap-3 rounded-[var(--md-border-radius,12px)] bg-(--md-surface-container) p-3">
                    <span class="grid size-10 shrink-0 place-items-center rounded-full bg-(--md-primary-container) text-(--md-on-primary-container)">
                        <UIcon name="i-lucide-globe" class="size-5" aria-hidden="true" />
                    </span>
                    <div class="min-w-0" dir="ltr">
                        <p class="wrap-anywhere text-sm font-semibold">{{ host }}</p>
                        <p class="mt-0.5 max-h-16 overflow-y-auto break-all text-xs leading-4 text-(--md-on-surface-variant)">{{ destination }}</p>
                    </div>
                </div>
                <div class="flex justify-end gap-3">
                    <UButton color="neutral" variant="outline" class="min-h-11 justify-center max-md:flex-1" @click="dismiss">Cancel</UButton>
                    <UButton :to="destination" external target="_blank" rel="noopener noreferrer"
                        trailing-icon="i-lucide-external-link" class="min-h-11 justify-center max-md:flex-1"
                        @click="dismiss">Open link</UButton>
                </div>
            </div>
        </template>
    </component>
</template>
