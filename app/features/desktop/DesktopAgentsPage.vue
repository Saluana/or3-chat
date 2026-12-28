<script setup lang="ts">
/** The agents on this Mac and the devices linked to it. In the dashboard, and on its own beside a server's pages. */
import { computed, inject, nextTick, onBeforeUnmount, provide, ref, useId, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AgentBirdSettings from '~/components/agents/AgentBirdSettings.vue';
import { agentName } from '~~/shared/agents/names';
import { useIcon } from '~/composables/useIcon';
import AgentTrustedDevicesPanel from '~/components/agents/AgentTrustedDevicesPanel.vue';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { askedRename } from '~/components/agents/asked-rename';
import DesktopAgentList from './DesktopAgentList.vue';
import { linkAsked, onPanelDismissed, quickChatAsked, SCREEN_PATH, unopenedThread } from './shell';
import { useLinkedDevices } from './useLinkedDevices';
import { noServerInUse, stillOffline, useServer } from './useServer';

/** The unreachable server the person chose to work without. */
const props = defineProps<{ offline?: string }>();
const route = useRoute();
const router = useRouter();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const server = useServer();
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});

const birdId = ref('');
const bird = computed(() => session.state.bindings.find(item => item.id === birdId.value));
const picker = ref<InstanceType<typeof AgentBirdSettings>>();
const backIcon = useIcon('ui.chevron.left');
const backButton = ref<HTMLButtonElement>();
let returnToChat = false;
async function pick(id: string, fromChat = false) {
    returnToChat = fromChat;
    birdId.value = id;
    await nextTick();
    if (id) backButton.value?.focus();
}
provide('or3:agents:change-bird', (id: string) => void pick(id));
/** The workspace can ask for a name to be edited here. Afterwards the person goes back to their chat. */
const renaming = ref('');
provide(askedRename, {
    id: renaming,
    done: () => {
        renaming.value = '';
        void server.open();
    },
});
watch(() => route.hash, async hash => {
    const asked = route.path === SCREEN_PATH && hash?.startsWith('#or3-mac=agents&')
        ? new URLSearchParams(hash.slice(1)) : undefined;
    const id = asked?.get('bird');
    void pick(id ?? '', !!id);
    // Emptied first, so asking again for the same agent starts over.
    renaming.value = '';
    await nextTick();
    if (route.hash === hash) renaming.value = asked?.get('rename') ?? '';
}, { immediate: true });
function finishPicker() {
    if (returnToChat) void server.open();
    void pick('');
}

const workspaceDisabled = computed(() => route.path === SCREEN_PATH && !props.offline &&
    server.inUse.value && server.status.value?.workspaceAgents === false);
const localChoice = ref<HTMLElement>();
const opening = ref(false);

async function openLocally() {
    const threadId = unopenedThread.value;
    if (!threadId || opening.value || !workspaceDisabled.value) return;
    unopenedThread.value = '';
    await router.push('/');
    await openAgentThread(threadId, true);
}

async function openThread(threadId: string) {
    if (route.path === SCREEN_PATH) {
        if (opening.value) return;
        if (workspaceDisabled.value) {
            unopenedThread.value = threadId;
            await nextTick();
            localChoice.value?.querySelector('button')?.focus();
            return;
        }
        opening.value = true;
        // Check explicit offline choice before handing back to a failing workspace, which would clear its problem state.
        const offlineLocal = !!props.offline && await stillOffline(props.offline);
        const shown = offlineLocal ? false : await server.openChat(threadId);
        const local = offlineLocal || (!shown && await noServerInUse());
        opening.value = false;
        // Signed in, the person stays here, unless they chose to work without a server that is failing.
        unopenedThread.value = shown || local ? '' : threadId;
        if (!local) return;
        await router.push('/');
    } else closeDashboard();
    await openAgentThread(threadId, true);
}

/** Without a relay no other device could be linked. What was allowed before can still be taken back. */
const { available, devices, loaded } = useLinkedDevices();
const ids = useId();
const section = ref<HTMLElement>();
const { userEnabled } = useAgentAccess();
const enabled = computed(() => userEnabled.value && session.state.host?.userEnabled === true);
const canLink = computed(() => available.value && enabled.value);
const devicesPanel = ref<InstanceType<typeof AgentTrustedDevicesPanel>>();
/** Once the rows above have their height, so the button stays where it is shown. */
const settled = computed(() => loaded.value && session.state.status === 'ready' &&
    (!enabled.value || session.state.detection === 'ready' || session.state.detected.length > 0));
