<script setup lang="ts">
/**
 * The agents on this Mac, one row and one button each. Used by the Mac app's agents page and by its
 * Add agent dialog. The order never changes, so a row doesn't move under the pointer as it installs.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { until } from '@vueuse/core';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import AgentConnectList from '~/components/agents/AgentConnectList.vue';
import AgentListSkeleton from '~/components/agents/AgentListSkeleton.vue';
import { detectedCardId, type DetectedAgentCard } from '~~/shared/agents/types';
import { useAgentCardActions } from './useAgentCardActions';
import { useInstalls } from './useInstalls';
import { desktopBridge, onPanelDismissed, takeOver, terminalConnectorRunning } from './shell';

const props = defineProps<{ quick?: boolean }>();
const emit = defineEmits<{ 'open-thread': [threadId: string] }>();

const session = useAgentSession();
const access = useAgentAccess();
let visit = 0;
const actions = useAgentCardActions(id => emit('open-thread', id), () => visit);
const { busyCard, errors, connect, connectQuietly, openList, signIn } = actions;

const cards = computed(() => session.state.detected.filter(card => card.agentKey !== 'simulated'));
const ready = computed(() => session.state.status === 'ready');
const enabled = computed(() => access.userEnabled.value && session.state.host?.userEnabled !== false);
/** An agent made since the last look is offered too. What is already known stays on screen meanwhile. */
watch(() => ready.value && enabled.value, active => {
    if (active) void session.rescan();
}, { immediate: true });

/** Installers know only the product, so its news is shown on the row whose button was pressed. */
const pressed = ref<Record<string, { id: string; updateOnly?: boolean }>>({});
const rowOf = (agentKey: string) => {
    const own = cards.value.filter(card => card.agentKey === agentKey).map(detectedCardId);
    return own.find(id => id === pressed.value[agentKey]?.id) ?? own[0] ?? agentKey;
};
const byRow = <T,>(news: Record<string, T>) => Object.fromEntries(Object.entries(news).map(([agentKey, item]) => [rowOf(agentKey), item]));

/** Installing and signing in are for using the agent, so it is connected next without asking again. */
async function connectNext({ agentKey, profileId }: { agentKey: string; profileId?: string }, open = false) {
    const waiting = cards.value.filter(card => card.agentKey === agentKey && card.status === 'ready' &&
        (!profileId || card.profileId === profileId) &&
        !session.state.bindings.some(b => b.agentKey === agentKey && b.profileId === card.profileId));
    // It may turn out to have several agents, and which to add is the person's choice. So is a folder of their own.
    if (waiting.length > 1) return open && openList(agentKey);
    // Installation reports only the product. A different profile may have been ready all along.
    if (waiting[0] && !profileId && pressed.value[agentKey]?.id !== detectedCardId(waiting[0])) return;
    if (waiting[0]?.workingDirectory.isDefaultSafeDir) await (open ? connect : connectQuietly)(waiting[0]);
}
/** Only open a chat for this visit's explicit action. Background installs can also finish here. */
const openAfter = new Set<string>();
function forgetNavigation() {
    visit++;
    openAfter.clear();
}
onPanelDismissed(forgetNavigation);
watch(() => props.quick, forgetNavigation);
watch(enabled, on => { if (!on) forgetNavigation(); });
const { installs, errors: installErrors, start, cancel } = useInstalls(async state => {
    const { agentKey, phase } = state;
    if (phase === 'failed' || !enabled.value) return void openAfter.delete(agentKey);
    // The row still shows the old button until the agents are looked at again, so it spins meanwhile.
    const updatingPlugin = pressed.value[agentKey]?.updateOnly;
    busyCard.value = rowOf(agentKey);
    await session.rescan();
    busyCard.value = null;
    const open = openAfter.delete(agentKey);
    if (!updatingPlugin && phase === 'ready' && enabled.value) await connectNext(state, open);
});

async function install(card: DetectedAgentCard, thenConnect: boolean) {
    // Installed and only signed out: "Try again" means sign in. OpenClaw signs in inside its own installer.
    if (!thenConnect && card.recoveryAction?.kind === 'sign_in' && card.agentKey !== 'openclaw') return finishSignIn(card);
    const updateOnly = card.status === 'ready' && card.recoveryAction?.kind === 'update';
    pressed.value[card.agentKey] = { id: detectedCardId(card), updateOnly };
    if (!updateOnly && (thenConnect || props.quick)) openAfter.add(card.agentKey);
    delete errors.value[detectedCardId(card)];
    if (!await start(card.agentKey)) openAfter.delete(card.agentKey);
}

/** A finished install line has nothing more to say once someone has signed in. */
async function finishSignIn(card: DetectedAgentCard) {
    pressed.value[card.agentKey] = { id: detectedCardId(card) };
    const mine = visit;
    if (!await signIn(card)) return;
    if (installs.value[card.agentKey]) await cancel(card.agentKey);
    if (enabled.value) await connectNext(card, mine === visit);
}

