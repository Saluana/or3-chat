<script setup lang="ts">
import type { AgentPlanStep } from '~~/packages/agent-connector/src/contracts';

defineProps<{ steps: AgentPlanStep[]; active: boolean }>();
</script>

<template>
    <ol aria-label="Task plan" class="space-y-2">
        <li v-for="(step, i) in steps" :key="i" class="flex min-w-0 items-start gap-2 text-sm leading-5">
            <UIcon v-if="step.status === 'completed'" name="i-lucide-circle-check"
                class="mt-0.5 size-4 shrink-0 text-success" />
            <UIcon v-else-if="step.status === 'in_progress' && active" name="i-lucide-loader-circle"
                class="mt-0.5 size-4 shrink-0 text-primary motion-safe:animate-spin" />
            <UIcon v-else name="i-lucide-circle" class="mt-0.5 size-4 shrink-0" />
            <span class="min-w-0 wrap-anywhere" :class="step.status === 'in_progress' && active
                ? 'font-medium text-(--md-on-surface)' : ''">
                <span class="sr-only">{{ step.status === 'completed' ? 'Completed' :
                    step.status === 'in_progress' && active ? 'In progress' : 'Pending' }} </span>{{ step.content }}
            </span>
        </li>
    </ol>
</template>
