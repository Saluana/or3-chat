import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, defineComponent, h, onServerPrefetch, ref, shallowRef, watchEffect, type Ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import type { SessionPayload } from '../useSessionContext';

vi.mock('nuxt/app', () => ({
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }),
    useState: () => ref(null),
    useFetch: vi.fn(),
}));

type Bind = (
    source: Ref<SessionPayload | null>,
    settled: Promise<void>,
    state: Ref<SessionPayload | null>,
    validated: Ref<boolean>,
) => unknown;

const signedOut: SessionPayload = { session: null, appAccessAllowed: false };

/**
 * Render like Nuxt does: the session check is still in flight when component
 * setup binds it, and resolves while the renderer awaits server prefetches or
 * an async setup (welcome.vue awaits resolveLockPageAccess()).
 */
async function renderSessionCheck(bind: Bind, asyncSetup = false) {
    const source = shallowRef<SessionPayload | null>(null);
    const state = ref<SessionPayload | null>(null);
    const validated = ref(false);
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => {
        finish = () => {
            source.value = signedOut;
            resolve();
        };
    });
    const resolveLater = () => {
        setTimeout(finish, 5);
        return settled;
    };
    const app = createSSRApp(defineComponent(asyncSetup
        ? {
            async setup() {
                bind(source, settled, state, validated);
                await resolveLater();
                return () => h('main');
            },
        }
        : {
            setup() {
                bind(source, settled, state, validated);
                onServerPrefetch(resolveLater);
                return () => h('main');
            },
        }));
    await renderToString(app);
    return { state: state.value, validated: validated.value };
}

describe('SSR session payload', () => {
    it('documents the Vue SSR pitfall: a watchEffect never sees a later session check', async () => {
        const viaWatchEffect: Bind = (source, _settled, state, validated) => watchEffect(() => {
            if (source.value) {
                state.value = source.value;
                validated.value = true;
            }
        });
        // Vue stops this watcher after its first run during server setup.
        expect(await renderSessionCheck(viaWatchEffect)).toEqual({ state: null, validated: false });
    });

    it.each([false, true])('serializes the payload and validation marker once the check resolves (async setup: %s)', async (asyncSetup) => {
        const { syncSsrSessionPayload } = await import('../useSessionContext');
        expect(await renderSessionCheck(syncSsrSessionPayload, asyncSetup)).toEqual({ state: signedOut, validated: true });
    });

    it('commits a cached check immediately and leaves a failed check unvalidated', async () => {
        const { syncSsrSessionPayload } = await import('../useSessionContext');
        const state = ref<SessionPayload | null>(null);
        const validated = ref(false);
        syncSsrSessionPayload(shallowRef(signedOut), new Promise(() => {}), state, validated);
        expect(state.value).toEqual(signedOut);
        expect(validated.value).toBe(true);

        const failedState = ref<SessionPayload | null>(null);
        const failedMarker = ref(false);
        const failed = shallowRef<SessionPayload | null>(null);
        syncSsrSessionPayload(failed, Promise.reject(new Error('session check failed')), failedState, failedMarker);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(failedState.value).toBeNull();
        expect(failedMarker.value).toBe(false);
    });

    it('commits again after a server refresh replaces the payload', async () => {
        const { syncSsrSessionPayload } = await import('../useSessionContext');
        const source = shallowRef<SessionPayload | null>(signedOut);
        const state = ref<SessionPayload | null>(null);
        const validated = ref(false);
        syncSsrSessionPayload(source, Promise.resolve(), state, validated);
        const signedIn = {
            session: { authenticated: true, user: { id: 'user-1' }, workspace: { id: 'workspace-1' } },
            appAccessAllowed: true,
        } as unknown as SessionPayload;
        source.value = signedIn;
        expect(state.value).toEqual(signedIn);
    });
});
