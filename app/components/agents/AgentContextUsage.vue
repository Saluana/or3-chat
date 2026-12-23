<script setup lang="ts">
import { computed } from 'vue';
import type { AgentUsage } from '~~/packages/agent-connector/src/contracts';
const props = defineProps<{ usage: AgentUsage }>();
const percent = computed(() => Math.min(100, 100 * props.usage.used / props.usage.size));
const label = computed(() => percent.value > 0 && percent.value < 1 ? '<1%' : Math.round(percent.value) + '%');
const summary = computed(() => props.usage.used.toLocaleString() + ' of ' + props.usage.size.toLocaleString() + ' tokens');
</script>

<template>
    <UPopover :content="{ side: 'top', align: 'end', sideOffset: 10 }">
        <button type="button" class="grid size-8 place-items-center rounded-full hover:bg-current/5 focus-visible:outline-primary"
            :aria-label="'Context used, ' + label" :title="label + ' context used · ' + summary">
            <svg viewBox="0 0 20 20" class="size-[18px] -rotate-90" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                <circle cx="10" cy="10" r="8" opacity=".16" />
                <circle v-if="percent" cx="10" cy="10" r="8" pathLength="100" :stroke-dasharray="percent + ' 100'"
                    stroke-linecap="round" :class="percent >= 95 ? 'text-error' : percent >= 80 ? 'text-warning' : 'text-primary'" />
            </svg>
        </button>
        <template #content>
            <div class="w-64 max-w-[85vw] p-4 text-sm">
                <div class="flex justify-between gap-3 font-medium">Context used <span>{{ label }}</span></div>
                <div class="my-2.5 h-1.5 overflow-hidden rounded-full bg-current/10">
                    <div class="h-full rounded-full" :class="percent >= 95 ? 'bg-error' : percent >= 80 ? 'bg-warning' : 'bg-primary'"
                        :style="{ width: percent + '%' }" />
                </div>
                <div class="text-xs tabular-nums opacity-70">{{ summary }}</div>
            </div>
        </template>
    </UPopover>
</template>
