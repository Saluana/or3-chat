/** Offers "start at login" once, after the first reply. A toast: easy to ignore, never near the message box. */
import { watch } from 'vue';
import type { useAgentSession } from '~/composables/agents/useAgentSession';
import type { DesktopBridge } from '../../../packages/agent-link/src/contract';

const OFFERED_KEY = 'or3:desktop:login-offer';
export const LOGIN_OFFER_TOAST = 'or3-start-at-login';

export interface LoginOfferToast {
    add(toast: {
        id: string;
        title: string;
        description: string;
        duration: number;
        actions: { label: string; color?: 'neutral'; variant?: 'ghost'; onClick?: () => void }[];
    }): unknown;
}

export function offerStartAtLogin(session: ReturnType<typeof useAgentSession>, bridge: DesktopBridge, toast: LoginOfferToast) {
    try {
        if (localStorage.getItem(OFFERED_KEY)) return () => {};
    } catch {
        return () => {};
    }
    /** Replies seen being written. Old chats arrive already finished and don't count. */
    const writing = new Set<string>();
    const stop = watch(() => Object.values(session.state.turns).map(turn => `${turn.requestId}:${turn.state}`).join(), () => {
        for (const turn of Object.values(session.state.turns)) {
            if (turn.state === 'completed' && writing.has(turn.requestId)) return void offer();
            if (turn.state === 'stored' || turn.state === 'dispatched' || turn.state === 'agent_accepted') writing.add(turn.requestId);
        }
    });

    async function offer() {
        stop();
        const settings = await bridge.settings().catch(() => undefined);
        if (!settings || settings.startAtLogin) return;
        try {
            localStorage.setItem(OFFERED_KEY, 'yes');
        } catch { /* Asked again another day. */ }
        toast.add({
            id: LOGIN_OFFER_TOAST,
            title: 'Start OR3 when you log in?',
            description: 'Your agents stay ready in the menu bar.',
            duration: 0,
            actions: [
                { label: 'Yes', onClick: () => void bridge.settings({ startAtLogin: true }).catch(() => {}) },
                { label: 'Not now', color: 'neutral', variant: 'ghost' },
            ],
        });
    }
    return stop;
}
