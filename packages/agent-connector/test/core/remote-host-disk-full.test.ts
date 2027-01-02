/** A disk that was full when remote access first started must not keep devices or the Mac app's window out for good. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { LinkOffer, PipeEnd } from '../../../agent-link/src/contract/index.ts';
import { createThisMacProvider, fromBase64, THIS_MAC_ROUTE, toBase64 } from '../../../agent-link/src/providers/this-mac/device.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import { MemoryNetwork } from '../../../agent-link/test-kit/memory.ts';
import { AgentApi, createRemoteHost, type AgentApiOptions } from '../../src/index.ts';
import { fixture } from './fixture.ts';
import { memoryStore, until } from './linked-fixture.ts';
import { WorkspaceHost, type HostOptions } from '../../src/remote/workspace-host.ts';
import { join } from 'node:path';
import { JournalStore } from '../../src/storage/index.ts';

async function macFixture(t: TestContext, sharedAvailable = false, directory = 'https://or3.chat') {
    const { dataDir } = fixture(t);
    const network = new MemoryNetwork();
    const remote = 'https://m-0123456789ab.' + new URL(directory).hostname.replace(/\.chat$/, '.net');
    const calls: string[] = [];
    let publish!: () => void, resume!: (lease: Response) => void;
    const first = new Promise<void>(resolve => { publish = resolve; });
    const unavailable = new Promise<Response>(resolve => { resume = resolve; });
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const options: HostOptions = {
        directory, key: new Uint8Array(32), dataDir: join(dataDir, 'remote'), restored: false,
        configureRemoteAdmin() {}, async serve() { assert.fail('Unexpected client'); },
        async startHost(_, admit) {
            await admit('endpoint');
            return network.host().start();
        },
    };
    const lease = { expiresAt: now + 300_000, revision: 1, origin: remote, sharedAvailable, addressName: undefined as string | undefined };
    const credential = 'a'.repeat(43);
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const action = url.split('/').at(-1)!;
        calls.push(action);
        if (action === 'start') return Response.json({
            requestId: 'r'.repeat(43), authorizeUrl: directory + '/remote-access/authorize#request=' + 'r'.repeat(43), expiresAt: lease.expiresAt,
        });
        if (action === 'exchange') return Response.json({ ...lease, pending: false, credential });
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + credential);
        if (action === 'admit') return Response.json({ relayUrl: 'https://relay.example/' });
        if (action === 'renew') {
            if (!sharedAvailable && calls.length > 4) return unavailable;
            publish();
        }
        return Response.json(lease);
    });
    const host = new WorkspaceHost(options);
    t.after(() => host.close());
    assert.equal((await host.request('status')).mode, 'off');
    assert.equal((await host.request('enable')).origin, undefined);
    t.mock.timers.tick(3_000);
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['start', 'exchange', 'admit', 'renew']);
    const ready = await host.request('status');
    assert.equal(ready.mode, 'private');
    assert.equal(ready.origin, remote);
    assert.ok(!JSON.stringify(ready).includes(credential));
    return { host, options, calls, resume, lease };
}

test('a missing renewal route retries the same Mac binding, but a refused renewal disconnects', async t => {
    const { host, calls, resume } = await macFixture(t);
    t.mock.timers.tick(120_000);
    resume(new Response(null, { status: 404 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await host.request('status')).mode, 'private');
    assert.ok(!calls.includes('disconnect'));
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        calls.push(url.split('/').at(-1)!);
        return new Response(null, { status: 403 });
    });
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.slice(-2), ['renew', 'disconnect']);
    assert.equal((await host.request('status')).state, 'expired');
});

test('a failed host startup write retries the listener before advertising pairing', async t => {
    const { host } = await macFixture(t, true);
    await host.request('sleep');
    t.mock.method(JournalStore.prototype, 'setToggles', () => { throw Error('Disk full'); }, { times: 1 });
    await host.request('wake');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await host.request('status')).origin, undefined);
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await host.request('pair')).pairing, true);
});

test('copy and QR follow the paid name on renewal without changing the enrolled origin', async t => {
    const { host, resume, lease } = await macFixture(t, false, 'https://staging.or3.chat');
    t.mock.timers.tick(120_000);
    resume(Response.json({ ...lease, addressName: 'my-mac' }));
    await new Promise(resolve => setImmediate(resolve));
    const ready = await host.request('copy');
    assert.equal(ready.origin, 'https://my-mac.staging.or3.net');
    assert.equal(ready.manageUrl, 'https://staging.or3.chat/remote-access/manage');
});

test('Mac never publishes before admission, ends a stale lease, and cannot restore a previous binding', async t => {
    const { host, options, calls, resume, lease } = await macFixture(t);
    t.mock.timers.tick(297_000);
    assert.equal((await host.request('status')).origin, undefined);
    host.close();
    const restored = new WorkspaceHost({ ...options, restored: true });
    t.after(() => restored.close());
    resume(Response.json({ ...lease, expiresAt: Date.now() + 300_000 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await restored.request('status')).mode, 'off');
    assert.equal(calls.at(-1), 'disconnect');
});

test('Shared resumes only after registration recovers and stays private when switched offline', async t => {
    const { host, options, lease } = await macFixture(t, true);
    const native = globalThis.WebSocket;
    t.after(() => { globalThis.WebSocket = native; });
    let sockets = 0;
    globalThis.WebSocket = class {
        static OPEN = 1;
        readyState = 1;
        onmessage?: (event: { data: string }) => void;
        constructor() {
            sockets++;
            queueMicrotask(() => this.onmessage?.({ data: '{"type":"ready"}' }));
        }
        close() { if (this.readyState === 1) sockets--; this.readyState = 3; }
    } as unknown as typeof WebSocket;
    let full = false, configured = false;
    let inviteOrigin!: () => Promise<string>;
    options.configureRemoteAdmin = state => {
        if (state && full) throw Error('No space');
        if (state) inviteOrigin = state.inviteOrigin;
        configured = !!state;
    };
    assert.equal((await host.request('shared')).mode, 'shared');
    const currentInvite = inviteOrigin;
    assert.equal(await currentInvite(), lease.origin);
    lease.addressName = 'studio';
    await host.request('pair');
    assert.equal(await currentInvite(), 'https://studio.or3.net');
    lease.addressName = undefined;
    assert.equal(await currentInvite(), lease.origin);
    await host.request('sleep');
    full = true;
    await host.request('wake');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets, 0);
    assert.equal((await host.request('status')).origin, undefined);
    full = false;
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(configured);
    assert.equal((await host.request('status')).state, 'ready');
    await host.request('sleep');
    assert.equal((await host.request('private')).mode, 'private');
    await host.request('wake');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await host.request('status')).state, 'ready');
    assert.equal(configured, false);
    assert.equal(sockets, 0);
});

type Link = ReturnType<NonNullable<AgentApiOptions['link']>>;
const site = 'https://chat.example.com';

/** Every question is answered with yes. `poll` runs the connector's own timer, which refreshes twice a second. */
async function setup(t: TestContext, { full = false, poll = false } = {}) {
    const f = fixture(t);
    f.advance(Date.now() - f.store.now());
    const disk = { full };
    const count = { keyReads: 0, keyFailures: 0, windowStarts: 0, windowStops: 0 };

    // The first key has to be saved. On a full disk SQLite refuses that, and the transaction is rolled back.
    const hostKey = f.store.hostKey.bind(f.store);
    f.store.hostKey = (name, make) => {
        if (name === 'noise') count.keyReads++;
        try {
            return hostKey(name, () => {
                if (disk.full) throw Object.assign(Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
                return make();
            });
        } catch (error) {
            if (name === 'noise') count.keyFailures++;
            throw error;
        }
    };

    const network = new MemoryNetwork();
    const remote = createRemoteHost({ provider: () => network.host('office'), handshakeMs: 1000 });
    const startWindow = remote.window.start.bind(remote.window);
    remote.window.start = async () => {
        count.windowStarts++;
        const running = await startWindow();
        return { ...running, stop: async () => { count.windowStops++; await running.stop(); } };
    };
    let link!: Link;
    const api = new AgentApi({ store: f.store, link: (context) => (link = remote.link(context)) });
    if (poll) await api.start();
    api.connect({ kind: 'owner', from: 'shell' }).subscribe({
        send: (item) => {
            if (item.type === 'changed' && item.what === 'prompts') for (const { id } of api.prompts.list()) void api.prompts.answer(id, true);
        },
        end() {},
    });
    let stopped = false;
    const stop = async () => {
        if (stopped) return;
        stopped = true;
        api.beginClose();
        await remote.stop();
        await api.close();
    };
    t.after(stop);

    const offer = async () => {
        const { status, body } = await api.connect({ kind: 'owner', from: 'window' }).request({ method: 'POST', path: '/api/link' });
        const { code, link: started } = body as { code?: string; link?: { offer?: LinkOffer } };
        return { status, code, offer: started?.offer };
    };
    /** All of it: the offer, the secure channel and the saved device. */
    const linkDevice = async () => {
        const { status, offer: made } = await offer();
        assert.equal(status, 200);
        const access = createLinkedAccess({ provider: network.device, store: memoryStore(), origin: 'https://or3.example' });
        return (await access.link(made!, 'Safari on iPad').outcome).allowed;
    };
    let next = 1;
    const windowOpens = () => {
        const id = next++;
        const opened = remote.window.open(id, site, { send() {}, close() {} });
        remote.window.end(id, 'closed');
        return opened;
    };
    const connectWindow = async () => {
        const mac = {
            version: 1 as const, showAgents() {},
            openPipe(listener: { message(text: string): void; ended(reason: PipeEnd): void }) {
                const id = next++;
                if (!remote.window.open(id, site, {
                    send: (frame) => void setImmediate(() => listener.message(toBase64(frame))),
                    close: () => void setImmediate(() => listener.ended('closed')),
                })) setImmediate(() => listener.ended('refused'));
                return {
                    send: async (text: string) => void setImmediate(() => remote.window.receive(id, fromBase64(text))),
                    close: () => void setImmediate(() => remote.window.end(id, 'closed')),
                };
            },
        };
        const access = createLinkedAccess({ provider: createThisMacProvider(mac), store: memoryStore(), origin: site });
        return (await access.link({ offerId: 'A'.repeat(22), route: THIS_MAC_ROUTE, endsAt: Date.now() + 60_000 }, 'whatever').outcome).allowed;
    };
    return { disk, count, remote, link, stop, offer, linkDevice, windowOpens, connectWindow };
}

test('a device can be linked once there is space again', async (t) => {
    const f = await setup(t, { full: true });
    await f.remote.start();
    await until(() => f.count.keyFailures);
    const refused = await f.offer();
    assert.deepEqual([refused.status, refused.code], [409, 'host_unreachable']);
    f.disk.full = false;
    assert.equal(await f.linkDevice(), true);
});

test('the Mac app’s window connects by itself once there is space again', async (t) => {
    const f = await setup(t, { full: true, poll: true });
    await f.remote.start();
    await until(() => f.count.keyFailures);
    assert.equal(f.windowOpens(), false);
    f.disk.full = false;
    // Nobody asks for anything. The connector's own timer brings it back.
    await until(() => f.windowOpens());
    assert.equal(await f.connectWindow(), true);
    assert.equal(await f.linkDevice(), true);
    assert.equal(f.count.windowStarts, 1);
});

test('failing again on the way back is not kept either', async (t) => {
    const f = await setup(t, { full: true });
    await f.remote.start();
    await until(() => f.count.keyFailures === 1);
    await sleep(10);
    f.link.refresh();
    await until(() => f.count.keyFailures === 2);
    assert.equal((await f.offer()).code, 'host_unreachable');
    assert.equal(f.windowOpens(), false);
    assert.equal(f.count.windowStarts, 0);
    f.disk.full = false;
    f.link.refresh();
    await until(() => f.windowOpens());
    assert.equal(await f.connectWindow(), true);
    assert.equal(await f.linkDevice(), true);
    assert.equal(f.count.windowStarts, 1);
});

test('retries that overlap make one key and open one window', async (t) => {
    const f = await setup(t, { full: true });
    await f.remote.start();
    await until(() => f.count.keyFailures);
    await sleep(10);
    f.disk.full = false;
    const before = f.count.keyReads;
    for (let i = 0; i < 5; i++) f.link.refresh();
    const linking = f.linkDevice();
    for (let i = 0; i < 5; i++) f.link.refresh();
    assert.equal(await linking, true);
    await until(() => f.windowOpens());
    f.link.refresh();
    await sleep(10);
    assert.deepEqual([f.count.keyReads - before, f.count.windowStarts], [1, 1]);
    await f.stop();
    assert.equal(f.count.windowStops, 1);
});

test('stopping after a failure, or during a retry, leaves nothing open', async (t) => {
    for (const retrying of [false, true]) {
        const f = await setup(t, { full: true });
        await f.remote.start();
        await until(() => f.count.keyFailures);
        await sleep(10);
        f.disk.full = false;
        if (retrying) f.link.refresh();
        await f.stop();
        assert.equal(f.count.windowStarts, f.count.windowStops);
        const { keyReads, windowStarts } = f.count;
        f.link.refresh();
        await sleep(10);
        assert.deepEqual([f.count.keyReads, f.count.windowStarts], [keyReads, windowStarts]);
        assert.equal(f.windowOpens(), false);
    }
});

test('a healthy start makes one key, opens the window once and closes it once', async (t) => {
    const f = await setup(t);
    await f.remote.start();
    await until(() => f.windowOpens());
    for (let i = 0; i < 5; i++) f.link.refresh();
    await f.remote.start();
    assert.equal(await f.connectWindow(), true);
    assert.equal(await f.linkDevice(), true);
    assert.deepEqual(f.count, { keyReads: 1, keyFailures: 0, windowStarts: 1, windowStops: 0 });
    await f.stop();
    assert.equal(f.count.windowStops, 1);
    assert.equal(f.windowOpens(), false);
});
