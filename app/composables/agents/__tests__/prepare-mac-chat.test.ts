import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { createMacChatPreparer } from '../linked/prepareMacChat';

let scope = 'owner|first';
vi.mock('~/db/client', () => ({ getActiveWorkspaceId: () => scope.split('|')[1] || null }));
vi.mock('../useAgentSession', () => ({ agentScope: () => scope }));

function signedIn(id = 'owner'): SessionPayload {
    return { appAccessAllowed: true, session: { authenticated: true, user: { id }, workspace: { id: 'first', name: 'First' } } };
}

function fixture({ linked = false, allow = true, instanceOff = false, accounts = false, managedLocal = false } = {}) {
    const payload = ref<SessionPayload | null>(signedIn());
    const pending = ref(false);
    const refresh = vi.fn(async () => {});
    const visible = ref(false);
    const userEnabled = ref(false);
    const state = { status: 'idle', readingLocked: false };
    let saved = linked;
    let answer: (ok: boolean) => void = () => {};
    const session = {
        state,
        connect: vi.fn(async () => { state.status = 'ready'; return true; }),
        refresh: vi.fn(async () => true),
    };
    const device = {
        linking: { step: 'ready' } as { step: string; message?: string },
        link: vi.fn(() => new Promise<boolean>(done => {
            answer = ok => {
                saved = ok;
                if (!ok) device.linking = { step: 'failed', message: 'Not allowed.' };
                done(ok);
            };
        })),
        cancelLinking: vi.fn(() => answer(false)),
    };
    const say = vi.fn();
    const open = ref(true);
    const revealUnlock = vi.fn(async () => () => open.value);
    const readSaved = vi.fn(async () => (saved ? {} : undefined));
    const confirmEnable = vi.fn(async () => false);
    const policyOff = ref(instanceOff);
    const prepare = createMacChatPreparer({
        managedLocal, confirmEnable,
        auth: accounts ? { data: computed(() => payload.value), pending, refresh } : undefined,
        session: session as never,
        visible: computed(() => visible.value),
        undecided: computed(() => false),
        instanceOff: computed(() => policyOff.value),
        userEnabled: computed(() => userEnabled.value),
        setUserEnabled: async () => { userEnabled.value = visible.value = true; },
        refreshPolicy: async () => {},
        connection: () => ({ saved: readSaved }) as never,
        device: () => device as never,
        say, revealUnlock,
    });
    const run = async (result: Promise<boolean>) => {
        await vi.advanceTimersByTimeAsync(1000);
        if (device.link.mock.calls.length) answer(allow);
        await vi.advanceTimersByTimeAsync(20_000);
        return result;
    };
    return { confirmEnable, policyOff, revealUnlock, open, payload, pending, refresh, readSaved, prepare, run, device, session, say, userEnabled, visible, forget: () => { saved = false; } };
}

