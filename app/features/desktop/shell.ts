/**
 * What the screens ask of the Mac app around them. The bridge itself is in
 * `packages/agent-link/src/contract/desktop.ts`.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { findDesktopBridge, type DesktopBridge, type LinkOffer } from '../../../packages/agent-link/src/contract';
import { agentClientKind } from '~/composables/agents/agentTransport';

/** The bridge, only when this page really is the Mac app's window. */
export function desktopBridge(): DesktopBridge | undefined {
    return agentClientKind() === 'desktop' ? findDesktopBridge(window) : undefined;
}

/**
 * While a connector started from a terminal holds the data folder, the shell answers every request with
 * 409 and this code. Asking to take over ends in a macOS dialog the shell draws.
 */
export const TERMINAL_RUNNING = 'terminal_running';
export const TAKE_OVER_PATH = '/api/desktop/take-over';

export async function terminalConnectorRunning(): Promise<boolean> {
    const answer = await desktopBridge()?.request({ method: 'GET', path: '/api/state' }).catch(() => undefined);
    return answer?.status === 409 && (answer.body as { code?: string } | undefined)?.code === TERMINAL_RUNNING;
}

/** True once the Mac app has taken over. False when the person said no, or nothing answered. */
export async function takeOver(): Promise<boolean> {
    const answer = await desktopBridge()?.request({ method: 'POST', path: TAKE_OVER_PATH, body: {} }).catch(() => undefined);
    return answer !== undefined && answer.status >= 200 && answer.status < 300;
}

/** The page that posts an offer for the signed-in account. Browsers never send what follows the `#`. */
export function linkPageUrl(siteOrigin: string, offer: LinkOffer): string {
    const bytes = new TextEncoder().encode(JSON.stringify(offer));
    const text = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    return `${siteOrigin}/agents/link#offer=${text}`;
}

/** The address a shell uses to open one of these screens, such as `#or3-mac=link`. */
export const SCREEN_HASH = '#or3-mac=';
export const SCREEN_PATH = '/agents/this-mac';
const SCREENS = ['agents', 'sign-in', 'link', 'settings', 'server', 'offline'] as const;
export type Screen = (typeof SCREENS)[number];
export function screenFromHash(hash: string): Screen | undefined {
    const name = hash.startsWith(SCREEN_HASH) ? hash.slice(SCREEN_HASH.length).split('&')[0] : '';
    return SCREENS.find(screen => screen === name);
}
/** A clicked notification: `#or3-mac=thread&threadId=…`. */
export function threadFromHash(hash: string): string | undefined {
    const prefix = SCREEN_HASH + 'thread&';
    if (!hash.startsWith(prefix)) return;
    return new URLSearchParams(hash.slice(prefix.length)).get('threadId') || undefined;
}

/** Without a server these are pages of the dashboard, over the chats. */
const DASHBOARD_PAGES: Partial<Record<Screen, { dashboard: string; page: string }>> = {
    agents: { dashboard: 'core:agents', page: 'agents' },
    link: { dashboard: 'core:agents', page: 'agents' },
    settings: { dashboard: 'core:mac-app', page: 'settings' },
};
/** macOS hides the local panel over a workspace without unmounting it. */
export function onPanelDismissed(dismiss: () => void) {
    onMounted(() => window.addEventListener('or3-panel-dismissed', dismiss));
    onBeforeUnmount(() => {
        window.removeEventListener('or3-panel-dismissed', dismiss);
        dismiss();
    });
}

/** An explicit request from the menu to start or show a link offer. */
export const linkAsked = ref(false);
/** The global shortcut opens the same picker with fresh-chat actions. */
export const quickChatAsked = ref(false);
/** A chat the workspace couldn't open. The agents page says so and offers another try. */
export const unopenedThread = ref('');
export const dashboardOf = (screen: Screen) => DASHBOARD_PAGES[screen];
/** Beside a server's own pages they stand alone. The shell adds the same mark while a server is in use. */
const BESIDE_SERVER = '&server';
export const isBesideServer = (hash: string) => hash.endsWith(BESIDE_SERVER);
export const screenRoute = (screen: Screen) =>
    ({ path: SCREEN_PATH, hash: SCREEN_HASH + screen + (dashboardOf(screen) ? BESIDE_SERVER : '') });
