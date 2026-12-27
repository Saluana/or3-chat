<script setup lang="ts">
/**
 * The Mac app's own screens. The login page comes first, and looks like the one on the web. The rest go with
 * a server's own pages, for what only this Mac can show: its agents, linking, settings and trouble. The shell
 * shows them as a panel over those pages, so they look like a dialog. Trouble takes the whole window.
 */
import { computed, nextTick, ref, watch } from 'vue';
import { FocusScope } from 'reka-ui';
import { useRoute, useRouter } from 'vue-router';
import LockPageShell from '~/components/lock-page/LockPageShell.vue';
import { useIcon } from '~/composables/useIcon';
import DesktopAgentsPage from './DesktopAgentsPage.vue';
import DesktopServer from './DesktopServer.vue';
import DesktopSettings from './DesktopSettings.vue';
import { linkAsked, screenFromHash, screenRoute, type Screen } from './shell';
import { finishSignIn } from './start';
import { useLocalChats } from './useLocalChats';
import { useServer } from './useServer';

const route = useRoute();
const router = useRouter();
const iconBack = useIcon('ui.chevron.left');
const iconSettings = useIcon('ui.settings');
const iconClose = useIcon('ui.close');

const server = useServer();
const { status, host, inUse } = server;
const screen = computed<Screen>(() => {
    const asked = screenFromHash(route.hash);
    if (asked === 'link') return 'agents'; // One page, which shows the devices.
    if (asked && !(asked === 'sign-in' && inUse.value)) return asked;
    if (!inUse.value) return 'sign-in';
    return status.value?.problem ? 'offline' : 'agents';
});
const login = computed(() => !inUse.value && (screen.value === 'sign-in' || screen.value === 'server'));
const panel = computed(() => inUse.value && !status.value?.problem && screen.value !== 'offline');
const localChats = useLocalChats();
/** The panel is as narrow as a phone, but it is on a Mac: controls keep their desktop size. */
const compact = {
    props: { button: { size: 'sm' as const } },
    ui: {
        button: { base: 'max-md:min-h-0! max-md:px-3! max-md:text-[14px]!' },
        input: { base: 'max-lg:text-[14px]! max-md:min-h-0! max-md:text-[14px]!' },
    },
};

/** The server the person chose to do without, on the trouble screen. Only that choice lets chats open here. */
const offline = ref<string>();
function openOfflineAgents() {
    offline.value = status.value?.problem ? status.value.origin : undefined;
    void show('agents');
}
watch(status, now => {
    if (!now?.inUse || !now.problem || now.origin !== offline.value) offline.value = undefined;
});
const title = computed(() => {
    switch (screen.value) {
        case 'server': return 'Switch server';
        case 'offline':
            return status.value?.problem === 'sign_in' ? 'Signing in didn’t finish'
                : `Can’t ${status.value?.problem === 'unreachable' ? 'reach' : 'open'} ${host.value}`;
        case 'settings': return 'Settings';
        default: return panel.value ? 'Agents' : 'Agents on this Mac';
    }
});
const show = (next: Screen) => router.replace(screenRoute(next));
async function ownServer() {
    server.failed.value = undefined;
    await show('server');
}
async function backToSignIn() {
    server.failed.value = undefined;
    await show('sign-in');
    await nextTick();
    document.querySelector<HTMLElement>('[data-own-server]')?.focus();
}

const heading = ref<HTMLElement>();
watch(screen, async next => {
    void server.refresh();
    await nextTick();
    // The devices and the address field take the keyboard themselves.
    if (!linkAsked.value && next !== 'server') heading.value?.focus();
});

// Signing in changes the page under the form, so the form can't say it is done.
watch(inUse, (now, before) => {
    if (now && !before && screen.value === 'server') void show('agents');
});

/** An open dialog takes the key for itself, and so does a menu. */
function closePanel(event: KeyboardEvent) {
    if (panel.value && !event.defaultPrevented) void server.open();
}
const toChats = () => router.push('/');
async function withoutAccount() {
    finishSignIn();
    await toChats();
}
async function forgotten() {
    await server.refresh();
    await show('sign-in');
}
</script>

