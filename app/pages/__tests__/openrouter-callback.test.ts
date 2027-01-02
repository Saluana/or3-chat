import { createHash } from 'node:crypto';
import { onBeforeUnmount, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const revision = ref(0);
const mocks = vi.hoisted(() => ({
    owner: 'account-a', provider: 'basic-auth', sessionRefresh: vi.fn(),
    remote: false, finishRemote: vi.fn(), cloud: false, connected: { value: false }, refresh: vi.fn(), replace: vi.fn(),
    toast: vi.fn(), exchange: vi.fn(), persist: vi.fn(), query: {} as Record<string, string>,
}));
vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: mocks.cloud, authProvider: mocks.remote ? 'mac-remote' : 'basic-auth' } }),
    useToast: () => ({ add: mocks.toast }),
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: { authenticated: true, provider: mocks.provider, user: { id: mocks.owner } } } } }),
    getCachedSessionContext: () => mocks.owner ? { authenticated: true, provider: mocks.provider, user: { id: mocks.owner } } : null,
    refreshCachedSessionContext: mocks.sessionRefresh,
}));
vi.mock('~/core/auth/useUserApiKey', () => ({
    useUserApiKey: () => ({ connected: mocks.connected, statusRevision: revision }),
    finishRemoteOpenRouter: mocks.finishRemote, persistUserApiKey: mocks.persist, refreshOpenRouterConnection: mocks.refresh, disconnectOpenRouterConnection: vi.fn(),
}));
vi.mock('~/core/auth/openrouter-auth', () => ({ exchangeOpenRouterCode: mocks.exchange }));

vi.mock('~/utils/remote-access', () => ({ isRemoteAccess: () => mocks.remote, isRemoteMember: () => false }));

import Callback from '../openrouter-callback.vue';
import { useOpenRouterAuth } from '~/core/auth/useOpenrouter';
let capture: typeof import('~/plugins/openrouter-capture.client').default;

const wrappers: VueWrapper[] = [];
async function beginFlow() {
    const originalWindow = window;
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { origin: originalWindow.location.origin, assign } });
    try { await useOpenRouterAuth().startLogin(); }
    finally { vi.stubGlobal('window', originalWindow); }
    return new URL(assign.mock.calls[0]![0] as string);
}
function land(state: string, code = 'returned-code') {
    window.history.replaceState(null, '', `/openrouter-callback?code=${code}&state=${state}`);
    (capture as unknown as () => void)();
}
async function showCallback() {
    const wrapper = mount(Callback, { global: { config: { errorHandler: vi.fn() } } });
    wrappers.push(wrapper);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10);
    await flushPromises();
    return wrapper;
}

