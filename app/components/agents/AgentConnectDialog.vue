<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import AppModal from '~/components/ui/AppModal.vue';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';
import { agentPresence } from './agent-presence';
import AgentConnectCard from './AgentConnectCard.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [open: boolean]; 'open-thread': [threadId: string] }>();

const session = useAgentSession();
const access = useAgentAccess();
const unreachable = computed(() => ['reconnecting', 'idle', 'disabled'].includes(session.state.status));
const busyCard = ref<string | null>(null);
const enabling = ref(false);
const errors = ref<Record<string, string>>({});

watch(() => props.open, (open) => {
    if (open) {
        errors.value = {};
        if (access.visible.value) void session.connect();
    }
}, { immediate: true });

/** A card whose profile is already linked opens its chat instead. */
const cards = computed(() => session.state.detected.map(card => {
    const binding = session.state.bindings.find(b => b.agentKey === card.agentKey && b.profileId === card.profileId);
    return {
        ...card, connectedBindingId: binding?.id,
        presence: binding && agentPresence(session.state, binding),
    };
}));

async function connect(card: DetectedAgentCard) {
    const id = detectedCardId(card);
    if (busyCard.value) return;
    busyCard.value = id;
    delete errors.value[id];
    const result = await session.connectAgent(card);
    busyCard.value = null;
    if (!result.ok) {
        errors.value[id] = result.error;
        return;
    }
    openThread(result.threadId);
}

function openThread(threadId: string) {
    emit('open-thread', threadId);
    emit('update:open', false);
}

function openBinding(bindingId: string) {
    const latest = session.state.threads
        .filter(thread => thread.bindingId === bindingId && !thread.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (latest) openThread(latest.id);
    else void session.newSession(bindingId).then(result => {
        if (result.ok) openThread(result.threadId);
        else errors.value.optin = result.error;
    });
}

async function enable() {
    if (enabling.value) return;
    enabling.value = true;
    delete errors.value.optin;
    try {
        await access.setUserEnabled(true);
        if (session.state.status !== 'ready') return;
        const result = await session.setUserEnabled(true);
        if (!result.ok) errors.value.optin = result.error || 'Couldn’t enable Agents on the connector. Try again.';
    } catch {
        errors.value.optin = 'Couldn’t save that setting. Try again.';
    } finally {
        enabling.value = false;
    }
}

async function signIn(card: DetectedAgentCard) {
    const id = detectedCardId(card);
    delete errors.value[id];
    const result = await session.signIn(card);
    if (!result.ok && result.error) errors.value[id] = result.error;
}

async function checkAgain(card: DetectedAgentCard) {
    busyCard.value = detectedCardId(card);
    await session.rescan();
    busyCard.value = null;
}
</script>

<template>
    <AppModal :open="open" title="Add agent" @update:open="emit('update:open', $event)">
        <div class="agent-connect">
            <p v-if="errors.optin" role="alert" class="text-error">{{ errors.optin }}</p>
            <UButton v-if="!access.visible.value" :loading="enabling" @click="enable">Enable Agents</UButton>
            <p v-else-if="session.state.status === 'connecting'" role="status" class="agent-connect__muted">
                Looking for agents on this computer…
            </p>

            <template v-else-if="session.state.status === 'unavailable'">
                <p class="agent-connect__lead">Link this browser to the connector.</p>
                <p class="agent-connect__muted">On this computer, run <code>or3-agent-connector open</code>.</p>
            </template>
            <template v-else-if="unreachable">
                <p class="agent-connect__lead">The connector isn’t answering.</p>
                <p class="agent-connect__muted">Make sure it’s still running on this computer, then try again.</p>
                <UButton color="primary" class="self-start" @click="session.connect()">Try again</UButton>
            </template>

            <template v-else>
                <p v-if="session.state.detection === 'unavailable'" role="alert" class="agent-connect__muted">
                    <strong>Agent detection unavailable.</strong> The connector couldn’t check which agents are installed.
                </p>
                <p v-else-if="!cards.length" class="agent-connect__muted">
                    No agents found on this computer yet. Install one, such as Hermes or Codex, then check again.
                </p>
                <AgentConnectCard v-for="card in cards" :key="detectedCardId(card)" :card="card" :presence="card.presence"
                    :user-enabled="session.state.host?.userEnabled === true" :busy="enabling || busyCard === detectedCardId(card)"
                    :error="errors[detectedCardId(card)]" @connect="connect(card)"
                    :signing-in="session.state.signingIn === detectedCardId(card)"
                    :manual-sign-in="session.state.manualSignIn[detectedCardId(card)]"
                    @sign-in="signIn(card)" @cancel-sign-in="session.cancelSignIn()"
                    @enable-agents="enable" @check-again="checkAgain(card)" @open-chat="openBinding" />
                <UButton color="neutral" variant="ghost" size="sm" class="self-start" @click="session.rescan()">
                    Check again
                </UButton>
            </template>
        </div>
    </AppModal>
</template>

<style scoped>
.agent-connect { display: flex; flex-direction: column; gap: 0.75rem; color: var(--md-on-surface); }
.agent-connect__lead { margin: 0; font-size: 1rem; font-weight: 600; }
.agent-connect__muted { margin: 0; font-size: 0.875rem; color: var(--md-on-surface-variant); }
.agent-connect__steps { margin: 0; padding-inline-start: 1.25rem; list-style: decimal; font-size: 0.875rem; }
.agent-connect__steps li + li { margin-top: 0.5rem; }
.agent-connect__link { color: var(--md-primary); text-decoration: underline; }
</style>
