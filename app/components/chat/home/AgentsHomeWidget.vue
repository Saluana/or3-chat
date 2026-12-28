<script setup lang="ts">
/**
 * The viewer's own agents on Home, in the order they were added. The published layout only says that the
 * widget is there. Everything it shows comes from this browser's own agent session.
 */
import { computed, ref, watch } from 'vue';
import AgentAvatar from '~/components/agents/AgentAvatar.vue';
import AgentIdentity from '~/components/agents/AgentIdentity.vue';
import { agentPresence } from '~/components/agents/agent-presence';
import { savedRoom, saveRoom } from '~/composables/agents/agentsHomeWidget';
import { useLinkedConnection } from '~/composables/agents/linkedTransport';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentPreviews } from '~/composables/agents/useAgentPreviews';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useObservedElementSize } from '~/composables/ui/useObservedElementSize';
import { useIcon } from '~/composables/useIcon';
import { getGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';
import { agentNames } from '~~/shared/agents/names';

const { preview, editing } = defineProps<{
    placementId: string;
    width: 'compact' | 'regular';
    settings: Readonly<Record<string, string>>;
    /** Preview and the widget gallery always use samples. */
    preview: boolean;
    /** The owner's editor shows names and artwork only. */
    editing?: boolean;
}>();

const session = useAgentSession();
const { state } = session;
const linked = useLinkedDevice();
const connection = useLinkedConnection()?.state;
const viewOnly = useViewOnlyAccess();
const active = useCachedViewActivity();
const { creating, error, openAgent } = useAgentNavigation();
const lockIcon = useIcon('ui.lock');

const readingLocked = computed(() => state.readingLocked || (linked?.locked && connection?.lockReading !== false));
const { groups, previewLine } = useAgentPreviews(() => !preview && !editing && active.value && !readingLocked.value);

type View = 'agents' | 'loading' | 'unlinked' | 'locked' | 'none' | 'lost';
const view = computed<View>(() => {
    if (linked && linked.saved === undefined) return 'loading';
    if (linked?.saved === null) return 'unlinked';
    if (readingLocked.value || (linked?.locked && !groups.value.some(group => group.target))) return 'locked';
    if (groups.value.length) return 'agents';
    if (state.status === 'ready') return 'none';
    return state.status === 'idle' || state.status === 'connecting' ? 'loading' : 'lost';
});

const names = computed(() => agentNames(groups.value.map(group => group.agent)));
const opening = ref<string>();
const rows = computed(() => groups.value.map((group, index) => {
    const { agent, threads, target } = group;
    const presence = agentPresence(state, agent);
    const awake = presence.online && !connection?.asleep;
    const readOnly = !target && (viewOnly.value || !!linked?.locked);
    const line = group.request ?? (!awake ? (connection?.asleep ? 'Asleep' : presence.label.split(' · ')[0]!)
        : opening.value === agent.id ? 'Opening…'
        : readOnly ? 'No chats yet' : previewLine(group));
    return {
        agent, target, awake, line, name: names.value[index]!,
        open: !!target || (awake && !readOnly && !creating.value),
        resting: !awake || readOnly,
        unread: awake && (threads.some(thread => thread.unreadCount > 0) || !!group.request),
    };
}));

/** Kept for as many agents as were here last, so nothing on Home moves while they come and go. */
const room = ref(Math.max(1, savedRoom()));
watch([view, () => groups.value.length], ([now, count]) => {
    if (preview || editing) return;
    if (now === 'agents') room.value = count;
    else if (now === 'none' || now === 'unlinked') room.value = 1;
    else return;
    saveRoom(room.value);
}, { immediate: true });

const note = computed<{ text: string; action?: string }>(() => {
    switch (view.value) {
        case 'unlinked': return linked?.showAgents
            ? { text: 'Chat with the agents on this Mac.', action: 'Choose agents' }
            : { text: 'Your agents show up here once this is linked.', action: 'Link your device' };
        case 'none': return linked || viewOnly.value
            ? { text: 'No agents here yet.', action: linked && 'See agents' }
            : { text: 'No agents here yet.', action: 'Add an agent' };
        case 'locked':
            if (linked?.lock?.state === 'setup') return { text: 'One more step, and your agents are here.', action: 'Finish' };
            return { text: 'Your agents are locked.', action: linked?.busy ? 'Unlocking…' : linked?.lock?.state === 'blocked' ? 'See why' : 'Unlock' };
        default: return { text: linked && !linked.showAgents
            ? 'Your agents are away. They’ll be back when your computer is.' : 'Your agents aren’t answering right now.' };
    }
});

/** Linking, adding, PINs and anything that went wrong belong to the Agents page. */
async function showAgentsPage() {
    await setActiveSidebarPage('sidebar-agents');
    getGlobalSidebarLayoutApi()?.expand();
}
async function act() {
    // The Mac app has its own private list, so there is no page to go through first.
    if (view.value === 'unlinked' && linked?.showAgents) return linked.showAgents();
    const lock = view.value === 'locked' ? linked?.lock : undefined;
    if (lock?.state === 'locked' && lock.method !== 'pin') {
        // The browser or macOS asks by itself. Someone who closed that can simply try again.
        const result = await linked!.unlock();
        if (result.ok || result.reason === 'passkey_failed') return;
    }
    await showAgentsPage();
}
async function open({ agent, target }: (typeof rows.value)[number]) {
    if (opening.value) return;
    opening.value = agent.id;
    try {
        await openAgent(agent.id, target?.id);
    } finally {
        opening.value = undefined;
    }
    if (error.value) getGlobalSidebarLayoutApi()?.expand();
}

const samples = [['codex', 'Codex'], ['hermes', 'Hermes'], ['openclaw', 'OpenClaw']] as const;

// Use the space inside the card, after tile spacing and borders. ResizeObserver
// reports CSS pixels even when the editor or the entire interface is zoomed.
const card = ref<HTMLElement>();
const { width, height } = useObservedElementSize(card);
const columns = computed(() => {
    const count = preview ? samples.length : editing && view.value === 'agents' ? groups.value.length : room.value;
    // Allow 48px per bird for the list, including its share of gaps and padding.
    // Otherwise keep a short, wide row together before wrapping to more lines.
    if (height.value >= count * 48) return 1;
    const lines = Math.max(1, Math.floor(height.value / 56));
    const across = Math.max(1, Math.floor(width.value / 176));
    return Math.min(across, Math.ceil(count / lines));
});
</script>

<template>
    <section ref="card" class="home-agents" aria-label="Agents" :style="{ '--agent-columns': columns }" :data-view="preview ? 'sample' : view">
        <ul v-if="preview" class="home-agents__list">
            <li v-for="[key, name] in samples" :key="key" class="home-agents__row">
                <AgentIdentity hide-harness :agent-key="key" preview="Start a conversation">{{ name }}</AgentIdentity>
            </li>
        </ul>
        <ul v-else-if="editing && view === 'agents'" class="home-agents__list">
            <li v-for="({ agent }, index) in groups" :key="agent.id" class="home-agents__row">
                <AgentIdentity hide-harness :agent-key="agent.agentKey" :avatar="agent.avatar" :bird="agent.bird"
                    :sleeping="!!connection?.asleep || !agentPresence(state, agent).online">{{ names[index] }}</AgentIdentity>
            </li>
        </ul>
        <ul v-else-if="view === 'agents'" class="home-agents__list">
            <li v-for="row in rows" :key="row.agent.id">
                <button type="button" class="home-agents__row" :class="{ resting: row.resting }" :data-agent="row.agent.id"
                    :disabled="!row.open" @pointerenter="row.open && row.target && session.preload(row.target.id)" @click="open(row)">
                    <AgentIdentity hide-harness :agent-key="row.agent.agentKey" :avatar="row.agent.avatar" :bird="row.agent.bird" :sleeping="!row.awake" :preview="row.line">{{ row.name }}</AgentIdentity>
                    <span v-if="row.unread" class="home-agents__new" role="img" aria-label="New activity" />
                </button>
            </li>
        </ul>
        <div v-else class="home-agents__waiting">
            <!-- The same rows without anyone in them, so what comes next fits. -->
            <ul class="home-agents__list" :class="view === 'loading' ? 'or3-loading-delay' : 'invisible'" aria-hidden="true">
                <li v-for="index in room" :key="index" class="home-agents__row home-agents__blank"><span /><i /><i /></li>
            </ul>
            <p v-if="view === 'loading'" class="sr-only" role="status">Loading your agents…</p>
            <div v-else class="home-agents__note" role="status">
                <UIcon v-if="view === 'locked'" :name="lockIcon" class="size-5 shrink-0" aria-hidden="true" />
                <AgentAvatar v-else hide-harness agent-key="hermes" :sleeping="view === 'lost'" />
                <p>{{ note.text }}</p>
                <UButton v-if="!editing && note.action" size="sm" variant="outline" color="neutral" class="home-agents__action"
                    :disabled="view === 'locked' && linked?.busy" @click="act">{{ note.action }}</UButton>
            </div>
        </div>
    </section>
</template>

<style scoped>
.home-agents { container: home-agents / inline-size; display: grid; grid-template-columns: minmax(0, 1fr); color: var(--md-on-surface); }
.home-agents__list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
    grid-auto-rows: minmax(40px, 58px);
    align-content: safe center;
    gap: 4px 8px;
    margin: 0;
    padding: 12px;
    list-style: none;
}
.explicit .home-agents { container-type: size; }
.explicit .home-agents__list {
    min-height: 0;
    grid-template-columns: repeat(var(--agent-columns), minmax(0, 1fr));
    /* Leave room for 40px birds even when two rows share a 98px tile. */
    padding-block: clamp(4px, 5cqh, 12px);
}
/* A single desktop track is just 44px, including the border. */
@container home-agents (height < 48px) {
    .explicit .home-agents__list { padding-block: 0; }
    .explicit .home-agents__note { padding-block: 0; }
}
.home-agents__list > li { min-width: 0; }
.home-agents__row {
    display: flex;
    width: 100%;
    min-width: 0;
    height: 100%;
    align-items: center;
    gap: 0.5rem;
    padding: 0 0.625rem;
    border-radius: var(--md-border-radius, 10px);
    text-align: start;
}
button.home-agents__row:enabled { cursor: pointer; }
@media (hover: hover) { button.home-agents__row:hover:enabled { background: var(--md-surface-hover); } }
button.home-agents__row:focus-visible {
    background: var(--md-surface-hover);
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring);
    outline-offset: -2px;
}
button.home-agents__row:active:enabled { background: var(--md-surface-active); }
.resting :deep(.agent-identity__name) { color: var(--md-on-surface-variant); }
.home-agents__new { flex: none; width: 0.5rem; height: 0.5rem; border-radius: 50%; background: var(--md-primary); }

