<script setup lang="ts">
/**
 * The Mac app's first screen, with linking and settings one quiet click away. No account and no tour:
 * the agents on this Mac, and a way to ordinary chat.
 */
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import DesktopServer from './DesktopServer.vue';
import { useServer } from './useServer';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useIcon } from '~/composables/useIcon';
import AgentTrustedDevicesPanel from '~/components/agents/AgentTrustedDevicesPanel.vue';
import DesktopAgentList from './DesktopAgentList.vue';
import DesktopSettings from './DesktopSettings.vue';
import { SCREEN_HASH, screenFromHash, type Screen } from './shell';
import { chooseChats, finishWelcome, needsWelcome } from './start';
import { useLinkedDevices } from './useLinkedDevices';

const route = useRoute();
const router = useRouter();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const iconBack = useIcon('ui.chevron.left');
const iconForward = useIcon('ui.chevron.right');
const iconSettings = useIcon('ui.settings');

const server = useServer();
const { status, host, inUse } = server;
const welcome = ref(needsWelcome());
const screen = computed<Screen | 'welcome'>(() => {
    const asked = screenFromHash(route.hash);
    if (asked) return asked;
    if (inUse.value && status.value?.problem) return 'offline';
    return welcome.value && !inUse.value ? 'welcome' : 'agents';
});
const title = computed(() => {
    switch (screen.value) {
        case 'welcome': return 'Welcome to OR3';
        case 'server': return inUse.value ? 'Switch server' : 'Use your own server';
        case 'offline':
            return status.value?.problem === 'sign_in' ? 'Signing in didn’t finish'
                : `Can’t ${status.value?.problem === 'unreachable' ? 'reach' : 'open'} ${host.value}`;
        case 'link': return 'Link your device';
        case 'settings': return 'Settings';
        default: return 'Chat with the AI agents on this Mac';
    }
});
const show = (next: Screen) => router.replace({ path: route.path, hash: SCREEN_HASH + next });

const heading = ref<HTMLElement>();
watch(screen, async next => {
    if (next === 'offline' || next === 'agents') void server.refresh();
    await nextTick();
    heading.value?.focus();
});

function withoutAccount() {
    finishWelcome();
    welcome.value = false;
    void showAgents();
}
/** The first screen again, already signing in. It says what goes wrong, and has the other ways to start. */
async function signIn() {
    welcome.value = true;
    await router.replace(route.path);
    if (await server.signIn()) void showAgents();
}
/** Says so in the address, or a server that can't be reached would take the screen straight back. */
const showAgents = () => router.replace({ path: route.path, hash: SCREEN_HASH + 'agents' });

async function toChats() {
    chooseChats();
    await router.push('/');
}

async function openThread(threadId: string) {
    await toChats();
    await openAgentThread(threadId);
}

/** Without a relay no other device could be linked. What was allowed before can still be taken back. */
const { available, devices } = useLinkedDevices();
const linking = computed(() => available.value ? 'Link your device' : devices.value.length ? 'Linked devices' : '');

const ready = computed(() => session.state.status === 'ready');
</script>

<template>
    <main class="desktop-screen">
        <nav class="desktop-screen__nav" aria-label="OR3">
            <UButton v-if="screen === 'server' && welcome && !inUse" color="neutral" variant="ghost" :icon="iconBack" data-back
                @click="router.replace(route.path)">Back</UButton>
            <template v-else-if="screen !== 'welcome'">
                <UButton v-if="screen !== 'agents' && screen !== 'offline'" color="neutral" variant="ghost" :icon="iconBack" data-back
                    @click="show('agents')">Agents</UButton>
                <span class="flex-1" />
                <UButton v-if="screen !== 'settings'" color="neutral" variant="ghost" :icon="iconSettings" data-settings
                    @click="show('settings')">Settings</UButton>
                <UButton v-if="inUse && (screen !== 'offline' || status?.problem === 'sign_in')" color="neutral" variant="ghost" trailing :icon="iconForward" data-workspace
                    class="desktop-screen__host" @click="server.open()">{{ host }}</UButton>
                <UButton v-else-if="!inUse" color="neutral" variant="ghost" trailing :icon="iconForward" data-chats @click="toChats">Chats</UButton>
                <!-- Not before the app has said there is no account, or it would show for a moment to everyone. -->
                <UButton v-if="status && !inUse && (screen === 'agents' || screen === 'link')" color="primary" variant="soft" class="ml-1" data-sign-in
                    @click="signIn">Sign in</UButton>
            </template>
        </nav>

        <div class="desktop-screen__column">
            <h1 ref="heading" tabindex="-1" class="desktop-screen__title">{{ title }}</h1>

            <DesktopServer v-if="screen === 'welcome' || screen === 'server' || screen === 'offline'" :key="screen" :server="server" :mode="screen"
                @without="withoutAccount" @own="show('server')" @agents="showAgents" @done="showAgents" />
            <template v-else-if="screen === 'agents'">
                <p v-if="inUse && status?.old" class="desktop-screen__note">Update your OR3 server to use agents at {{ host }}.</p>
                <DesktopAgentList @open-thread="openThread" />
                <!-- Holds its place while agents load, so nothing below the rows jumps. -->
                <p v-if="linking || inUse" class="desktop-screen__more" :class="{ invisible: !ready }">
                    <UButton v-if="linking" color="primary" variant="link" class="px-0" data-link-screen @click="show('link')">
                        {{ linking }}
                    </UButton>
                    <!-- Chats made without an account stay here. Signing in never moves them. -->
                    <UButton v-if="inUse" color="neutral" variant="link" class="px-0" data-chats @click="toChats">Chats on this Mac</UButton>
                </p>
            </template>
            <AgentTrustedDevicesPanel v-else-if="screen === 'link'" />
            <DesktopSettings v-else />
        </div>
    </main>
</template>

<style scoped>
.desktop-screen {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow-y: auto;
    background: var(--md-surface);
    color: var(--md-on-surface);
}
.desktop-screen__nav {
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.25rem;
    padding: calc(0.75rem + var(--or3-safe-top, 0px)) 0.75rem 0.25rem;
}
.desktop-screen__column {
    display: flex;
    flex-direction: column;
    gap: 2rem;
    width: 100%;
    max-width: 36rem;
    margin-inline: auto;
    padding: clamp(1.5rem, 8vh, 5rem) 1.5rem 3rem;
}
.desktop-screen__title { margin: 0; font-size: clamp(1.375rem, 4vw, 1.75rem); font-weight: 650; line-height: 1.25; text-align: center; text-wrap: balance; }
.desktop-screen__title:focus { outline: none; }
.desktop-screen__more { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.25rem 1.5rem; margin: 0; }
.desktop-screen__note { margin: 0; font-size: 0.875rem; text-align: center; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
.desktop-screen__host { max-width: 16rem; }
@media (max-width: 26rem) {
    .desktop-screen__column { padding-inline: 1rem; }
}
</style>
