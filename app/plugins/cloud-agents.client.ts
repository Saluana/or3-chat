import { isRemoteAccess } from '~/utils/remote-access';
/**
 * Private chats with agents that run in the cloud. They have their own pane, so nothing about the agents
 * of a computer can close or empty one. The Agents page in the sidebar lists both.
 */
import { provideAgentShortcuts } from '~/composables/search/agentShortcuts';
import { watch } from 'vue';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { CLOUD_PANE, useCloudAgents, wantCloudAgents } from '~/composables/agents/cloud/useCloudAgents';

export default defineNuxtPlugin(() => {
    if (isRemoteAccess()) return;
    const { userEnabled, instanceOff, isStaticBuild } = useAgentAccess();
    // A static build has no server to keep a chat.
    if (isStaticBuild) return;
    const stop = watch(() => userEnabled.value && !instanceOff.value, (on, _, cleanup) => {
        wantCloudAgents(on);
        if (!on) return;
        const pane = usePaneApps().registerPaneApp({
            id: CLOUD_PANE, label: 'Agent chat', icon: 'i-lucide-bot',
            component: () => import('~/components/agents/cloud/CloudChatPane.vue'),
        });
        const cloud = useCloudAgents();
        const stopPresence = cloud.followPresence();
        cleanup(provideAgentShortcuts(CLOUD_PANE, () => cloud.state.agents
            .filter(agent => agent.status === 'active')
            .map(({ id, name, createdAt }) => ({ id, title: name, agent: name, updatedAt: createdAt }))));
        cleanup(() => {
            stopPresence();
            pane.dispose();
        });
    }, { immediate: true });
    if (import.meta.hot) import.meta.hot.dispose(stop);
});
