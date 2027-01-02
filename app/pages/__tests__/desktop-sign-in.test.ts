import { computed, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import DesktopSignIn from '../desktop/sign-in.vue';
import Authorize from '../remote-access/authorize.vue';
import Manage from '../remote-access/manage.vue';
import { forgetOwner, openOwner } from '~/features/remote-access/owner';
import { storeOpenRouterPkceAttempt } from '~/core/auth/openrouter-pkce';
import { useRemoteGate } from '~/features/remote-access/useRemoteGate';
import { remoteRequest, setRemoteTransport } from '~/utils/remote-access';
import { askPasskey, canUsePasskey } from '~~/packages/agent-link/src/secure/passkey';
import { LinkError } from '~~/packages/agent-link/src/contract';
import { MemoryNetwork } from '~~/packages/agent-link/test-kit/memory';
import { workspaceChannel } from '~~/shared/remote-access/workspace';
import { openGuest } from '~/features/remote-access/guest';

vi.mock('~~/packages/agent-link/src/secure/passkey', () => ({ canUsePasskey: vi.fn(), askPasskey: vi.fn() }));
vi.mock('~/utils/remote-access', () => ({ remoteRequest: vi.fn(), setRemoteTransport: vi.fn() }));
vi.mock('~/features/remote-access/owner', () => ({ openOwner: vi.fn(), forgetOwner: vi.fn() }));
vi.mock('~/features/remote-access/guest', () => ({ openGuest: vi.fn(), clearGuest: vi.fn() }));

const cloud = vi.hoisted(() => ({ user: { id: 'u', email: 'reader@example.com' }, refresh: vi.fn() }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: cloud } }, refresh: cloud.refresh }),
}));

const grant = vi.fn();
const challenge = 'a'.repeat(43);
const state = 'b'.repeat(43);
const open = () => mount(DesktopSignIn, {
    global: { stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } } },
});

