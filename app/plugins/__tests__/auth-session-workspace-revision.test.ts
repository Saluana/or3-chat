import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref, type EffectScope } from 'vue';
import { ACTIVE_WORKSPACE_REVISION_STORAGE_KEY } from '~/composables/workspace/activeWorkspaceRevision';

const sessionState = ref({
    session: {
        authenticated: true,
        workspace: { id: 'workspace-a' },
        authorizationRevision: 1,
    } as null | {
        authenticated: boolean;
        workspace: { id: string };
        authorizationRevision: number;
        expiresAt?: string;
    },
});
const sessionRefreshMock = vi.fn();
const addToastMock = vi.fn<(toast: {
    title: string;
    description: string;
    actions: { onClick: () => void }[];
}) => void>();
const refreshWorkspaceRevisionMock = vi.fn();
const reloadNuxtAppMock = vi.fn();
const confirmClientSignedOutMock = vi.fn(async () => false);

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({
        data: sessionState,
        refresh: sessionRefreshMock,
    }),
}));

vi.mock('~/composables/auth/confirmClientSignedOut', () => ({
    confirmClientSignedOut: confirmClientSignedOutMock,
}));

vi.mock('~/composables/workspace/useWorkspaceManagerSession', () => ({
    useWorkspaceManagerSession: () => ({
        refreshSessionForActiveWorkspaceRevision: refreshWorkspaceRevisionMock,
    }),
}));

