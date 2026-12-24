<script setup lang="ts">
/**
 * The agents on this Mac, one row and one button each. Used by the Mac app's first screen and by its
 * Add agent dialog. The order never changes, so a row doesn't move under the pointer as it installs.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import AgentConnectCard from '~/components/agents/AgentConnectCard.vue';
import { agentPresence } from '~/components/agents/agent-presence';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';
import { useAgentCardActions } from './useAgentCardActions';
import { useInstalls } from './useInstalls';
import { takeOver, terminalConnectorRunning } from './shell';

const emit = defineEmits<{ 'open-thread': [threadId: string] }>();

const session = useAgentSession();
const access = useAgentAccess();
const { busyCard, errors, connect, openChat, signIn, checkAgain } = useAgentCardActions(id => emit('open-thread', id));

const cards = computed(() => session.state.detected
    .filter(card => card.agentKey !== 'simulated')
    .map(card => {
        const binding = session.state.bindings.find(b => b.agentKey === card.agentKey && b.profileId === card.profileId);
        return { ...card, connectedBindingId: binding?.id, presence: binding && agentPresence(session.state, binding) };
    }));

/** Agents whose button said Connect: once their part is added, connect without asking again. */
const connectAfter = new Set<string>();
const { installs, errors: installErrors, start, cancel } = useInstalls(async state => {
    if (state.phase === 'failed') return void connectAfter.delete(state.agentKey);
    // The row still shows the old button until the agents are looked at again, so it spins meanwhile.
    const before = cards.value.find(item => item.agentKey === state.agentKey);
    if (before) busyCard.value = detectedCardId(before);
    await session.rescan();
    busyCard.value = null;
    const card = cards.value.find(item => item.agentKey === state.agentKey && item.status === 'ready' && !item.connectedBindingId);
    if (connectAfter.delete(state.agentKey) && state.phase === 'ready' && card) await connect(card);
});

async function install(card: DetectedAgentCard, thenConnect: boolean) {
    if (thenConnect) connectAfter.add(card.agentKey);
    delete errors.value[detectedCardId(card)];
    await start(card.agentKey);
}

/** A finished install line has nothing more to say once someone has signed in. */
async function finishSignIn(card: DetectedAgentCard) {
    if (await signIn(card) && installs.value[card.agentKey]) await cancel(card.agentKey);
}

/** Opening this screen is the choice to use agents, so there is no second switch to find. */
let turningOn = false;
watch(() => [access.userEnabled.value, session.state.status, session.state.host?.userEnabled] as const, async () => {
    if (turningOn) return;
    turningOn = true;
    try {
        if (!access.userEnabled.value) await access.setUserEnabled(true);
        if (session.state.status === 'idle' || session.state.status === 'disabled') await session.connect();
        else if (session.state.status === 'ready' && session.state.host?.userEnabled === false) await session.setUserEnabled(true);
    } catch {
        errors.value.optin = 'Couldn’t turn on agents. Try again.';
    } finally {
        turningOn = false;
    }
}, { immediate: true });

const terminal = ref(false);
const takingOver = ref(false);
/** The first answer may take a moment. After that, silence is a problem worth saying. */
const slow = ref(false);
let slowTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => session.state.status, async status => {
    clearTimeout(slowTimer);
    slow.value = false;
    if (status === 'ready') {
        terminal.value = false;
        return;
    }
    slowTimer = setTimeout(() => { slow.value = true; }, 8_000);
    if (status === 'reconnecting' || status === 'unavailable') terminal.value = await terminalConnectorRunning();
}, { immediate: true });
onBeforeUnmount(() => clearTimeout(slowTimer));

async function takeControl() {
    takingOver.value = true;
    delete errors.value.optin;
    if (await takeOver()) {
        terminal.value = false;
        session.disconnect();
        await session.connect();
    }
    takingOver.value = false;
}

const ready = computed(() => session.state.status === 'ready');
const stuck = computed(() => !ready.value && (slow.value || session.state.status === 'reconnecting' || session.state.status === 'unavailable'));
function retry() {
    slow.value = false;
    void session.connect();
}
</script>

