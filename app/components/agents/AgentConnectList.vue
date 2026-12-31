<script setup lang="ts">
/** The agents found on this computer, for the Add agent dialog and the Mac app's agents page. */
import { computed, inject, nextTick, ref, watch } from 'vue';
import { supportsNewSession } from '~~/shared/agents/readiness';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import type { useAgentCardActions } from '~/features/desktop/useAgentCardActions';
import type { InstallState } from '../../../packages/agent-link/src/contract';
import { inAddAgent } from './AgentProviderLogo.vue';
import AgentConnectCard from './AgentConnectCard.vue';
import AgentConnectGroup from './AgentConnectGroup.vue';
import { connectRows, type ConnectCard, type ConnectRow } from './connect-rows';

const props = defineProps<{
    actions: ReturnType<typeof useAgentCardActions>;
    userEnabled: boolean;
    /** Something above the rows is still being switched on. */
    busy?: boolean;
    /** In the Mac app, which can install. Its rows keep the order the agents were found in. */
    app?: boolean;
    quick?: boolean;
    /** By card. */
    installs?: Record<string, InstallState>;
    installErrors?: Record<string, string>;
}>();
const emit = defineEmits<{
    install: [card: ConnectCard, thenConnect: boolean];
    'cancel-install': [card: ConnectCard];
    'sign-in': [card: ConnectCard];
}>();

const session = useAgentSession();
const inPicker = inject(inAddAgent, false);
const { busyCard, errors, list, news, connect, openChat, openList, closeList, tick, add, checkAgain, disconnect } = props.actions;

function rank(agentKey: string, rows: ConnectRow[]) {
    if (props.app) return 0;
    if (agentKey === 'simulated') return 3;
    if (rows.some(row => row.kind === 'card' && row.card.connectedBindingId)) return 2;
    return rows.some(row => row.kind === 'group' || row.card.status === 'ready') ? 0 : 1;
}
/** Where each product went when it was first seen, so nothing jumps as agents are added. */
const places = new Map<string, number>();
/** Ready to connect first, then one step away, then linked ones to open. The practice agent is always last. */
const rows = computed(() => connectRows(session.state, new Set(list.value?.adding))
    .filter(({ agentKey }) => !props.app || agentKey !== 'simulated')
    .map(({ agentKey, rows }) => {
        const place = places.get(agentKey) ?? rank(agentKey, rows);
        places.set(agentKey, place);
        return { agentKey, rows, place };
    })
    .sort((a, b) => a.place - b.place)
    .flatMap(({ agentKey, rows }) => rows.map(row => ({ ...row, agentKey }))));

function newChat(card: ConnectCard) {
    if (!props.quick || !card.connectedBindingId || !card.presence?.online) return false;
    const binding = session.state.bindings.find(b => b.id === card.connectedBindingId);
    return !!binding && supportsNewSession(binding);
}

function appOpener(card: ConnectCard) {
    if (!props.app || !card.connectedBindingId || !card.presence?.online) return;
    const binding = session.state.bindings.find(b => b.id === card.connectedBindingId);
    if (binding?.canOpenApp && binding.status === 'connected') return () => session.openApp(binding);
}

const cardProps = (card: ConnectCard) => ({
    quick: newChat(card),
    card,
    name: card.name,
    givenName: card.givenName,
    rename: props.app && card.connectedBindingId
        ? (name: string) => session.renameAgent(card.connectedBindingId!, name) : undefined,
    app: props.app,
    openApp: appOpener(card),
    presence: card.presence,
    userEnabled: props.userEnabled,
    // Only the row doing the work shows a spinner. A second Connect would be ignored.
    busy: busyCard.value === card.id,
    blocked: props.busy || (!!busyCard.value && busyCard.value !== card.id),
    install: props.installs?.[card.id],
    error: props.installs?.[card.id]?.phase === 'failed' ? undefined : errors.value[card.id] || props.installErrors?.[card.id],
    signingIn: session.state.signingIn === card.id,
    manualSignIn: session.state.manualSignIn[card.id],
    onConnect: () => connect(card),
    onOpenChat: (bindingId: string) => openChat(bindingId, newChat(card)),
    onSignIn: () => emit('sign-in', card),
    onCancelSignIn: () => session.cancelSignIn(),
    onCheckAgain: () => checkAgain(card),
    onInstall: (thenConnect: boolean) => emit('install', card, thenConnect),
    onDisconnect: (bindingId: string) => disconnect(card, bindingId),
    onCancelInstall: () => emit('cancel-install', card),
});

const root = ref<HTMLElement>();
/** The keyboard is nowhere in particular: on the page, or on the dialog around the rows. */
const adrift = () => !document.activeElement || document.activeElement.contains(root.value!);
async function focusProduct(agentKey: string, selector = 'button:is(.connect-row__action, [data-open-chat]):enabled:not(.invisible)') {
    await nextTick();
    if (!root.value || !adrift()) return;
    [...root.value.querySelectorAll<HTMLElement>('[data-product]')].filter(row => row.dataset.product === agentKey)
        .map(row => row.querySelector<HTMLElement>(selector)).find(Boolean)?.focus({ preventScroll: true });
}
/** When the row under the keyboard gives way to others, the keyboard goes to the same product's first button. */
watch(() => rows.value.map(row => row.id).join(), () => {
    const open = list.value;
    if (open && !rows.value.some(row => row.kind === 'group' && row.id === open.agentKey)) closeList();
    const held = root.value?.contains(document.activeElement)
        ? document.activeElement!.closest<HTMLElement>('[data-product]')?.dataset.product : undefined;
    // An open list looks after its own.
    if (held && held !== list.value?.agentKey) void focusProduct(held);
});
/** The button that adds can't be pressed meanwhile, and lets go of the keyboard. */
watch(list, (now, before) => {
    if (before && before.adding.length) void focusProduct(before.agentKey, now ? '[data-add-agents]' : undefined);
});
</script>

<template>
    <div ref="root">
        <p class="sr-only" role="status">{{ news }}</p>
        <div :class="{ 'dashboard-list': app && !inPicker }">
            <template v-for="row in rows" :key="row.id">
                <AgentConnectCard v-if="row.kind === 'card'" v-bind="cardProps(row.card)" :class="{ 'dashboard-list-row': app }" :data-product="row.agentKey" />
                <AgentConnectGroup v-else :picker="app && inPicker" :class="{ 'dashboard-list-row': app }" :data-product="row.agentKey" :product="row.product" :cards="row.cards" :more="row.more"
                    :open="list?.agentKey === row.id" :disabled="!userEnabled || busy || (!!list?.adding.length && list.agentKey !== row.id)"
                    :unticked="list?.unticked ?? []" :adding="list?.adding ?? []" :added="list?.added ?? []" :failed="list?.failed"
                    :errors="errors" @open="openList(row.id)" @cancel="closeList" @tick="tick" @add="add">
                    <template #unready="{ card }"><AgentConnectCard compact v-bind="cardProps(card)" /></template>
                </AgentConnectGroup>
            </template>
        </div>
    </div>
</template>