enableAutoUnmount(afterEach);
beforeEach(() => {
    grant.mockReset().mockResolvedValue({ code: 'example' });
    vi.mocked(remoteRequest).mockReset();
    vi.mocked(openGuest).mockReset();
    vi.mocked(openOwner).mockReset();
    vi.mocked(forgetOwner).mockReset();
    cloud.user.id = 'u';
    Object.entries({
        computed, ref, definePageMeta: vi.fn(), useHead: vi.fn(), useIcon: (name: string) => name,
        useRoute: () => ({ query: { challenge, state } }),
        useRuntimeConfig: () => ({ public: { branding: {}, ssrAuthEnabled: true } }),
        location: { href: '', hash: '', reload: vi.fn(), replace: vi.fn() }, $fetch: grant,
        history: { replaceState: vi.fn() },
    }).forEach(([name, value]) => vi.stubGlobal(name, value));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('asks first and leaves confirmation of sign-in to the Mac app', async () => {
    const page = open();
    expect(page.get('[data-account]').text()).toContain('reader@example.com');
    expect(grant).not.toHaveBeenCalled();
    await page.get('button').trigger('click');
    await flushPromises();
    expect(grant).toHaveBeenCalledOnce();
    expect(window.location.href).toBe('or3-mac://signed-in?code=example&state=' + state);
    expect(page.get('[role=status]').text()).toContain('start sign-in again from the Mac app');
    expect(page.find('button').exists()).toBe(false);
});

it('lets the person retry when OR3 could not start the handoff', async () => {
    grant.mockRejectedValueOnce({ statusCode: 503 });
    const page = open();
    await page.get('button').trigger('click');
    await flushPromises();
    expect(page.get('button').text()).toBe('Try again');
    expect(window.location.href).toBe('');
    await page.get('button').trigger('click');
    await flushPromises();
    expect(page.get('[role=status]').text()).toContain('Open OR3 to finish signing in.');
});

it('checks the current address before claiming it from a phone without a connected Mac', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        const binding = { origin: null, revision: null, paid: true, address: null };
        const fetch = vi.fn().mockResolvedValueOnce(Response.json(binding))
            .mockResolvedValueOnce(Response.json({ available: true }))
            .mockResolvedValueOnce(Response.json({ ...binding, address: { name: 'my-mac', enabled: true } }));
        vi.stubGlobal('fetch', fetch);
        const page = mount(Manage, { global: { stubs: {
            UIcon: true, UButton: { template: '<button><slot /></button>' },
            UInput: { template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />' },
        } } });
        await flushPromises();
        await page.get('input').setValue('relay');
        await vi.advanceTimersByTimeAsync(400);
        expect(fetch).toHaveBeenCalledTimes(1);
        await page.get('input').setValue('My-Mac');
        await vi.advanceTimersByTimeAsync(400);
        expect(fetch.mock.calls.at(-1)?.[0]).toBe('/api/remote-access/address/check');
        await page.get('form').trigger('submit');
        await flushPromises();
        expect(fetch).toHaveBeenLastCalledWith('/api/remote-access/address', expect.objectContaining({
            headers: expect.objectContaining({ 'x-or3-account-id': 'u' }),
            body: JSON.stringify({ name: 'my-mac', enabled: true }),
        }));
        expect(page.text()).toContain('Reserved for you');
    } finally { vi.useRealTimers(); }
});

it('keeps the request through mandatory sign-in and billing recovery', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 402 }))
        .mockResolvedValueOnce(Response.json({ kind: 'mac' }));
    vi.stubGlobal('fetch', fetch);
    const show = () => mount(Authorize, {
        global: { stubs: { UIcon: true, UButton: { template: '<button><slot /></button>' } } },
    });
    cloud.user.id = '';
    location.hash = '#request=' + challenge;
    const first = show();
    await flushPromises();
    expect(definePageMeta).toHaveBeenCalledWith(expect.objectContaining({ lockPageSignInRequired: true }));
    expect(location.replace).toHaveBeenCalledWith('/welcome?next=%2Fremote-access%2Fauthorize');
    first.unmount();
    location.hash = '';
    cloud.user.id = 'u';
    const returned = show();
    await flushPromises();
    expect(returned.get('[to="/billing"]').text()).toBe('View plans');
    await returned.findAll('button').find(button => button.text() === 'Try again')!.trigger('click');
    await flushPromises();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('/api/remote-access/request?id=' + challenge));
    expect(returned.get('h1').text()).toBe('Enable remote access?');
    fetch.mockResolvedValueOnce(Response.json({ approved: true }));
    await returned.get('button').trigger('click');
    await flushPromises();
    expect(returned.get('h1').text()).toBe('Remote access approved');
    sessionStorage.clear();
});

const host = { mode: 'shared', cloudOrigin: 'https://example.com', hostKey: 'pin', revision: 1 };
const session = { session: { authenticated: true, workspace: { id: 'w' }, user: { id: 'u' } }, appAccessAllowed: true };
const pipe = (closed = new Promise<'lost'>(() => {})) => ({
    closed, send: vi.fn(), close: vi.fn(), messages: { async *[Symbol.asyncIterator]() {} },
});
async function startGate(invite: string | null = null, device: string | null = null) {
    const ready = vi.fn(), cleanup = vi.fn();
    let gate!: ReturnType<typeof useRemoteGate>;
    const wrapper = mount({ setup() {
        gate = useRemoteGate({ invite, device, approval: device ? 'c'.repeat(43) : null }, ready, cleanup);
        return () => null;
    } });
    await flushPromises();
    return { gate, ready, cleanup, wrapper };
}

it.each([false, true])('keeps invitation credentials on the Mac and resumes once (returning %s)', async returning => {
    const first = Promise.withResolvers<'lost'>();
    const fetch = vi.fn(async () => Response.json(host));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(openGuest).mockResolvedValueOnce(pipe(first.promise)).mockResolvedValueOnce(pipe());
    const email = 'member@example.com', code = 'ABCD2345', password = 'local password', newPassword = 'fresh password';
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email, returning }))
        .mockImplementation(async () => Response.json(session));
    const { gate, ready } = await startGate(code);
    expect(gate.email.value).toBe(email);
    expect(gate.signup.value).toBe(!returning);
    expect(ready).not.toHaveBeenCalled();
    gate.password.value = password;
    if (returning) {
        gate.newPassword.value = password;
        await gate.submit();
        expect(gate.problem.value).toContain('different password');
        gate.newPassword.value = newPassword;
    }
    await gate.submit();
    expect(vi.mocked(remoteRequest).mock.calls[2]?.slice(0, 2)).toEqual([
        returning ? 'auth.signin' : 'auth.signup', { email, code, password, ...(returning && { newPassword }) },
    ]);
    first.resolve('lost');
    await flushPromises();
    expect(gate.page.value).toBe('unavailable');
    await gate.connect();
    expect(gate.page.value).toBe('workspace');
    expect(ready).toHaveBeenCalledOnce();
    expect(remoteRequest).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith('/api/remote-access/bootstrap', expect.objectContaining({ method: 'GET', body: undefined }));
});