.home-agents__waiting { display: grid; grid-template-columns: minmax(0, 1fr); }
/* Only Auto needs the hidden rows to reserve space behind an action. */
.explicit .home-agents__waiting .invisible { display: none; }
.home-agents__waiting > :is(ul, .home-agents__note) { grid-area: 1 / 1; }
.home-agents__blank { display: grid; grid-template: 1.25rem 1.125rem / 40px minmax(0, 1fr); align-content: center; gap: 0 10px; }
.home-agents__blank > * { background: color-mix(in srgb, var(--md-on-surface) 7%, transparent); }
.home-agents__blank span { grid-row: 1 / 3; width: 40px; height: 40px; border-radius: 50%; }
.home-agents__blank i { width: min(5rem, 100%); height: 0.625rem; border-radius: var(--app-radius-pill, 9999px); }
.home-agents__blank i + i { width: min(9rem, 100%); }
.home-agents__note {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    align-content: center;
    gap: 0.5rem 0.75rem;
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
}
.home-agents__note p { flex: 1 1 9rem; margin: 0; text-wrap: balance; }
.home-agents__action { min-height: 2.25rem; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .home-agents__action { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}

/* A long action goes under its sentence, not under the bird. */
@container home-agents (11rem <= width < 25rem) {
    [data-view='unlinked'] .home-agents__note p { flex-basis: calc(100% - 41px - 0.75rem); }
    [data-view='unlinked'] .home-agents__action { margin-inline-start: calc(40px + 0.75rem); }
}
/* A phone's single square, or a desktop tile as narrow. */
@container home-agents (width < 11rem) {
    .home-agents .home-agents__list { grid-auto-rows: minmax(62px, 80px); padding-inline: min(6cqw, 8px); }
    .home-agents__row { position: relative; justify-content: center; padding: 0 0.125rem; }
    .home-agents__row :deep(.agent-identity) { flex-direction: column; gap: 0.25rem; text-align: center; }
    .home-agents__row :deep(.agent-identity > :last-child) { width: 100%; }
    .home-agents__row :deep(.agent-identity__name) { font-size: 0.8125rem; line-height: 1.2; }
    /* No room to show it, but the sleeping bird doesn't say it to a screen reader. */
    .home-agents__row :deep(.agent-identity__preview) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .home-agents__new { position: absolute; top: 0.375rem; inset-inline-end: 0.25rem; }
    .home-agents__blank { grid-template: 40px 1rem / minmax(0, 1fr); justify-items: center; }
    .home-agents__blank span { grid-row: auto; }
    .home-agents__blank i + i { display: none; }
    .home-agents__note { flex-direction: column; justify-content: center; text-align: center; font-size: 0.8125rem; padding-inline: 4px; }
    .home-agents__action { max-width: 100%; white-space: normal; }
    .home-agents__note p { flex: none; }
}
</style>
