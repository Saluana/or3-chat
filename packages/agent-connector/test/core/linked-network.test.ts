/**
 * A relay or network that cheats at every single message of linking, unlocking, sending and approving.
 * Whatever it does, nothing is readable on the way, nothing happens twice, and asking afterwards gives the truth.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import type { DeviceProvider, MessagePipe } from '../../../agent-link/src/contract/index.ts';
import { AsyncQueue } from '../../../agent-link/src/queue.ts';
import { createLinkedAccess } from '../../../agent-link/src/secure/linked-access.ts';
import { owner } from './fixture.ts';
import { connect, linkedSetup, memoryStore, origin, TestPasskey, until } from './linked-fixture.ts';

type Setup = Awaited<ReturnType<typeof linkedSetup>>;
type Tab = Awaited<ReturnType<typeof connect>>;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const cheats = ['drop', 'repeat', 'truncate', 'swap', 'send back', 'replay', 'delay', 'cut before', 'cut at once', 'cut after'] as const;
type Cheat = (typeof cheats)[number];

/** Sits in between, counts the messages in both directions and cheats at one of them. */
class Middle {
    count = 0;
    seen: Uint8Array[] = [];
    /** Every message of an earlier, honest run. */
    recorded: Uint8Array[] = [];
    cheat?: { at: number; how: Cheat };
    /** A cut still to come, so that it can't hit the next connection. */
    late = Promise.resolve();
    readonly provider: DeviceProvider;
    constructor(network: Setup['network']) {
        this.provider = {
            id: 'memory',
            connect: async (route, signal) => {
                const pipe = await network.device.connect(route, signal);
                const inbox = new AsyncQueue<Uint8Array>();
                const up = this.#line((bytes) => pipe.send(bytes), async (bytes) => inbox.push(bytes), () => network.cut());
                const down = this.#line(async (bytes) => inbox.push(bytes), (bytes) => pipe.send(bytes), () => network.cut());
                void (async () => {
                    for await (const bytes of pipe.messages) await down(bytes);
                    inbox.end();
                })();
                return { send: up, messages: inbox, closed: pipe.closed, close: () => pipe.close() } satisfies MessagePipe;
            },
        };
    }
    #line(on: (bytes: Uint8Array) => Promise<void>, back: (bytes: Uint8Array) => Promise<void>, cut: () => void) {
        let held: Uint8Array | undefined;
        return async (bytes: Uint8Array) => {
            const at = this.count++;
            this.seen.push(bytes.slice());
            if (at !== this.cheat?.at) {
                await on(bytes);
                if (held) await on(held);
                held = undefined;
                return;
            }
            switch (this.cheat.how) {
                case 'drop': return;
                case 'repeat': return void await on(bytes).then(() => on(bytes.slice()));
                case 'truncate': return on(bytes.slice(0, -1));
                case 'swap': return void (held = bytes);
                case 'send back': return back(bytes);
                case 'replay': return on(this.recorded[at] ?? bytes.toReversed());
                case 'delay': return void await wait(60).then(() => on(bytes));
                case 'cut before': return cut();
                case 'cut at once': return void await on(bytes).then(cut);
                case 'cut after': return void await (this.late = on(bytes).then(() => wait(30)).then(cut));
            }
        };
    }
    /** One honest run to learn how many messages there are, then one run for each cheat at each message. */
    async each(run: (name: string, honest: boolean) => Promise<void>) {
        await run('honest', true);
        this.recorded = this.seen;
        const total = this.count;
        for (let at = 0; at < total; at++) for (const how of cheats) {
            this.count = 0;
            this.seen = [];
            this.cheat = { at, how };
            await run(`${how} at message ${at + 1} of ${total}`, false);
        }
        return total;
    }
    /** Nobody in between can read this. */
    hides(...secrets: string[]) {
        const all = Buffer.concat(this.seen).toString('latin1');
        for (const secret of secrets) assert.ok(!all.includes(Buffer.from(secret).toString('latin1')), secret);
    }
}
/**
 * What came of it. A person gives up on a connection that went quiet, so this does too.
 * An honest connection gets longer: checking a PIN is slow on purpose, and slower on a busy computer.
 */
