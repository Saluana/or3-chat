import { isRemoteAccess, isRemoteMember } from '~/utils/remote-access';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
/**
 * @module app/core/auth/useOpenrouter
 *
 * Purpose:
 * Vue composable that provides the OpenRouter OAuth PKCE login and logout flow.
 * Handles PKCE challenge generation, state parameters, redirect construction,
 * and key cleanup on logout.
 *
 * Behavior:
 * - `startLogin()`: Generates PKCE verifier/challenge, builds the OpenRouter
 *   OAuth redirect URL, and navigates the browser to it.
 * - `logoutOpenRouter()`: Removes the API key from localStorage and KV, then
 *   dispatches a `openrouter:connected` event to notify UI listeners.
 *
 * Constraints:
 * - Client-only (accesses `window`, `sessionStorage`, `localStorage`)
 * - PKCE uses S256 with a SHA-256 fallback when SubtleCrypto is unavailable
 * - Stores each complete PKCE attempt atomically in tab-scoped sessionStorage
 * - Redirect URL is configurable via `OPENROUTER_REDIRECT_URI` runtime config
 *
 * Non-goals:
 * - Does not perform the code exchange (see openrouter-auth.ts)
 * - Does not manage the API key state (see useUserApiKey.ts)
 *
 * @see core/auth/openrouter-auth for the code-to-key exchange
 * @see core/auth/useUserApiKey for reactive key state
 */
import { getCurrentScope, onScopeDispose, ref } from 'vue';
import { useRuntimeConfig, useToast } from '#imports';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { disconnectOpenRouterConnection } from './useUserApiKey';
import { sha256Bytes } from '~~/shared/runtime-crypto';
import { storeOpenRouterPkceAttempt } from './openrouter-pkce';
import { agentClientKind } from '~/composables/agents/agentTransport';

const MAC_TOAST = 'openrouter-mac';
/** Where connecting stands in the Mac app, where the browser is another program. Always empty on the web. */
export type BrowserStep = '' | 'waiting' | 'offline' | 'failed';