it('keeps a pending signup across the login deadline without retrying submitted credentials', async () => {
    location.hash = '#signed-out';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    const first = Promise.withResolvers<'lost'>();
    vi.mocked(openGuest).mockResolvedValueOnce(pipe(first.promise)).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null, registrationMode: 'open' }))
        .mockRejectedValueOnce(new Error('Disconnected after send'));
    const { gate } = await startGate();
    gate.signup.value = true;
    gate.email.value = 'new@example.com';
    gate.password.value = 'a new password';
    first.resolve('lost');
    await flushPromises();
    expect(gate.page.value).toBe('member');
    expect(gate.password.value).toBe('a new password');
    expect(openGuest).toHaveBeenCalledOnce();
    await gate.submit();
    expect(openGuest).toHaveBeenCalledTimes(2);
    expect(remoteRequest).toHaveBeenLastCalledWith('auth.signup', { email: 'new@example.com', password: 'a new password' }, expect.anything());
    expect(gate.password.value).toBe('');
    expect(gate.problem.value).toContain('connection closed');
});

it('returns a member OpenRouter callback to member sign-in on an owner-paired browser', async () => {
    storeOpenRouterPkceAttempt({ version: 1, verifier: challenge, state, method: 'S256',
        remote: { owner: 'member', expires: Date.now() + 60_000, member: true } });
    onTestFinished(() => sessionStorage.clear());
    Object.assign(location, { pathname: '/openrouter-callback', search: '?state=' + state });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }));
    const { gate } = await startGate();
    expect(gate.page.value).toBe('member');
    expect(openOwner).not.toHaveBeenCalled();
});

it('keeps member logout on sign-in even with a paired owner and preserves the link at session expiry', async () => {
    const fetch = vi.fn(async () => Response.json(host));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(openGuest).mockImplementation(async () => pipe());
    vi.mocked(openOwner).mockImplementation(async () => pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email: 'member@example.com' }))
        .mockResolvedValueOnce(Response.json(session))
        .mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json(session));
    const member = await startGate('ABCD2345');
    member.gate.password.value = 'new member password';
    await member.gate.submit();
    await member.gate.end();
    expect(member.cleanup).toHaveBeenCalledOnce();
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/#signed-out');
    member.wrapper.unmount();
    location.hash = '#signed-out';
    const signedOut = await startGate();
    expect(signedOut.gate.page.value).toBe('member');
    expect(openOwner).not.toHaveBeenCalled();
    signedOut.wrapper.unmount();
    location.hash = '';
    const owner = await startGate();
    expect(owner.ready).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(Response.json(host)).mockResolvedValueOnce(new Response(null, { status: 403 }));
    await owner.gate.connect();
    expect(history.replaceState).toHaveBeenLastCalledWith(null, '', '/#owner');
    expect(forgetOwner).not.toHaveBeenCalled();
});

it.each([false, true])('keeps the owner flow on a shared Mac after a lost approval reply (cookie %s)', async completed => {
    const id = 'a'.repeat(43);
    const key = 'or3:remote:device-verifier';
    sessionStorage.setItem(key, JSON.stringify({ id, verifier: 'b'.repeat(43) }));
    onTestFinished(() => { sessionStorage.removeItem(key); });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(host))
        .mockRejectedValueOnce(new TypeError('Network changed during exchange'))
        .mockResolvedValueOnce(Response.json(host))
        .mockResolvedValueOnce(completed ? Response.json(host) : new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(openGuest).mockResolvedValueOnce(pipe());
    vi.mocked(openOwner).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(completed ? session : { session: null }));
    const { gate, ready } = await startGate(null, id);
    expect(gate.page.value).toBe('unavailable');
    expect(sessionStorage.getItem(key)).toBeNull();
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
        '/api/remote-access/bootstrap', '/api/remote-access/device/exchange',
        '/api/remote-access/bootstrap', '/api/remote-access/device',
    ]);
    expect(openGuest).not.toHaveBeenCalled();
    expect(gate.page.value).toBe(completed ? 'workspace' : 'private');
    expect(ready).toHaveBeenCalledTimes(completed ? 1 : 0);
});

