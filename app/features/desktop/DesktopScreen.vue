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
import { linkAsked, quickChatAsked, screenFromHash, screenRoute, type Screen } from './shell';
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

/** While the server in use has a trouble state, chats can open locally in this window. */
const offline = computed(() => status.value?.inUse && status.value.problem ? status.value.origin : undefined);
const title = computed(() => {
    switch (screen.value) {
        case 'server': return 'Switch server';
        case 'offline':
            if (status.value?.localStopped) return 'Local server stopped';
            return status.value?.problem === 'sign_in' ? 'Signing in didn’t finish'
                : `Can’t ${status.value?.problem === 'unreachable' ? 'reach' : 'open'} ${host.value}`;
        case 'settings': return 'Settings';
        default: return quickChatAsked.value ? 'New agent chat' : panel.value ? 'Agents' : 'Agents on this Mac';
    }
});
const show = (next: Screen) => router.replace(screenRoute(next));
function openOfflineAgents() {
    server.abandonCheck();
    void show('agents');
}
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
    server.leave();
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
        <FocusScope as="main" :id="panel ? 'dashboard-shell' : undefined" class="desktop-screen" :class="{ 'desktop-screen--panel dashboard-shell': panel }" :trapped="panel" :loop="panel"
            @mount-auto-focus.prevent @unmount-auto-focus.prevent @keydown.esc="closePanel">
            <header v-if="panel" class="desktop-screen__bar" :class="{ 'desktop-screen__bar--root': screen === 'agents' }">
                <div class="dashboard-header-text">
                    <button v-if="screen !== 'agents'" type="button" class="dashboard-back-button" data-back
                        :aria-label="screen === 'server' ? 'Back to settings' : 'Back to agents'"
                        @click="show(screen === 'server' ? 'settings' : 'agents')">
                        <UIcon :name="iconBack" class="size-4 shrink-0" aria-hidden="true" />
                        {{ screen === 'server' ? 'Settings' : 'Agents' }}
                    </button>
                    <h1 ref="heading" tabindex="-1" class="desktop-screen__title dashboard-shell-title">{{ title }}</h1>
                </div>
                <div class="flex shrink-0 items-center gap-1">
                    <UButton v-if="screen === 'agents'" color="neutral" variant="ghost" square :icon="iconSettings"
                        aria-label="Settings" data-settings @click="show('settings')" />
                    <UButton color="neutral" variant="ghost" square class="dashboard-close-button" data-slot="close"
                        :icon="iconClose" aria-label="Close" data-workspace @click="server.open()" />
                </div>
            </header>
            <nav v-else class="desktop-screen__nav" aria-label="OR3">
                <UButton v-if="screen === 'agents'" color="neutral" variant="ghost" :icon="iconBack" data-back @click="show('offline')">Back</UButton>
                <UButton v-else-if="screen !== 'offline'" color="neutral" variant="ghost" :icon="iconBack" data-back
                    @click="show('agents')">Agents</UButton>
                <span class="flex-1" />
                <UButton v-if="screen !== 'settings'" color="neutral" variant="ghost" :icon="iconSettings" data-settings
                    @click="show('settings')">Settings</UButton>
            </nav>

            <div :key="screen" :class="panel ? 'dashboard-page-frame desktop-screen__content' : 'desktop-screen__column'">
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

<style scoped src="../../components/dashboard/dashboard-header.css"></style>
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
.desktop-screen__bar {
    display: flex;
    flex: none;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    padding: 1rem var(--dashboard-gutter) 1.25rem;
}
.desktop-screen__bar--root { align-items: center; }
.desktop-screen__bar--root .dashboard-header-text { min-height: 0; }
.desktop-screen__content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
}
.desktop-screen__content > * { flex-shrink: 0; }
.desktop-screen__column {
    display: flex;
    flex-direction: column;
    gap: 2rem;
    width: 100%;
    max-width: 36rem;
    margin-inline: auto;
    padding: clamp(1.5rem, 8vh, 5rem) 1.5rem 3rem;
}
.desktop-screen--panel {
    --dashboard-gutter: clamp(16px, 3.75vw, 24px);
    box-sizing: border-box;
    border: 1px solid color-mix(in srgb, var(--md-on-surface) 22%, var(--md-border-color));
    border-radius: 12px;
}
.desktop-screen__column .desktop-screen__title { margin: 0; font-size: clamp(1.375rem, 4vw, 1.75rem); font-weight: 650; line-height: 1.25; text-align: center; text-wrap: balance; overflow-wrap: anywhere; }
@media (max-width: 639px), (max-height: 500px) {
    .desktop-screen__bar { padding-block: 12px 16px; }
    .dashboard-shell-title { font-size: 26px; }
}
.desktop-screen__title:focus { outline: none; }
.desktop-screen__server { max-width: 21rem; margin-inline: auto; }
.desktop-screen__note { margin: 0; font-size: 0.875rem; text-align: center; color: var(--md-on-surface-variant); overflow-wrap: anywhere; }
@media (max-width: 26rem) {
    .desktop-screen__column { padding-inline: 1rem; }
}
</style>
