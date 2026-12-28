/** A disk that was full when remote access first started must not keep devices or the Mac app's window out for good. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { LinkOffer, PipeEnd } from '../../../agent-link/src/contract/index.ts';
import { createThisMacProvider, fromBase64, THIS_MAC_ROUTE, toBase64 } from '../../../agent-link/src/providers/this-mac/device.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import { MemoryNetwork } from '../../../agent-link/test-kit/memory.ts';
import { AgentApi, createRemoteHost, type AgentApiOptions } from '../../src/index.ts';
import { fixture } from '../core/fixture.ts';
import { memoryStore, until } from '../core/linked-fixture.ts';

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
