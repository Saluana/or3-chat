<script setup lang="ts">
import { computed } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { AgentActivity } from '~~/shared/agents/types';

const props = defineProps<{
    call: AgentActivity;
    childrenById: Map<string, AgentActivity[]>;
    active: boolean;
    awaitingDecision: boolean;
}>();
const loader = useIcon('chat.tool.loader');
const children = computed(() => props.childrenById.get(props.call.toolCallId));
const delegated = computed(() => props.call.toolName === 'delegation');
const agent = computed(() =>
    props.call.toolName === 'subagent' || delegated.value ? props.call.subagent : undefined
);
const summary = computed(() => props.call.summary.trim() || props.call.toolName);
const status = computed(() => {
    if (props.call.status !== 'running') return props.call.status;
    if (!props.active) return 'unconfirmed';
    return props.awaitingDecision ? 'waiting' : 'running';
});
const labels = {
    running: 'Running', completed: 'Completed', denied: 'Denied', failed: 'Failed',
    unconfirmed: 'Result unknown', waiting: 'Waiting for a decision',
};
const running = computed(() => status.value === 'running');
const issue = computed(() => status.value === 'denied' || status.value === 'failed');
</script>

<template>
    <component :is="children?.length ? 'details' : 'div'" class="min-w-0 text-sm leading-5"
        :open="children?.length && active || undefined">
        <component :is="children?.length ? 'summary' : 'div'" class="flex min-w-0 items-start gap-2"
            :class="{ 'cursor-pointer list-none hover:text-(--md-on-surface)': children?.length }">
            <UIcon :name="running ? loader : status === 'completed' ? 'i-lucide-check' : status === 'waiting' ? 'i-lucide-clock' : 'i-lucide-circle-alert'"
                class="mt-0.5 size-4 shrink-0" :class="{ 'text-error': issue, 'animate-spin motion-reduce:animate-none': running }" />
            <span class="min-w-0 flex-1 wrap-anywhere">
                <span v-if="agent" class="flex flex-wrap items-center gap-x-2">
                    <span class="font-medium text-(--md-on-surface)">{{ delegated ? summary : agent.name }}</span>
                    <span class="text-xs" :class="{ 'text-error': issue }">{{ delegated && status === 'completed' ? 'Delegated' : labels[status] }}</span>
                    <UIcon v-if="children?.length" name="i-lucide-chevron-right" class="toggle size-3.5 transition-transform" />
                </span>
                <span v-if="!agent || (!delegated && call.summary && summary !== agent.name)" :class="{ 'text-xs': agent }">{{ summary }}</span>
                <span v-if="!agent" :class="running || status === 'completed' ? 'sr-only' : 'ml-1 text-xs'">{{ labels[status] }}</span>
            </span>
        </component>
        <div v-if="children?.length" class="mt-2 ml-2 space-y-2 border-l border-current/15 pl-3">
            <AgentActivityItem v-for="child in children" :key="child.toolCallId" :call="child"
                :children-by-id="childrenById" :active="active && call.status === 'running'" :awaiting-decision="awaitingDecision" />
        </div>
    </component>
</template>

<style scoped>
summary::-webkit-details-marker { display: none; }
details[open] > summary > span > span > .toggle { transform: rotate(90deg); }
</style>