it('recovers a one-time invitation after a temporary Mac error without replaying credentials', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockImplementation(async () => pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email: 'invited@example.com' }));
    const { gate } = await startGate('ABCD2345');
    expect(gate.page.value).toBe('unavailable');
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(gate.page.value).toBe('member');
    expect(gate.invited.value).toBe(true);
    expect(gate.email.value).toBe('invited@example.com');
    expect(vi.mocked(remoteRequest).mock.calls.map(([op]) => op)).toEqual([
        'session.read', 'auth.invite', 'session.read', 'auth.invite',
    ]);
});

it('keeps a refused invitation out of the retry loop', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const { gate } = await startGate('ABCD2345');
    expect(gate.page.value).toBe('member');
    expect(gate.invited.value).toBe(false);
    expect(gate.problem.value).toContain('no longer valid');
});

it('holds workspace traffic off a replacement pipe until the Mac session is verified', async () => {
    vi.stubGlobal('Blob', (await import('node:buffer')).Blob);
    const transport = await vi.importActual<typeof import('~/utils/remote-access')>('~/utils/remote-access');
    vi.mocked(setRemoteTransport).mockImplementation(transport.setRemoteTransport);
    vi.mocked(remoteRequest).mockImplementation(transport.remoteRequest);
    vi.stubGlobal('location', { origin: 'https://example.com', hash: '' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    const network = new MemoryNetwork();
    const mac = await network.host().start();
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const calls: string[] = [];
    let reads = 0;
    const restored = vi.fn();
    window.addEventListener('or3:remote-workspace-reconnected', restored);
    vi.mocked(openOwner).mockImplementation(async () => {
        const device = await network.device.connect(mac.route, new AbortController().signal);
        const server = (await mac.pipes[Symbol.asyncIterator]().next()).value;
        let verified = false;
        workspaceChannel(server, async (op, body) => {
            await new Response(body).text();
            calls.push(op);
            if (op === 'session.read') {
                if (++reads === 2) {
                    checking.resolve();
                    await resume.promise;
                }
                verified = true;
                return Response.json(session);
            }
            return verified ? Response.json({}) : Response.json({ statusMessage: 'Not signed in' }, { status: 401 });
        });
        return device;
    });
    try {
        const { gate, ready, wrapper } = await startGate();
        await vi.waitFor(() => expect(gate.page.value).toBe('workspace'));
        expect(transport.isRemoteWorkspacePaused()).toBe(false);
        await transport.workspaceFetch('/api/chat/limits?workspaceId=w');
        await transport.workspaceFetch('/api/workspaces/models?workspaceId=w');
        const reconnect = gate.connect();
        await checking.promise;
        expect(transport.isRemoteWorkspacePaused()).toBe(true);
        const pull = () => transport.workspaceFetch('/api/sync/pull', { body: JSON.stringify({ scope: { workspaceId: 'w' } }) });
        await expect(pull()).rejects.toThrow(TypeError);
        expect(calls).toEqual(['session.read', 'chat.limits', 'workspace.models', 'session.read']);
        expect(restored).not.toHaveBeenCalled();
        resume.resolve();
        await reconnect;
        expect(transport.isRemoteWorkspacePaused()).toBe(false);
        expect(restored).toHaveBeenCalledOnce();
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(reads).toBe(3));
        await flushPromises();
        expect(restored).toHaveBeenCalledOnce();
        expect((await pull()).status).toBe(200);
        expect(calls.at(-1)).toBe('sync.pull');
        expect(ready).toHaveBeenCalledOnce();
        wrapper.unmount();
        expect(transport.isRemoteWorkspacePaused()).toBe(true);
    } finally {
        resume.resolve();
        window.removeEventListener('or3:remote-workspace-reconnected', restored);
        transport.setRemoteTransport(null);
        vi.mocked(setRemoteTransport).mockReset();
        await mac.stop();
    }
});

it('waits for a pairing offer without showing an error or requiring another sign-in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openOwner).mockRejectedValueOnce(new LinkError('offer_unavailable')).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const { gate, ready } = await startGate();
    expect(gate.page.value).toBe('waitingForPair');
    expect(gate.problem.value).toBe('');
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
});

