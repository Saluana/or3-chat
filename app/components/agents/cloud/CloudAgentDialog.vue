<script setup lang="ts">
/** One cloud agent on its own: the rest of its setup, or what it may do. */
import { computed, ref } from 'vue';
import AppModal from '~/components/ui/AppModal.vue';
import { openCloudChat, useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import CloudAgentDetails from './CloudAgentDetails.vue';
import CloudAgentSetup from './CloudAgentSetup.vue';

const props = defineProps<{ agentId: string; reconnect?: boolean; /** Opened from the chat itself. */ inChat?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const cloud = useCloudAgents();
/** A new code is a new invitation. */
const id = ref(props.reconnect ? undefined : props.agentId);
const agent = computed(() => id.value ? cloud.agent(id.value) : undefined);
const provider = cloud.agent(props.agentId)?.provider;
/** Stays with the setup to its last page once it began there. */
const settingUp = ref(props.reconnect || !['active', 'revoked'].includes(agent.value?.status ?? 'revoked'));

/** A new connection gets a chat of its own. The old one stays to read. */
function reconnect() {
    id.value = undefined;
    settingUp.value = true;
}
function openChat(chat: string) {
    emit('close');
    void openCloudChat(chat, true);
}
</script>

<template>
    <AppModal :open="true" :title="agent?.name ?? (settingUp ? 'Connect again' : 'Agent')" @update:open="open => !open && emit('close')">
        <CloudAgentSetup v-if="settingUp && provider" v-model:agent-id="id" :provider="provider"
            @open-chat="openChat" @done="emit('close')" />
        <CloudAgentDetails v-else-if="agent" :agent-id="agent.id" :in-chat="inChat" @open-chat="openChat" @reconnect="reconnect" @done="emit('close')" />
        <p v-else role="status">This agent isn’t here anymore.</p>
    </AppModal>
</template>