/** Reading the list must never undo a choice to turn agents off. */
const turningOn = ref(false);
watch(() => [access.userEnabled.value, session.state.status] as const, ([on, status]) => {
    if (on && !turningOn.value && (status === 'idle' || status === 'disabled')) void session.connect();
}, { immediate: true });
async function enable() {
    if (turningOn.value) return;
    turningOn.value = true;
    delete errors.value.optin;
    try {
        if (!access.userEnabled.value) await access.setUserEnabled(true);
        if (!access.userEnabled.value) {
            errors.value.optin = 'Couldn’t turn on agents. Try again.';
            return;
        }
        await session.connect();
        // The app may already have begun connecting in response to the preference change.
        await until(() => session.state.status).not.toBe('connecting');
        if (access.userEnabled.value && session.state.status === 'ready' && session.state.host?.userEnabled === false) {
            const result = await session.setUserEnabled(true);
            if (!result.ok) errors.value.optin = result.error || 'Couldn’t turn on agents. Try again.';
        }
    } catch {
        errors.value.optin = 'Couldn’t turn on agents. Try again.';
    } finally {
        turningOn.value = false;
    }
}

const terminal = ref(false);
const takingOver = ref(false);
/** The first answer may take a moment. After that, silence is a problem worth saying. */
const slow = ref(false);
let slowTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => session.state.status, async (status, _, onCleanup) => {
    clearTimeout(slowTimer);
    slow.value = false;
    if (status === 'ready') {
        terminal.value = false;
        return;
    }
    slowTimer = setTimeout(() => { slow.value = true; }, 8_000);
    if (status === 'reconnecting' || status === 'unavailable') {
        let current = true;
        onCleanup(() => { current = false; });
        const running = await terminalConnectorRunning();
        if (current) terminal.value = running;
    }
}, { immediate: true });
onBeforeUnmount(() => clearTimeout(slowTimer));

async function takeControl() {
    takingOver.value = true;
    delete errors.value.optin;
    try {
        if (await takeOver()) {
            terminal.value = false;
            session.disconnect();
            await session.connect();
        }
    } finally {
        takingOver.value = false;
    }
}

const stuck = computed(() => !ready.value && (slow.value || session.state.status === 'unavailable'));
const retrying = ref(false);
async function retry() {
    if (retrying.value) return;
    retrying.value = true;
    try {
        await desktopBridge()?.retryConnector?.().catch(() => {});
        await session.connect();
    } finally {
        retrying.value = false;
    }
}
</script>

<template>
    <div class="desktop-agents">
        <div v-if="!access.userEnabled.value || turningOn || (ready && !enabled)" class="desktop-agents__notice">
            <p v-if="errors.optin" role="alert" class="desktop-agents__error">{{ errors.optin }}</p>
            <UButton size="sm" color="primary" data-enable-agents :loading="turningOn" :disabled="turningOn" @click="enable">
                Turn on Agents
            </UButton>
        </div>
        <div v-else-if="terminal" class="desktop-agents__notice" role="status">
            <p>OR3 is already running from Terminal.</p>
            <UButton size="sm" color="primary" data-take-over :loading="takingOver" :disabled="takingOver" @click="takeControl">
                Let this app take over
            </UButton>
        </div>
        <div v-else-if="stuck" class="desktop-agents__notice" role="status">
            <p>OR3 couldn’t start your agents.</p>
            <UButton size="sm" color="primary" data-retry-connector :loading="retrying" :disabled="retrying" @click="retry">Try again</UButton>
        </div>
        <template v-else>
            <p v-if="session.state.host?.paused" class="desktop-agents__line" role="status">
                OR3 is paused. Choose Resume in the menu bar.
            </p>
            <p v-if="errors.optin" class="desktop-agents__error" role="alert">
                {{ errors.optin }}
            </p>

            <AgentListSkeleton app v-if="!ready || (session.state.detection !== 'ready' && !cards.length)" label="Looking for agents on this Mac…" />
            <p v-else-if="!cards.length" class="desktop-agents__line">
                No agents found. <UButton size="sm" color="neutral" variant="link" class="px-1" @click="session.rescan()">Check again</UButton>
            </p>
            <AgentConnectList v-else app :quick="props.quick" :actions="actions" :user-enabled="session.state.host?.userEnabled === true"
                :installs="byRow(installs)" :install-errors="byRow(installErrors)" @sign-in="finishSignIn"
                @install="install" @cancel-install="cancel($event.agentKey)" />
        </template>
    </div>
</template>

<style scoped>
.desktop-agents { display: flex; flex-direction: column; gap: 0.5rem; color: var(--md-on-surface); }
.desktop-agents__notice { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; padding-block: 0.5rem; font-size: 0.875rem; }
.desktop-agents__notice p, .desktop-agents__line, .desktop-agents__error { margin: 0; }
.desktop-agents__line { font-size: 0.875rem; color: var(--md-on-surface-variant); }
.desktop-agents__error { font-size: 0.875rem; color: var(--md-error); }
</style>
