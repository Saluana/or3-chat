<script setup lang="ts">
import { computed, watch, ref } from 'vue';
import { isMobile } from '~/state/global';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import { agentPresence } from '~/components/agents/agent-presence';
import FullAgentBird from '~/components/agents/FullAgentBird.vue';
import { savedRoom, saveRoom } from '~/composables/agents/agentsHomeWidget';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { useLinkedConnection } from '~/composables/agents/linkedTransport';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentPreviews } from '~/composables/agents/useAgentPreviews';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useSingleAgentChoice } from '~/composables/agents/useSingleAgentChoice';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { getGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';
import { agentNames } from '~~/shared/agents/names';

const props = defineProps<{
    placementId: string;
    width: 'compact' | 'regular';
    settings: Readonly<Record<string, string>>;
    preview: boolean;
    /** Owner editing their own layout. Only the personal picker is interactive. */
    editing?: boolean;
}>();

const emit = defineEmits<{ agentChosen: [persisted: boolean] }>();
const session = useAgentSession();
const { state } = session;
const linked = useLinkedDevice();
const connection = useLinkedConnection()?.state;
const viewOnly = useViewOnlyAccess();
const { creating, error, openAgent } = useAgentNavigation();
// Use the sidebar's definition of "recent" and "unread" without fetching message previews.
const { groups } = useAgentPreviews(() => false);
const opening = ref(false);
const picking = ref(false);
const view = computed(() => {
    if (props.preview) return 'sample';
    if (state.readingLocked || (linked?.locked && (connection?.lockReading !== false || !groups.value.some(group => group.target)))) return 'locked';
    if (linked && linked.saved === undefined) return 'loading';
    if (linked?.saved === null) return 'unlinked';
    if (state.bindings.length) return 'agents';
    if (state.status === 'ready') return 'empty';
    return state.status === 'idle' || state.status === 'connecting' ? 'loading' : 'lost';
});

const { choose, selected, saved, storage } = useSingleAgentChoice(() => props.placementId,
    () => view.value === 'agents' ? state.bindings.map(agent => agent.id) : []);

watch([view, storage, () => props.editing, () => state.bindings.length], ([now]) => {
    picking.value = false;
    if (!props.editing && now !== 'sample' && now !== 'loading' && !savedRoom()) saveRoom(1);
}, { immediate: true, flush: 'sync' });

const choices = computed(() => {
    if (view.value !== 'agents') return [];
    const names = agentNames(groups.value.map(group => group.agent));
    return groups.value.map((group, index) => {
        const presence = agentPresence(state, group.agent);
        const status = connection?.asleep ? 'Asleep' : !presence.online ? presence.label.split(' · ')[0] : undefined;
        return { ...group, name: names[index]!, status };
    });
});
// Viewers without Customize can use the first agent on Home. Never replace a saved choice.
const current = computed(() => !props.editing && !saved.value
    ? choices.value[0] : choices.value.find(item => item.agent.id === selected.value));
const canChoose = computed(() => props.editing && (!current.value || choices.value.length > 1));
const readOnly = computed(() => (viewOnly.value || !!linked?.locked) && !current.value?.target);
const unread = computed(() => {
    const item = current.value;
    return item && !item.status && (item.threads.some(thread => thread.unreadCount > 0) || !!item.request);
});
const ready = computed(() => !props.editing && current.value && !readOnly.value &&
    !opening.value && (!!current.value.target || (!current.value.status && !creating.value)));
const line = computed(() => current.value?.request || current.value?.status || (opening.value ? 'Opening…' : readOnly.value ? 'No chats yet'
    : unread.value ? 'New activity' : current.value?.target ? 'Open chat' : 'Start chat'));

function pick(id: string) {
    if (!picking.value || !canChoose.value) return;
    const persisted = choose(id);
    picking.value = false;
    if (persisted !== undefined) emit('agentChosen', persisted);
}

async function open() {
    const item = current.value;
    if (!item || !ready.value) return;
    opening.value = true;
    try {
        await openAgent(item.agent.id, item.target?.id);
        if (error.value) getGlobalSidebarLayoutApi()?.expand();
    } finally {
        opening.value = false;
    }
}

const sampleLabel = computed(() => {
    switch (view.value) {
        case 'locked': return 'Agents locked';
        case 'loading': return 'Loading agents…';
        case 'empty': return 'No agents yet';
        case 'unlinked': return 'Device not linked';
        case 'lost': return 'Offline';
        default: return 'Single agent';
    }
});

const action = computed(() => {
    switch (view.value) {
        case 'locked': return linked?.busy ? 'Unlocking…' : linked?.lock?.state === 'setup' ? 'Finish setup'
            : linked?.lock?.state === 'blocked' ? 'See why' : 'Unlock';
        case 'unlinked': return linked?.showAgents ? 'Choose agents' : 'Link your device';
        case 'empty': return linked || viewOnly.value ? 'See agents' : 'Add an agent';
        default: return 'See agents';
    }
});

async function manage() {
    if (view.value === 'unlinked' && linked?.showAgents) return linked.showAgents();
    if (view.value === 'locked' && linked?.lock?.state === 'locked' && linked.lock.method !== 'pin') {
        const result = await linked.unlock();
        if (result.ok || result.reason === 'passkey_failed') return;
    }
    await setActiveSidebarPage('sidebar-agents');
    getGlobalSidebarLayoutApi()?.expand();
}
</script>

<template>
    <section class="single" aria-label="Single agent" :data-view="view">
        <div v-if="preview || (editing && view !== 'agents')" class="face">
            <span class="bird-slot"><FullAgentBird class="bird" /></span>
            <span class="name">{{ sampleLabel }}</span>
        </div>
        <div v-else-if="view === 'agents'" class="agent" :class="{ configurable: canChoose }">
            <component :is="editing || !current ? 'div' : 'button'" class="face" :class="{ sleeping: current?.status }"
                :type="!editing && current ? 'button' : undefined" :disabled="!editing && current ? !ready : undefined"
                :title="current && (editing ? current.name : current.name + ' · ' + line)"
                @pointerenter="ready && current?.target && session.preload(current.target.id)" @click="open">
                <span class="bird-slot">
                    <FullAgentBird class="bird" :agent-key="current?.agent.agentKey" :avatar="current?.agent.avatar"
                        :bird="current?.agent.bird" :sleeping="!!current?.status"
                        :animated="!!current" />
                </span>
                <span v-if="current" class="caption">
                    <span class="name">{{ current.name }}</span>
                    <span v-if="!editing" class="line" :class="{ quiet: !current.request && !current.status && !readOnly && !opening }">{{ line }}</span>
                </span>
                <span v-else-if="saved" class="line unavailable">Agent unavailable</span>
                <span v-if="!editing && unread" class="unread" aria-hidden="true" />
                <span v-if="current?.status" class="dream" aria-hidden="true">z<sup>Z</sup></span>
            </component>
            <ResponsiveSettingsSurface v-if="canChoose" v-model:open="picking"
                :mobile="isMobile" fit-content title="Choose agent" description="Choose which agent to show here on this device.">
                <button type="button" data-home-control class="choice" :class="current ? 'change' : 'choose'">
                    {{ current ? 'Change agent' : 'Choose agent' }}
                </button>
                <template #content>
                    <div class="picker">
                        <h2>Choose agent</h2>
                        <p>Saved immediately on this device. No need to publish your choice.</p>
                        <ul>
                            <li v-for="item in choices" :key="item.agent.id">
                                <button type="button" :aria-pressed="item.agent.id === selected" @click="pick(item.agent.id)">
                                    <FullAgentBird class="thumbnail" :agent-key="item.agent.agentKey"
                                        :avatar="item.agent.avatar" :bird="item.agent.bird" />
                                    <span class="label">{{ item.name }}</span>
                                    <small v-if="item.status">{{ item.status }}</small>
                                    <UIcon v-if="item.agent.id === selected" name="i-lucide-check" class="shrink-0" aria-hidden="true" />
                                </button>
                            </li>
                        </ul>
                    </div>
                </template>
            </ResponsiveSettingsSurface>
        </div>
        <span v-else-if="view === 'loading'" class="sr-only" role="status">Loading agents…</span>
        <button v-else type="button" class="face manage" :disabled="view === 'locked' && linked?.busy" @click="manage">
            <UIcon :name="view === 'locked' ? 'i-lucide-lock' : view === 'lost' ? 'i-lucide-wifi-off' : 'i-lucide-bird'" aria-hidden="true" />
            <span class="caption">
                <span v-if="view === 'lost' || view === 'empty' || view === 'locked'" class="line">
                    {{ view === 'lost' ? 'Offline' : view === 'empty' ? 'No agents yet' : 'Agents locked' }}
                </span>
                <span class="name">{{ action }}</span>
            </span>
        </button>
    </section>
</template>

<style scoped>
/* Auto gets a natural three-track card. A resized card can be as short as one track. */
.single {
    position: relative;
    container: single / size;
    contain-intrinsic-block-size: 148px;
    min-width: 0;
    min-height: 0;
    color: var(--md-on-surface);
}
.agent {
    display: flex;
    flex-direction: column;
    align-items: center;
    height: 100%;
}
.face {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: grid;
    width: 100%;
    height: 100%;
    grid-template: minmax(0, 1fr) auto / minmax(0, 1fr);
    place-items: center;
    gap: clamp(3px, 3cqmin, 12px);
    padding: clamp(4px, 6cqmin, 24px);
    border-radius: inherit;
    text-align: center;
    font-size: clamp(13px, 9cqmin, 20px);
    line-height: 1.2;
}
.single button, .picker button { border-radius: var(--md-border-radius, 10px); }
button:enabled { cursor: pointer; }
button:enabled:active { background-color: var(--md-surface-active); }
button:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); outline-offset: -3px; }
@media (hover: hover) {
    button:enabled:hover { background-color: var(--md-surface-hover); }
    .choice:hover { background: var(--md-surface-hover); }
}
.bird-slot {
    container-type: size;
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
}
.bird {
    width: min(100cqw, 100cqh);
    height: min(100cqw, 100cqh);
    filter: drop-shadow(0 3px 3px color-mix(in srgb, var(--md-on-surface) 10%, transparent));
}
@media (prefers-reduced-motion: no-preference) {
    .bird { transition: transform 180ms ease-out; transform-origin: center 85%; }
    button:enabled:focus-visible .bird { transform: translateY(-2%) rotate(-3deg); }
    @media (hover: hover) {
        button:enabled:hover .bird { transform: translateY(-2%) rotate(-3deg); }
    }
    button:enabled:active .bird { transform: translateY(2%); }
}
.caption { min-width: 0; max-width: 100%; }
.name { display: block; max-width: 100%; font-weight: 600; }
.name, .line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.line { display: block; color: var(--md-on-surface-variant); font-size: clamp(12px, 7cqmin, 14px); line-height: 1.4; }
.choice {
    flex: none;
    max-width: 100%;
    min-height: min(34px, 30cqh);
    margin-bottom: clamp(3px, 4cqmin, 12px);
    padding: 3px clamp(3px, 5cqmin, 14px);
    font-size: clamp(12px, 8cqmin, 14px);
    font-weight: 600;
    line-height: 1.2;
    color: var(--md-primary);
    background: color-mix(in srgb, var(--md-primary) 10%, transparent);
}
.configurable .face { padding-bottom: clamp(2px, 3cqmin, 8px); }
.unread, .dream { position: absolute; top: 12px; inset-inline-start: 12px; }
.unread { width: 9px; height: 9px; border-radius: 50%; background-color: var(--md-primary); }
.dream { font-weight: 700; letter-spacing: 0.08em; color: var(--md-on-surface-variant); }
.sleeping .bird { opacity: 0.65; filter: saturate(0.55); }
.manage { display: flex; flex-direction: column; justify-content: center; }
.manage > :first-child { flex: none; font-size: 1.4em; color: var(--md-on-surface-variant); }
.manage .name { white-space: normal; text-wrap: balance; }
@container single ((height < 190px) and (aspect-ratio < 2/1)) or (height < 70px) {
    .quiet { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
}
@container single (width < 190px) {
    .unread, .dream { top: 5px; inset-inline-start: 5px; }
    .choice { padding-inline: 2px; width: min(100%, 110px); font-size: clamp(10px, 11cqw, 12px); }
    .manage { font-size: 12px; }
    .line { white-space: normal; text-wrap: balance; }
}
/* A shallow row fits the bird, name and picker side by side. */
@container single (aspect-ratio >= 2/1) or (height < 80px) {
    .agent { flex-direction: row; }
    .face, .configurable .face {
        grid-template: minmax(0, 1fr) / min(34cqw, 100cqh) minmax(0, max-content);
        justify-content: center;
        gap: clamp(3px, 2cqw, 18px);
        padding: clamp(2px, 4cqmin, 8px);
        text-align: start;
    }
    .choice { min-height: min(34px, 100%); margin: 0 min(3cqw, 12px) 0 0; }
    .manage { flex-direction: row; }
}
@container single (height < 80px) {
    .manage .line, .configurable .line { display: none; }
    .unread, .dream { top: 4px; inset-inline-start: 4px; }
}
/* A two-column phone tile has room for two lines beside the bird. */
@container single (aspect-ratio >= 2/1) and (height >= 80px) and (width < 340px) {
    .configurable {
        display: grid;
        grid-template: repeat(2, minmax(0, 1fr)) / 43% minmax(0, 1fr);
        gap: 6px;
        padding: 5px;
        justify-items: center;
    }
    .configurable .face { display: contents; }
    .configurable .bird-slot { grid-area: 1 / 1 / 3 / 2; }
    .configurable :is(.caption, .unavailable) { grid-area: 1 / 2; align-self: end; text-align: center; }
    .choice { grid-area: 2 / 2; align-self: start; margin: 0; }
    .face:not(:has(.unavailable)) + .choose { grid-row: 1 / 3; align-self: center; }
}
/* On the smallest desktop tile put the label and picker beside the bird. */
@container single (height < 80px) and (width < 210px) {
    .configurable .face { grid-template-columns: 34% minmax(0, 1fr); text-align: center; }
    .configurable .caption { padding-bottom: 20px; }
    .choice { position: absolute; inset-inline: 35% 0; bottom: 1px; width: auto; margin: 0; padding: 2px 0; min-height: 19px; font-size: 10px; }
}
.picker {
    display: flex;
    flex-direction: column;
    width: min(18rem, calc(100vw - 32px));
    max-height: min(60svh, 28rem);
    padding: 10px;
    color: var(--md-on-surface);
    font-size: 14px;
}
.picker h2 { margin: 2px 8px; font-weight: 600; }
.picker p { margin: 0 8px 8px; color: var(--md-on-surface-variant); font-size: 13px; }
.picker ul { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.picker button { display: flex; width: 100%; align-items: center; gap: 10px; padding: 7px 8px; text-align: start; }
.picker .thumbnail { flex: none; width: 38px; height: 38px; }
.picker .label { flex: 1; overflow-wrap: anywhere; }
.picker small { color: var(--md-on-surface-variant); }
@media (pointer: coarse) { .picker { width: 100%; } }
</style>
