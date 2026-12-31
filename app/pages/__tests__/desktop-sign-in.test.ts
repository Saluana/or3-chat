import { computed, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DesktopSignIn from '../desktop/sign-in.vue';
import { useRemoteGate } from '~/features/remote-access/useRemoteGate';
import { remoteRequest } from '~/utils/remote-access';
import { openGuest } from '~/features/remote-access/guest';

vi.mock('~/utils/remote-access', () => ({ remoteRequest: vi.fn(), setRemoteTransport: vi.fn() }));
vi.mock('~/features/remote-access/guest', () => ({ openGuest: vi.fn(), clearGuest: vi.fn() }));

vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: { value: { session: { user: { email: 'reader@example.com' } } } } }),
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
    Object.entries({
        computed, ref, definePageMeta: () => {}, useIcon: (name: string) => name,
        useRoute: () => ({ query: { challenge, state } }),
        useRuntimeConfig: () => ({ public: { branding: {}, ssrAuthEnabled: true } }),
        location: { href: '' }, $fetch: grant,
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

it('keeps invitation credentials off the directory and resumes without resubmitting signup', async () => {
    const first = Promise.withResolvers<'lost'>();
    const host = { mode: 'shared', cloudOrigin: 'https://example.com', hostKey: 'pin', revision: 1 };
    const fetch = vi.fn(async () => Response.json(host));
    vi.stubGlobal('fetch', fetch);
    const pipe = { closed: first.promise, send: vi.fn(), close: vi.fn(), messages: { async *[Symbol.asyncIterator]() {} } };
    vi.mocked(openGuest).mockResolvedValueOnce(pipe).mockResolvedValueOnce({ ...pipe, closed: new Promise(() => {}) });
    const session = { session: { authenticated: true, workspace: { id: 'w' }, user: { id: 'u' } }, appAccessAllowed: true };
    vi.mocked(remoteRequest).mockResolvedValueOnce(Response.json({ session: null }))
        .mockResolvedValueOnce(Response.json({ email: 'member@example.com' }))
        .mockImplementation(async () => Response.json(session));
    const ready = vi.fn();
    let gate!: ReturnType<typeof useRemoteGate>;
    mount({ setup() {
        gate = useRemoteGate({ invite: 'invite', device: null }, ready, vi.fn());
        return () => null;
    } });
    await flushPromises();
    expect(gate.email.value).toBe('member@example.com');
    expect(gate.signup.value).toBe(true);
    expect(ready).not.toHaveBeenCalled();
    gate.password.value = 'local password';
    await gate.submit();
    expect(ready).toHaveBeenCalledOnce();
    first.resolve('lost');
    await flushPromises();
    expect(gate.page.value).toBe('unavailable');
    await gate.connect();
    expect(gate.page.value).toBe('workspace');
    expect(ready).toHaveBeenCalledOnce();
    expect(vi.mocked(remoteRequest).mock.calls.map(([op]) => op)).toEqual(['session.read', 'auth.invite', 'auth.signup', 'session.read']);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith('/api/remote-access/bootstrap', expect.objectContaining({ method: 'GET', body: undefined }));
});