it.each([
    ['offer_expired', 'Pair a device', false],
    ['removed', 'Forget this device', true],
    ['blocked', 'incorrect PINs', true],
    ['code_mismatch', 'new code', false],
] as const)('shows a specific recovery action for %s', async (code, guidance, reset) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openOwner).mockRejectedValueOnce(new LinkError(code));
    const { gate } = await startGate();
    expect(gate.problem.value).toContain(guidance);
    expect(gate.needsPairing.value).toBe(reset);
    expect(forgetOwner).not.toHaveBeenCalled();
});

it.each([503, 200])('retries after a sleeping Mac or stale route (%i) without forgetting the pairing', async status => {
    const actual = await vi.importActual<typeof import('~/features/remote-access/owner')>('~/features/remote-access/owner');
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(host))
        .mockResolvedValueOnce(Response.json({ ...host, account: 'owner', expiresAt: Date.now() - 1 }, { status }))
        .mockResolvedValueOnce(Response.json(host))
        .mockResolvedValueOnce(Response.json({ ...host, account: 'owner', expiresAt: Date.now() + 60_000 }));
    vi.stubGlobal('fetch', fetch);
    if (status === 200) vi.mocked(openOwner).mockImplementationOnce(actual.openOwner);
    vi.mocked(openOwner).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const { gate, ready, cleanup } = await startGate();
    expect(gate.page.value).toBe('unavailable');
    expect(gate.needsPairing.value).toBe(false);
    expect(remoteRequest).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
    expect(forgetOwner).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
});

it.each([false, true])('stops retrying a denied Mac session and offers the right recovery (pair again %s)', async pairingRequired => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openOwner).mockImplementation(async () => pipe());
    vi.mocked(remoteRequest).mockImplementation(async () => Response.json({ pairingRequired }, { status: 403 }));
    const { gate, ready } = await startGate();
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(openOwner).toHaveBeenCalledOnce();
    expect(gate.page.value).toBe('unavailable');
    expect(gate.needsPairing.value).toBe(pairingRequired);
    expect(gate.problem.value).toContain(pairingRequired ? 'Forget this device' : 'personal workspace');
    expect(ready).not.toHaveBeenCalled();
    expect(forgetOwner).not.toHaveBeenCalled();
    if (pairingRequired) {
        await gate.forget();
        expect(forgetOwner).toHaveBeenCalledOnce();
    } else {
        vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
        await gate.connect();
        expect(ready).toHaveBeenCalledOnce();
    }
});

async function gateComponent() {
    // jsdom has the dialog element but no modal methods.
    const dialog = HTMLDialogElement.prototype;
    for (const method of ['showModal', 'close'] as const) {
        if (Object.hasOwn(dialog, method)) continue;
        Object.defineProperty(dialog, method, {
            value(this: HTMLDialogElement) { this.open = method === 'showModal'; },
            configurable: true,
        });
        onTestFinished(() => { Reflect.deleteProperty(dialog, method); });
    }
    const { default: RemoteGate } = await import('~/features/remote-access/RemoteGate.vue');
    return RemoteGate;
}

