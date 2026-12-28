import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import { AgentApi, type AdapterRuntime, type DispatchResult, type JournalStore, type TurnContext } from '../../src/index.ts';
import { fixture, owner } from './fixture.ts';

const approvalId = 'ask-color';
type Send = (ctx: TurnContext) => DispatchResult | Promise<DispatchResult>;
type Crash = 'before dispatch' | 'after dispatch';
const completed: Send = () => ({ dispatched: true, accepted: true, completed: true });

/** A finished reply that left a question open, and a connector that can lose its process at a chosen moment. */
async function setup(t: TestContext) {
    const f = fixture(t);
    const first = f.queue('first');
    f.store.markDispatched(owner, first.requestId);
    f.store.createApproval(owner, {
        kind: 'question', approvalId, requestId: first.requestId, bindingId: 'binding', threadId: f.thread.id,
        hostName: 'Test Computer', hostGeneration: 1, bindingGeneration: 1, status: 'pending',
        createdAt: 1000, expiresAt: 500_000, action: 'Question', target: 'Color', summary: 'Which color?', detached: true,
        form: [{ id: 'color', label: 'Which color?', type: 'text', required: true }],
        options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'or3-deny', label: 'Skip', kind: 'deny' }],
    });
    f.store.markCompleted(owner, first.requestId);

    const s = {
        store: f.store as JournalStore,
        send: completed,
        /** What reached the agent, across every restart. */
        delivered: [] as string[],
        api: undefined as unknown as AgentApi,
    };
    const start = async () => {
        const runtime = {
            detectCatalog: () => [], pauseBinding() {}, resumeBinding() {}, reconnectBinding() {}, disconnectBinding() {}, cancelApproval() {},
            connect: () => assert.fail(), resolve: () => assert.fail('nobody is waiting on a detached question'), cancel: () => true,
            sendTurn(ctx: TurnContext) {
                s.delivered.push(ctx.turn.userText);
                return s.send(ctx);
            },
        } as unknown as AdapterRuntime;
        s.api = new AgentApi({ store: s.store, runtime });
        await s.api.start({ recoverBindings: true });
    };
    await start();
    t.after(() => s.api.close());

    const ask = async (path: string, body: object = {}) => {
        const { hostGeneration, bindingGeneration } = s.store.getBinding(owner, 'binding');
        const result = await s.api.connect({ kind: 'owner', from: 'window' })
            .request({ method: 'POST', path, body: { hostGeneration, bindingGeneration, ...body } });
        await settle();
        return { status: result.status, ...(result.body as Record<string, any>) } as Record<string, any>;
    };
    const answer = (color: string) =>
        ask(connectorApi.resolveApproval(approvalId), { action: 'Question', target: 'Color', optionId: 'submit', answers: { color } });
    const queue = (idempotencyKey: string, text: string) => ask(connectorApi.queue(f.thread.id), { idempotencyKey, text });
    /** Runs `work` until the process would have died, then opens the same data again. */
    const crash = async (when: Crash, work: () => Promise<unknown>) => {
        const { store } = s;
        const dies = () => { throw Error('process gone'); };
        if (when === 'before dispatch') store.markDispatched = dies;
        else {
            // The agent has the message and has said nothing yet.
            s.send = () => new Promise<never>(() => {});
            store.closeDetachedQuestion = dies;
        }
        await work();
        await s.api.close();
        s.store = f.reopen();
        s.send = completed;
        await start();
    };
    return {
        ...f, s, ask, answer, queue, crash,
        status: () => s.store.getApproval(owner, approvalId).status,
        turn: (key = approvalId) => {
            const found = s.store.turnFor(owner, key);
            return found && [found.state, found.errorCode];
        },
    };
}
const said = (color: string) => `> Which color?\n\n${color}`;

