<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute } from '#imports';
import { useIcon } from '~/composables/useIcon';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import type { AgentMood } from '~/components/agents/AgentAvatar.vue';
import { agentPresence } from '~/components/agents/agent-presence';
import { agentNames } from '~~/shared/agents/names';
import { detectedCardId } from '~~/shared/agents/types';
import AgentMatch from './AgentMatch.vue';
import { previewText } from '~/utils/sidebar/agent-history';
import { useAgentPreviews } from '~/composables/agents/useAgentPreviews';
import AgentListSkeleton from '~/components/agents/AgentListSkeleton.vue';
import AgentConnectDialog from '~/components/agents/AgentConnectDialog.vue';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import AgentIdentity from '~/components/agents/AgentIdentity.vue';
import AgentThreadMenu from '~/components/agents/AgentThreadMenu.vue';
import '~/components/agents/agent-rows.css';
import LinkedUnlink from '~/components/agents/link/LinkedUnlink.vue';
import AgentCommand from '~/components/agents/AgentCommand.vue';
import LinkedSidebar from '~/components/agents/link/LinkedSidebar.vue';
import { dashboardOf } from '~/features/desktop/shell';
import { findThisMac } from '../../../packages/agent-link/src/providers/this-mac/device';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import CloudAgentRows from '~/components/agents/cloud/CloudAgentRows.vue';
import { useCloudAgents, useCloudOffered } from '~/composables/agents/cloud/useCloudAgents';

defineOptions({ name: 'sidebar-agents', inheritAttrs: false });
const props = defineProps<{ sidebarQuery?: string }>();
const { setActivePage } = useActiveSidebarPage();
const route = useRoute();
const { creating, error, newAgentThread, openAgentThread, openAgent } = useAgentNavigation();
const session = useAgentSession();
const access = useAgentAccess();
const state = session.state;
/** Set when this browser is a device linked to the computer running the agents. */
const linked = useLinkedDevice();
const cloud = useCloudAgents();
const cloudOffered = useCloudOffered();
/** Only cloud agents are offered here: this site can't reach anyone's computer. */
const cloudOnly = computed(() => cloudOffered.value && ((!access.trustedClient && !access.visible.value) || (!inApp && !linked && !access.trustedClient)));
/** Until it is linked, and while reading is locked, there is nothing of the computer's to list. */
const nothingToList = computed(() => cloud.state.agents.length > 0 || cloudOnly.value || (!!linked &&
    (linked.saved === null || linked.linking.step !== 'ready' || state.readingLocked || !!linked.problem)));
const { groups, previews, requests, messageText, draftTitle, summary, previewLine } = useAgentPreviews();
/** Inside the Mac app and not linked: the one button for that is in the list itself. */
const showMacAgents = linked?.showAgents ?? (typeof window !== 'undefined' ? findThisMac(window)?.showAgents : undefined);
const macUnlinked = computed(() => !!linked?.showAgents && linked.saved === null);
const addOpen = ref(false);
/** In a server's own page the Mac app shows its agents over the chats. */
const addAgent = () => { if (linked?.showAgents && !cloudOffered.value) linked.showAgents(); else addOpen.value = true; };
const expanded = ref(new Set<string>());
const HISTORY_PAGE = 8;
const historyLimits = ref(new Map<string, number>());
const ready = computed(() => state.status === 'ready');
/** The Mac app has no command to run. */
const inApp = agentClientKind() === 'desktop';
const viewOnly = useViewOnlyAccess();
const canAdd = computed(() => !viewOnly.value && (cloudOffered.value || (linked ? !!linked.showAgents && !macUnlinked.value : ready.value)));
const offerFirst = computed(() => ready.value && !state.bindings.length && !nothingToList.value && canAdd.value);
const back = useIcon('ui.chevron.left');
const plus = useIcon('ui.plus');
const manage = useIcon('ui.settings');
const chevron = useIcon('ui.chevron.down');
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function updatedAt(time: number) {
    return (new Date(time).toDateString() === new Date().toDateString() ? shortTime : shortDate).format(time);
}
const query = computed(() => props.sidebarQuery?.trim().toLowerCase() || '');
const hits = ref(new Map<string, string>());
const searching = ref(false);
/** The computer stops at some point, so older messages may hold a match. */
const partial = ref(false);
const noMatch = computed(() => 'No matching agents or chats' + (partial.value ? '. Older messages weren’t searched.' : '.'));
watch([query, ready], ([term, online], _, onCleanup) => {
    // Typing on narrows the results already shown, so they don't blink away between letters.
    hits.value = new Map([...hits.value].filter(([, text]) => term && text.toLowerCase().includes(term)));
    searching.value = online && !!term && term.length <= 256;
    partial.value = false;
    if (!searching.value) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
        const answer = await session.searchChats(term, controller.signal);
        if (controller.signal.aborted) return;
        partial.value = answer.partial;
        const found = new Map<string, string>();
        for (const { thread, message } of answer.results) {
            if (!found.has(thread.id)) found.set(thread.id, previewText(message.content, term));
        }
        hits.value = found;
        searching.value = false;
    }, 250);
    onCleanup(() => { clearTimeout(timer); controller.abort(); });
}, { immediate: true });

