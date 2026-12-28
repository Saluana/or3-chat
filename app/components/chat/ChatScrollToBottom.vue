<script setup lang="ts">
import { computed } from 'vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { disclosureMotionDuration } from '~/utils/motion';

const props = defineProps<{ distance: number; gap: number; /** What is waiting down there. */ label?: string }>();
const emit = defineEmits<{ jump: [options: { smooth: boolean }] }>();
// Traversing the trailing padding still leaves the latest message visible.
const visible = computed(() => props.distance > props.gap);
const opacity = computed(() => Math.min(1, Math.max(0, props.distance) / 150));
const iconScrollToBottom = useIcon('chat.scrollToBottom');

const scrollToBottomOverrides = useThemeOverrides({
    component: 'button',
    context: 'chat',
    identifier: 'chat.scroll-to-bottom',
    isNuxtUI: true,
});

const scrollToBottomButtonProps = computed(() => ({
    icon: iconScrollToBottom.value || 'heroicons:arrow-down-20-solid',
    size: 'sm' as const,
    color: 'primary' as const,
    variant: 'solid' as const,
    ui: { base: 'rounded-[var(--app-radius-pill,9999px)]' },
    class: 'shadow-lg',
    ...scrollToBottomOverrides.value,
}));
</script>

<template>
    <Transition name="or3-fade">
        <div v-show="visible"
            class="absolute bottom-full left-0 right-0 mb-2 flex justify-center pointer-events-none"
            :inert="!visible"
        >
            <!-- The distance fade lives on an inner layer so it cannot
                 override the wrapper's enter fade. -->
            <div
                class="chat-scroll-to-bottom-backdrop min-w-0 max-w-full transition-opacity duration-200"
                :style="{ opacity }"
            >
                <UButton
                    v-bind="scrollToBottomButtonProps"
                    :label="label"
                    :title="label"
                    :aria-label="label ?? 'Scroll to bottom'"
                    @click="emit('jump', { smooth: disclosureMotionDuration() > 0 })"
                    class="chat-scroll-to-bottom max-w-full"
                    :class="{ 'pointer-events-auto': visible }"
                />
            </div>
        </div>
    </Transition>
</template>

<style scoped>
/* A soft, blurred surface ring keeps the control readable over message text,
   including translucent theme buttons. */
.chat-scroll-to-bottom-backdrop {
    padding: 4px;
    border-radius: var(--app-radius-pill, 9999px);
    background: color-mix(in srgb, var(--md-surface) 72%, transparent);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
}
/* Keep a long agent name from pushing the jump control out of a split pane. */
.chat-scroll-to-bottom :deep([data-slot="label"]) {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
}
@media (prefers-reduced-transparency: reduce) {
    .chat-scroll-to-bottom-backdrop {
        background: var(--md-surface);
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
    }
}
</style>