for (const color of ['Red', 'Blue'])
    test(`an answer lost before it was sent goes out once when asked again (${color === 'Red' ? 'same' : 'edited'} answer)`, async (t) => {
        const f = await setup(t);
        await f.crash('before dispatch', () => f.answer('Red'));
        assert.deepEqual([f.turn(), f.status(), f.s.delivered], [['failed', 'not_sent'], 'pending', []]);

        const retry = await f.answer(color);
        assert.deepEqual([retry.status, retry.approval?.status], [200, 'answered']);
        assert.deepEqual(f.s.delivered, [said(color)]);
        for (const again of ['Red', 'Blue']) assert.equal((await f.answer(again)).approval.status, 'answered');
        assert.deepEqual(f.s.delivered, [said(color)], 'asked again, sent once');
    });

test('a second loss before sending still ends in one delivery', async (t) => {
    const f = await setup(t);
    await f.crash('before dispatch', () => f.answer('Red'));
    await f.crash('before dispatch', () => f.answer('Red'));
    assert.deepEqual([f.turn(), f.turn(approvalId + ':1')], [['failed', 'not_sent'], ['failed', 'not_sent']]);
    assert.deepEqual([f.status(), f.s.delivered], ['pending', []]);

    const [one, two] = await Promise.all([f.answer('Red'), f.answer('Red')]);
    assert.deepEqual([one.approval?.status, two.approval?.status], ['answered', 'answered']);
    assert.deepEqual(f.s.delivered, [said('Red')]);
    assert.equal(f.turn(approvalId + ':3'), undefined);
});

test('an answer that may have arrived is neither sent again nor called answered', async (t) => {
    const f = await setup(t);
    await f.crash('after dispatch', () => f.answer('Red'));
    assert.deepEqual([f.turn(), f.status(), f.s.delivered], [['uncertain', undefined], 'pending', [said('Red')]]);
    const refused = async () => {
        for (const color of ['Red', 'Blue']) {
            const retry = await f.answer(color);
            assert.deepEqual([retry.status, retry.code, f.status()], [409, 'result_unconfirmed', 'pending'], color);
        }
        assert.deepEqual(f.s.delivered, [said('Red')]);
    };
    await refused();
    // The app does this by itself before it sends an answer again. It says nothing about what arrived.
    const { requestId } = f.s.store.turnFor(owner, approvalId)!;
    assert.equal((await f.ask(connectorApi.acknowledgeTurn(f.thread.id, requestId))).turn.state, 'acknowledged');
    await refused();

    const skipped = await f.ask(connectorApi.resolveApproval(approvalId), { action: 'Question', target: 'Color', optionId: 'or3-deny' });
    assert.equal(skipped.approval.status, 'denied', 'the owner can still put it away');
    assert.deepEqual(f.s.delivered, [said('Red')]);
});

test('an answer the agent finished closes its question when asked again', async (t) => {
    const f = await setup(t);
    const { store } = f.s;
    const close = store.closeDetachedQuestion.bind(store);
    store.closeDetachedQuestion = () => { throw Error('not saved'); };
    await f.answer('Red');
    store.closeDetachedQuestion = close;
    assert.deepEqual([f.turn(), f.status()], [['completed', undefined], 'pending']);
    assert.equal((await f.answer('Red')).approval?.status, 'answered');
    assert.deepEqual(f.s.delivered, [said('Red')]);
});

test('a recovered answer that may have arrived is not sent a second time', async (t) => {
    const f = await setup(t);
    await f.crash('before dispatch', () => f.answer('Red'));
    await f.crash('after dispatch', () => f.answer('Blue'));
    assert.deepEqual(f.turn(approvalId + ':1'), ['uncertain', undefined]);
    for (const color of ['Blue', 'Red']) {
        const retry = await f.answer(color);
        assert.deepEqual([retry.status, retry.code, f.status()], [409, 'result_unconfirmed', 'pending'], color);
    }
    assert.deepEqual(f.s.delivered, [said('Blue')]);
});

