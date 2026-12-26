<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { supportsAgentSettings } from '~~/shared/agents/readiness';
import { agentClientKind } from '~/composables/agents/agentTransport';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';

const props = defineProps<{ threadId: string; controller: ReturnType<typeof useAgentComposer> }>();
const { session, binding, sending } = props.controller;
/** The permission level is set on the computer running the agents. */
const linked = agentClientKind() === 'linked';
const AgentPermissionSelector = defineAsyncComponent(() => import('~/components/agents/AgentPermissionSelector.vue'));
const AgentModelSelector = defineAsyncComponent(
    () => import('~/components/agents/AgentModelSelector.vue')
);
</script>

<template>
    <AgentPermissionSelector v-if="!linked && session.state.modelCatalogs[threadId]?.permission"
        :thread-id="threadId" :disabled="sending" />
    <AgentModelSelector v-if="supportsAgentSettings(binding) && binding!.agentKey !== 'simulated'"
        :thread-id="threadId" :sending="sending" />
</template>
