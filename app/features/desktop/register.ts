/**
 * Everything the Mac app adds to OR3: signing in, dashboard entries for agents and settings, the
 * addresses the menu bar opens. Does nothing anywhere else.
 */
import { defineComponent, h, type Component } from 'vue';
import type { Router } from 'vue-router';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import { registerDashboardPlugin } from '~/composables/dashboard/useDashboardPlugins';
import { dashboardOf, desktopBridge, isBesideServer, linkAsked, SCREEN_PATH, screenFromHash, threadFromHash } from './shell';
import { needsSignIn } from './start';
import { readServer } from './useServer';

const AGENTS_ON_KEY = 'or3:desktop:agents-on';

/** A screen of ours as a dashboard page, padded and sized like every other one. */
const framed = (load: () => Promise<{ default: Component }>) => async () => {
    const { default: page } = await load();
    return defineComponent(() => () => h('div', { class: 'dashboard-page-frame' }, [h(page)]));
};

/** `afterHydration` is given when the page was rendered ahead of time, so it must hydrate before we move. */
export function registerDesktopApp(router: Router, afterHydration?: (run: () => void) => void) {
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
        if (screen) {
            linkAsked.value = screen === 'link';
            // Beside a server's own pages it is a page of its own. Otherwise it opens over the chats.
            const query = isBesideServer(to.hash) ? undefined : dashboardOf(screen);
            if (query) return { path: to.path === SCREEN_PATH ? '/' : to.path, query: { ...to.query, ...query }, replace: true };
            return to.path === SCREEN_PATH || { path: SCREEN_PATH, hash: to.hash, replace: true };
        }
        if (!first || to.path !== '/' || !needsSignIn()) return true;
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
    } catch { /* The agents page offers a manual switch. */ }

    // The account menu and the agents page open with nothing left to load.
    void readServer();
    const agentsPage = () => import('./DesktopAgentsPage.vue');
    const preload = setTimeout(() => void agentsPage().catch(() => {}), 1000);
    const agents = registerDashboardPlugin({
        id: 'core:agents',
        icon: 'i-lucide-bot',
        label: 'Agents',
        description: 'Add agents and link your other devices',
        order: 45,
        pages: [{
            id: 'agents',
            title: 'Agents',
            icon: 'i-lucide-bot',
            description: 'Add agents and link your other devices',
            component: framed(agentsPage),
        }],
    });
    const settings = registerDashboardPlugin({
        id: 'core:mac-app',
        icon: 'pixelarticons:device-laptop',
        label: 'Mac app',
        description: 'Your account, start at login, staying awake and updates',
        order: 46,
        pages: [{
            id: 'settings',
            title: 'Mac app',
            icon: 'pixelarticons:device-laptop',
            description: 'Your account, start at login, staying awake and updates',
            component: framed(() => import('./DesktopSettings.vue')),
        }],
    });

    return () => {
        removeGuard();
        removeRoute();
        clearTimeout(preload);
        agents.dispose();
        settings.dispose();
    };
}