beforeEach(async () => {
    sessionStorage.clear(); localStorage.clear();
    vi.useFakeTimers();
    mocks.query = {};
    mocks.owner = 'account-a';
    mocks.provider = 'basic-auth';
    mocks.sessionRefresh.mockReset().mockResolvedValue(undefined);
    mocks.cloud = mocks.remote = false;
    mocks.finishRemote.mockReset();
    mocks.connected.value = false;
    mocks.refresh.mockReset().mockResolvedValue(undefined);
    mocks.replace.mockReset().mockResolvedValue(undefined);
    mocks.persist.mockReset().mockResolvedValue(undefined);
    mocks.exchange.mockReset().mockResolvedValue({ ok: true, status: 200, userKey: 'sk-or-fixture-key-only' });
    mocks.toast.mockClear();
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin);
    vi.stubGlobal('onBeforeUnmount', onBeforeUnmount);
    vi.stubGlobal('useIcon', (name: string) => name);
    vi.stubGlobal('useRuntimeConfig', () => ({ public: { ssrAuthEnabled: mocks.cloud, authProvider: mocks.remote ? 'mac-remote' : 'basic-auth' } }));
    vi.stubGlobal('useRoute', () => ({ query: mocks.query }));
    vi.stubGlobal('useRouter', () => ({ replace: mocks.replace }));
    capture = (await import('~/plugins/openrouter-capture.client')).default;
});
afterEach(() => {
    wrappers.splice(0).forEach(wrapper => wrapper.unmount());
    vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('paired Mac OpenRouter callback', () => {
    beforeEach(() => { mocks.cloud = mocks.remote = true; });

    it('starts OAuth on the paired origin and sends the matching code to the Mac only once', async () => {
        const url = await beginFlow();
        expect(url.origin + url.pathname).toBe('https://openrouter.ai/auth');
        expect(url.searchParams.get('callback_url')).toBe(window.location.origin + '/openrouter-callback');
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        land(url.searchParams.get('state')!);
        await showCallback();
        expect(mocks.finishRemote).toHaveBeenCalledWith('["basic-auth","account-a"]', 'returned-code', expect.stringMatching(/^[a-f0-9]{128}$/));
        expect(createHash('sha256').update(mocks.finishRemote.mock.calls[0]![2]).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
        expect(mocks.replace).toHaveBeenCalledWith('/');
        await showCallback();
        expect(mocks.finishRemote).toHaveBeenCalledOnce();
        expect(mocks.exchange).not.toHaveBeenCalled();
        expect(mocks.persist).not.toHaveBeenCalled();
    });

    it.each(['expired', 'account', 'state'])('rejects a mismatched or stale remote callback (%s)', async reason => {
        const url = await beginFlow();
        land(reason === 'state' ? 'wrong-state' : url.searchParams.get('state')!);
        if (reason === 'account') mocks.owner = 'account-b';
        if (reason === 'expired') vi.advanceTimersByTime(601_000);
        await showCallback();
        expect(mocks.finishRemote).not.toHaveBeenCalled();
        expect(mocks.exchange).not.toHaveBeenCalled();
        expect(mocks.replace).not.toHaveBeenCalled();
    });
});

describe('signed-in OpenRouter callback', () => {
    beforeEach(() => {
        mocks.cloud = true;
        mocks.connected.value = true;
        mocks.query = { connection: 'connected' };
    });

    it('returns directly to chat after checking the account connection', async () => {
        const wrapper = await showCallback();
        expect(mocks.refresh).toHaveBeenCalledOnce();
        expect(mocks.replace).toHaveBeenCalledWith('/');
        expect(wrapper.text()).toContain('Login complete');
        expect(mocks.exchange).not.toHaveBeenCalled();
    });

    it('refreshes an uninitialized OR3 session before checking status', async () => {
        mocks.owner = '';
        mocks.sessionRefresh.mockImplementationOnce(async () => { mocks.owner = 'account-a'; });
        await showCallback();
        expect(mocks.sessionRefresh).toHaveBeenCalledOnce();
        expect(mocks.refresh).toHaveBeenCalledOnce();
        expect(mocks.replace).toHaveBeenCalledWith('/');
    });

    it('explains how to recover a signed-out session and revalidates on a manual check', async () => {
        mocks.owner = '';
        const wrapper = await showCallback();
        expect(wrapper.text()).toContain('sign in with the same OR3 account');
        expect(mocks.refresh).not.toHaveBeenCalled();
        expect(mocks.replace).not.toHaveBeenCalled();
        mocks.sessionRefresh.mockImplementationOnce(async () => { mocks.owner = 'account-a'; });
        await wrapper.findAll('button').find(button => button.text() === 'Check again')!.trigger('click');
        await flushPromises();
        expect(mocks.sessionRefresh).toHaveBeenCalledTimes(2);
        expect(mocks.replace).toHaveBeenCalledWith('/');
    });

    it('waits for a fresh successful status after a failed check even if already connected', async () => {
        mocks.refresh.mockRejectedValueOnce(new Error('offline'));
        const wrapper = await showCallback();
        expect(mocks.replace).not.toHaveBeenCalled();
        revision.value++;
        await flushPromises();
        expect(mocks.replace).toHaveBeenCalledWith('/');
        expect(wrapper.text()).toContain('Login complete');
    });

    it.each(['owner', 'provider'] as const)('rejects a later status or retry from a different %s', async field => {
        mocks.refresh.mockRejectedValueOnce(new Error('offline'));
        const wrapper = await showCallback();
        mocks[field] = 'different';
        revision.value++;
        await flushPromises();
        await wrapper.findAll('button').find(button => button.text() === 'Check again')!.trigger('click');
        await flushPromises();
        expect(mocks.sessionRefresh).toHaveBeenCalledOnce();
        expect(mocks.refresh).toHaveBeenCalledOnce();
        expect(mocks.replace).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain('sign in with the same OR3 account');
    });

    it.each(['failed', 'incomplete', 'unknown', 'missing'])('does not use an existing key to confirm a %s outcome', async outcome => {
        mocks.query = outcome === 'missing' ? {} : { connection: outcome };
        const wrapper = await showCallback();
        revision.value++;
        await flushPromises();
        expect(mocks.refresh).not.toHaveBeenCalled();
        expect(mocks.replace).not.toHaveBeenCalled();
        if (outcome === 'failed') expect(wrapper.text()).toContain('could not be saved');
        else if (outcome === 'incomplete') expect(wrapper.text()).toContain('No key was saved');
        else {
            expect(wrapper.text()).toContain('could not be verified');
            expect(wrapper.text()).not.toContain('Try again');
        }
    });

    it.each(['offline', 'disconnected'])('rechecks status without another login when %s', async reason => {
        if (reason === 'offline') mocks.refresh.mockRejectedValueOnce(new Error('offline'));
        else mocks.connected.value = false;
        const wrapper = await showCallback();
        expect(mocks.replace).not.toHaveBeenCalled();
        expect(wrapper.text()).not.toContain('could not be saved');
        expect(wrapper.text()).not.toContain('Try again');
        mocks.connected.value = true;
        await wrapper.findAll('button').find(button => button.text() === 'Check again')!.trigger('click');
        await flushPromises();
        expect(mocks.refresh).toHaveBeenCalledTimes(2);
        expect(mocks.replace).toHaveBeenCalledWith('/');
        expect(mocks.exchange).not.toHaveBeenCalled();
    });

    it('falls back to document navigation if the router throws after confirmation', async () => {
        mocks.replace.mockRejectedValueOnce(new Error('router unavailable'));
        const replace = vi.fn();
        vi.stubGlobal('window', { location: { replace } });
        const wrapper = await showCallback();
        expect(replace).toHaveBeenCalledWith('/');
        expect(wrapper.text()).toContain('Login complete');
        expect(wrapper.text()).not.toContain('could not be saved');
    });

    it('keeps Continue available if navigation is stopped after confirmation', async () => {
        mocks.replace.mockResolvedValueOnce(new Error('navigation aborted'));
        const wrapper = await showCallback();
        expect(wrapper.text()).toContain('Login complete');
        await wrapper.findAll('button').find(button => button.text() === 'Continue')!.trigger('click');
        expect(mocks.replace).toHaveBeenCalledTimes(2);
        expect(mocks.refresh).toHaveBeenCalledOnce();
    });
});

describe('OpenRouter callback attempt ownership', () => {
    it('removes only the old callback cache without blocking capture on denial', async () => {
        const flow = await beginFlow();
        const drop = vi.fn().mockRejectedValue(new Error('Cache storage unavailable'));
        vi.stubGlobal('caches', { delete: drop });
        land(flow.searchParams.get('state')!);
        expect(drop.mock.calls).toEqual([['openrouter-callback-pages']]);
        expect(window.location.search).toBe('');
        expect((await showCallback()).text()).toContain('Login complete');
    });

    it('finishes the captured callback after its query parameters have been removed', async () => {
        const flow = await beginFlow();
        land(flow.searchParams.get('state')!);
        expect(window.location.search).toBe('');
        const wrapper = await showCallback();

        expect(mocks.persist).toHaveBeenCalledWith('sk-or-fixture-key-only');
        expect(wrapper.text()).toContain('Login complete');
        const verifier = mocks.exchange.mock.calls[0]![0].verifier as string;
        expect(createHash('sha256').update(verifier).digest('base64url')).toBe(flow.searchParams.get('code_challenge'));
        expect(localStorage.getItem('openrouter_code_verifier')).toBeNull();
        expect(localStorage.getItem('openrouter_auth_code')).toBeNull();
    });

    it('keeps returned state separate from the expected state during early capture', async () => {
        await beginFlow();
        land('different-returned-state');
        mocks.query = { code: 'returned-code', state: 'different-returned-state' };
        const wrapper = await showCallback();

        expect(mocks.exchange).not.toHaveBeenCalled();
        expect(mocks.persist).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain('This connection attempt could not be verified');
    });

    it('offers recovery when tab storage access is denied on return or retry', async () => {
        const flow = await beginFlow();
        const state = flow.searchParams.get('state')!;
        vi.spyOn(globalThis, 'sessionStorage', 'get').mockImplementation(() => {
            throw new DOMException('Storage denied', 'SecurityError');
        });
        land(state);
        mocks.query = { code: 'returned-code', state };
        const wrapper = await showCallback();

        expect(wrapper.text()).toContain('OpenRouter connection not completed');
        expect(wrapper.find('[aria-busy]').attributes('aria-busy')).toBe('false');
        await wrapper.findAll('button').find(button => button.text() === 'Try again')!.trigger('click');
        await vi.waitFor(() => expect(wrapper.find('[aria-busy]').attributes('aria-busy')).toBe('false'));
        expect(wrapper.text()).toContain('Could not start the connection again');
        expect(mocks.exchange).not.toHaveBeenCalled();
    });

    it('does not replay a used code when marker cleanup is denied', async () => {
        const flow = await beginFlow(); land(flow.searchParams.get('state')!);
        vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
            throw new DOMException('Cleanup denied', 'SecurityError');
        });
        const first = await showCallback();
        expect(first.text()).toContain('Login complete');
        const second = await showCallback();
        expect(second.text()).toContain('OpenRouter connection not completed');
        expect(mocks.exchange).toHaveBeenCalledTimes(1);
        expect(mocks.persist).toHaveBeenCalledTimes(1);
    });

    it('starts a fresh authorization after a transient exchange failure', async () => {
        mocks.exchange.mockResolvedValueOnce({ ok: false, status: 503, reason: 'bad-response', errorCode: 'ERR_NETWORK' });
        const original = await beginFlow(); land(original.searchParams.get('state')!);
        const wrapper = await showCallback();
        expect(wrapper.text()).toContain('The connection could not be completed');
        const originalWindow = window;
        const assign = vi.fn();
        vi.stubGlobal('window', { location: { origin: originalWindow.location.origin, assign },
            MouseEvent: originalWindow.MouseEvent, Event: originalWindow.Event });
        try {
            await wrapper.findAll('button').find(button => button.text() === 'Try again')!.trigger('click');
            await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
            const next = new URL(assign.mock.calls[0]![0] as string);
            expect(next.searchParams.get('state')).not.toBe(original.searchParams.get('state'));
            expect(mocks.exchange).toHaveBeenCalledTimes(1);
            expect(mocks.persist).not.toHaveBeenCalled();
        } finally { vi.stubGlobal('window', originalWindow); }
    });

    it('does not save an older exchange or clear a newer tab attempt', async () => {
        let finish!: (value: unknown) => void;
        mocks.exchange.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const first = await beginFlow(); land(first.searchParams.get('state')!);
        const wrapper = await showCallback();
        const next = await beginFlow();
        finish({ ok: true, status: 200, userKey: 'sk-or-old-attempt-key' });
        await flushPromises();

        expect(mocks.persist).not.toHaveBeenCalled();
        expect(wrapper.text()).toContain('A newer connection attempt has started');
        expect(JSON.parse(sessionStorage.getItem('openrouter_code_verifier')!).state).toBe(next.searchParams.get('state'));
    });

    it.each(['session', 'local'] as const)('finishes a legacy %s attempt without clearing another tab’s newer markers', async storage => {
        const source = storage === 'session' ? sessionStorage : localStorage;
        source.setItem('openrouter_code_verifier', 'legacy-verifier'); source.setItem('openrouter_state', 'legacy-state');
        land('legacy-state');
        localStorage.setItem('openrouter_state', 'other-tab-state');
        localStorage.setItem('openrouter_code_verifier', 'other-tab-verifier');
        const wrapper = await showCallback();

        expect(wrapper.text()).toContain('Login complete');
        expect(mocks.exchange).toHaveBeenCalledWith(expect.objectContaining({ code: 'returned-code', verifier: 'legacy-verifier' }));
        expect(localStorage.getItem('openrouter_state')).toBe('other-tab-state');
        expect(localStorage.getItem('openrouter_code_verifier')).toBe('other-tab-verifier');
    });
});
