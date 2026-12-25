/**
 * Everything the Mac app adds to OR3: the first screen, a dashboard entry for linking and settings, the
 * addresses the menu bar opens, and one offer to start at login. Does nothing anywhere else.
 */
import { defineComponent, effectScope, h, type Component } from 'vue';
import type { Router } from 'vue-router';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { registerDashboardPlugin } from '~/composables/dashboard/useDashboardPlugins';
import { offerStartAtLogin, type LoginOfferToast } from './loginOffer';
import { desktopBridge, SCREEN_PATH, screenFromHash, threadFromHash } from './shell';
import { useLinkedDevices } from './useLinkedDevices';

const AGENTS_ON_KEY = 'or3:desktop:agents-on';

/** A screen of ours as a dashboard page, padded and sized like every other one. */
const framed = (load: () => Promise<{ default: Component }>) => async () => {
    const { default: page } = await load();
    return defineComponent(() => () => h('div', { class: 'dashboard-page-frame' }, [h(page)]));
};

/** `afterHydration` is given when the page was rendered ahead of time, so it must hydrate before we move. */
export function registerDesktopApp(router: Router, toast: LoginOfferToast, afterHydration?: (run: () => void) => void) {
    const bridge = desktopBridge();
    if (!bridge) return () => {};

    const removeRoute = router.addRoute({
        path: SCREEN_PATH,
        name: 'or3-this-mac',
        component: () => import('./DesktopScreen.vue'),
    });
    const { openAgentThread } = useAgentNavigation();
    let opening = true;
    const removeGuard = router.beforeEach(to => {
        const first = opening;
        opening = false;
        // A clicked notification opens its chat. The hash goes, so the next click on the same chat counts too.
        const thread = threadFromHash(to.hash);
        if (thread) {
            const removeHook = router.afterEach(() => {
                removeHook();
                void openAgentThread(thread);
            });
            return { path: '/', replace: true };
        }
        // The menu bar opens a screen by its hash, whatever page the window is on.
        const screen = screenFromHash(to.hash);
        if (screen && to.path !== SCREEN_PATH) {
            return { path: SCREEN_PATH, hash: screen === 'agents' ? '' : to.hash, replace: true };
        }
        // The app always opens on the agents. Ordinary chats are one click further.
        if (!first || to.path !== '/' || to.hash) return true;
        if (!afterHydration) return { path: SCREEN_PATH, replace: true };
        afterHydration(() => void router.replace(SCREEN_PATH));
        return true;
    });

    // Opening the Mac app is the choice to use agents. Asked once, so turning them off later sticks.
    const access = useAgentAccess();
    try {
        if (!localStorage.getItem(AGENTS_ON_KEY)) {
            void access.setUserEnabled(true).then(() => localStorage.setItem(AGENTS_ON_KEY, 'yes'));
        }
    } catch { /* The first screen turns them on. */ }

    const scope = effectScope(true);
    const linked = scope.run(useLinkedDevices)!;
    const dashboard = registerDashboardPlugin({
        id: 'core:this-mac',
        icon: 'pixelarticons:device-laptop',
        label: 'This Mac',
        description: 'Link your devices and change Mac app settings',
        order: 46,
        pages: [
            {
                id: 'devices',
                title: 'Link your device',
                icon: 'pixelarticons:devices',
                description: 'Use your agents from another device, and choose what it can do',
                // Without a relay there is nothing to link, but what was allowed before can still be taken back.
                isAvailable: () => linked.available.value || linked.devices.value.length > 0,
                component: framed(() => import('~/components/agents/AgentTrustedDevicesPanel.vue')),
            },
            {
                id: 'settings',
                title: 'Mac app settings',
                icon: 'pixelarticons:sliders',
                description: 'Start at login, staying awake and updates',
                component: framed(() => import('./DesktopSettings.vue')),
            },
        ],
    });

    const stopOffer = offerStartAtLogin(useAgentSession(), bridge, toast);

    return () => {
        removeGuard();
        removeRoute();
        scope.stop();
        stopOffer();
        dashboard.dispose();
    };
}