it.each(['wake', 'manual'])('finds member sign-in when a sleeping Mac starts sharing again (%s)', async mode => {
    const RemoteGate = await gateComponent();
    const asleep = { mode: 'private', cloudOrigin: host.cloudOrigin };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(asleep))
        .mockResolvedValueOnce(Response.json(asleep))
        .mockResolvedValueOnce(Response.json(host));
    vi.stubGlobal('fetch', fetch);
    location.hash = '#signed-out';
    vi.mocked(openGuest).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }));
    const gate = mount(RemoteGate, { props: {
        fragment: { invite: null, device: null, approval: null }, ready: vi.fn(), cleanup: vi.fn(), workspaceReady: () => true,
    } });
    await flushPromises();
    expect(gate.text()).toContain('Sign in with OR3');
    const check = async () => {
        if (mode === 'wake') window.dispatchEvent(new Event('online'));
        else await gate.get('[data-check-sharing]').trigger('click');
        await flushPromises();
    };
    await check();
    expect(openGuest).not.toHaveBeenCalled();
    expect(gate.text()).toContain('Sign in with OR3');
    if (mode === 'manual') expect(gate.get('[role=alert]').text()).toContain('Mac is awake');
    await check();
    expect(gate.find('#email').exists()).toBe(true);
    expect(openGuest).toHaveBeenCalledOnce();
    expect(openOwner).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(Array(3).fill('/api/remote-access/bootstrap'));
    expect(remoteRequest).toHaveBeenCalledOnce();
});

it.each([
    { returning: false, enrolled: true }, { returning: true, enrolled: false },
])('recovers a lost invitation confirmation (returning $returning, enrolled $enrolled)', async ({ returning, enrolled }) => {
    const RemoteGate = await gateComponent();
    const reply = Promise.withResolvers<Response>();
    const email = 'invited@example.com';
    const ready = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockImplementation(async () => pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null, registrationMode: 'invite_only' }))
        .mockResolvedValueOnce(Response.json({ email, returning }))
        .mockReturnValueOnce(reply.promise)
        .mockResolvedValueOnce(enrolled ? Response.json(session)
            : Response.json({ clientDiscarded: true, invitationRequired: true }, { status: 403 }));
    const gate = mount(RemoteGate, { attachTo: document.body, props: {
        fragment: { invite: 'ABCD2345', device: null, approval: null }, ready, cleanup: vi.fn(), workspaceReady: () => true,
    } });
    await flushPromises();
    await gate.get('#password').setValue('first password');
    if (returning) await gate.get('#new-password').setValue('updated password');
    await gate.get('form').trigger('submit');
    expect(gate.get<HTMLInputElement>('#password').element.readOnly).toBe(true);
    if (returning) expect(gate.get<HTMLInputElement>('#new-password').element.readOnly).toBe(true);
    reply.reject(new Error('Lost confirmation'));
    await flushPromises();
    expect(gate.get<HTMLInputElement>('#password').element.readOnly).toBe(false);
    expect(remoteRequest).toHaveBeenCalledTimes(3);
    const button = (label: string) => gate.findAll('button').find(item => item.text() === label);
    expect(button('Sign in instead')).toBeDefined();
    await button('Sign in instead')!.trigger('click');
    expect(gate.find('#new-password').exists()).toBe(false);
    expect(gate.get<HTMLInputElement>('#email').element.value).toBe(email);
    expect(gate.get<HTMLInputElement>('#password').element.value).toBe('');
    await button('Use invitation')!.trigger('click');
    expect(gate.find('#new-password').exists()).toBe(returning);
    await button('Sign in instead')!.trigger('click');
    expect(remoteRequest).toHaveBeenCalledTimes(3);
    await gate.get('#password').setValue('current password');
    await gate.get('form').trigger('submit');
    await flushPromises();
    expect(remoteRequest).toHaveBeenLastCalledWith('auth.signin', { email, password: 'current password' }, expect.anything());
    if (enrolled) expect(ready).toHaveBeenCalledOnce();
    else {
        expect(ready).not.toHaveBeenCalled();
        expect(gate.text()).toContain('new invitation');
        expect(gate.text()).toContain('current password');
        expect(gate.get<HTMLInputElement>('#password').element.value).toBe('');
    }
});

