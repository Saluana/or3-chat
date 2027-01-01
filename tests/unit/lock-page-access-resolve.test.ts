import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '../../app/core/hooks/hook-types';

const useSessionContextMock = vi.fn();
const useLockPageRuntimeConfigMock = vi.fn();
const useStateMock = vi.fn();

vi.mock('#imports', () => ({
    useState: (key: string, init?: () => number) => useStateMock(key, init),
}));

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => useSessionContextMock(),
}));

vi.mock('~/core/lock-page/runtime', async () => {
    const actual = await vi.importActual<typeof import('~/core/lock-page/runtime')>(
        '~/core/lock-page/runtime'
    );

    return {
        ...actual,
        useLockPageRuntimeConfig: () => useLockPageRuntimeConfigMock(),
    };
});

function createSession(overrides: Partial<SessionContext> = {}): SessionContext {
    return {
        authenticated: true,
        provider: 'basic-auth',
        providerUserId: 'provider-user-1',
        user: {
            id: 'user-1',
            email: 'user@example.com',
        },
        workspace: {
            id: 'workspace-1',
            name: 'Workspace',
        },
        role: 'owner',
        ...overrides,
    };
}

describe('resolveLockPageAccess', () => {
    beforeEach(() => {
        const state = { value: 0 };
        useLockPageRuntimeConfigMock.mockReset().mockReturnValue({
            ssrAuthEnabled: true,
            enabled: true,
            adapter: 'default',
            route: '/welcome',
            adminBasePath: '/admin',
            guestAccessEnabled: false,
            authProvider: 'basic-auth',
        });
        useSessionContextMock.mockReset();
        useStateMock.mockReset().mockImplementation((_key: string, init?: () => number) => {
            if (state.value === 0 && typeof init === 'function') {
                state.value = init();
            }
            return state;
        });
        vi.resetModules();
    });

    it('revalidates stale authenticated cache and returns a session error when refresh fails', async () => {
        const refresh = vi.fn().mockRejectedValue(new Error('stale 429'));
        useSessionContextMock.mockReturnValue({
            data: {
                value: {
                    session: createSession(),
                    appAccessAllowed: true,
                },
            },
            pending: { value: false },
            error: { value: null },
            refresh,
        });

        const { resolveLockPageAccess } = await import(
            '../../app/core/lock-page/access'
        );

        await expect(resolveLockPageAccess()).resolves.toMatchObject({
            allowed: false,
            reason: 'session-error',
            errorMessage: 'stale 429',
        });
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('recognizes an invite-only refusal even when the HTTP response has no reason phrase', async () => {
        const denial = Object.assign(new Error('[GET] "/api/auth/session": 403 '), {
            statusCode: 403, data: { data: { code: 'invite_required' } },
        });
        useSessionContextMock.mockReturnValue({
            data: { value: null }, pending: { value: false }, error: { value: null },
            refresh: vi.fn().mockRejectedValue(denial),
        });
        const { resolveLockPageAccess } = await import('../../app/core/lock-page/access');
        await expect(resolveLockPageAccess()).resolves.toEqual({ allowed: false, reason: 'invite-required', session: null });
        denial.data.data.code = 'unrelated';
        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false, reason: 'session-error' });
    });

    it('uses fresh validated cache without re-fetching when within ttl', async () => {
        useStateMock.mockReset().mockImplementation((_key: string) => ({
            value: Date.now(),
        }));
        const refresh = vi.fn();
        useSessionContextMock.mockReturnValue({
            data: {
                value: {
                    session: createSession(),
                    appAccessAllowed: true,
                },
            },
            pending: { value: false },
            error: { value: null },
            refresh,
        });

        const { resolveLockPageAccess } = await import(
            '../../app/core/lock-page/access'
        );

        await expect(resolveLockPageAccess()).resolves.toMatchObject({
            allowed: true,
            reason: 'authenticated',
        });
        expect(refresh).not.toHaveBeenCalled();
    });

    // Startup can resolve to an authenticated, signed-out, or forbidden session.
    // None should be decided before the pending request completes. A failed SSR
    // refresh reports through its error ref and must not admit stale credentials.
    it.each([
        { session: createSession(), appAccessAllowed: true, allowed: true, reason: 'authenticated' },
        { session: null, appAccessAllowed: false, allowed: false, reason: 'unauthenticated' },
        { session: createSession(), appAccessAllowed: false, allowed: false, reason: 'forbidden' },
    ])('waits for the pending startup session before returning $reason', async ({
        session, appAccessAllowed, allowed, reason,
    }) => {
        const data = { value: null as { session: SessionContext | null; appAccessAllowed: boolean } | null };
        let finishRequest!: (payload: NonNullable<typeof data.value>) => void;
        const request = new Promise<NonNullable<typeof data.value>>((resolve) => { finishRequest = resolve; });
        useSessionContextMock.mockReturnValue({
            data,
            pending: { value: true },
            error: { value: null },
            refresh: () => request,
        });
        const { resolveLockPageAccess } = await import('../../app/core/lock-page/access');
        let settled = false;
        const access = resolveLockPageAccess().then((result) => {
            settled = true;
            return result;
        });

        await Promise.resolve();
        const settledWhilePending = settled;
        data.value = { session, appAccessAllowed };
        finishRequest(data.value);

        await expect(access).resolves.toMatchObject({ allowed, reason });
        expect(settledWhilePending).toBe(false);
    });

    it('denies stale authenticated cache when SSR refresh resolves with an error ref', async () => {
        const error = { value: null as Error | null };
        useSessionContextMock.mockReturnValue({
            data: { value: { session: createSession(), appAccessAllowed: true } },
            pending: { value: true },
            error,
            refresh: async () => { error.value = new Error('Session unavailable'); },
        });
        const { resolveLockPageAccess } = await import('../../app/core/lock-page/access');

        await expect(resolveLockPageAccess()).resolves.toMatchObject({
            allowed: false,
            reason: 'session-error',
            errorMessage: 'Session unavailable',
        });
    });

    // Errors are local to a composable caller. A failure must not validate the
    // shared stale cache for the next caller, including SSR's nonthrowing errors.
    it.each(['rejection', 'error-ref'])('revalidates after a %s instead of admitting stale cache in another caller', async (failure) => {
        const data = { value: { session: createSession() as SessionContext | null, appAccessAllowed: true } };
        const firstError = { value: null as Error | null };
        const firstRefresh = async () => {
            if (failure === 'rejection') throw new Error('Session unavailable');
            firstError.value = new Error('Session unavailable');
        };
        useSessionContextMock.mockReturnValueOnce({
            data, pending: { value: false }, error: firstError, refresh: firstRefresh,
        }).mockReturnValueOnce({
            data, pending: { value: false }, error: { value: null },
            refresh: async () => {
                data.value = { session: null, appAccessAllowed: false };
                return data.value;
            },
        });
        const { resolveLockPageAccess } = await import('../../app/core/lock-page/access');

        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false, reason: 'session-error' });
        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false, reason: 'unauthenticated' });
    });

    it('does not validate the stale shared session after an uncommitted response', async () => {
        const stale = { session: createSession(), appAccessAllowed: true };
        const signedOut = { session: null, appAccessAllowed: false };
        const refresh = vi.fn().mockResolvedValue(signedOut);
        useSessionContextMock.mockReturnValue({
            data: { value: stale }, pending: { value: false }, error: { value: null }, refresh,
        });
        const { resolveLockPageAccess } = await import('../../app/core/lock-page/access');
        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false });
        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false });
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('denies authenticated sessions when app access is denied after refresh', async () => {
        const payload = { session: createSession(), appAccessAllowed: false };
        const refresh = vi.fn().mockResolvedValue(payload);
        useSessionContextMock.mockReturnValue({
            data: { value: payload },
            pending: { value: false },
            error: { value: null },
            refresh,
        });

        const { resolveLockPageAccess } = await import(
            '../../app/core/lock-page/access'
        );

        await expect(resolveLockPageAccess()).resolves.toMatchObject({
            allowed: false,
            reason: 'forbidden',
        });
    });
});
