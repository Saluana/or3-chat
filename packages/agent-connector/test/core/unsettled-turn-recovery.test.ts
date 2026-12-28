import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as settle } from 'node:timers/promises';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import type { ApiEvent } from '../../../agent-link/src/contract/index.ts';
import { AgentApi, type AdapterRuntime, type AgentEvent } from '../../src/index.ts';
import { fixture, owner } from './fixture.ts';

type Send = () => { dispatched: true; accepted: true; completed: true };
const answered: Send = () => ({ dispatched: true, accepted: true, completed: true });

async function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = fixture(t);
    let send = answered;
    const runtime = {
        detectCatalog: () => [], pauseBinding() {}, resumeBinding() {}, reconnectBinding() {}, disconnectBinding() {},
        cancelApproval() {}, connect: () => assert.fail(), sendTurn: () => send(), resolve: () => true, cancel: () => true,
    } as unknown as AdapterRuntime;
    const api = new AgentApi({ store: f.store, runtime });
    await api.start();
    t.after(() => api.close());
    const client = api.connect({ kind: 'local' });
    const heard: AgentEvent[] = [];
    const stream = { ended: false };
    const hear = (item: ApiEvent) => {
        if (item.type === 'event') heard.push(item.event as AgentEvent);
    };
    client.subscribe({ send: hear, end: () => void (stream.ended = true) });

    // Fails inside SQLite, so the store really rolls back as it does on a full disk.
    const { db } = f.store as unknown as { db: DatabaseSync };
    const fillDisk = () => db.exec(`CREATE TEMP TRIGGER disk_full BEFORE UPDATE ON main.delivery_journal
        BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    const freeDisk = () => db.exec('DROP TRIGGER temp.disk_full');
    const marks = t.mock.method(f.store, 'markUncertain');
    const reads = t.mock.method(f.store, 'getTurn');

    const post = async (path: string, body: Record<string, unknown> = {}) => {
        const result = await client.request({ method: 'POST', path, body });
        await settle();
        return { status: result.status, ...(result.body as Record<string, any>) } as Record<string, any>;
    };
    const message = (text: string) => post(connectorApi.messages(f.thread.id),
        { text, idempotencyKey: text, hostGeneration: 1, bindingGeneration: 1 });
    const poll = async () => {
        t.mock.timers.tick(500);
        await settle();
    };
    const state = (id: string) => f.store.getTurn(owner, id).state;
    /** The disk fills while the agent is answering, so the end of the turn can't be saved. */
    const endOnFullDisk = async () => {
        send = () => {
            fillDisk();
            return answered();
        };
        const { turn } = await message('First');
        send = answered;
        assert.equal(state(turn.requestId), 'dispatched');
        return turn.requestId as string;
    };
    /** Whether the next poll still looks after this turn. */
    const isPending = async (id: string) => {
        const [marked, read] = [marks.mock.callCount(), reads.mock.callCount()];
        await poll();
        return marks.mock.callCount() > marked ||
            reads.mock.calls.slice(read).some((call) => call.arguments[1] === id);
    };
    return { ...f, api, heard, stream, freeDisk, marks, post, message, poll, state, endOnFullDisk, isPending,
        fail: () => void (send = () => { throw Error('connection lost'); }) };
}

test('a turn that ended on a full disk is settled once there is space, and the chat goes on', async (t) => {
    const f = await setup(t);
    const id = await f.endOnFullDisk();
    assert.equal((await f.message('Second')).outcome, 'queued');
    f.freeDisk();
    await f.poll();
    assert.equal(f.state(id), 'uncertain');
    assert.equal(f.stream.ended, false);
    assert.ok(f.heard.some((event) => event.type === 'turn.state' &&
        event.requestId === id && event.state === 'uncertain'));
    // Nothing goes out by itself after an unknown result.
    assert.deepEqual(f.store.listQueued(owner, f.thread.id).map((item) => item.state), ['held']);
    assert.equal(await f.isPending(id), false);
    assert.equal((await f.post(connectorApi.acknowledgeTurn(f.thread.id, id))).status, 200);
    const next = await f.message('Third');
    assert.equal(next.status, 200);
    assert.equal(f.state(next.turn.requestId), 'completed');
});

test('a disk that is still full neither ends the event streams nor stops later tries', async (t) => {
    const f = await setup(t);
    const id = await f.endOnFullDisk();
    for (let tries = 1; tries <= 2; tries++) {
        const before = f.marks.mock.callCount();
        await f.poll();
        assert.equal(f.marks.mock.callCount(), before + 1);
        assert.ok(f.marks.mock.calls.at(-1)!.error);
        assert.equal(f.state(id), 'dispatched');
        assert.equal(f.stream.ended, false);
    }
    f.freeDisk();
    await f.poll();
    assert.equal(f.state(id), 'uncertain');
    // The same stream hears about it.
    assert.equal(f.stream.ended, false);
    assert.ok(f.heard.some((event) => event.type === 'turn.state' && event.requestId === id && event.state === 'uncertain'));
    assert.equal(await f.isPending(id), false);
});

for (const end of ['completed', 'cancelled', 'uncertain', 'deleted'] as const)
    test(`a turn that became ${end} some other way is left alone`, async (t) => {
        const f = await setup(t);
        const id = await f.endOnFullDisk();
        // Still looked after until then.
        assert.equal(await f.isPending(id), true);
        f.freeDisk();
        if (end === 'completed') f.store.markCompleted(owner, id);
        else if (end === 'uncertain') f.store.markUncertain(owner, id);
        else f.store.markCancelled(owner, id);
        if (end === 'deleted') f.store.deleteThread(owner, f.thread.id);
        const marked = f.marks.mock.callCount();
        await f.poll();
        assert.equal(f.marks.mock.callCount(), marked);
        assert.equal(await f.isPending(id), false);
        assert.equal(f.stream.ended, false);
        if (end !== 'deleted') assert.equal(f.state(id), end);
    });

test('closing leaves an unsettled turn to the next start', async (t) => {
    const f = await setup(t);
    const id = await f.endOnFullDisk();
    await f.api.close();
    f.freeDisk();
    assert.equal(await f.isPending(id), false);
    assert.equal(f.state(id), 'dispatched');
    f.store.reconcileOnRestart();
    assert.equal(f.state(id), 'uncertain');
});

test('with space on the disk, a reply completes and a lost one is uncertain right away', async (t) => {
    const f = await setup(t);
    const { turn } = await f.message('First');
    assert.equal(f.state(turn.requestId), 'completed');
    assert.equal(f.marks.mock.callCount(), 0);
    f.fail();
    const lost = (await f.message('Second')).turn.requestId;
    assert.equal(f.state(lost), 'uncertain');
    assert.equal(f.marks.mock.callCount(), 1);
    assert.equal(await f.isPending(lost), false);
});
