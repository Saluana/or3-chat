<script setup lang="ts">
import { computed } from 'vue';
import ToolCallIndicator from '~/components/chat/ToolCallIndicator.vue';
import { activitySummary } from './activity-summary';
import AgentPlan from './AgentPlan.vue';
import type { AgentPlanStep } from '~~/packages/agent-connector/src/contracts';
import AgentActivityItem from './AgentActivityItem.vue';
import type { AgentActivity } from '~~/shared/agents/types';

const props = defineProps<{
    calls: AgentActivity[];
    steps?: AgentPlanStep[];
    active: boolean;
    startedAt?: number;
    awaitingDecision: boolean;
}>();

// Rebuild from the latest snapshot so tools that arrive before their parent
// are visible immediately and move into place once the parent appears.
const tree = computed(() => {
    const byId = new Map(props.calls.map(call => [call.toolCallId, call]));
    const children = new Map<string, AgentActivity[]>();
    const roots: AgentActivity[] = [];
    for (const call of props.calls) {
        const id = call.parentToolCallId;
        let parent = id ? byId.get(id) : undefined;
        if (!id || !parent?.subagent || parent.toolName !== 'subagent') {
            roots.push(call);
            continue;
        }
        // Malformed cycles and excessively deep chains stay flat.
        let depth = 0;
        while (parent && parent !== call && depth++ < 8) {
            parent = parent.parentToolCallId ? byId.get(parent.parentToolCallId) : undefined;
        }
        if (parent) roots.push(call);
        else {
            if (!children.has(id)) children.set(id, []);
            children.get(id)!.push(call);
        }
    }
    return { roots, children };
});
const header = computed(() => {
    const summary = activitySummary(props.calls, props.active, props.startedAt);
    if (!props.steps?.length) return summary;
    const done = props.steps.filter(step => step.status === 'completed').length;
    const total = props.steps.length;
    const unit = total === 1 ? 'step' : 'steps';
    const plan = done === total ? `Completed ${total} ${unit}` : `${done} of ${total} ${unit} complete`;
    return {
        ...summary,
        icon: props.calls.length ? summary.icon : done === total ? 'i-lucide-circle-check' : 'i-lucide-list-checks',
        label: summary.label ? plan + ' · ' + summary.label : plan,
    };
});
</script>

<template>
    <ToolCallIndicator :tool-calls="[]" :activity="header" class="mb-0! mt-4! px-[var(--agent-chat-inset)]">
        <AgentPlan v-if="steps?.length" :steps="steps" :active="active" />
        <AgentActivityItem v-for="call in tree.roots" :key="call.toolCallId" :call="call"
            :children-by-id="tree.children" :active="active" :awaiting-decision="awaitingDecision" />
    </ToolCallIndicator>
</template>