// Cap local work across chats as well as within each transcript.
const localHits = computed(() => {
    const term = query.value;
    const results = new Map<string, string>();
    if (!term || term.length > 256) return results;
    let remaining = 2_000_000;
    for (const { threads } of groups.value) {
        for (const thread of threads) {
            const messages = state.messages[thread.id] ?? [];
            for (let i = messages.length - 1; i >= Math.max(0, messages.length - 50); i--) {
                const text = messageText(messages[i]!).slice(0, 8192);
                remaining -= text.length + 1;
                if (remaining < 0) return results;
                const hit = previewText(text, term);
                if (hit) {
                    results.set(thread.id, hit);
                    break;
                }
            }
        }
    }
    return results;
});

const names = computed(() => agentNames(groups.value.map(group => group.agent)));
function mood(group: (typeof groups.value)[number]): AgentMood | undefined {
    if (group.request) return 'attention';
    for (const thread of group.threads) {
        const turn = session.activeTurn(thread.id);
        if (!turn) continue;
        if (turn.state === 'uncertain') return 'error';
        if (turn.state === 'stored' || turn.state === 'dispatched') return 'waiting';
        if (state.reasoning[turn.requestId] && !state.activityByRequest[turn.requestId]?.length &&
            !state.messages[thread.id]?.some(m => m.requestId === turn.requestId && m.role === 'assistant')) return 'thinking';
        return 'working';
    }
    if (group.recent?.errorCode) return 'error';
    if (group.recent?.unreadCount) return 'finished';
}
const rows = computed(() => groups.value.flatMap((group, index) => {
    const { agent, threads } = group;
    const name = names.value[index]!;
    const term = query.value;
    const matches = name.toLowerCase().includes(term);
    const history = threads.flatMap(thread => {
        const draft = draftTitle(thread);
        const named = thread.titleLocked || thread.title !== 'New chat';
        const title = named ? thread.title : draft || (!term && summary(thread)) || thread.title;
        const snippet = term ? localHits.value.get(thread.id) || hits.value.get(thread.id) ||
            previewText(named && draft || previews.value.get(thread.id)?.text || '', term) : named ? draft : '';
        if (!matches && !snippet && !title.toLowerCase().includes(term)) return [];
        const activity = (requests.value.get(thread.id)) || (thread.unreadCount > 0 ? 'New activity' : undefined);
        return [{ thread, title, snippet, activity }];
    });
    if (!matches && !history.length) return [];
    const target = matches ? group.target : history[0]?.thread;
    const { online, label: status } = agentPresence(state, agent);
    // Search the entire history. Keep an older open chat or pending request in sight.
    const limit = historyLimits.value.get(agent.id) ?? HISTORY_PAGE;
    const visibleHistory = term || history.length <= limit ? history : history.filter(({ thread, activity }, index) =>
        index < limit || thread.id === state.activeThreadId || activity);
    const showHistory = !!history.length && (!!term || expanded.value.has(agent.id));
    const card = agent.status === 'needs_auth' ? session.cardFor(agent) : undefined;
    return [{
        signIn: card && { card, id: detectedCardId(card) },
        agent, name, history: visibleHistory, hasMore: visibleHistory.length < history.length, target, online, status,
        canManage: !linked && ready.value && !viewOnly.value && state.host?.userEnabled && !state.host.paused,
        mood: mood(group),
        preview: term ? undefined : previewLine(group),
        showHistory,
        selected: !showHistory && threads.some(t => t.id === state.activeThreadId),
        unread: !showHistory && history.some(item => item.activity),
    }];
}));