watch(() => linkAsked.value && settled.value && canLink.value, async show => {
    if (!show) return;
    await nextTick();
    if (!linkAsked.value || !canLink.value) return;
    linkAsked.value = false;
    section.value?.focus({ preventScroll: true });
    section.value?.scrollIntoView?.({ block: 'nearest' });
    await devicesPanel.value?.beginLink();
}, { immediate: true, flush: 'post' });
onPanelDismissed(() => { linkAsked.value = false; });
onBeforeUnmount(() => {
    unopenedThread.value = '';
    quickChatAsked.value = false;
});
</script>

<template>
    <div v-if="birdId" class="desktop-bird">
        <div class="flex items-center gap-2 mb-4">
            <button ref="backButton" type="button" class="grid size-8 place-items-center rounded-(--md-border-radius-small) text-(--md-on-surface-variant) hover:bg-(--md-surface-hover) hover:text-(--md-on-surface)"
                aria-label="Back" @click="picker ? picker.back() : finishPicker()">
                <UIcon :name="backIcon" class="block size-4" />
            </button>
            <h2 class="truncate font-medium">{{ bird ? `Change bird for ${agentName(bird)}` : 'Change bird' }}</h2>
        </div>
        <AgentBirdSettings v-if="bird && session.state.birdIds?.length" :key="route.hash + bird.id"
            ref="picker" :binding="bird" @done="finishPicker" />
        <p v-else role="status">{{ session.state.status === 'ready' ? 'This agent is unavailable.' : 'Loading agents…' }}</p>
    </div>
    <div v-show="!birdId" class="desktop-agents-page">
        <div v-if="workspaceDisabled" ref="localChoice" class="desktop-agents-page__choice" role="status">
            <p>Workspace agent chats are turned off in this build of OR3 for Mac. Choose a chat to open it without an account.</p>
            <UButton v-if="unopenedThread" color="neutral" variant="outline" size="sm" data-local-chat
                @click="openLocally">Open chat without an account</UButton>
        </div>
        <div v-else-if="unopenedThread" class="desktop-agents-page__unopened" role="alert">
            <p>Your workspace couldn’t open that chat. Check that {{ server.host.value }} is reachable, then try again.</p>
            <UButton color="neutral" variant="outline" size="sm" data-retry-chat :loading="opening" :disabled="opening"
                @click="openThread(unopenedThread)">Try again</UButton>
        </div>
        <DesktopAgentList :quick="quickChatAsked" @open-thread="openThread" />
        <!-- Not before the agents, so it never jumps down as they load. -->
        <section v-if="!quickChatAsked && settled && (canLink || devices.length)" ref="section" tabindex="-1" class="desktop-agents-page__devices" :aria-labelledby="`${ids}-devices`">
            <h3 :id="`${ids}-devices`">Your devices</h3>
            <AgentTrustedDevicesPanel ref="devicesPanel" :linking-disabled="!enabled" />
        </section>
    </div>
</template>

<style scoped>
.desktop-bird { width: 100%; max-width: 29rem; margin-inline: auto; }
.desktop-agents-page { display: flex; flex-direction: column; gap: 2.5rem; color: var(--md-on-surface); }
.desktop-agents-page__choice { display: grid; justify-items: start; gap: 0.75rem; margin-bottom: -1.5rem; font-size: 0.875rem; color: var(--md-on-surface-variant); }
.desktop-agents-page__unopened { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; margin-bottom: -1.5rem; font-size: 0.875rem; color: var(--md-error); }
.desktop-agents-page__unopened p { flex: 1 1 14rem; margin: 0; overflow-wrap: anywhere; }
.desktop-agents-page__devices { display: flex; flex-direction: column; gap: 0.75rem; }
/* Below the page's title in size, also where a theme's headings are wide. */
.desktop-agents-page__devices h3 { --app-font-heading-current: var(--app-font-sans-current, var(--font-sans)); margin: 0; font-size: 1.125rem; font-weight: 600; line-height: 1.35; }
</style>