<template>
    <!-- Which one it is takes the app a moment to say, and neither may flash meanwhile. -->
    <div v-if="!status" class="desktop-screen" />
    <LockPageShell v-else-if="login" class="desktop-login">
        <DesktopServer :key="screen" class="desktop-login__form" :server="server" :mode="screen === 'server' ? 'server' : 'sign-in'"
            @without="withoutAccount" @own="ownServer">
            <UButton color="neutral" variant="link" size="sm" :icon="iconBack" data-back @click="backToSignIn">Back</UButton>
        </DesktopServer>
    </LockPageShell>
    <UTheme v-else v-bind="panel ? compact : {}">
        <FocusScope as="main" class="desktop-screen" :class="{ 'desktop-screen--panel': panel }" :trapped="panel" :loop="panel"
            @mount-auto-focus.prevent @unmount-auto-focus.prevent @keydown.esc="closePanel">
            <header v-if="panel" class="desktop-screen__bar">
                <UButton v-if="screen !== 'agents'" color="neutral" variant="ghost" size="sm" square class="size-8 shrink-0 justify-center max-md:px-0!" :icon="iconBack" :aria-label="screen === 'server' ? 'Back to settings' : 'Back to agents'" data-back
                    @click="show(screen === 'server' ? 'settings' : 'agents')" />
                <h1 ref="heading" tabindex="-1" class="desktop-screen__title">{{ title }}</h1>
                <UButton v-if="screen === 'agents'" color="neutral" variant="ghost" size="sm" square class="size-8 shrink-0 justify-center max-md:px-0!" :icon="iconSettings" aria-label="Settings" data-settings
                    @click="show('settings')" />
                <UButton color="neutral" variant="ghost" size="sm" square class="size-8 shrink-0 justify-center max-md:px-0!" :icon="iconClose" aria-label="Close" data-workspace @click="server.open()" />
            </header>
            <nav v-else class="desktop-screen__nav" aria-label="OR3">
                <UButton v-if="screen === 'agents'" color="neutral" variant="ghost" :icon="iconBack" data-back @click="show('offline')">Back</UButton>
                <UButton v-else-if="screen !== 'offline'" color="neutral" variant="ghost" :icon="iconBack" data-back
                    @click="show('agents')">Agents</UButton>
                <span class="flex-1" />
                <UButton v-if="screen !== 'settings'" color="neutral" variant="ghost" :icon="iconSettings" data-settings
                    @click="show('settings')">Settings</UButton>
            </nav>

            <div class="desktop-screen__column">
                <h1 v-if="!panel" ref="heading" tabindex="-1" class="desktop-screen__title">{{ title }}</h1>

                <DesktopServer v-if="screen === 'server' || screen === 'offline'" :key="screen" class="desktop-screen__server" :server="server" :mode="screen"
                    @agents="openOfflineAgents" @done="show('agents')" />
                <template v-else-if="screen === 'agents'">
                    <p v-if="status?.old" class="desktop-screen__note">Update your OR3 server to use agents at {{ host }}.</p>
                    <DesktopAgentsPage :offline="offline" />
                </template>
                <template v-else>
                    <DesktopSettings @forgotten="forgotten" />
                    <!-- Chats made without an account stay here. Signing in never moves them. -->
                    <UButton v-if="localChats" color="neutral" variant="link" class="self-start px-0!" data-chats @click="toChats">Chats without an account</UButton>
                </template>
            </div>
        </FocusScope>
    </UTheme>
</template>

<style scoped>
/* Room for the tallest step and one line of trouble, so the picture and the headline never move. */
.desktop-login__form { min-height: 13rem; }
/* The web's page may cut its top off in a low window. This one scrolls instead. */
.desktop-login.lock-shell { height: auto; }
@media (max-height: 37.5rem) {
    .desktop-login :deep(.lock-mobile-showcase) { flex-basis: 7rem; }
}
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
/* The dashboard's look, since that is where these are without a server. The shell rounds the corners. */
.desktop-screen__bar {
    position: sticky;
    z-index: 2;
    top: 0;
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.25rem;
    min-height: 3.5rem;
    padding: 0.5rem 0.75rem;
    border-bottom: var(--md-border-width) solid var(--md-border-color);
    background: var(--md-surface);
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
.desktop-screen--panel .desktop-screen__column { padding-block: 1.5rem 2rem; }
.desktop-screen__title { margin: 0; font-size: clamp(1.375rem, 4vw, 1.75rem); font-weight: 650; line-height: 1.25; text-align: center; text-wrap: balance; overflow-wrap: anywhere; }
.desktop-screen__bar .desktop-screen__title { flex: 1; padding-inline-start: 0.5rem; font-size: 1.0625rem; text-align: start; }
.desktop-screen__title:focus { outline: none; }
.desktop-screen__server { max-width: 21rem; margin-inline: auto; }
.desktop-screen__note { margin: 0; font-size: 0.875rem; text-align: center; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
@media (max-width: 26rem) {
    .desktop-screen__column { padding-inline: 1rem; }
}
</style>
