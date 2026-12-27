import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_BRIDGE_KEY } from '../../../../packages/agent-link/src/contract';
import { pretendDesktop, pretendInstaller, PretendConnector } from '../../../../packages/agent-link/test-kit';
import { connectorApi } from '~~/shared/agents/connector-api';
import { agentClientKind, createAgentTransport, isHostClient } from '../agentTransport';
import { createLinkedTransport, setLinkedSupport, useLinkedConnection, type LinkedSupport } from '../linkedTransport';
import { createAgentSession } from '../useAgentSession';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    vi.unstubAllGlobals();
    setLinkedSupport(undefined);
    Reflect.deleteProperty(window, DESKTOP_BRIDGE_KEY);
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function office(options = {}) {
    const host = await new PretendConnector({ pace: 1, dialog: async () => true, ...options }).start();
    cleanups.push(() => host.stop());
    return host;
}
const support = (host: PretendConnector, patch: Partial<LinkedSupport> = {}): LinkedSupport => ({
    access: host.device(), offers: async () => host.offers(), passkey: async () => ({}), ...patch,
});
async function linked(patch: Partial<LinkedSupport> = {}) {
    const host = await office();
    const device = createLinkedTransport(support(host, patch));
    await host.startLink();
    const [offer] = await device.offers();
    expect(await device.link(offer!, 'Safari on iPad').outcome).toMatchObject({ allowed: true });
    const session = createAgentSession({ transport: device.transport });
    cleanups.push(() => session.disconnect());
    expect(await session.connect()).toBe(true);
    return { host, device, session, thread: session.state.threads[0]!.id };
}

describe('which way this page reaches agents', () => {
    it('is no way at all until something provides one', async () => {
        expect(agentClientKind()).toBe('none');
        expect(createAgentTransport(() => 'me')).toBeNull();
        setLinkedSupport(support(await office()));
        expect(agentClientKind()).toBe('linked');
        expect(isHostClient()).toBe(false);
        expect(createAgentTransport(() => 'me')).toBe(useLinkedConnection()!.transport);
    });

    it('believes in the Mac app only for an address a website can’t have', async () => {
        Object.assign(window, { [DESKTOP_BRIDGE_KEY]: pretendDesktop(await office()) });
        expect(window.location.protocol).toBe('http:');
        expect(agentClientKind()).toBe('none');
        vi.stubGlobal('location', { protocol: 'tauri:', origin: 'tauri://localhost' });
        expect(agentClientKind()).toBe('desktop');
        Object.assign(window, { [DESKTOP_BRIDGE_KEY]: { version: 1 } });
        expect(agentClientKind()).toBe('none');
    });
});