async function settle<T>(f: Setup, middle: Middle, work: Promise<T>): Promise<T | undefined> {
    const done = work.catch(() => undefined);
    const quiet = Symbol();
    if (await Promise.race([done, wait(middle.cheat ? 150 : 3000).then(() => quiet)]) === quiet) f.network.cut();
    return done;
}
async function linked(t: TestContext) {
    const f = await linkedSetup(t);
    const { access, store, link } = await f.linkNew();
    const middle = new Middle(f.network);
    const cheated = createLinkedAccess({ provider: middle.provider, store, origin, now: () => Date.now() + f.clock.passed });
    /** Over the cheating network. Undefined when it doesn't get that far. */
    const run = <T>(work: (tab: Tab) => Promise<T>) => settle(f, middle, connect(cheated).then(work));
    /** An honest connection afterwards, to ask what is true. */
    const honest = async <T>(work: (tab: Tab) => Promise<T>) => {
        await middle.late;
        f.network.cut();
        const tab = await connect(access);
        try {
            return await work(tab);
        } finally {
            tab.session.close();
        }
    };
    return { f, middle, run, honest, link };
}

test('linking: a cheat never links anyone, reads anything or leaves this browser believing something untrue', async (t) => {
    const f = await linkedSetup(t);
    const middle = new Middle(f.network);
    const total = await middle.each(async (name, isHonest) => {
        const store = memoryStore();
        const access = createLinkedAccess({ provider: middle.provider, store, origin });
        const offer = await f.offer();
        // The person presses Allow every time, which is the worst case.
        const outcome = await settle(f, middle, access.link(offer, 'Safari on iPad').outcome);
        await f.owner('DELETE', '/api/link');
        const devices = f.store.linkedDevices();
        assert.ok(devices.length <= 1, name);
        if (isHonest) assert.equal(outcome?.allowed, true);
        if (outcome?.allowed) {
            assert.equal(devices[0]?.deviceId, outcome.link.deviceId, name);
            await middle.late;
            f.network.cut();
            const real = createLinkedAccess({ provider: f.network.device, store, origin });
            assert.equal((await connect(real)).welcome.lock.state, 'setup', name);
        } else assert.equal(store.kept.has('link'), false, name);
        middle.hides('Safari on iPad', 'Test Computer', offer.offerId, origin);
        // The computer may list a device that never heard the yes. It has no lock, so it can do nothing.
        for (const { deviceId, method } of devices) {
            assert.equal(method, undefined, name);
            await f.owner('DELETE', connectorApi.device(deviceId));
        }
    });
    assert.ok(total >= 8);
    assert.deepEqual(f.sent, []);
});

test('unlocking: a cheat never unlocks, never counts a try twice, and the lock says the truth afterwards', async (t) => {
    const { f, middle, run, honest, link } = await linked(t);
    await honest((tab) => tab.pin('802417', 'setup'));
    const wrongPins = () => f.store.linkedDevice(link.deviceId)!.wrongPins;
    for (const [pin, right] of [['802417', true], ['200001', false]] as const) {
        middle.cheat = undefined;
        middle.count = 0;
        middle.seen = [];
        await middle.each(async (name, isHonest) => {
            f.pass(16 * 60_000);
            const heard = await run((tab) => tab.pin(pin));
            if (isHonest) assert.equal(heard?.ok, right);
            const lock = await honest(async (tab) => tab.welcome.lock);
            if (right) {
                // A PIN that got there may still be being checked. It counts as wrong until then.
                await until(() => wrongPins() === 0);
                if (heard?.ok) assert.equal(lock.state, 'unlocked', name);
            } else {
                assert.equal(lock.state, 'locked', name);
                assert.notEqual(heard?.ok, true, name);
                assert.ok(wrongPins() <= 1, name);
                if (heard) assert.equal(wrongPins(), 1, name);
            }
            middle.hides(pin, 'Test Computer', link.deviceId);
            f.store.changeLinkedDevice(link.deviceId, (device) => { device.wrongPins = 0; });
        });
    }
    assert.deepEqual(f.sent, []);
});

