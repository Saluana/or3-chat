import { nextTick } from 'vue';
import type { Router } from 'vue-router';
import { agentSetup } from './agentOpening';
import { useLinkedDevice } from './linked/useLinkedDevice';
import { setActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { getGlobalSidebarLayoutApi } from '~/utils/sidebarLayoutApi';

/** Only after an explicit "Link your device" press. The sidebar owns the attempt and its result. */
export async function openAgentLink(router: Router, enable: (enabled: boolean) => Promise<void>) {
    await enable(true);
    await nextTick();
    agentSetup.value = 'opening';
    try {
        if (!getGlobalSidebarLayoutApi()) await router.push('/chat');
        await revealAgentSetup();
    } catch (error) {
        agentSetup.value = null;
        throw error;
    }
    const device = useLinkedDevice();
    if (!device) return;
    const canLink = () => !device.saved && !device.showAgents && agentSetup.value === 'sidebar';
    if (!canLink()) return;
    await device.lookForOffer();
    if (canLink()) void device.startLinking();
}

/** Keep OpenRouter onboarding available again as soon as the user leaves the Agents sidebar. */
export async function revealAgentSetup() {
    const { getSidebarPage } = useSidebarPages();
    for (let tries = 0; tries < 100; tries++) {
        if (getGlobalSidebarLayoutApi() && getSidebarPage('sidebar-agents')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!await setActiveSidebarPage('sidebar-agents')) throw new Error('Agents unavailable');
    const sidebar = getGlobalSidebarLayoutApi();
    if (!sidebar) throw new Error('Sidebar unavailable');
    sidebar.expand();
    agentSetup.value = 'sidebar';
    await nextTick();
    return () => agentSetup.value === 'sidebar';
}
