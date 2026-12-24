<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import { useToast } from '#imports';
import AgentQueuedMessages from '~/components/agents/AgentQueuedMessages.vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';

const props = defineProps<{ controller: ReturnType<typeof useAgentComposer> }>();
const emit = defineEmits<{ confirm: [] }>();
const toast = useToast();
const agentComposer = props.controller;
const { session: agentSession, banner: agentBanner, approvals, blocked: agentBlocked, pendingCommand, queue, replyable } = agentComposer;
/** Questions are part of the conversation, so they appear there. */
const agentApprovals = computed(() => approvals.value.filter(approval => approval.kind === 'approval'));
const agentName = computed(() => agentComposer.binding.value?.displayName ?? 'Your agent');
const agentHost = computed(() => agentComposer.binding.value?.hostName ?? agentSession.state.host?.hostName ?? 'your computer');
const AgentConnectionBanner = defineAsyncComponent(
    () => import('~/components/agents/AgentConnectionBanner.vue')
);
const AgentApprovalCard = defineAsyncComponent(
    () => import('~/components/agents/AgentApprovalCard.vue')
);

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
    <div v-if="pendingCommand || agentBanner || agentApprovals.length || queue.length" class="agent-notices flex flex-col gap-2">
        <div v-if="pendingCommand" role="alert" class="rounded-xl bg-current/5 p-3 text-sm" @click.stop>
            <p class="font-medium">Run /{{ pendingCommand.name }} with {{ agentName }}?</p>
            <p class="mt-1 text-xs text-(--md-on-surface-variant)">{{ pendingCommand.description }}</p>
            <div class="mt-3 flex justify-end gap-2">
                <UButton size="sm" color="neutral" variant="ghost" @click="agentComposer.cancelCommand()">Cancel</UButton>
                <UButton size="sm" color="primary" :disabled="agentBlocked" @click="emit('confirm')">Run command</UButton>
            </div>
        </div>
        <AgentConnectionBanner v-if="agentBanner" :state="agentBanner" :agent-name="agentName"
            :host-name="agentHost" :busy="agentBanner.kind === 'uncertain' && agentBanner.checking"
            @retry="agentComposer.retry()" @reconnect="agentComposer.reconnect()"
            @check-result="agentComposer.checkResult()" @acknowledge="agentComposer.acknowledge()"
            @sign-in="agentComposer.signIn()" @cancel-sign-in="agentSession.cancelSignIn()" @resume="resumeAgent"
            @remove-attachment="agentComposer.removeUnsupported()" />
        <AgentApprovalCard v-for="approval in agentApprovals" :key="approval.approvalId"
            :approval="approval" :agent-name="agentName"
            :busy="Boolean(agentSession.state.deciding[approval.approvalId])"
            :error="agentSession.state.decisionErrors[approval.approvalId]"
            :replyable="replyable?.approvalId === approval.approvalId"
            @decide="(option, answers) => agentSession.decide(approval.approvalId, option, answers)" />
        <AgentQueuedMessages v-if="queue.length" :items="queue"
            :busy="!agentComposer.reachable.value || agentComposer.sending.value"
            @send="agentComposer.sendQueued" @edit="agentComposer.editQueued" @remove="remove" />
    </div>
</template>

<style scoped>
/* The composer grows upwards. Past the pane's top, what an agent asks to do would be cut off while Allow stays. */
.agent-notices { max-height: max(6rem, calc(100cqh - 14rem)); overflow-y: auto; overscroll-behavior: contain; }
.agent-notices > * { flex: none; }
@media (width < 768px), (pointer: coarse) {
    .agent-notices:has(.approval--permission) {
        --permission-space: clamp(7rem, calc(100cqh - 8rem), 60dvh);
        max-height: var(--permission-space);
        scrollbar-width: thin;
    }
}
</style>