for (const moment of ['before', 'after'] as const)
    test(`an answer cancelled ${moment} it was sent does not count as answered`, async (t) => {
        const f = await setup(t);
        if (moment === 'before') {
            const { store } = f.s;
            const send = store.markDispatched.bind(store);
            // Another process pauses the connector between the two writes.
            store.markDispatched = (...turn) => {
                store.markDispatched = send;
                store.setToggles({ userEnabled: false });
                return send(...turn);
            };
            await f.answer('Red');
            store.setToggles({ userEnabled: true });
            await f.ask('/api/bindings/binding/reconnect');
        } else {
            await f.crash('after dispatch', () => f.answer('Red'));
            f.s.store.markCancelled(owner, f.s.store.turnFor(owner, approvalId)!.requestId);
        }
        assert.deepEqual([f.turn(), f.status()], [['cancelled', undefined], 'pending']);
        const before = moment === 'before' ? [] : [said('Red')];
        assert.deepEqual(f.s.delivered, before);
        for (const color of ['Red', 'Blue']) {
            const retry = await f.answer(color);
            assert.deepEqual([retry.status, retry.code, f.status()], [409, 'result_unconfirmed', 'pending'], color);
        }
        assert.deepEqual(f.s.delivered, before, 'nothing went out again');
    });

test('a queued message lost before it was sent is not reported as sent', async (t) => {
    const f = await setup(t);
    await f.crash('before dispatch', () => f.queue('note', 'Follow up'));
    assert.deepEqual(f.turn('note'), ['failed', 'not_sent']);
    for (const text of ['Follow up', 'Edited']) {
        const retry = await f.queue('note', text);
        assert.deepEqual([retry.status, retry.code, retry.outcome], [409, 'not_sent', undefined], text);
    }
    assert.deepEqual(f.s.delivered, []);
    assert.equal((await f.queue(randomUUID(), 'Follow up')).outcome, 'sent', 'the owner can send it anew');
    assert.deepEqual(f.s.delivered, ['Follow up']);
});

test('an answer that goes through is sent once however often it is asked for', async (t) => {
    const f = await setup(t);
    const answers = await Promise.all([f.answer('Red'), f.answer('Red')]);
    assert.deepEqual(answers.map(a => a.approval?.status), ['answered', 'answered']);
    for (const color of ['Red', 'Blue']) assert.equal((await f.answer(color)).approval.status, 'answered');
    assert.deepEqual([f.s.delivered, f.turn()], [[said('Red')], ['completed', undefined]]);
    assert.deepEqual([(await f.queue('note', 'Hi')).outcome, (await f.queue('note', 'Hi')).outcome], ['sent', 'sent']);
    assert.equal((await f.queue('note', 'Other')).status, 409);
    assert.deepEqual(f.s.delivered, [said('Red'), 'Hi']);
});

test('stopping the reply to an answer keeps its question answered', async (t) => {
    const f = await setup(t);
    f.s.send = () => ({ dispatched: true, accepted: true });
    assert.equal((await f.answer('Red')).approval.status, 'answered');
    const { requestId } = f.s.store.turnFor(owner, approvalId)!;
    assert.equal((await f.ask(connectorApi.cancelTurn(f.thread.id, requestId))).turn.state, 'cancelled');
    assert.equal((await f.answer('Red')).approval.status, 'answered');
    assert.deepEqual(f.s.delivered, [said('Red')]);
});

test('an answer the agent could not take waits in the queue as before', async (t) => {
    const f = await setup(t);
    f.s.send = () => ({ dispatched: false, code: 'agent_offline', message: '' });
    assert.equal((await f.answer('Red')).approval.status, 'answered');
    const waiting = () => f.s.store.listQueued(owner, f.thread.id).map(({ text, state }) => [text, state]);
    assert.deepEqual([f.turn(), waiting()], [['failed', 'agent_offline'], [[said('Red'), 'held']]]);
    assert.equal((await f.answer('Red')).approval.status, 'answered');
    assert.deepEqual([f.s.delivered.length, waiting().length], [1, 1]);
});