it.each([false, true])('keeps unsent restore input while the Mac sleeps and rechecks sharing (changed %s)', async changed => {
    const first = Promise.withResolvers<'lost'>();
    vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(Response.json(host))
        .mockResolvedValueOnce(Response.json({ mode: 'private', cloudOrigin: host.cloudOrigin }))
        .mockResolvedValueOnce(Response.json(changed ? { ...host, revision: 2 } : host)));
    vi.mocked(openGuest).mockResolvedValueOnce(pipe(first.promise));
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email: 'member@example.com', returning: true }));
    const { gate, ready } = await startGate('ABCD2345');
    gate.password.value = 'previous password';
    gate.newPassword.value = 'new password';
    first.resolve('lost');
    await flushPromises();
    await gate.submit();
    expect(gate.page.value).toBe('member');
    expect(gate.problem.value).toContain('reconnect');
    expect(gate.password.value).toBe('previous password');
    expect(gate.newPassword.value).toBe('new password');
    expect(openGuest).toHaveBeenCalledOnce();
    expect(remoteRequest).toHaveBeenCalledTimes(2);

    if (!changed) {
        vi.mocked(openGuest).mockResolvedValueOnce(pipe());
        vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    }
    await gate.submit();
    expect(gate.password.value).toBe('');
    expect(gate.newPassword.value).toBe('');
    if (changed) {
        expect(gate.page.value).toBe('unavailable');
        expect(openGuest).toHaveBeenCalledOnce();
        expect(remoteRequest).toHaveBeenCalledTimes(2);
    } else {
        expect(ready).toHaveBeenCalledOnce();
        expect(remoteRequest).toHaveBeenCalledTimes(3);
        expect(remoteRequest).toHaveBeenLastCalledWith('auth.signin', {
            email: 'member@example.com', code: 'ABCD2345', password: 'previous password', newPassword: 'new password',
        }, expect.anything());
    }
});

it.each([false, true])('does not restart a slow reconnect on repeated taps (automatic %s)', async automatic => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Mac asleep'))
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json(host));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(openOwner).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const { gate, ready } = await startGate();
    expect(gate.page.value).toBe('unavailable');
    if (automatic) await vi.advanceTimersByTimeAsync(1_000);
    else void gate.connect();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(gate.connecting.value).toBe(true);
    const signal = fetch.mock.calls[1]![1].signal as AbortSignal;
    void gate.connect();
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    pending.resolve(Response.json(host));
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
    expect(gate.page.value).toBe('workspace');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(gate.connecting.value).toBe(false);
});

it('never submits a later password edit under an earlier sign-in click', async () => {
    const first = Promise.withResolvers<'lost'>();
    const reconnect = Promise.withResolvers<ReturnType<typeof pipe>>();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockResolvedValueOnce(pipe(first.promise)).mockReturnValueOnce(reconnect.promise);
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email: 'member@example.com', returning: true }))
        .mockResolvedValueOnce(Response.json(session));
    const { gate, ready } = await startGate('ABCD2345');
    first.resolve('lost');
    await flushPromises();
    gate.password.value = 'previous password';
    gate.newPassword.value = 'first choice';
    const pending = gate.submit();
    await flushPromises();
    expect(openGuest).toHaveBeenCalledTimes(2);
    gate.newPassword.value = 'partial edit';
    reconnect.resolve(pipe());
    await pending;
    expect(remoteRequest).toHaveBeenCalledTimes(2);
    expect(ready).not.toHaveBeenCalled();
    expect(gate.newPassword.value).toBe('partial edit');
    expect(gate.problem.value).toContain('Review');
    expect(gate.busy.value).toBe(false);
    gate.newPassword.value = 'completed edit';
    await gate.submit();
    expect(remoteRequest).toHaveBeenLastCalledWith('auth.signin', {
        email: 'member@example.com', code: 'ABCD2345', password: 'previous password', newPassword: 'completed edit',
    }, expect.anything());
    expect(ready).toHaveBeenCalledOnce();
});