test('sending: a cheat never sends twice, and after a lost answer the device learns what happened', async (t) => {
    const { f, middle, run, honest } = await linked(t);
    await honest((tab) => tab.pin('802417', 'setup'));
    const seen = { sent: 0, none: 0 };
    await middle.each(async (name, isHonest) => {
        const body = f.message('Secret plan: ' + name);
        const times = () => f.sent.filter((text) => text === body.text).length;
        const heard = await run((tab) => tab.send('POST', f.messages, body));
        if (isHonest) assert.equal(heard?.status, 200);
        if (heard?.status === 200) assert.equal(times(), 1, name);
        const { outcome } = await honest((tab) => tab.ask('GET', connectorApi.sendOutcome(f.thread.id, body.idempotencyKey)));
        assert.equal(outcome, times() ? 'sent' : 'none', name);
        seen[outcome as 'sent' | 'none']++;
        // Trying again, as a person would, is safe either way.
        assert.equal((await honest((tab) => tab.send('POST', f.messages, body))).status, 200, name);
        assert.equal(times(), 1, name);
        assert.equal(f.store.listMessages(owner, f.thread.id).filter(({ content }) => content === body.text).length, 1, name);
        middle.hides('Secret plan', 'Private', link(f));
    });
    // Both kinds happened, or this proves little.
    assert.ok(seen.sent > 5 && seen.none > 5, JSON.stringify(seen));
});
const link = (f: Setup) => f.store.linkedDevices()[0]!.deviceId;

test('approving: a cheat never approves, and never decides twice', async (t) => {
    const { f, middle, run, honest } = await linked(t);
    const key = new TestPasskey();
    await honest((tab) => tab.passkey(key, 'setup'));
    await f.owner('PATCH', connectorApi.device(link(f)), { approvals: true });
    await until(() => f.store.linkedDevices()[0]!.approvals);
    const lost = { decided: 0, open: 0 };
    await middle.each(async (name, isHonest) => {
        const before = f.decided.length;
        const a = f.approval();
        const path = connectorApi.resolveApproval(a.approvalId);
        const body = { ...f.generations(), optionId: 'yes', action: a.action, target: a.target };
        const approve = async (tab: Tab) => {
            const agreed = await tab.approve(key, 'POST', path, body);
            return tab.send('POST', path, body, agreed.ok ? agreed.approval : undefined);
        };
        const heard = await run(approve);
        if (isHonest) assert.equal(heard?.status, 200);
        await wait(20);
        const isOpen = f.store.getApproval(owner, a.approvalId).status === 'pending';
        assert.equal(f.decided.length - before, isOpen ? 0 : 1, name);
        if (heard?.status === 200) assert.equal(isOpen, false, name);
        if (heard?.status !== 200) lost[isOpen ? 'open' : 'decided']++;
        const shown = (await honest((tab) => tab.ask('GET', f.messages))).approvals as { approvalId: string; status: string }[];
        assert.equal(shown.find(({ approvalId }) => approvalId === a.approvalId)!.status, isOpen ? 'pending' : 'allowed_once', name);
        const again = await honest(approve);
        assert.equal(again.status, isOpen ? 200 : 409, name);
        assert.equal(f.decided.length - before, 1, name);
        middle.hides('Private operation', 'Private Target', a.approvalId);
    });
    assert.ok(lost.decided > 0 && lost.open > 5, JSON.stringify(lost));
});
