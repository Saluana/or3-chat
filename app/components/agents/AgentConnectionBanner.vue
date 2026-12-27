<script setup lang="ts">
import { computed } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { bannerCopy } from '~~/shared/agents/copy';
import type { AgentTurnBannerState } from '~~/shared/agents/types';
import { agentClientKind } from '~/composables/agents/agentTransport';
import AgentCommand from './AgentCommand.vue';

const props = defineProps<{
    state: AgentTurnBannerState;
    agentName: string;
    hostName: string;
    busy?: boolean;
}>();
const emit = defineEmits<{
    retry: [];
    reconnect: [];
    'check-result': [];
    acknowledge: [];
    'sign-in': [];
    'cancel-sign-in': [];
    resume: [];
    'remove-attachment': [];
}>();

const warningIcon = useIcon('ui.warning');
const infoIcon = useIcon('ui.info');
const copy = computed(() => bannerCopy(props.state, props.agentName, props.hostName, agentClientKind() === 'desktop'));

function act(action = copy.value.action) {
    switch (action?.id) {
        case 'retry': return emit('retry');
        case 'reconnect': return emit('reconnect');
        case 'check': return emit('check-result');
        case 'acknowledge': return emit('acknowledge');
        case 'sign_in': return emit('sign-in');
        case 'cancel_sign_in': return emit('cancel-sign-in');
        case 'resume': return emit('resume');
        case 'remove_attachment': return emit('remove-attachment');
    }
}
</script>

<template>
    <div class="agent-banner agent-notice" :data-tone="copy.tone" :data-kind="state.kind"
        :role="copy.tone === 'error' ? 'alert' : 'status'">
        <UIcon :name="copy.tone === 'info' ? infoIcon : warningIcon" class="agent-banner__icon" aria-hidden="true" />
        <div class="agent-banner__copy">
            <p class="agent-banner__title">{{ copy.title }}</p>
            <p v-if="copy.detail" class="agent-banner__detail">{{ copy.detail }}</p>
            <AgentCommand v-if="state.kind === 'sign_in' && state.command" :command="state.command" class="mt-1.5" />
        </div>
        <div v-if="copy.action" class="agent-banner__actions">
            <UButton size="sm" variant="soft" color="neutral" :disabled="busy" :loading="busy"
                @click.stop="act(copy.action)">{{ copy.action.label }}</UButton>
            <UButton v-if="copy.secondary" size="sm" variant="ghost" color="neutral" :disabled="busy"
                @click.stop="act(copy.secondary)">{{ copy.secondary.label }}</UButton>
        </div>
    </div>
</template>

<style scoped>
.agent-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 0.625rem;
    font-size: 0.8125rem;
}
.agent-banner:not(:has(.agent-banner__detail)) { align-items: center; }
.agent-banner:not(:has(.agent-banner__detail)) .agent-banner__icon { margin-top: 0; }
.agent-banner__icon { flex: none; width: 1rem; height: 1rem; margin-top: 0.125rem; color: var(--md-on-surface-variant); }
.agent-banner[data-tone='warning'] .agent-banner__icon { color: var(--md-warning); }
.agent-banner[data-tone='error'] .agent-banner__icon { color: var(--md-error); }
.agent-banner__copy { flex: 1; min-width: 12rem; }
.agent-banner__title { margin: 0; font-weight: 600; }
.agent-banner__detail { overflow-wrap: anywhere; margin: 0.125rem 0 0; color: var(--md-on-surface-variant); }
.agent-banner__actions { max-width: 100%; display: flex; flex-wrap: wrap; align-self: center; gap: 0.375rem; }
</style>
