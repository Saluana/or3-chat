import { isRemoteAccess } from '~/utils/remote-access';
/**
 * Offers the Agents widget for Home. Its name puts it after `agent-linked-device`, which decides whether
 * this browser can reach agents at all.
 */
import { registerAgentsHomeWidget } from '~/composables/agents/agentsHomeWidget';

export default defineNuxtPlugin((nuxtApp) => {
    if (isRemoteAccess()) return;
    let remove = () => {};
    const start = () => { remove = registerAgentsHomeWidget(); };
    // The server drew Home without it, so it joins once that has been taken over.
    if (nuxtApp.isHydrating) nuxtApp.hooks.hookOnce('app:suspense:resolve', start);
    else start();
    if (import.meta.hot) import.meta.hot.dispose(() => remove());
});
