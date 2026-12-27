<script setup lang="ts">
/** The agents on this Mac and the devices linked to it. In the dashboard, and on its own beside a server's pages. */
import { computed, inject, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AgentTrustedDevicesPanel from '~/components/agents/AgentTrustedDevicesPanel.vue';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import DesktopAgentList from './DesktopAgentList.vue';
import { linkAsked, SCREEN_PATH } from './shell';
import { useLinkedDevices } from './useLinkedDevices';
import { useServer } from './useServer';

const route = useRoute();
const router = useRouter();
const session = useAgentSession();
const { openAgentThread } = useAgentNavigation();
const server = useServer();
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});

async function openThread(threadId: string) {
    if (route.path === SCREEN_PATH) {
        if (await server.openChat(threadId)) return;
        await router.push('/');
    } else closeDashboard();
    await openAgentThread(threadId, true);
}

/** Without a relay no other device could be linked. What was allowed before can still be taken back. */
const { available, devices, loaded } = useLinkedDevices();
const ids = useId();
const section = ref<HTMLElement>();
const { userEnabled } = useAgentAccess();
const enabled = computed(() => userEnabled.value && session.state.host?.userEnabled !== false);
const canLink = computed(() => available.value && enabled.value);
/** Once the rows above have their height, so the button stays where it is shown. */
const settled = computed(() => loaded.value && session.state.status === 'ready' &&
    (!enabled.value || session.state.detection === 'ready' || session.state.detected.length > 0));
watch(() => linkAsked.value && settled.value && canLink.value, async show => {
    if (!show) return;
    linkAsked.value = false;
    await nextTick();
    section.value?.scrollIntoView?.({ block: 'nearest' });
    section.value?.querySelector<HTMLElement>('[data-link-device], [data-open-page], [data-cancel-link]')?.focus({ preventScroll: true });
}, { immediate: true, flush: 'post' });
onBeforeUnmount(() => { linkAsked.value = false; });
</script>

<template>
    <div class="desktop-agents-page">
        <DesktopAgentList @open-thread="openThread" />
        <!-- Not before the agents, so it never jumps down as they load. -->
        <section v-if="settled && (canLink || devices.length)" ref="section" class="desktop-agents-page__devices" :aria-labelledby="`${ids}-devices`">
            <div>
                <h3 :id="`${ids}-devices`">Your devices</h3>
                <p>Use your agents from another computer, tablet or browser.</p>
            </div>
            <AgentTrustedDevicesPanel :linking-disabled="!enabled" />
        </section>
    </div>
</template>

<style scoped>
.desktop-agents-page { display: flex; flex-direction: column; gap: 2.5rem; color: var(--md-on-surface); }
.desktop-agents-page__devices { display: flex; flex-direction: column; gap: 1.25rem; }
/* Below the page's title in size, also where a theme's headings are wide. */
.desktop-agents-page__devices h3 { --app-font-heading-current: var(--app-font-sans-current, var(--font-sans)); margin: 0; font-size: 1.125rem; font-weight: 600; line-height: 1.35; }
.desktop-agents-page__devices p { margin: 0.25rem 0 0; font-size: 0.875rem; line-height: 1.45; color: var(--md-on-surface-variant); }
</style>