function base64urlencode(str: ArrayBuffer) {
    return btoa(String.fromCharCode(...new Uint8Array(str)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

/**
 * Purpose:
 * Provide the OpenRouter OAuth PKCE login/logout flow as a Vue composable.
 *
 * Behavior:
 * - `startLogin()` redirects the browser to OpenRouter with PKCE parameters
 * - `logoutOpenRouter()` clears local key state and emits `openrouter:connected`
 *
 * Constraints:
 * - Client-only; relies on Web Crypto and storage APIs
 * - Does not exchange the auth code; see `exchangeOpenRouterCode`
 * - `shown`: the component shows `browserStep` itself right now, so no toast repeats it
 *
 * @example
 * ```ts
 * const { startLogin, logoutOpenRouter, isLoggingIn } = useOpenRouterAuth();
 * await startLogin();
 * ```
 */
export function useOpenRouterAuth({ shown }: { shown?: () => boolean } = {}) {
    const isLoggingIn = ref(false);
    const browserStep = ref<BrowserStep>('');
    let attempts = 0;
    let gone = false;
    if (getCurrentScope()) onScopeDispose(() => { gone = true; });
    const onScreen = () => !gone && shown?.() === true;
    // Resolve Nuxt/Vue injections while the composable is created. `startLogin`
    // is normally called from a click handler, where invoking inject-backed
    // composables can produce warnings and lose the component context.
    const runtimeConfig = useRuntimeConfig();
    const remote = isRemoteAccess();
    const toast = useToast();
    const sessionContext =
        runtimeConfig.public.ssrAuthEnabled === true
            ? useSessionContext()
            : null;

    async function connectOnMac(attempt: { verifier: string; challenge: string; state: string }) {
        // Nothing here can tell how far the browser is. So the button stays ready, and pressing it again starts over.
        isLoggingIn.value = false;
        const mine = ++attempts;
        const failed = (step: 'offline' | 'failed', title: string, description: string) => {
            browserStep.value = step;
            if (!onScreen()) toast.add({ title, description, color: 'error' });
        };
        if (navigator.onLine === false) return failed('offline', 'You’re offline', 'Connect to the internet, then try again.');
        browserStep.value = 'waiting';
        if (!onScreen()) toast.add({ id: MAC_TOAST, title: 'Finish connecting in your browser', color: 'primary', duration: 6000 });
        const { connectInBrowser } = await import('~/features/desktop/openRouter');
        const result = await connectInBrowser({ ...attempt, returned: () => { isLoggingIn.value = mine === attempts; } });
        // Pressed again or cancelled: this one has nothing more to say.
        if (mine !== attempts) return;
        isLoggingIn.value = false;
        browserStep.value = '';
        toast.remove(MAC_TOAST);
        if (result === 'connected' && !onScreen()) toast.add({ title: 'OpenRouter connected', description: 'You can start chatting now.', color: 'primary', duration: 4000 });
        if (result === 'failed') failed('failed', 'OpenRouter wasn’t connected', 'Try again, or use an existing API key.');
    }

    /** Mac app only. On the web the page has already left. */
    const cancelLogin = async () => {
        if (browserStep.value !== 'waiting') return;
        attempts++;
        browserStep.value = '';
        toast.remove(MAC_TOAST);
        await (await import('~/features/desktop/openRouter')).cancelInBrowser();
    };

    const startLogin = async () => {
        if (isLoggingIn.value) return;
        const rc = runtimeConfig;
        if (rc.public.ssrAuthEnabled === true) {
            let authenticated =
                sessionContext?.data.value?.session?.authenticated === true;
            if (!authenticated) {
                try {
                    authenticated =
                        (await sessionContext?.refresh())?.session
                            ?.authenticated === true;
                } catch {
                    authenticated = false;
                }
            }
            if (!authenticated) {
                toast.add({
                    title: 'Sign in required',
                    description:
                        'Sign in to this workspace before connecting OpenRouter.',
                    color: 'warning',
                    duration: 5000,
                });
                return;
            }
        }
        isLoggingIn.value = true;
        if (!remote && rc.public.ssrAuthEnabled === true) {
            try {
                const session = sessionContext?.data.value?.session;
                const response = await fetch('/api/openrouter/oauth', { method: 'POST', credentials: 'same-origin', redirect: 'error',
                    headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT, 'x-or3-account': JSON.stringify([session?.provider, session?.user?.id]) }, body: '{}' });
                if (response.status === 503) {
                    isLoggingIn.value = false;
                    toast.add({ title: 'OpenRouter connection unavailable', color: 'error',
                        description: 'This server can’t save your OpenRouter key. Contact the administrator.' });
                    return;
                }
                if (!response.ok) throw new Error('OpenRouter connection is unavailable. Contact the administrator.');
                const payload: unknown = await response.json();
                if (!payload || typeof payload !== 'object' || !('url' in payload) || typeof payload.url !== 'string') throw new Error('Invalid OpenRouter authorization response.');
                const { url } = payload;
                const destination = new URL(url);
                if (destination.origin !== 'https://openrouter.ai') throw new Error('Invalid OpenRouter authorization URL.');
                window.location.assign(destination.toString());
            } catch {
                isLoggingIn.value = false;
                toast.add({ title: 'OpenRouter connection unavailable', description: 'Refresh your session and try again, or contact the administrator.', color: 'error' });
            }
            return;
        }
        try {
            const session = sessionContext?.data.value?.session;
            const owner = remote && session?.authenticated && session.user?.id
                ? JSON.stringify([session.provider, session.user.id]) : undefined;
            if (remote && !owner) throw new Error('Sign in again');
            const codeVerifier = Array.from(
                crypto.getRandomValues(new Uint8Array(64))
            )
                .map((b) => ('0' + b.toString(16)).slice(-2))
                .join('');
            const codeChallenge = base64urlencode((await sha256Bytes(codeVerifier)).buffer);
            const codeChallengeMethod = 'S256';
            // store a random state to protect against CSRF
            const state = Array.from(crypto.getRandomValues(new Uint8Array(16)))
                .map((b) => ('0' + b.toString(16)).slice(-2))
                .join('');
            if (!remote && agentClientKind() === 'desktop') {
                await connectOnMac({ verifier: codeVerifier, challenge: codeChallenge, state });
                return;
            }
            // Keep the remote attempt in this tab. Only the Mac can exchange it.
            storeOpenRouterPkceAttempt({ version: 1, verifier: codeVerifier, state, method: codeChallengeMethod,
                ...(owner && { remote: { owner, member: isRemoteMember(), expires: Date.now() + 600_000 } }),
            });

            // default callback to current origin + known path when not provided
            const redirectUri = !remote && rc.public.openRouterRedirectUri;
            const callbackUrl =
                (typeof redirectUri === 'string' && redirectUri) ||
                `${window.location.origin}/openrouter-callback`;

            const params = new URLSearchParams();
            // Per docs, only callback_url, code_challenge(+method), and optional state are required
            // OpenRouter expects a 'callback_url' parameter
            params.append('callback_url', callbackUrl);
            params.append('state', state);
            params.append('code_challenge', codeChallenge);
            params.append('code_challenge_method', codeChallengeMethod);
            // If you have a registered app on OpenRouter, including client_id helps avoid
            // app auto-creation based on referrer (which can be flaky on mobile).
            const clientId = !remote && rc.public.openRouterClientId;
            if (clientId) params.append('client_id', String(clientId));

            const authUrlConfig = !remote && rc.public.openRouterAuthUrl;
            const authUrl =
                (typeof authUrlConfig === 'string' && authUrlConfig) ||
                'https://openrouter.ai/auth';
            const url = `${authUrl}?${params.toString()}`;

            // Warn if callback URL is not HTTPS or localhost (common iOS issue)
            try {
                const u = new URL(callbackUrl);
                const isLocalhost = ['localhost', '127.0.0.1'].includes(u.hostname);
                const isHttps = u.protocol === 'https:';
                if (!isHttps && !isLocalhost) {
                    console.warn(
                        'OpenRouter PKCE: non-HTTPS, non-localhost callback_url detected. On mobile, use a public HTTPS tunnel and set OPENROUTER_REDIRECT_URI.',
                        callbackUrl
                    );
                }
            } catch {
                // Invalid URL - skip warning
            }

            // Debug (dev only): final URL for parameter inspection
            if (import.meta.dev) {
                console.debug('OpenRouter PKCE redirect URL:', url);
            }

            // Use assign to ensure history behaves consistently across mobile browsers
            window.location.assign(url);
        } catch {
            isLoggingIn.value = false;
            if (browserStep.value) browserStep.value = 'failed';
            toast.add({
                title: 'OpenRouter connection unavailable',
                description: 'Your browser could not prepare a secure connection. Check browser storage and try again.',
                color: 'error',
            });
        }
    };

    const logoutOpenRouter = async () => {
        if (runtimeConfig.public.ssrAuthEnabled === true) {
            try { await disconnectOpenRouterConnection(); }
            catch {
                toast.add({ title: 'OpenRouter disconnect failed', description: 'The server could not confirm removal. Try again or contact the administrator.', color: 'error' });
                return;
            }
        } else {
            // Invalidate memory before the IndexedDB delete settles.
            const cleared = disconnectOpenRouterConnection();
            try { localStorage.removeItem('openrouter_api_key'); } catch { /* Storage unavailable. */ }
            try { await cleared; } catch { /* Memory is already cleared. */ }
        }
        try { window.dispatchEvent(new CustomEvent('openrouter:connected')); } catch { /* SSR. */ }
    };

    return { startLogin, logoutOpenRouter, cancelLogin, isLoggingIn, browserStep };
}