<template>
    <div class="desktop-agents">
        <div v-if="terminal" class="desktop-agents__notice" role="status">
            <p>OR3 is already running from Terminal.</p>
            <UButton color="primary" data-take-over :loading="takingOver" :disabled="takingOver" @click="takeControl">
                Let this app take over
            </UButton>
        </div>
        <div v-else-if="stuck" class="desktop-agents__notice" role="status">
            <p>OR3 couldn’t start its agent helper.</p>
            <UButton color="primary" data-retry-connector @click="retry">Try again</UButton>
        </div>
        <template v-else>
            <p v-if="session.state.host?.paused" class="desktop-agents__line" role="status">
                OR3 is paused. Choose Resume in the menu bar.
            </p>
            <p v-if="errors.optin" class="desktop-agents__error" role="alert">{{ errors.optin }}</p>

            <div v-if="!ready || (session.state.detection !== 'ready' && !cards.length)" class="desktop-agents__looking">
                <p class="sr-only" role="status">Looking for agents on this Mac…</p>
                <div v-for="row in 3" :key="row" class="desktop-agents__placeholder" aria-hidden="true">
                    <span /><span><i /><i /></span><b />
                </div>
            </div>
            <p v-else-if="!cards.length" class="desktop-agents__line">
                No agents here yet. <UButton color="neutral" variant="link" class="px-1" @click="session.rescan()">Check again</UButton>
            </p>
            <div v-else>
                <AgentConnectCard v-for="card in cards" :key="detectedCardId(card)" app :card="card" :presence="card.presence"
                    :user-enabled="session.state.host?.userEnabled === true" :busy="busyCard === detectedCardId(card)"
                    :error="errors[detectedCardId(card)] || installErrors[card.agentKey]"
                    :install="installs[card.agentKey]"
                    :signing-in="session.state.signingIn === detectedCardId(card)"
                    :manual-sign-in="session.state.manualSignIn[detectedCardId(card)]"
                    @connect="connect(card)" @open-chat="openChat" @sign-in="finishSignIn(card)"
                    @cancel-sign-in="session.cancelSignIn()" @check-again="checkAgain(card)"
                    @install="install(card, $event)" @cancel-install="cancel(card.agentKey)" />
            </div>
        </template>
    </div>
</template>

<style scoped>
.desktop-agents { display: flex; flex-direction: column; gap: 0.5rem; color: var(--md-on-surface); }
.desktop-agents__notice { display: flex; flex-direction: column; align-items: center; gap: 1rem; padding: 1.5rem 0; text-align: center; }
.desktop-agents__notice p, .desktop-agents__line, .desktop-agents__error { margin: 0; }
.desktop-agents__line { font-size: 0.875rem; color: var(--md-on-surface-variant); }
.desktop-agents__error { font-size: 0.875rem; color: var(--md-error); }
/* The same height as a row, so nothing jumps when the agents arrive. */
.desktop-agents__placeholder { display: grid; grid-template-columns: 40px 1fr 6.25rem; align-items: center; gap: 0.75rem; padding: 0.875rem 0; min-height: 4.75rem; }
.desktop-agents__placeholder:first-of-type { padding-top: 0; }
.desktop-agents__placeholder > span:first-child { width: 40px; height: 40px; border-radius: 50%; }
.desktop-agents__placeholder > span:nth-child(2) { display: flex; flex-direction: column; gap: 0.5rem; }
.desktop-agents__placeholder i { display: block; width: 6rem; height: 0.625rem; border-radius: 999px; }
.desktop-agents__placeholder i + i { width: 11rem; max-width: 100%; }
.desktop-agents__placeholder b { height: 2.25rem; border-radius: var(--md-border-radius); }
.desktop-agents__placeholder > span:first-child, .desktop-agents__placeholder i, .desktop-agents__placeholder b {
    background: color-mix(in srgb, var(--md-on-surface) 7%, transparent);
}
</style>
