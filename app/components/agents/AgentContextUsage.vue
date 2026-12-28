<script setup lang="ts">
import ChatContextMeter from '~/components/chat/ChatContextMeter.vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { computed } from 'vue';
import type { AgentUsage } from '~~/packages/agent-connector/src/contracts';
const props = defineProps<{ usage: AgentUsage }>();
const theme = useThemeOverrides({
    component: 'popover', context: 'chat', identifier: 'chat.agent-context', isNuxtUI: true,
});
const percent = computed(() => Math.min(100, 100 * props.usage.used / props.usage.size));
const label = computed(() => percent.value > 0 && percent.value < 1 ? '<1%' : Math.round(percent.value) + '%');
const summary = computed(() => props.usage.used.toLocaleString() + ' of ' + props.usage.size.toLocaleString() + ' tokens');
</script>

<template>
    <UPopover v-bind="theme" :content="{ side: 'top', align: 'end', sideOffset: 10, collisionPadding: 12 }">
        <button type="button" class="context-usage grid size-8 place-items-center"
            :aria-label="'Context used, ' + label" :title="label + ' context used · ' + summary">
            <svg viewBox="0 0 20 20" class="size-[18px] -rotate-90" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                <circle cx="10" cy="10" r="8" opacity=".16" />
                <circle v-if="percent" cx="10" cy="10" r="8" pathLength="100" :stroke-dasharray="percent + ' 100'"
                    stroke-linecap="round" :class="percent >= 90 ? 'text-error' : percent >= 70 ? 'text-warning' : 'text-primary'" />
            </svg>
        </button>
        <template #content>
            <div class="w-64 max-w-[85vw] p-4 text-sm">
                <div class="flex justify-between gap-3 font-medium">Context used <span>{{ label }}</span></div>
                <ChatContextMeter class="my-2.5" label="Context used" :percent="percent" :description="summary" />
                <div class="text-xs tabular-nums text-(--md-on-surface-variant)">{{ summary }}</div>
            </div>
        </template>
    </UPopover>
</template>

<style scoped>
.context-usage { border-radius: var(--app-radius-pill, 9999px); }
.context-usage:hover, .context-usage[aria-expanded=true] { background: var(--md-surface-hover); }
.context-usage:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); }
</style>