describe('getting ready for the Mac app’s Open chat', () => {
    beforeEach(() => { scope = 'owner|first'; vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('keeps a managed workspace opt-out when a chat is opened', async () => {
        const f = fixture({ accounts: true, linked: true, managedLocal: true });
        expect(await f.prepare()).toBe(false);
        expect(f.userEnabled.value).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
        expect(f.session.connect).not.toHaveBeenCalled();
        expect(f.confirmEnable).toHaveBeenCalledOnce();
        expect(f.say).not.toHaveBeenCalled();
    });

    it('lets upgraded users turn Agents on once and continues the requested Mac chat', async () => {
        const f = fixture({ accounts: true, linked: true, managedLocal: true });
        f.confirmEnable.mockResolvedValue(true);
        const first = f.prepare();
        expect(f.prepare()).toBe(first);
        expect(await f.run(first)).toBe(true);
        expect(f.userEnabled.value).toBe(true);
        expect(await f.run(f.prepare())).toBe(true);
        expect(f.confirmEnable).toHaveBeenCalledOnce();
        expect(f.say).not.toHaveBeenCalled();
    });

    it.each(['account', 'server'])('discards approval if the %s changes while asking', async change => {
        const f = fixture({ accounts: true, linked: true, managedLocal: true });
        f.confirmEnable.mockImplementation(async () => {
            if (change === 'account') f.payload.value = signedIn('another');
            else f.policyOff.value = true;
            return true;
        });
        expect(await f.prepare()).toBe(false);
        expect(f.userEnabled.value).toBe(false);
        expect(f.session.connect).not.toHaveBeenCalled();
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('does not offer to override server policy', async () => {
        const f = fixture({ accounts: true, linked: true, managedLocal: true, instanceOff: true });
        expect(await f.prepare()).toBe(false);
        expect(f.confirmEnable).not.toHaveBeenCalled();
        expect(f.userEnabled.value).toBe(false);
    });

    it('continues the original request after unlocking in the sidebar', async () => {
        const f = fixture({ linked: true });
        f.session.state.readingLocked = true;
        const result = f.prepare();
        await vi.advanceTimersByTimeAsync(500);
        expect(f.revealUnlock).toHaveBeenCalledOnce();
        expect(f.session.refresh).not.toHaveBeenCalled();
        f.session.state.readingLocked = false;
        expect(await f.run(result)).toBe(true);
        expect(f.say).not.toHaveBeenCalled();
    });

    it.each(['dismiss', 'switch', 'timeout'])('drops a pending locked request on %s', async action => {
        const f = fixture({ linked: true });
        f.session.state.readingLocked = true;
        const result = f.prepare();
        await vi.advanceTimersByTimeAsync(500);
        if (action === 'dismiss') f.open.value = false;
        if (action === 'switch') scope = 'owner|second';
        await vi.advanceTimersByTimeAsync(91_000);
        expect(await result).toBe(false);
        expect(f.session.refresh).not.toHaveBeenCalled();
    });

    it.each([null, { authenticated: false }, { authenticated: true, user: { id: 'owner' } },
        { authenticated: true, workspace: { id: 'first', name: 'First' } }])('requires a complete account on an auth server (%j)', async session => {
        const f = fixture({ accounts: true });
        f.payload.value = { session, appAccessAllowed: true };
        expect(await f.prepare()).toBe(false);
        expect(f.say).toHaveBeenCalledWith('Sign in to this workspace first.');
        expect(f.userEnabled.value).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('waits for initial authentication and workspace selection before asking', async () => {
        const f = fixture({ accounts: true });
        scope = 'local|';
        f.payload.value = null;
        f.pending.value = true;
        f.refresh.mockImplementationOnce(async () => { f.payload.value = signedIn(); f.pending.value = false; });
        const result = f.prepare();
        await vi.advanceTimersByTimeAsync(500);
        expect(f.refresh).toHaveBeenCalledWith({ dedupe: 'defer' });
        expect(f.userEnabled.value).toBe(false);
        scope = 'owner|first';
        expect(await f.run(result)).toBe(true);
        expect(f.device.link).toHaveBeenCalledOnce();
    });

    it('does not trust the cached account when its pending refresh fails', async () => {
        const f = fixture({ accounts: true });
        f.pending.value = true;
        f.refresh.mockRejectedValueOnce(new Error('offline'));
        expect(await f.prepare()).toBe(false);
        expect(f.userEnabled.value).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('keeps an open workspace pinned when its session cache was cleared', async () => {
        const f = fixture({ accounts: true });
        f.payload.value = null;
        f.refresh.mockImplementationOnce(async () => { f.payload.value = signedIn('other'); scope = 'other|first'; });
        expect(await f.prepare()).toBe(false);
        expect(f.userEnabled.value).toBe(false);
    });

    it('does not transfer an existing request to a different account during refresh', async () => {
        const f = fixture({ accounts: true });
        f.pending.value = true;
        f.refresh.mockImplementationOnce(async () => { f.payload.value = signedIn('other'); scope = 'other|first'; });
        expect(await f.prepare()).toBe(false);
        expect(f.userEnabled.value).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('does not start a stale question after reading the saved link', async () => {
        const f = fixture();
        f.readSaved.mockImplementationOnce(async () => { scope = 'owner|second'; return undefined; });
        expect(await f.prepare()).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('leaves retries to session recovery after one connection attempt', async () => {
        const f = fixture({ linked: true });
        f.session.connect.mockImplementation(async () => { f.session.state.status = 'reconnecting'; return false; });
        expect(await f.run(f.prepare())).toBe(false);
        expect(f.session.connect).toHaveBeenCalledOnce();
    });

    it('waits for an existing recovery without restarting its timer', async () => {
        const f = fixture({ linked: true });
        f.session.state.status = 'reconnecting';
        setTimeout(() => { f.session.state.status = 'ready'; }, 2500);
        expect(await f.run(f.prepare())).toBe(true);
        expect(f.session.connect).not.toHaveBeenCalled();
    });

    it('asks once, waits for the session and reads it again', async () => {
        const f = fixture();
        const first = f.prepare();
        expect(f.prepare()).toBe(first);
        expect(await f.run(first)).toBe(true);
        expect(f.device.link).toHaveBeenCalledOnce();
        expect(f.session.refresh).toHaveBeenCalledOnce();
        expect(f.say).not.toHaveBeenCalled();
    });

    it('reuses a link that is already allowed', async () => {
        const f = fixture({ linked: true });
        expect(await f.run(f.prepare())).toBe(true);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it('asks again when the computer has removed the saved link', async () => {
        const f = fixture({ linked: true });
        f.session.connect.mockImplementationOnce(async () => { f.forget(); return false; });
        expect(await f.run(f.prepare())).toBe(true);
        expect(f.device.link).toHaveBeenCalledOnce();
    });

    it('says why when the computer says no', async () => {
        const f = fixture({ allow: false });
        expect(await f.run(f.prepare())).toBe(false);
        expect(f.say).toHaveBeenCalledWith('Not allowed.');
        expect(f.session.connect).not.toHaveBeenCalled();
    });

    it('leaves the switches alone when the server has Agents off', async () => {
        const f = fixture({ instanceOff: true });
        expect(await f.run(f.prepare())).toBe(false);
        expect(f.userEnabled.value).toBe(false);
        expect(f.device.link).not.toHaveBeenCalled();
    });

    it.each(['workspace', 'switch'])('takes the question back when the %s changes', async change => {
        const f = fixture();
        const result = f.prepare();
        await vi.advanceTimersByTimeAsync(0);
        if (change === 'workspace') scope = 'owner|second';
        else f.visible.value = false;
        await vi.advanceTimersByTimeAsync(300);
        expect(f.device.cancelLinking).toHaveBeenCalled();
        expect(await result).toBe(false);
        expect(f.say).toHaveBeenCalledOnce();
    });
});
