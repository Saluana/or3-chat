import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { ref } from 'vue';

const toastAdd = vi.fn();
const refresh = vi.fn();
const sessionData = ref({ session: null as { authenticated: boolean; provider?: string; user?: { id: string } } | null });
const runtimeConfig = { public: { ssrAuthEnabled: true } };

describe('useOpenRouterAuth', () => {
    const kvDelete = vi.fn();

    beforeEach(() => {
        runtimeConfig.public.ssrAuthEnabled = true;
        sessionStorage.clear();
        localStorage.clear();
        vi.resetModules();
        vi.doUnmock('~/core/auth/useUserApiKey');
        toastAdd.mockClear();
        refresh.mockReset().mockResolvedValue({ session: null });
        sessionData.value = { session: null };
        vi.doMock('#imports', () => ({
            useRuntimeConfig: () => runtimeConfig,
            useToast: () => ({ add: toastAdd, remove: vi.fn() }),
        }));
        kvDelete.mockReset().mockResolvedValue(undefined);
        vi.doMock('~/db', () => ({ kv: { delete: kvDelete } }));
        vi.doMock('~/composables/auth/useSessionContext', () => ({
            useSessionContext: () => ({ data: sessionData, refresh }),
        }));
    });

    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it.each(['native', 'http'] as const)('uses S256 PKCE in %s contexts', async (context) => {
        runtimeConfig.public.ssrAuthEnabled = false;
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { origin: 'http://100.83.26.18:3000', assign } });
        if (context === 'http') vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
        await useOpenRouterAuth().startLogin();
        const url = new URL(assign.mock.calls[0]![0] as string);
        const attempt = JSON.parse(sessionStorage.getItem('openrouter_code_verifier')!);
        const verifier = attempt.verifier;
        expect(verifier).toMatch(/^[a-f0-9]{128}$/);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
        expect(url.searchParams.get('state')).toBe(attempt.state);
        expect(localStorage.getItem('openrouter_code_verifier')).toBeNull();
    });

    it.each([['a code', 'connected'], [null, 'cancelled']] as const)('connects through the browser in the Mac app when it brings back %s', async (code, outcome) => {
        runtimeConfig.public.ssrAuthEnabled = false;
        const assign = vi.fn();
        const exchangeOpenRouterCode = vi.fn(async () => ({ ok: true, userKey: 'sk-or-v1-made-up', status: 200 }));
        const persistUserApiKey = vi.fn(async () => {});
        const openRouter = vi.fn(async (_attempt: { challenge: string; state: string }) => code);
        vi.doMock('~/composables/agents/agentTransport', () => ({ agentClientKind: () => 'desktop' }));
        vi.doMock('~/features/desktop/shell', () => ({ desktopBridge: () => ({ openRouter }) }));
        vi.doMock('~/core/auth/openrouter-auth', () => ({ exchangeOpenRouterCode }));
        vi.doMock('~/core/auth/useUserApiKey', () => ({ persistUserApiKey, disconnectOpenRouterConnection: vi.fn() }));
        vi.stubGlobal('window', { location: { origin: 'tauri://localhost', assign } });
        try {
            const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
            const auth = useOpenRouterAuth();
            await auth.startLogin();
            expect(auth.isLoggingIn.value).toBe(false);
            expect(assign).not.toHaveBeenCalled();
            if (outcome === 'cancelled') return void expect(exchangeOpenRouterCode).not.toHaveBeenCalled();
            const { verifier } = (exchangeOpenRouterCode.mock.calls as unknown as [{ code: string; verifier: string }][])[0]![0];
            // The shell gets the fingerprint, never the secret.
            const { challenge, state } = openRouter.mock.calls[0]![0];
            expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
            expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(state).toMatch(/^[a-f0-9]{32}$/);
            expect(persistUserApiKey).toHaveBeenCalledWith('sk-or-v1-made-up');
            expect(toastAdd).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'OpenRouter connected' }));
        } finally {
            for (const path of ['~/composables/agents/agentTransport', '~/features/desktop/shell', '~/core/auth/openrouter-auth']) vi.doUnmock(path);
        }
    });

    it('says where connecting stands in the Mac app, where it can be started again or cancelled', async () => {
        runtimeConfig.public.ssrAuthEnabled = false;
        const answers: ((code: string | null) => void)[] = [];
        const openRouter = vi.fn(() => new Promise<string | null>(done => { answers.push(done); }));
        const server = vi.fn(async () => { answers.at(-1)!(null); });
        const exchange = vi.fn(async () => ({ ok: false, status: 0, reason: 'network' }));
        vi.doMock('~/composables/agents/agentTransport', () => ({ agentClientKind: () => 'desktop' }));
        vi.doMock('~/features/desktop/shell', () => ({ desktopBridge: () => ({ openRouter, server }) }));
        vi.doMock('~/core/auth/openrouter-auth', () => ({ exchangeOpenRouterCode: exchange }));
        vi.doMock('~/core/auth/useUserApiKey', () => ({ persistUserApiKey: vi.fn(), disconnectOpenRouterConnection: vi.fn() }));
        try {
            const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
            let shown = true;
            const auth = useOpenRouterAuth({ shown: () => shown });
            const first = auth.startLogin();
            await vi.waitFor(() => expect(openRouter).toHaveBeenCalledTimes(1));
            expect([auth.browserStep.value, auth.isLoggingIn.value]).toEqual(['waiting', false]);

            // The shell ends the first when the second starts, and the first must not end the second's wait.
            const second = auth.startLogin();
            await vi.waitFor(() => expect(openRouter).toHaveBeenCalledTimes(2));
            answers[0]!(null);
            await first;
            expect(auth.browserStep.value).toBe('waiting');
            answers[1]!('a-code');
            await second;
            expect([auth.browserStep.value, auth.isLoggingIn.value]).toEqual(['failed', false]);

            const third = auth.startLogin();
            await vi.waitFor(() => expect(openRouter).toHaveBeenCalledTimes(3));
            await auth.cancelLogin();
            await third;
            expect(server).toHaveBeenCalledWith({ action: 'cancel' });
            expect(auth.browserStep.value).toBe('');

            const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            await auth.startLogin();
            expect(auth.browserStep.value).toBe('offline');
            expect(openRouter).toHaveBeenCalledTimes(3);
            // Everything was on screen until now.
            expect(toastAdd).not.toHaveBeenCalled();
            shown = false;
            await auth.startLogin();
            expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'You’re offline' }));
            online.mockRestore();
        } finally {
            for (const path of ['~/composables/agents/agentTransport', '~/features/desktop/shell', '~/core/auth/openrouter-auth']) vi.doUnmock(path);
        }
    });

    it.each(['getter', 'write'] as const)(
        'recovers from an unavailable tab storage %s without leaving Connect stuck',
        async failure => {
            runtimeConfig.public.ssrAuthEnabled = false;
            const assign = vi.fn();
            vi.stubGlobal('window', { location: { origin: 'https://chat.example', assign } });
            const unavailable = () => { throw new DOMException('Storage denied', 'SecurityError'); };
            const blocked = failure === 'getter'
                ? vi.spyOn(globalThis, 'sessionStorage', 'get').mockImplementation(unavailable)
                : vi.spyOn(Storage.prototype, 'setItem').mockImplementation(unavailable);
            const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
            const auth = useOpenRouterAuth();

            await expect(auth.startLogin()).resolves.toBeUndefined();
            expect(assign).not.toHaveBeenCalled();
            expect(auth.isLoggingIn.value).toBe(false);
            expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ color: 'error' }));
            expect(localStorage.getItem('openrouter_code_verifier')).toBeNull();
            blocked.mockRestore();
            await auth.startLogin();
            expect(assign).toHaveBeenCalledTimes(1);
            const url = new URL(assign.mock.calls[0]![0] as string);
            const attempt = JSON.parse(sessionStorage.getItem('openrouter_code_verifier')!);
            expect(url.searchParams.get('state')).toBe(attempt.state);
            expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(attempt.verifier).digest('base64url'));
        }
    );

    it('requires a workspace session before starting cloud-mode OpenRouter OAuth', async () => {
        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');

        await useOpenRouterAuth().startLogin();

        expect(refresh).toHaveBeenCalledTimes(1);
        expect(toastAdd).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Sign in required' })
        );
        expect(sessionStorage.getItem('openrouter_code_verifier')).toBeNull();
    });

    it('binds Cloud OAuth initiation to the account displayed by the tab', async () => {
        sessionData.value = { session: { authenticated: true, provider: 'basic-auth', user: { id: 'account-a' } } };
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { assign } });
        const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ url: 'https://openrouter.ai/auth' })));
        vi.stubGlobal('fetch', fetch);
        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
        await useOpenRouterAuth().startLogin();
        expect(new Headers(fetch.mock.calls[0]![1].headers).get('x-or3-account')).toBe(JSON.stringify(['basic-auth', 'account-a']));
        expect(assign).toHaveBeenCalledWith('https://openrouter.ai/auth');
    });

    it('shows an actionable connection error when Cloud OAuth cannot start', async () => {
        sessionData.value = { session: { authenticated: true, provider: 'basic-auth', user: { id: 'account-a' } } };
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { assign } });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 503 })));
        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
        const auth = useOpenRouterAuth();
        await expect(auth.startLogin()).resolves.toBeUndefined();
        expect(auth.isLoggingIn.value).toBe(false);
        expect(assign).not.toHaveBeenCalled();
        expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'OpenRouter connection unavailable', color: 'error', description: expect.stringContaining('can’t save your OpenRouter key') }));
    });

    it('shows a failed Cloud disconnect without emitting a connection-success event', async () => {
        vi.doMock('~/core/auth/useUserApiKey', () => ({ disconnectOpenRouterConnection: vi.fn().mockRejectedValue(new Error('Vault unavailable')) }));
        const dispatchEvent = vi.fn();
        vi.stubGlobal('window', { dispatchEvent });
        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
        await expect(useOpenRouterAuth().logoutOpenRouter()).resolves.toBeUndefined();
        expect(dispatchEvent).not.toHaveBeenCalled();
        expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({ title: 'OpenRouter disconnect failed', color: 'error' }));
    });

    it('clears static canonical state before waiting for persisted-key deletion', async () => {
        runtimeConfig.public.ssrAuthEnabled = false;
        let resolveDelete!: () => void;
        kvDelete.mockImplementation(
            () => new Promise<void>((resolve) => (resolveDelete = resolve))
        );

        const { state } = await import('~/state/global');
        state.value.openrouterKey = 'sk-or-v1-abcdefghijklmnop';
        localStorage.setItem('openrouter_api_key', 'sk-or-v1-abcdefghijklmnop');

        const { useOpenRouterAuth } = await import('~/core/auth/useOpenrouter');
        const logout = useOpenRouterAuth().logoutOpenRouter();

        expect(state.value.openrouterKey).toBeNull();
        expect(localStorage.getItem('openrouter_api_key')).toBeNull();

        resolveDelete();
        await logout;
        expect(kvDelete).toHaveBeenCalledWith('openrouter_api_key', expect.anything(), { isValid: expect.any(Function) });
    });
});