describe('a linked device', () => {
    it('does not reopen a forgotten computer when a pending link read finishes', async () => {
        const options = support(await office());
        const device = createLinkedTransport(options);
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof options.access.saved>>>();
        const open = vi.spyOn(options.access, 'open');
        vi.spyOn(options.access, 'saved').mockReturnValue(pending.promise);
        const request = device.transport.request('GET', connectorApi.messages('old-thread'));
        await device.forget();
        pending.resolve({
            deviceId: 'old-device', hostName: 'Old computer', linkedAt: 1,
            route: { provider: 'iroh', version: 1, data: 'old-route' },
        });
        await expect(request).rejects.toMatchObject({ status: 401, code: 'session_required' });
        expect(open).not.toHaveBeenCalled();
        expect(device.state).toMatchObject({ saved: null, connection: 'closed', hostName: '' });
    });

    it('clears the computer name and permissions when the account signs out', async () => {
        const { device, session } = await linked();
        expect(device.state.hostName).toBe('Office Mac');
        session.disconnect('logout');
        expect(device.state).toMatchObject({ saved: null, hostName: '', approvals: false, lockReading: false });
    });

    it('reads while locked, says what to do, and sends once unlocked', async () => {
        const { host, device, session, thread } = await linked();
        expect(device.state).toMatchObject({ connection: 'open', hostName: 'Office Mac', lock: { state: 'setup' } });
        expect(await session.sendMessage(thread, { text: 'Hello' }))
            .toEqual({ outcome: 'rejected', error: 'Set up a way to unlock this device first. Your draft is kept.' });
        expect(host.agents.received).toEqual([]);
        expect(await device.setUp('493817')).toEqual({ ok: true });
        await vi.waitFor(() => expect(device.state.lock?.state).toBe('unlocked'));
        expect(await session.sendMessage(thread, { text: 'Hello' })).toMatchObject({ outcome: 'accepted' });
        await vi.waitFor(() => expect(session.state.messages[thread]?.at(-1)?.content).toContain('pretend reply'));
        expect(host.agents.received).toHaveLength(1);
        host.lockAll();
        await vi.waitFor(() => expect(device.state.lock?.state).toBe('locked'));
        expect(await device.unlock('000000')).toEqual({ ok: false, reason: 'wrong_pin' });
        expect(await device.unlock('493817')).toEqual({ ok: true });
        expect(await session.sessionModels(thread, { permissionId: 'full', confirmed: true }))
            .toMatchObject({ ok: false, code: 'host_only', error: 'Do this on Office Mac.' });
    });

    it('agrees to an approval with one passkey for that request, and answers a question without', async () => {
        const passkey = vi.fn(async () => ({}));
        const { host, device, session, thread } = await linked({ passkey });
        expect(await device.setUp()).toEqual({ ok: true });
        host.change(device.state.saved!.deviceId, { approvals: true });
        const answer = async (text: string, optionId: string, answers?: object) => {
            passkey.mockClear();
            await session.sendMessage(thread, { text });
            await vi.waitFor(() => expect(session.state.approvals.some(item => item.status === 'pending')).toBe(true));
            const pending = session.state.approvals.find(item => item.status === 'pending')!;
            return device.transport.request<{ approval: { status: string } }>('POST', connectorApi.resolveApproval(pending.approvalId),
                { optionId, answers, hostGeneration: 1, bindingGeneration: 1 });
        };
        expect(await answer('approve this', 'yes')).toMatchObject({ approval: { status: 'allowed_once' } });
        expect(passkey).toHaveBeenCalledExactlyOnceWith('approve', expect.anything());
        await vi.waitFor(() => expect(session.activeTurn(thread)).toBeUndefined());
        expect(await answer('ask me', 'reply', { bed: 'north' })).toMatchObject({ approval: { status: 'answered' } });
        expect(passkey).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(session.activeTurn(thread)).toBeUndefined());
        passkey.mockRejectedValueOnce(new Error('closed'));
        await expect(answer('approve this too', 'yes')).rejects.toMatchObject({ status: 403, code: 'passkey_failed' });
    });

    it('never repeats a send whose answer was lost, and comes back on its own', async () => {
        const { host, device, session, thread } = await linked();
        await device.setUp('493817');
        const sent = session.sendMessage(thread, { text: 'Only once' });
        await vi.waitFor(() => expect(host.agents.received).toHaveLength(1));
        host.network.cut();
        // Either the answer won the race or nobody knows. It is never sent again.
        expect(['accepted', 'uncertain']).toContain((await sent).outcome);
        await vi.waitFor(() => expect(session.state.status).toBe('ready'), 4000);
        await vi.waitFor(() => expect(device.state.connection).toBe('open'), 4000);
        expect(host.agents.received).toHaveLength(1);
    });

    it('tells asleep, removed and never linked apart', async () => {
        const { host, device, session, thread } = await linked();
        await device.setUp('493817');
        await host.sleep();
        await vi.waitFor(() => expect(device.state).toMatchObject({ connection: 'closed', asleep: true }));
        await expect(device.transport.request('GET', connectorApi.messages(thread)))
            .rejects.toMatchObject({ status: 409, code: 'host_asleep', message: 'Office Mac is asleep.' });
        host.wake();
        session.disconnect();
        expect(await session.connect()).toBe(true);
        host.remove(device.state.saved!.deviceId);
        await vi.waitFor(() => expect(device.state).toMatchObject({ saved: null, end: 'removed' }));
        session.disconnect();
        expect(await session.connect()).toBe(false);
        expect(session.state.status).toBe('unavailable');
    });
});

it('the Mac app’s window works through its bridge alone', async () => {
    const host = await office({ installers: [pretendInstaller('openclaw', 'OpenClaw', { stepMs: 1 })] });
    const fetch = vi.spyOn(globalThis, 'fetch');
    const bridge = pretendDesktop(host);
    Object.assign(window, { [DESKTOP_BRIDGE_KEY]: bridge });
    vi.stubGlobal('location', { protocol: 'tauri:', origin: 'tauri://localhost' });
    const session = createAgentSession({ transport: createAgentTransport(() => 'me') });
    cleanups.push(() => session.disconnect());
    expect(await session.connect()).toBe(true);
    const thread = session.state.threads[0]!.id;
    expect(await session.sendMessage(thread, { text: 'Hello' })).toMatchObject({ outcome: 'accepted' });
    await vi.waitFor(() => expect(session.state.messages[thread]?.at(-1)?.content).toContain('pretend reply'));
    const news: string[] = [];
    cleanups.push(session.onHostNews(what => news.push(what)));
    expect(await session.call('POST', connectorApi.installs(), { agentKey: 'openclaw' }, 'No.')).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(await session.call('GET', connectorApi.installs(), undefined, 'No.'))
        .toMatchObject({ value: { installs: [{ phase: 'ready' }] } }));
    expect(news).toContain('installs');
    bridge.crash();
    await vi.waitFor(() => expect(session.state.status).toBe('ready'), 4000);
    expect(fetch).not.toHaveBeenCalled();
});
