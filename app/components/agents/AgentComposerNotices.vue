<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import { useToast } from '#imports';
import AgentQueuedMessages from '~/components/agents/AgentQueuedMessages.vue';
import LinkedComposerStatus from '~/components/agents/link/LinkedComposerStatus.vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import { agentName } from '~~/shared/agents/names';

const props = defineProps<{ controller: ReturnType<typeof useAgentComposer> }>();
const emit = defineEmits<{ confirm: [] }>();
const toast = useToast();
const agentComposer = props.controller;
const linked = useLinkedDevice();
/** A linked device says these its own way: there is no terminal or connector to talk about here. */
const saidByLink = ['reconnecting', 'relink', 'private', 'offline', 'paused', 'sign_in'];
const banner = computed(() => linked && saidByLink.includes(agentComposer.banner.value?.kind ?? '')
    ? null : agentComposer.banner.value);
const { session: agentSession, blocked: agentBlocked, pendingCommand, queue } = agentComposer;
const name = computed(() => agentComposer.binding.value ? agentName(agentComposer.binding.value) : 'Your agent');
const agentHost = computed(() => agentComposer.binding.value?.hostName ?? agentSession.state.host?.hostName ?? 'your computer');
const AgentConnectionBanner = defineAsyncComponent(
    () => import('~/components/agents/AgentConnectionBanner.vue')
);

function removeAttachment() {
    const undo = agentComposer.removeUnsupported();
    if (undo) toast.add({ title: 'Attachment removed', actions: [{ label: 'Undo', onClick: undo }] });
}

async function remove(id: string) {
    const undo = await agentComposer.removeQueued(id);
    if (undo) toast.add({ title: 'Message removed', actions: [{ label: 'Undo', onClick: undo }] });
}

async function resumeAgent() {
    const id = agentComposer.binding.value?.id;
    if (!id) return;
    const result = await agentSession.setPaused(id, false);
    if (!result.ok && result.error) toast.add({ title: result.error, color: 'warning' });
}
</script>

<template>
    <LinkedComposerStatus v-if="linked" :controller="agentComposer" />
    <div v-if="pendingCommand || banner || queue.length" class="agent-notices">
        <div v-if="pendingCommand" role="alert" class="agent-notice text-sm" @click.stop>
            <p class="font-medium">Run /{{ pendingCommand.name }} with {{ name }}?</p>
            <p class="mt-1 text-xs text-(--md-on-surface-variant)">{{ pendingCommand.description }}</p>
            <div class="mt-3 flex justify-end gap-2">
                <UButton size="sm" color="neutral" variant="ghost" @click="agentComposer.cancelCommand()">Cancel</UButton>
                <UButton size="sm" color="primary" :disabled="agentBlocked" @click="emit('confirm')">Run command</UButton>
            </div>
        </div>
        <AgentConnectionBanner v-if="banner" :state="banner" :agent-name="name"
            :host-name="agentHost" :busy="banner.kind === 'uncertain' && banner.checking"
            @retry="agentComposer.retry()" @reconnect="agentComposer.reconnect()"
            @check-result="agentComposer.checkResult()" @acknowledge="agentComposer.acknowledge()"
            @sign-in="agentComposer.signIn()" @cancel-sign-in="agentSession.cancelSignIn()" @resume="resumeAgent"
            @remove-attachment="removeAttachment" />
        <AgentQueuedMessages v-if="queue.length" class="agent-notice" :items="queue"
            :busy="!agentComposer.reachable.value || agentComposer.sending.value || linked?.locked"
            @send="agentComposer.sendQueued" @edit="agentComposer.editQueued" @remove="remove" />
    </div>
</template>

<style>
/* Shared by everything shown above the composer, wherever it is rendered from. */
.agent-notices { display: flex; flex-direction: column; gap: 0.5rem; }
.agent-notice {
    padding: 0.625rem 0.75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    color: var(--md-on-surface);
}
</style>
