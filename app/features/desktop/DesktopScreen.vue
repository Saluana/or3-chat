<script setup lang="ts">
/**
 * The Mac app's first screen, with linking and settings one quiet click away. No account and no tour:
 * the agents on this Mac, and a way to ordinary chat.
 */
import { computed, nextTick, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useIcon } from '~/composables/useIcon';
import AgentTrustedDevicesPanel from '~/components/agents/AgentTrustedDevicesPanel.vue';
import DesktopAgentList from './DesktopAgentList.vue';
import DesktopSettings from './DesktopSettings.vue';
import { SCREEN_HASH, screenFromHash, type Screen } from './shell';
import { chooseChats } from './start';
import { useLinkedDevices } from './useLinkedDevices';

const route = useRoute();
const router = useRouter();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const iconBack = useIcon('ui.chevron.left');
const iconForward = useIcon('ui.chevron.right');
const iconSettings = useIcon('ui.settings');

const screen = computed<Screen>(() => screenFromHash(route.hash) ?? 'agents');
const TITLES = { agents: 'Chat with the AI agents on this Mac', link: 'Link your device', settings: 'Settings' } as const;
const show = (next: Screen) => router.replace({ path: route.path, hash: next === 'agents' ? '' : SCREEN_HASH + next });

const heading = ref<HTMLElement>();
watch(screen, async () => {
    await nextTick();
    heading.value?.focus();
});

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
            <UButton v-if="screen !== 'agents'" color="neutral" variant="ghost" :icon="iconBack" data-back
                @click="show('agents')">Agents</UButton>
            <span class="flex-1" />
            <UButton v-if="screen !== 'settings'" color="neutral" variant="ghost" :icon="iconSettings" data-settings
                @click="show('settings')">Settings</UButton>
            <UButton color="neutral" variant="ghost" trailing :icon="iconForward" data-chats @click="toChats">Chats</UButton>
        </nav>

        <div class="desktop-screen__column">
            <h1 ref="heading" tabindex="-1" class="desktop-screen__title">{{ TITLES[screen] }}</h1>

            <template v-if="screen === 'agents'">
                <DesktopAgentList @open-thread="openThread" />
                <!-- Holds its place while agents load, so nothing below the rows jumps. -->
                <p v-if="linking" class="desktop-screen__more" :class="{ invisible: !ready }">
                    <UButton color="primary" variant="link" class="px-0" data-link-screen @click="show('link')">
                        {{ linking }}
                    </UButton>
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
.desktop-screen__more { margin: 0; text-align: center; }
@media (max-width: 26rem) {
    .desktop-screen__column { padding-inline: 1rem; }
}
</style>
