<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from '#imports';
import { useIcon } from '~/composables/useIcon';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import { agentPresence } from '~/components/agents/agent-presence';
import type { AgentThread } from '~~/shared/agents/types';
import AgentConnectDialog from '~/components/agents/AgentConnectDialog.vue';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import AgentThreadMenu from '~/components/agents/AgentThreadMenu.vue';

defineOptions({ name: 'sidebar-agents', inheritAttrs: false });
const props = defineProps<{ sidebarQuery?: string }>();
const { setActivePage } = useActiveSidebarPage();
const route = useRoute();
const { creating, error, newAgentThread, openAgentThread } = useAgentNavigation();
const session = useAgentSession();
const access = useAgentAccess();
const state = session.state;
const addOpen = ref(false);
const expanded = ref(new Set<string>());
const ready = computed(() => state.status === 'ready');
const viewOnly = useViewOnlyAccess();
const back = useIcon('ui.chevron.left');
const plus = useIcon('ui.plus');
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
function updatedAt(time: number) {
    return (new Date(time).toDateString() === new Date().toDateString() ? shortTime : shortDate).format(time);
}
const query = computed(() => props.sidebarQuery?.trim().toLowerCase() || '');
const previews = ref<Record<string, string>>({});

const groups = computed(() => state.bindings.map(agent => {
    const threads = state.threads.filter(t => t.bindingId === agent.id && !t.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    // Opening an empty tab shouldn't bury the last actual conversation.
    const recent = threads.find(t => t.updatedAt > t.createdAt || state.messages[t.id]?.length) ?? threads[0];
    return { agent, threads, recent };
}).sort((a, b) => (b.recent?.updatedAt ?? 0) - (a.recent?.updatedAt ?? 0)));

watch([groups, ready], async ([items, online], _, onCleanup) => {
    let stale = false;
    onCleanup(() => { stale = true; });
    if (!online) {
        previews.value = {};
        return;
    }
    for (const { recent } of items) {
        if (!recent || state.messages[recent.id]?.length || recent.id in previews.value) continue;
        const text = await session.loadPreview(recent.id);
        if (stale) return;
        previews.value[recent.id] = text;
    }
}, { immediate: true });

function summary(thread: AgentThread) {
    const last = state.messages[thread.id]?.at(-1);
    const text = last?.content || last?.attachmentNames?.join(', ') || last?.media?.[0]?.name || previews.value[thread.id];
    return text?.slice(0, 160).replace(/\s+/g, ' ').trim() || '';
}

const rows = computed(() => groups.value.flatMap(({ agent, threads, recent }) => {
    const name = agent.profileId === 'default' ? agent.displayName : agent.displayName + ' · ' + agent.profileId;
    const matches = name.toLowerCase().includes(query.value);
    const history = matches ? threads : threads.filter(t =>
        (t.title + ' ' + summary(t)).toLowerCase().includes(query.value));
    if (!matches && !history.length) return [];
    const target = matches ? recent : history[0];
    const { online, label: status } = agentPresence(state, agent);
    const text = target && summary(target);
    return [{
        agent, name, history, target, online, status,
        canManage: ready.value && !viewOnly.value && state.host?.userEnabled && !state.host.paused,
        preview: online ? asks(threads) || text || 'Start a conversation' : status.split(' · ')[0],
        active: threads.some(t => t.id === state.activeThreadId),
        unread: threads.some(t => t.unreadCount > 0) || !!asks(threads),
    }];
}));

/** The agent is stopped, or wants something, until the owner looks. */
function asks(threads: AgentThread[]) {
    const open = state.approvals.filter(a => a.status === 'pending' && threads.some(t => t.id === a.threadId));
    return open.some(a => a.kind === 'approval') ? 'Needs permission' : open.length ? 'Has a question' : undefined;
}

function toggleHistory(id: string) {
    if (expanded.value.has(id)) expanded.value.delete(id);
    else expanded.value.add(id);
}
</script>

<template>
    <div class="h-full flex flex-col min-h-0">
        <div class="px-3 py-2 flex items-center justify-between shrink-0">
            <UButton variant="ghost" color="neutral" size="sm" :icon="back" class="theme-btn" @click="setActivePage('sidebar-home')">Home</UButton>
            <UButton v-if="ready && !viewOnly" variant="ghost" size="sm" :icon="plus" class="theme-btn bg-[color:var(--md-primary)]/5" @click="addOpen = true">Add agent</UButton>
        </div>
        <AgentConnectDialog v-if="addOpen" v-model:open="addOpen" @open-thread="openAgentThread" />
        <div class="overflow-y-auto min-h-0 px-2 py-1">
            <p v-if="ready && state.host?.paused" role="status" class="px-2 py-3 text-sm">
                Connector paused. Run <code>or3-agent-connector resume</code> on this computer, then reconnect your agent.
            </p>
            <p v-if="rows.length && state.status === 'unavailable'" class="px-2 py-3 text-sm" role="status">
                Link this browser again with <code>or3-agent-connector open</code>.
            </p>
            <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
            <section v-for="row in rows" :key="row.agent.id" class="mb-1">
                <div class="agent-row" :class="{ selected: row.active }">
                    <button type="button" class="agent-open" :disabled="!row.target && (!row.online || viewOnly || creating)"
                        @click="row.target ? openAgentThread(row.target.id) : newAgentThread(row.agent.id)">
                        <AgentAvatar :agent-key="row.agent.agentKey" :sleeping="!row.online" />
                        <span class="flex min-w-0 flex-col gap-0.5">
                            <span class="agent-title truncate">{{ row.name }}</span>
                            <span class="agent-preview truncate" :title="row.online ? undefined : row.status">{{ row.preview }}</span>
                        </span>
                    </button>
                    <span v-if="row.unread" class="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="New activity" />
                    <div class="agent-actions">
                        <button v-if="row.online && !viewOnly" type="button" class="row-icon new-thread"
                            :aria-label="'New agent thread with ' + row.name" title="New agent thread"
                            :disabled="creating" @click="newAgentThread(row.agent.id)">
                            <UIcon :name="plus" class="size-4" />
                        </button>
                        <UButton v-else-if="row.canManage && row.agent.status === 'paused'" size="xs" variant="soft" @click="session.setPaused(row.agent.id, false)">Resume</UButton>
                        <UButton v-else-if="row.canManage && row.agent.status !== 'connecting'" size="xs" variant="soft" @click="session.reconnect(row.agent.id)">Reconnect</UButton>
                        <button v-if="row.history.length > 1" type="button" class="row-icon"
                            :aria-label="'Conversations with ' + row.name" :aria-expanded="expanded.has(row.agent.id)"
                            title="Conversations" @click="toggleHistory(row.agent.id)">
                            <UIcon name="i-lucide-chevron-down" class="size-4" :class="{ 'rotate-180': expanded.has(row.agent.id) }" />
                        </button>
                    </div>
                </div>
                <div v-if="expanded.has(row.agent.id) && row.history.length > 1" class="agent-history">
                    <div v-for="thread in row.history" :key="thread.id" class="history-row"
                        :class="{ selected: thread.id === state.activeThreadId }">
                        <button type="button" class="history-open"
                            :aria-current="thread.id === state.activeThreadId ? 'true' : undefined"
                            @click="openAgentThread(thread.id)">
                            <span class="min-w-0 flex-1 truncate" :title="thread.title">
                                {{ thread.title === 'New chat' && !thread.titleLocked ? summary(thread) || thread.title : thread.title }}
                            </span>
                            <span class="shrink-0 text-xs opacity-60">{{ updatedAt(thread.updatedAt) }}</span>
                        </button>
                        <AgentThreadMenu v-if="!viewOnly" :thread-id="thread.id" :title="thread.title" />
                    </div>
                </div>
            </section>
            <div v-if="!rows.length" class="flex flex-col items-center text-center gap-3 mt-12 text-sm text-[color:var(--md-on-surface-variant)]">
                <AgentAvatar agent-key="hermes" :sleeping="!ready || !state.host?.userEnabled || state.host.paused" />
                <p v-if="state.status === 'connecting'">Connecting…</p>
                <template v-else-if="!ready && access.trustedClient && !access.userEnabled.value">
                    <p>Agents are turned off in this workspace.</p>
                    <NuxtLink replace class="underline" :to="{
                        query: { ...route.query, dashboard: 'core:settings', page: 'experimental-settings' },
                        hash: route.hash,
                    }">Open Experimental settings</NuxtLink>
                </template>
                <template v-else-if="state.status === 'reconnecting'">
                    <p>Waiting for the local connector. We’ll reconnect automatically.</p>
                    <UButton variant="ghost" @click="session.connect()">Retry now</UButton>
                </template>
                <template v-else-if="state.status === 'unavailable'">
                    <p>Link this browser from the computer running the connector.</p>
                    <code class="text-xs">or3-agent-connector open</code>
                    <a href="/documentation/guides/experimental-agent-chat" class="underline">Setup guide</a>
                </template>
                <template v-else-if="!ready">
                    <p>Start the connector on this computer to link OR3 Chat.</p>
                    <code v-if="state.status !== 'launcher'" class="text-xs">or3-agent-connector start</code>
                    <a href="/documentation/guides/experimental-agent-chat" class="underline">Setup guide</a>
                </template>
                <p v-else>{{ state.bindings.length ? 'No matching agents or threads.' : 'Add an agent to start a conversation.' }}</p>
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
    border-radius: var(--md-border-radius, 12px);
    color: var(--md-on-surface);
}
.agent-row.selected, .history-row.selected { background: var(--md-surface-active); }
.agent-row:hover, .history-row:hover, .row-icon:hover { background: var(--md-surface-hover); }
.agent-open {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    text-align: start;
    gap: 10px;
    padding-block: 9px;
}
.agent-title { font-size: 15px; font-weight: 500; line-height: 20px; }
.agent-preview { font-size: 13px; line-height: 18px; color: var(--md-on-surface-variant); }
.agent-actions, .row-icon { display: flex; align-items: center; flex: none; }
.row-icon { justify-content: center; width: 27px; height: 32px; border-radius: 9px; color: var(--md-on-surface-variant); }
button:enabled { cursor: pointer; }
button:focus-visible { outline: 2px solid var(--md-focus-ring, var(--md-primary)); border-radius: 8px; }
.agent-history { margin: 3px 0 6px 27px; padding-left: 9px; border-left: 1px solid var(--md-outline-variant); }
.history-row { gap: 0; padding-inline: 0 2px; }
.history-open { display: flex; min-width: 0; flex: 1; align-items: center; gap: 8px; padding: 7px 4px 7px 8px; font-size: 13px; text-align: start; }
@media (hover: hover) and (pointer: fine) {
    .agent-row:not(:hover, :focus-within) .new-thread {
        width: 0;
        opacity: 0;
        overflow: hidden;
    }
}
</style>
