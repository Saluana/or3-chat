import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const hydrating = vi.hoisted(() => ({ value: true }));
const refresh = vi.fn();
const data = ref<unknown>(null);
const error = ref<Error | null>(null);
const pending = ref(false);

vi.mock('#imports', async () => {
    const { ref: createRef } = await import('vue');
    const states = new Map<string, unknown>();
    return {
        useState: (key: string, init?: () => unknown) => {
            if (!states.has(key)) states.set(key, createRef(init?.()));
            return states.get(key);
        },
        useNuxtApp: () => ({}),
        useRuntimeConfig: () => ({ public: {} }),
    };
});
vi.mock('~/utils/boot-session', () => ({ isHydratingSsrSession: () => hydrating.value }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data, error, pending, refresh }),
}));
vi.mock('~/composables/auth/offline-workspace', () => ({
    canUseOfflineWorkspaceDb: () => true,
    useOfflineWorkspace: () => ref(null),
}));
vi.mock('~/core/lock-page/runtime', async (importOriginal) => ({
    ...await importOriginal<typeof import('~/core/lock-page/runtime')>(),
    useLockPageRuntimeConfig: () => ({
        ssrAuthEnabled: true, enabled: true, adapter: 'default', route: '/welcome',
        adminBasePath: '/admin', guestAccessEnabled: false, authProvider: 'basic-auth',
    }),
}));

describe('lock page access during hydration', () => {
    beforeEach(() => {
        vi.resetModules();
        hydrating.value = true;
        refresh.mockReset().mockResolvedValue({ session: null, appAccessAllowed: false });
        data.value = { session: null, appAccessAllowed: false };
        error.value = null;
        pending.value = false;
    });

    it('renders from the server session check without repeating it', async () => {
        // A pending background validation must not hold the sign-in page either.
        pending.value = true;
        const { resolveLockPageAccess } = await import('../access');
        await expect(resolveLockPageAccess()).resolves.toMatchObject({ allowed: false, reason: 'unauthenticated' });
        expect(refresh).not.toHaveBeenCalled();
    });

    it('checks again once hydration is over or the hydrated check failed', async () => {
        const { resolveLockPageAccess } = await import('../access');
        hydrating.value = false;
        await resolveLockPageAccess();
        expect(refresh).toHaveBeenCalledOnce();
        hydrating.value = true;
        error.value = new Error('unavailable');
        await resolveLockPageAccess();
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('evaluates a payload committed by background validation without a request', async () => {
        const { evaluateCachedLockPageAccess } = await import('../access');
        expect(evaluateCachedLockPageAccess().allowed).toBe(false);
        data.value = {
            session: { authenticated: true, user: { id: 'person' }, workspace: { id: 'space' } },
            appAccessAllowed: true,
        };
        expect(evaluateCachedLockPageAccess()).toMatchObject({ allowed: true, reason: 'authenticated' });
        expect(refresh).not.toHaveBeenCalled();
    });
});