describe('auth session cross-tab workspace refresh', () => {
    let scope: EffectScope;
    let renew: () => Promise<void> | undefined;
    let listeners: Array<[EventTarget, string, EventListenerOrEventListenerObject]>;
    afterEach(() => {
        scope.stop();
        for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
    beforeEach(() => {
        vi.resetModules();
        scope = effectScope();
        listeners = [];
        const addListener = window.addEventListener.bind(window);
        vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
            if (listener) listeners.push([window, type, listener]);
            addListener(type, listener, options);
        });
        const addDocumentListener = document.addEventListener.bind(document);
        vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
            if (listener) listeners.push([document, type, listener]);
            addDocumentListener(type, listener, options);
        });
        sessionRefreshMock.mockReset();
        confirmClientSignedOutMock.mockReset().mockResolvedValue(false);
        refreshWorkspaceRevisionMock.mockReset().mockImplementation(async (revision) => {
            sessionState.value.session = {
                authenticated: true,
                workspace: { id: revision.workspaceId },
                authorizationRevision: revision.authorizationRevision ?? 1,
            };
            return true;
        });
        reloadNuxtAppMock.mockReset();
        sessionState.value.session = {
            authenticated: true,
            workspace: { id: 'workspace-a' },
            authorizationRevision: 1,
        };
        (globalThis as any).defineNuxtPlugin = (plugin: (app: unknown) => unknown) => scope.run(() => plugin({
            vueApp: { provide: (_: unknown, value: typeof renew) => { renew = value; }, onUnmount: vi.fn() },
        }));
        (globalThis as any).useRuntimeConfig = () => ({
            public: { ssrAuthEnabled: true },
        });
        (globalThis as any).reloadNuxtApp = reloadNuxtAppMock;
        addToastMock.mockReset();
        vi.stubGlobal('useToast', () => ({ add: addToastMock, remove: vi.fn() }));
    });

    it('applies a newer storage revision and ignores an older one', async () => {
        await import('../11.auth-session-refresh.client');

        const newer = {
            revision: 2,
            actorId: 'tab-b',
            workspaceId: 'workspace-b',
            phase: 'committed',
            authorizationRevision: 2,
        } as const;
        window.dispatchEvent(
            new StorageEvent('storage', {
                key: ACTIVE_WORKSPACE_REVISION_STORAGE_KEY,
                newValue: JSON.stringify(newer),
            })
        );
        await vi.waitFor(() => {
            expect(refreshWorkspaceRevisionMock).toHaveBeenCalledWith(newer);
        });
        expect(reloadNuxtAppMock).toHaveBeenCalledWith({ ttl: 500 });
        expect(sessionState.value.session?.workspace.id).toBe('workspace-b');

        window.dispatchEvent(
            new StorageEvent('storage', {
                key: ACTIVE_WORKSPACE_REVISION_STORAGE_KEY,
                newValue: JSON.stringify({
                    revision: 1,
                    actorId: 'tab-a',
                    workspaceId: 'workspace-a',
                    phase: 'committed',
                    authorizationRevision: 1,
                }),
            })
        );
        await Promise.resolve();

        expect(refreshWorkspaceRevisionMock).toHaveBeenCalledTimes(1);
        expect(sessionState.value.session?.workspace.id).toBe('workspace-b');
    });

    it('does not reload on auth flip to signed-out when confirmation fails', async () => {
        sessionRefreshMock.mockImplementation(async ({ shouldCommit } = {}) => {
            const signedOut = { session: null };
            if (await shouldCommit?.(signedOut)) sessionState.value = signedOut;
            return signedOut;
        });
        confirmClientSignedOutMock.mockResolvedValue(false);

        await import('../11.auth-session-refresh.client');
        window.dispatchEvent(new CustomEvent('or3:auth-session-changed'));

        await vi.waitFor(() => {
            expect(sessionRefreshMock).toHaveBeenCalled();
        });
        expect(confirmClientSignedOutMock).toHaveBeenCalled();
        expect(sessionState.value.session?.authenticated).toBe(true);
        expect(reloadNuxtAppMock).not.toHaveBeenCalled();
    });

    it('reloads on auth flip to signed-out when confirmation succeeds', async () => {
        sessionRefreshMock.mockImplementation(async ({ shouldCommit } = {}) => {
            const signedOut = { session: null };
            if (await shouldCommit?.(signedOut)) sessionState.value = signedOut;
            return sessionState.value;
        });
        confirmClientSignedOutMock.mockResolvedValue(true);
        const key = 'or3.plugin.example.secret.credential';
        localStorage.setItem(key, 'former account');
        const credentialAtReload = vi.fn(() => localStorage.getItem(key));
        reloadNuxtAppMock.mockImplementation(credentialAtReload);

        await import('../11.auth-session-refresh.client');
        window.dispatchEvent(new CustomEvent('or3:auth-session-changed'));

        await vi.waitFor(() => {
            expect(reloadNuxtAppMock).toHaveBeenCalledWith({ ttl: 500 });
            expect(sessionState.value.session).toBeNull();
            expect(credentialAtReload).toHaveReturnedWith(null);
        });
    });

    it('automatically retries a throttled account at the deadline without a toast or reload', async () => {
        vi.useFakeTimers();
        sessionRefreshMock.mockRejectedValueOnce(Object.assign(new Error('rate limited'), {
            status: 429,
            response: new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
        }));
        sessionRefreshMock.mockImplementationOnce(() => new Promise(() => {}));
        await import('../11.auth-session-refresh.client');
        window.dispatchEvent(new Event('or3:auth-session-changed'));
        await vi.advanceTimersByTimeAsync(0);

        expect(addToastMock).not.toHaveBeenCalled();
        expect(reloadNuxtAppMock).not.toHaveBeenCalled();
        expect(sessionState.value.session?.workspace.id).toBe('workspace-a');
        await vi.advanceTimersByTimeAsync(6_999);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        window.dispatchEvent(new Event('or3:sync-session-invalid'));
        expect(sessionRefreshMock).toHaveBeenCalledTimes(2);
    });

    it('coalesces overlapping normal refresh signals while the server check is pending', async () => {
        vi.useFakeTimers();
        let finish!: () => void;
        sessionRefreshMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
        await import('../11.auth-session-refresh.client');
        window.dispatchEvent(new Event('or3:sync-session-invalid'));
        window.dispatchEvent(new Event('or3:sync-session-invalid'));
        await vi.advanceTimersByTimeAsync(0);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
    });

    it('commits an account switch in the same workspace before reloading', async () => {
        const previous = { ...sessionState.value.session!, user: { id: 'former' } };
        sessionState.value.session = previous;
        const replacement = { session: { ...previous, user: { id: 'new-owner' } } };
        sessionRefreshMock.mockImplementation(async ({ shouldCommit }) => {
            if (await shouldCommit(replacement)) sessionState.value = replacement;
            return replacement;
        });
        const sessionAtReload = vi.fn(() => sessionState.value);
        reloadNuxtAppMock.mockImplementation(sessionAtReload);

        await import('../11.auth-session-refresh.client');
        window.dispatchEvent(new Event('or3:auth-session-changed'));

        await vi.waitFor(() => expect(sessionAtReload).toHaveReturnedWith(replacement));
    });

    // Failure inventory: idle expiry, background timer suspension, failed renewal,
    // signed-out sessions, and renewal that returns the same expiry (no retry loop).
    it('renews an idle session at expiry and schedules the renewed session', async () => {
        vi.useFakeTimers();
        const expiresAt = Date.now() + 1_000;
        sessionState.value.session!.expiresAt = new Date(expiresAt).toISOString();
        sessionRefreshMock.mockImplementation(async () => {
            sessionState.value.session!.expiresAt = new Date(Date.now() + 60_000).toISOString();
        });
        await import('../11.auth-session-refresh.client');
        await vi.advanceTimersByTimeAsync(1_001);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
        expect(reloadNuxtAppMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_001);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(2);
    });

    it('retries an expired session on focus after a failed idle renewal', async () => {
        vi.useFakeTimers();
        sessionState.value.session!.expiresAt = new Date(Date.now() + 1_000).toISOString();
        sessionRefreshMock.mockRejectedValueOnce(new Error('offline'));
        await import('../11.auth-session-refresh.client');
        await vi.advanceTimersByTimeAsync(1_001);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        expect(sessionRefreshMock).toHaveBeenCalledTimes(2);
    });

    it('joins expired Files and media reads to one renewal and skips fresh sessions', async () => {
        vi.useFakeTimers();
        sessionState.value.session!.expiresAt = new Date(Date.now() + 500).toISOString();
        const check = Promise.withResolvers<void>();
        sessionRefreshMock.mockReturnValueOnce(check.promise);
        await import('../11.auth-session-refresh.client');
        expect(renew()).toBeUndefined();
        vi.setSystemTime(Date.now() + 1_000);
        const loading = renew();
        expect(loading).toBeDefined();
        expect(renew()).toBe(loading);
        window.dispatchEvent(new Event('online'));
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
        sessionState.value.session!.expiresAt = new Date(Date.now() + 60_000).toISOString();
        check.resolve();
        await loading;
        expect(renew()).toBeUndefined();
        expect(reloadNuxtAppMock).not.toHaveBeenCalled();
    });

    it('does not loop when the server returns an unchanged expiry', async () => {
        vi.useFakeTimers();
        sessionState.value.session!.expiresAt = new Date(Date.now() + 1_000).toISOString();
        await import('../11.auth-session-refresh.client');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(sessionRefreshMock).toHaveBeenCalledTimes(1);
    });

    it('cancels idle renewal when the session is signed out', async () => {
        vi.useFakeTimers();
        sessionState.value.session!.expiresAt = new Date(Date.now() + 1_000).toISOString();
        await import('../11.auth-session-refresh.client');
        sessionState.value.session = null;
        await vi.advanceTimersByTimeAsync(1_001);
        window.dispatchEvent(new Event('focus'));
        expect(sessionRefreshMock).not.toHaveBeenCalled();
    });

});
