<script setup lang="ts">
import { computed } from 'vue';
import ToolCallIndicator from '~/components/chat/ToolCallIndicator.vue';
import AgentActivityItem from './AgentActivityItem.vue';
import type { AgentActivity } from '~~/shared/agents/types';

const props = defineProps<{
    calls: AgentActivity[];
    active: boolean;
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
    const agents = props.calls.filter(call => call.toolName === 'subagent' && call.subagent).length;
    const delegated = props.calls.filter(call => call.toolName === 'delegation' && call.subagent).length;
    const tools = props.calls.length - agents - delegated;
    const issues = props.calls.filter(call => call.status === 'failed' || call.status === 'denied' ||
        (!props.active && call.status === 'running')).length;
    const counts = [agents && (agents === 1 ? '1 subagent' : agents + ' subagents'),
        delegated && (delegated === 1 ? '1 delegation' : delegated + ' delegations'),
        tools && (tools === 1 ? '1 tool' : tools + ' tools')].filter(Boolean).join(' · ');
    return {
        label: issues ? counts + ' · ' + issues + ' incomplete'
            : agents || delegated ? counts : props.active ? 'Tool activity' : 'Used ' + counts,
        icon: issues ? 'i-lucide-circle-alert' : agents || delegated ? 'i-lucide-network' : props.active ? 'i-lucide-activity' : 'i-lucide-check',
        expanded: props.active,
        running: false,
    };
});
</script>

<template>
    <ToolCallIndicator :tool-calls="[]" :activity="header" class="mb-0! mt-4! px-[var(--agent-chat-inset)]">
        <AgentActivityItem v-for="call in tree.roots" :key="call.toolCallId" :call="call"
            :children-by-id="tree.children" :active="active" :awaiting-decision="awaitingDecision" />
    </ToolCallIndicator>
</template>
