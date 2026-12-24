<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { until } from '@vueuse/core';
import AppModal from '~/components/ui/AppModal.vue';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';
import { agentPresence } from './agent-presence';
import AgentConnectCard from './AgentConnectCard.vue';
import AgentListSkeleton from './AgentListSkeleton.vue';
import CloudAgentAdd from './cloud/CloudAgentAdd.vue';
import { useCloudOffered } from '~/composables/agents/cloud/useCloudAgents';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import DesktopAgentList from '~/features/desktop/DesktopAgentList.vue';
import { desktopBridge } from '~/features/desktop/shell';
import { useAgentCardActions } from '~/features/desktop/useAgentCardActions';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [open: boolean]; 'open-thread': [threadId: string] }>();

const session = useAgentSession();
const access = useAgentAccess();
/** The Mac app's own rows: they can install, and there is nothing to switch on first. */
const inApp = !!desktopBridge();
const unreachable = computed(() => ['reconnecting', 'idle', 'disabled'].includes(session.state.status));
const userEnabled = computed(() => session.state.host?.userEnabled === true);
const enabling = ref(false);
/** A cloud agent is being set up. */
const cloudSetup = ref(false);
const linked = useLinkedDevice();
const cloudOffered = useCloudOffered();
/** The agents of this computer, which only it can add. */
const showLocal = computed(() => !cloudSetup.value && !linked &&
    (!cloudOffered.value || access.trustedClient || access.visible.value));
const { busyCard, errors, connect, openChat: openBinding, signIn, checkAgain } = useAgentCardActions(openThread);

watch(() => props.open, (open) => {
    if (open) {
        errors.value = {};
        if (access.visible.value) void session.connect();
    }
}, { immediate: true });

const rank = (card: DetectedAgentCard) => card.agentKey === 'simulated' ? 3 : card.connectedBindingId ? 2 :
    card.status === 'missing_prerequisite' ? 1 : 0;
/** Ready to connect first, then one step away, then linked ones to open. The practice agent is always last. */
const cards = computed(() => session.state.detected.map(card => {
    const binding = session.state.bindings.find(b => b.agentKey === card.agentKey && b.profileId === card.profileId);
    return {
        ...card, connectedBindingId: binding?.id,
        presence: binding && agentPresence(session.state, binding),
    };
}).sort((a, b) => rank(a) - rank(b)));

function openThread(threadId: string) {
    emit('open-thread', threadId);
    emit('update:open', false);
}

/** One choice turns Agents on here and on the connector, so nobody is asked twice. */
async function enable() {
    if (enabling.value) return;
    enabling.value = true;
    delete errors.value.optin;
    try {
        await access.setUserEnabled(true);
        if (!access.visible.value) return;
        await session.connect();
        await until(() => session.state.status).not.toBe('connecting');
        if (session.state.status !== 'ready' || userEnabled.value) return;
        const result = await session.setUserEnabled(true);
        if (!result.ok) errors.value.optin = result.error || 'Couldn’t enable Agents on the connector. Try again.';
    } catch {
        errors.value.optin = 'Couldn’t save that setting. Try again.';
    } finally {
        enabling.value = false;
    }
}
</script>

<template>
    <AppModal :open="open" title="Add agent" @update:open="emit('update:open', $event)">
        <DesktopAgentList v-if="inApp && showLocal" @open-thread="openThread" />
        <div v-else-if="showLocal" class="agent-connect">
            <p v-if="errors.optin" role="alert" class="text-error">{{ errors.optin }}</p>
            <template v-if="!access.visible.value">
                <p class="agent-connect__lead">Chat with the AI agents on this computer</p>
                <p class="agent-connect__muted">Experimental. Nothing is connected yet.</p>
                <UButton color="primary" class="self-start" :loading="enabling" @click="enable">Turn on Agents</UButton>
            </template>
            <AgentListSkeleton v-else-if="session.state.status === 'connecting'" label="Looking for agents on this computer…" />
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
                    The connector couldn’t check which agents are installed.
                </p>
                <p v-else-if="!cards.length" class="agent-connect__muted">
                    No agents here yet. Install one, such as Hermes or Codex.
                </p>
                <label v-if="cards.length && !userEnabled" class="agent-connect__optin">
                    <span class="min-w-0 flex-1">
                        <span class="block font-medium">Turn on Agents</span>
                        <span class="agent-connect__muted">Experimental. Nothing is connected yet.</span>
                    </span>
                    <USwitch aria-label="Turn on Agents (Experimental)" :model-value="false" :disabled="enabling"
                        @update:model-value="enable" />
                </label>
                <div v-if="cards.length">
                    <AgentConnectCard v-for="card in cards" :key="detectedCardId(card)" :card="card" :presence="card.presence"
                        :user-enabled="userEnabled" :busy="enabling || busyCard === detectedCardId(card)"
                        :error="errors[detectedCardId(card)]" @connect="connect(card)"
                        :signing-in="session.state.signingIn === detectedCardId(card)"
                        :manual-sign-in="session.state.manualSignIn[detectedCardId(card)]"
                        @sign-in="signIn(card)" @cancel-sign-in="session.cancelSignIn()"
                        @check-again="checkAgain(card)" @open-chat="openBinding" />
                </div>
                <p class="agent-connect__muted flex flex-wrap items-center gap-x-1">
                    Don’t see your agent?
                    <UButton color="neutral" variant="link" size="sm" class="px-1" @click="session.rescan()">Check again</UButton>
                </p>
            </template>
        </div>
        <CloudAgentAdd v-model:active="cloudSetup" @close="emit('update:open', false)" />
    </AppModal>
</template>

<style scoped>
.agent-connect { display: flex; flex-direction: column; gap: 0.75rem; color: var(--md-on-surface); }
.agent-connect__lead { margin: 0; font-size: 1rem; font-weight: 600; }
.agent-connect__muted { margin: 0; font-size: 0.875rem; color: var(--md-on-surface-variant); }
.agent-connect__optin { display: flex; align-items: center; gap: 0.75rem; }
</style>