function toggleHistory(id: string) {
    if (expanded.value.has(id)) {
        expanded.value.delete(id);
        historyLimits.value.delete(id);
    }
    else expanded.value.add(id);
}

const recoveryError = ref('');
async function runRecovery(action: () => Promise<{ ok: boolean; error?: string }>) {
    recoveryError.value = '';
    const result = await action();
    if (!result.ok && result.error) recoveryError.value = result.error;
}

async function showMore(id: string, event: MouseEvent) {
    const list = (event.currentTarget as HTMLElement).parentElement;
    const previous = new Set(list?.querySelectorAll('.history-open'));
    historyLimits.value.set(id, (historyLimits.value.get(id) ?? HISTORY_PAGE) + HISTORY_PAGE);
    await nextTick();
    const first = Array.from(list?.querySelectorAll<HTMLButtonElement>('.history-open') ?? []).find(button => !previous.has(button));
    first?.focus({ preventScroll: true });
}
</script>

<template>
    <div class="h-full flex flex-col min-h-0">
        <div class="px-3 py-2 flex items-center justify-between shrink-0">
            <UButton variant="ghost" color="neutral" size="sm" :icon="back" class="theme-btn" @click="setActivePage('sidebar-home')">Home</UButton>
            <div class="flex items-center gap-1">
                <UTooltip v-if="inApp || (showMacAgents && !macUnlinked)" text="Manage agents" :delay-duration="0">
                    <UButton v-if="inApp" variant="ghost" color="neutral" size="sm" square :icon="manage" class="theme-btn" aria-label="Manage agents" data-manage-agents
                        :to="{ query: { ...route.query, ...dashboardOf('agents') }, hash: route.hash }" replace />
                    <UButton v-else variant="ghost" color="neutral" size="sm" square :icon="manage" class="theme-btn" aria-label="Manage agents" data-manage-agents
                        @click="showMacAgents?.()" />
                </UTooltip>
                <!-- A server's own page can't add an agent, so in the Mac app that happens on the agents page. -->
                <UButton v-if="canAdd && !offerFirst" variant="ghost" size="sm" :icon="plus" class="theme-btn whitespace-nowrap bg-[color:var(--md-primary)]/5"
                    aria-label="Add agent" data-add-agent @click="addAgent">Agent</UButton>
            </div>
        </div>
        <AgentConnectDialog v-if="addOpen" v-model:open="addOpen" @open-thread="openAgentThread($event, true)" />
        <div class="scrollbars overflow-y-auto overflow-x-hidden overscroll-contain min-h-0 px-2 py-1 wrap-anywhere">
            <LinkedSidebar v-if="linked && (!cloudOnly || macUnlinked)" />
            <p v-if="linked && ready && state.host?.paused" role="status" class="px-2 py-3 text-sm">
                OR3 is paused on {{ linked.hostName }}. Resume it there.
            </p>
            <p v-else-if="ready && state.host?.paused" role="status" class="px-2 py-3 text-sm">
                <template v-if="inApp">OR3 is paused. Choose Resume in the menu bar.</template>
                <template v-else>Connector paused. Run <code>or3-agent-connector resume</code> on this computer.</template>
            </p>
            <p v-if="!linked && rows.length && state.status === 'unavailable'" class="px-2 py-3 text-sm" role="status">
                <template v-if="inApp">Quit OR3 and open it again to reach your agents.</template>
                <template v-else>Link this browser again with <code>or3-agent-connector open</code>.</template>
            </p>
            <p v-if="recoveryError || error" role="alert" class="px-2 py-1 text-sm text-error">{{ recoveryError || error }}</p>
            <section v-for="row in rows" :key="row.agent.id" class="mb-1">
                <div class="agent-row" :class="{ selected: row.selected }">
                    <button type="button" class="agent-open" :disabled="!row.target && (!row.online || viewOnly || creating || linked?.locked)"
                        :title="!row.target && linked?.locked ? 'Unlock to start a conversation' : row.name" :aria-current="row.selected ? 'true' : undefined"
                        @pointerenter="row.target && session.preload(row.target.id)"
                        @click="openAgent(row.agent.id, row.target?.id)">
                        <AgentIdentity :agent-key="row.agent.agentKey" :avatar="row.agent.avatar" :bird="row.agent.bird" :sleeping="!row.online" :mood="row.mood" :preview="row.preview"
                            :preview-title="row.online ? undefined : row.status">
                            <AgentMatch :text="row.name" :query="query" />
                        </AgentIdentity>
                    </button>
                    <span v-if="row.unread" class="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="New activity" />
                    <div class="agent-actions">
                        <button v-if="row.online && !viewOnly" type="button" class="agent-row-icon new-thread"
                            :aria-label="'New chat with ' + row.name" :title="linked?.locked ? 'Unlock to start a new chat' : 'New chat'"
                            :disabled="creating || linked?.locked" @click="newAgentThread(row.agent.id)">
                            <UIcon :name="plus" class="size-4" />
                        </button>
                        <UButton v-else-if="row.canManage && row.agent.status === 'paused'" size="xs" variant="soft" @click="runRecovery(() => session.setPaused(row.agent.id, false))">Resume</UButton>
                        <UButton v-else-if="row.canManage && row.signIn && !state.manualSignIn[row.signIn.id]" size="xs" variant="soft"
                            :loading="state.signingIn === row.signIn.id" @click="runRecovery(() => session.signIn(row.signIn!.card))">Sign in</UButton>
                        <UButton v-else-if="row.canManage && row.agent.status !== 'connecting'" size="xs" variant="soft" @click="runRecovery(() => session.reconnect(row.agent.id))">Reconnect</UButton>
                        <button v-if="!query && row.history.length" type="button" class="agent-row-icon"
                            :aria-label="'Conversations with ' + row.name" :aria-expanded="expanded.has(row.agent.id)"
                            title="Conversations" @click="toggleHistory(row.agent.id)">
                            <UIcon :name="chevron" class="size-4 transition-transform motion-reduce:transition-none" :class="{ 'rotate-180': expanded.has(row.agent.id) }" />
                        </button>
                    </div>
                </div>
                <p v-if="row.canManage && row.signIn && state.manualSignIn[row.signIn.id] && row.signIn.card.signIn?.displayCommand" role="status" class="px-2 pb-1 text-xs text-(--md-on-surface-variant)">
                    Sign in with <code>{{ row.signIn.card.signIn.displayCommand }}</code>, then choose Reconnect.
                </p>
                <div v-if="row.showHistory" class="agent-history">
                    <div v-for="{ thread, title, snippet, activity } in row.history" :key="thread.id" class="history-row"
                        :class="{ selected: thread.id === state.activeThreadId }">
                        <button type="button" class="history-open"
                            :aria-current="thread.id === state.activeThreadId ? 'true' : undefined"
                            @pointerenter="session.preload(thread.id)" @click="openAgentThread(thread.id)">
                            <span class="min-w-0 flex-1" :title="title">
                                <span class="block truncate"><AgentMatch :text="title" :query="query" /></span>
                                <span v-if="snippet" class="agent-preview block truncate"><AgentMatch :text="snippet" :query="query" /></span>
                            </span>
                            <span class="history-time shrink-0 text-xs tabular-nums text-(--md-on-surface-variant)">
                                <span v-if="activity" class="inline-block size-2 rounded-full bg-primary"
                                    role="img" :aria-label="activity" :title="activity" />
                                <template v-else>{{ updatedAt(thread.updatedAt) }}</template>
                            </span>
                        </button>
                        <div v-if="!viewOnly" class="history-actions">
                            <AgentThreadMenu :thread-id="thread.id" :title="title" />
                        </div>
                    </div>
                    <UButton v-if="row.hasMore" color="neutral" variant="ghost" size="sm" :trailing-icon="chevron"
                        :aria-label="`Show more chats with ${row.name}`" data-more-chats @click="showMore(row.agent.id, $event)">Show more</UButton>
                </div>
            </section>
            <LinkedUnlink v-if="linked?.problem && !linked.mustReload && !cloudOnly" class="mt-2" />
            <CloudAgentRows :query="query">
                <template #empty>
                    <p v-if="query && !rows.length && nothingToList" role="status" class="px-2 py-3 text-sm text-muted">
                        {{ searching ? 'Searching…' : noMatch }}
                    </p>
                </template>
            </CloudAgentRows>
            <AgentListSkeleton v-if="!rows.length && !nothingToList && state.status === 'connecting'" compact label="Connecting…" />
            <div v-else-if="!rows.length && !nothingToList" class="flex flex-col items-center text-center gap-3 mt-12 text-sm text-[color:var(--md-on-surface-variant)]">
                <AgentAvatar hide-harness agent-key="hermes" :sleeping="!ready || !state.host?.userEnabled || state.host.paused" />
                <template v-if="!ready && access.trustedClient && !access.userEnabled.value">
                    <p>Agents are turned off in this workspace.</p>
                    <NuxtLink replace class="underline" :to="{
                        query: { ...route.query, dashboard: 'core:settings', page: 'experimental-settings' },
                        hash: route.hash,
                    }">Open Experimental settings</NuxtLink>
                </template>
                <template v-else-if="linked">
                    <p v-if="searching" role="status">Searching…</p>
                    <p v-else-if="ready">{{ state.bindings.length ? noMatch
                        : linked.showAgents ? 'Add an agent to start a conversation.'
                        : `No agents are shared with this device. Choose them on ${linked.hostName}.` }}</p>
                </template>
                <template v-else-if="state.status === 'reconnecting'">
                    <p>{{ inApp ? 'Reaching your agents again…' : 'Waiting for the connector on this computer.' }}</p>
                    <UButton variant="ghost" @click="session.connect()">Retry now</UButton>
                </template>
                <p v-else-if="inApp && !ready">Quit OR3 and open it again to reach your agents.</p>
                <template v-else-if="state.status === 'unavailable'">
                    <p>Link this browser from the computer running the connector.</p>
                    <AgentCommand class="max-w-full" command="or3-agent-connector open" />
                    <a href="/documentation/guides/experimental-agent-chat" class="underline">Setup guide</a>
                </template>
                <template v-else-if="!ready">
                    <p>Start the connector on this computer to link OR3 Chat.</p>
                    <AgentCommand v-if="state.status !== 'launcher'" class="max-w-full" command="or3-agent-connector start" />
                    <a href="/documentation/guides/experimental-agent-chat" class="underline">Setup guide</a>
                </template>
                <p v-else-if="searching" role="status">Searching…</p>
                <template v-else>
                    <p>{{ state.bindings.length ? noMatch : viewOnly ? 'No agents connected.' : 'Add an agent to start a conversation.' }}</p>
                </template>
                <UButton v-if="offerFirst" variant="soft" data-add-first @click="addAgent">Add agent</UButton>
            </div>
        </div>
    </div>