it.each(['setup', 'unsupported', 'locked'])('keeps remote PIN setup reversible only with an available passkey (%s)', async mode => {
    const RemoteGate = await gateComponent();
    const ready = vi.fn(), answer = vi.fn();
    const options = { challenge: 'example' };
    vi.mocked(canUsePasskey).mockResolvedValueOnce(mode !== 'unsupported');
    vi.mocked(askPasskey).mockReset().mockResolvedValueOnce({ id: 'approved' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openOwner).mockImplementationOnce(async (_info, ui) => {
        answer(await ui.unlock({ options, lock: mode === 'locked' ? { state: 'locked', method: 'pin' } : { state: 'setup' } }));
        return pipe();
    });
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const gate = mount(RemoteGate, { attachTo: document.body, props: {
        fragment: { invite: null, device: null, approval: null }, ready, cleanup: vi.fn(), workspaceReady: () => true,
    } });
    await flushPromises();
    const button = (label: string) => gate.findAll('button').find(item => item.text() === label);
    if (mode === 'setup') await button('Use a PIN instead')!.trigger('click');
    expect(document.activeElement).toBe(gate.get('#pin').element);
    await gate.get('#pin').setValue('27');
    expect(answer).not.toHaveBeenCalled();
    if (mode === 'setup') {
        expect(button('Create passkey')).toBeDefined();
        await button('Create passkey')!.trigger('click');
        await flushPromises();
        expect(askPasskey).toHaveBeenCalledWith('setup', options);
        expect(answer).toHaveBeenCalledWith({ kind: 'passkey', response: { id: 'approved' } });
        expect(openOwner).toHaveBeenCalledOnce();
        expect(ready).toHaveBeenCalledOnce();
    } else {
        expect(button('Create passkey')).toBeUndefined();
        expect(askPasskey).not.toHaveBeenCalled();
    }
    expect(forgetOwner).not.toHaveBeenCalled();
});

it('keeps a recoverable screen after saving a PIN until the first workspace render', async () => {
    const RemoteGate = await gateComponent();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const ready = vi.fn(), rendered = ref(false);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openOwner).mockImplementationOnce(async (_info, ui) => {
        await ui.unlock({ lock: { state: 'setup' } });
        return pipe();
    });
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const gate = mount(RemoteGate, { attachTo: document.body, props: {
        fragment: { invite: null, device: null, approval: null }, ready, cleanup: vi.fn(), workspaceReady: () => rendered.value,
    } });
    await flushPromises();
    await gate.get('#pin').setValue('123456');
    await gate.get('form').trigger('submit');
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
    const dialog = gate.get<HTMLDialogElement>('dialog').element;
    expect(dialog.open).toBe(true);
    expect(gate.find('[role=progressbar]').exists()).toBe(true);
    expect(gate.text()).toBe('');
    await vi.advanceTimersByTimeAsync(4000);
    expect(gate.get('[role=status]').text()).toContain('Opening');
    expect(gate.find('button').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(8000);
    expect(gate.get('button').text()).toBe('Reload workspace');
    expect(location.reload).not.toHaveBeenCalled();
    await gate.get('button').trigger('click');
    expect(location.reload).toHaveBeenCalledOnce();
    rendered.value = true;
    await flushPromises();
    expect(dialog.open).toBe(false);
    expect(forgetOwner).not.toHaveBeenCalled();
});

it.each([false, true])('waits for the network instead of polling an offline phone (already offline %s)', async offline => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(!offline);
    onTestFinished(() => { online.mockRestore(); vi.useRealTimers(); });
    const fetch = vi.fn(async () => {
        if (!navigator.onLine) throw new TypeError('Offline');
        return Response.json(host);
    }).mockRejectedValueOnce(new TypeError('Connection lost'));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(openOwner).mockResolvedValueOnce(pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json(session));
    const { gate, ready } = await startGate();
    expect(gate.page.value).toBe('unavailable');
    online.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(120_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(fetch).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    // A manual retry remains possible when the browser misreports connectivity.
    await gate.connect();
    expect(fetch).toHaveBeenCalledTimes(2);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await flushPromises();
    expect(ready).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(gate.page.value).toBe('workspace');
});

it('retires a discarded member session and signs in on a fresh pipe after workspace repair', async () => {
    location.hash = '#signed-out';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(host)));
    vi.mocked(openGuest).mockImplementation(async () => pipe());
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ clientDiscarded: true }, { status: 403 }))
        .mockResolvedValueOnce(Response.json(session));
    const { gate, ready } = await startGate();
    gate.email.value = 'guest@example.test';
    gate.password.value = 'fixture';
    await gate.submit();
    expect(gate.page.value).toBe('member');
    expect(gate.problem.value).toContain('personal workspace');
    expect(gate.password.value).toBe('');
    expect(gate.email.value).toBe('guest@example.test');
    expect(vi.mocked(openGuest).mock.calls[0]![1].aborted).toBe(true);
    expect(openGuest).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    gate.password.value = 'fixture';
    await gate.submit();
    expect(openGuest).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenCalledOnce();
});
