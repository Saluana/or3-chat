<template>
    <span v-if="agentKey" class="inline-flex shrink-0">
        <AgentAvatar :agent-key="agentKey" size="tab" />
    </span>
    <AppIcon v-else :image="image" :icon="tabIcon(tab, icon)" />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';

const props = defineProps<{ tab: WorkspaceTab; icon?: string; image?: string }>();
const agentKey = computed(() => {
    const resource = props.tab.resource;
    if (resource.kind !== 'app' || resource.appId !== AGENT_PANE) return;
    // Restored tabs can appear before the connector has loaded the thread.
    const binding = resource.recordId ? useAgentSession().bindingFor(resource.recordId) : undefined;
    return binding?.agentKey ?? 'default';
});

// Resolve inside the leaf so theme changes don't trigger TransitionGroup layout.
const tabIcon = useWorkspaceTabIcon();
</script>