</template>

<style scoped>
.agent-row, .history-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding-inline: 8px 4px;
    border-radius: var(--md-border-radius);
    color: var(--md-on-surface);
}
.agent-row.selected, .history-row.selected { background: var(--md-surface-active); }
.agent-row:is(:hover, :focus-within), .history-row:is(:hover, :focus-within) { background: var(--md-surface-hover); }
.agent-row-icon:hover:enabled { background: var(--md-surface-active); color: var(--md-on-surface); }
.agent-open {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    text-align: start;
    padding-block: 9px;
}
.agent-open:disabled { opacity: 0.45; cursor: not-allowed; }
.agent-preview { font-size: 13px; line-height: 18px; color: var(--md-on-surface-variant); }
.agent-actions { display: flex; align-items: center; flex: none; }
button:enabled { cursor: pointer; }
button:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); border-radius: var(--md-border-radius-small); }
/* Under the agent's name, which is enough to say whose chats these are. */
.agent-history { margin-block-end: 6px; margin-inline-start: 50px; }
.history-row { position: relative; gap: 0; padding-inline: 0 2px; }
.history-open { display: flex; min-width: 0; flex: 1; align-items: center; gap: 8px; padding: 7px 4px 7px 8px; font-size: 13px; text-align: start; }
.history-actions { flex: none; }
@media (hover: hover) and (pointer: fine) {
    .history-actions { position: absolute; inset-inline-end: 2px; opacity: 0; pointer-events: none; }
    .history-time { min-width: 1.75rem; text-align: end; }
    .history-row:is(:hover, :focus-within, :has([aria-expanded=true])) .history-actions { opacity: 1; pointer-events: auto; }
    .history-row:is(:hover, :focus-within, :has([aria-expanded=true])):has(.history-actions) .history-time { opacity: 0; }
}
@media (pointer: coarse) {
    .history-open { min-height: calc(44px / var(--app-ui-zoom, 1)); }
    .history-actions :deep([data-thread-menu]) { width: 40px; min-height: 40px; }
}
</style>
