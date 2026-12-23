<script setup lang="ts">
import { computed } from 'vue';
import ToolCallIndicator from '~/components/chat/ToolCallIndicator.vue';
import type { AgentPlanStep } from '~~/packages/agent-connector/src/contracts';

const props = defineProps<{ steps: AgentPlanStep[]; active: boolean }>();
const header = computed(() => {
    const done = props.steps.filter(s => s.status === 'completed').length;
    const total = props.steps.length;
    return {
        label: done === total ? 'Completed ' + total + (total === 1 ? ' step' : ' steps')
            : 'Plan · ' + done + ' of ' + total + ' complete',
        icon: done === total ? 'i-lucide-circle-check' : 'i-lucide-list-checks',
        expanded: props.active,
        running: false,
    };
});
</script>

<template>
    <ToolCallIndicator :tool-calls="[]" :activity="header" class="mb-0! mt-4! px-3 sm:px-7">
        <ol aria-label="Task plan" class="space-y-2">
            <li v-for="(step, i) in steps" :key="i" class="flex min-w-0 items-start gap-2 text-sm leading-5">
                <UIcon v-if="step.status === 'completed'" name="i-lucide-circle-check"
                    class="mt-0.5 size-4 shrink-0 text-success" />
                <UIcon v-else-if="step.status === 'in_progress' && active" name="i-lucide-loader-circle"
                    class="mt-0.5 size-4 shrink-0 text-primary motion-safe:animate-spin" />
                <UIcon v-else name="i-lucide-circle" class="mt-0.5 size-4 shrink-0 opacity-50" />
                <span class="min-w-0 wrap-anywhere" :class="step.status === 'in_progress' && active
                    ? 'font-medium text-(--md-on-surface)' : step.status === 'completed' ? 'opacity-70' : ''">
                    <span class="sr-only">{{ step.status === 'completed' ? 'Completed' :
                        step.status === 'in_progress' && active ? 'In progress' : 'Pending' }} </span>{{ step.content }}
                </span>
            </li>
        </ol>
    </ToolCallIndicator>
</template>
