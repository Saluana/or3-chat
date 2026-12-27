/** Connecting OpenRouter in the Mac app. The normal browser does the asking, and the chats never leave the screen. */
import { exchangeOpenRouterCode } from '~/core/auth/openrouter-auth';
import { persistUserApiKey } from '~/core/auth/useUserApiKey';
import { desktopBridge } from './shell';

/** `returned` runs once the browser is done. `cancelled` when the person gave up, or pressed Connect again. */
export async function connectInBrowser({ verifier, challenge, state, returned }: {
    verifier: string; challenge: string; state: string; returned?: () => void;
}): Promise<'connected' | 'cancelled' | 'failed'> {
    try {
        const bridge = desktopBridge();
        if (!bridge) return 'failed';
        const code = await bridge.openRouter({ challenge, state });
        if (!code) return 'cancelled';
        returned?.();
        const result = await exchangeOpenRouterCode({ code, verifier, codeMethod: 'S256' });
        if (!result.ok) return 'failed';
        await persistUserApiKey(result.userKey);
        return 'connected';
    } catch {
        return 'failed';
    }
}

/** Closes the page in the browser. The connection under way ends as `cancelled`. */
export async function cancelInBrowser(): Promise<void> {
    await desktopBridge()?.server({ action: 'cancel' }).catch(() => undefined);
}
