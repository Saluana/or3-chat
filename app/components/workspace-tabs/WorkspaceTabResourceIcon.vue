<template>
    <span v-if="agent" class="inline-flex shrink-0">
        <AgentAvatar :agent-key="agent.key" :avatar="agent.avatar" :bird="agent.bird" size="tab" :sleeping="!agent.online" />
    </span>
    <AppIcon v-else :image="image" :icon="tabIcon(tab, icon)" />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { agentPresence } from '~/components/agents/agent-presence';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useWorkspaceTabIcon } from '~/composables/core/useWorkspaceTabIcon';
import type { WorkspaceTab } from '~/core/workspace-tabs/types';

const props = defineProps<{ tab: WorkspaceTab; icon?: string; image?: string }>();
const agent = computed(() => {
    const resource = props.tab.resource;
    if (resource.kind !== 'app' || resource.appId !== AGENT_PANE) return;
    // Restored tabs can appear before the connector has loaded the thread.
    const session = useAgentSession();
    const binding = resource.recordId ? session.bindingFor(resource.recordId) : undefined;
    return { key: binding?.agentKey ?? 'default', avatar: binding?.avatar, bird: binding?.bird, online: agentPresence(session.state, binding).online };
});

// Resolve inside the leaf so theme changes don't trigger TransitionGroup layout.
const tabIcon = useWorkspaceTabIcon();
</script>
