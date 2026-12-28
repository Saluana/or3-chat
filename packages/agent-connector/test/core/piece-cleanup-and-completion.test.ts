import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { queryObjects } from 'node:v8';
import { AcpAdapter } from '../../src/adapters/acp/acp-client.ts';
import { SimulatedAdapter } from '../../src/adapters/simulated/simulated-adapter.ts';
import type { AdapterEvent } from '../../src/adapters/types.ts';
import { createWorkingDirectoryPolicy, evaluateWorkingDirectory } from '../../src/catalog/working-directory.ts';
import { AgentApi, ConnectorRuntime, JournalStore, type AgentEvent, type TurnRecord } from '../../src/index.ts';
import { installMock } from '../acp/fixtures/install-mock.ts';
import { fixture, owner } from './fixture.ts';

const database = (store: JournalStore) => (store as unknown as { db: DatabaseSync }).db;

/** The next `count` saves reach COMMIT and find the disk full. SQLite undoes them for real. */
function fillDisk(store: JournalStore, count = 1) {
    const db = database(store);
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
        if (sql === 'COMMIT' && count > 0) {
            count--;
            throw new Error('database or disk is full');
        }
        return exec(sql);
    };
    return () => assert.equal(count, 0, 'every planned save failed');
}

/** Two chats, each with a reply on its way. */
function chats(t: TestContext) {
    const { store, thread, queue } = fixture(t);
    const start = (turn: TurnRecord) => {
        store.markDispatched(owner, turn.requestId);
        store.markAgentAccepted(owner, turn.requestId);
        const base = () => ({
            eventId: randomUUID(), bindingId: 'binding', threadId: turn.threadId, requestId: turn.requestId, timestamp: 1000,
        });
        const say = (delta: string) => {
            store.appendEvent(owner, { ...base(), type: 'message.delta', role: 'assistant', delta });
            store.flushDeltas(turn.requestId);
        };
        return {
            ...turn,
            say,
            /** Returns the number the undone text had, which the next event gets. */
            sayOnFullDisk(delta: string) {
                const lost = last(store) + 1;
                const failed = fillDisk(store);
                assert.throws(() => say(delta), /disk is full/);
                failed();
                assert.equal(last(store), lost - 1, 'the text was undone');
                return lost;
            },
            tool: (summary: string) => store.appendEvent(owner, {
                ...base(), type: 'tool.activity', summary, toolName: 'delete', toolCallId: 'tool', status: 'completed',
            }) as AgentEvent,
            finish: (content: string) => store.appendEvent(owner, {
                ...base(), type: 'message.complete', role: 'assistant', messageId: randomUUID(), content,
            }) as AgentEvent,
            events: (type: AgentEvent['type']) => store.listEvents(owner, turn.threadId)
                .filter((event) => event.requestId === turn.requestId && event.type === type),
            answers: () => store.listMessages(owner, turn.threadId)
                .filter((message) => message.role === 'assistant' && message.requestId === turn.requestId)
                .map(({ content, incomplete }) => ({ content, incomplete: !!incomplete })),
        };
    };
    const second = store.createThread(owner, { bindingId: 'binding', title: 'Other chat' });
    const other = store.storeTurn(owner, {
        threadId: second.id,
        idempotencyKey: randomUUID(),
        userText: 'Another prompt',
        hostGeneration: store.getHostState().hostGeneration,
        bindingGeneration: store.getBinding(owner, 'binding').bindingGeneration,
    }).turn;
    return { store, chat: start(queue()), other: start(other) };
}
const last = (store: JournalStore) =>
    Number(database(store).prepare('SELECT MAX(seq) seq FROM journal_events').get()!.seq);
const intact = (store: JournalStore) =>
    assert.deepEqual(database(store).prepare('PRAGMA foreign_key_check').all(), []);
const whole = (content: string) => [{ content, incomplete: false }];

for (const place of ['the same chat', 'another chat']) {
    test(`an activity in ${place} that took the number of undone text stays when the answer is saved`, (t) => {
        const { store, chat, other } = chats(t);
        chat.say('first ');
        const lost = chat.sayOnFullDisk('middle ');
        const target = place === 'the same chat' ? chat : other;
        assert.equal(target.tool('Deleted folder').seq, lost, 'the number is used again');
        chat.say('end');
        chat.finish('first middle end');
        assert.deepEqual(chat.answers(), whole('first middle end'));
        assert.deepEqual(target.events('tool.activity').map((event) => event.seq), [lost]);
        assert.deepEqual(store.listActivity(owner, target.threadId).activity.map((item) => item.summary), ['Deleted folder']);
        assert.deepEqual(chat.events('message.delta'), [], 'the stored pieces are gone');
        intact(store);
    });
}

test('an answer or text in another chat that took the number stays too', (t) => {
    const { store, chat, other } = chats(t);
    let lost = chat.sayOnFullDisk('one ');
    other.say('their text ');
    assert.equal(last(store), lost);
    lost = chat.sayOnFullDisk('two');
    assert.equal(other.tool('Read notes').seq, lost);
    chat.finish('one two');
    assert.equal(store.listActivity(owner, other.threadId).partials[0]?.text, 'their text ');

    const next = chats(t);
    lost = next.chat.sayOnFullDisk('lost');
    assert.equal(next.other.finish('their answer').seq, lost);
    next.chat.finish('lost');
    assert.deepEqual(next.other.answers(), whole('their answer'));
    assert.deepEqual(next.chat.answers(), whole('lost'));
    assert.deepEqual(chat.answers(), whole('one two'));
    intact(store);
    intact(next.store);
});

test('the answer itself can take the number of undone text', (t) => {
    const { store, chat } = chats(t);
    chat.say('first ');
    const lost = chat.sayOnFullDisk('end');
    assert.equal(chat.finish('first end').seq, lost, 'the number is used again');
    assert.deepEqual(chat.answers(), whole('first end'));
    assert.deepEqual(chat.events('message.delta'), []);
    assert.equal(store.markCompleted(owner, chat.requestId).state, 'completed');
    intact(store);
});

test('a second failed save before space returns still ends in the exact answer', (t) => {
    const { store, chat, other } = chats(t);
    chat.say('first ');
    const lost = chat.sayOnFullDisk('second ');
    assert.equal(chat.sayOnFullDisk('third '), lost, 'both got the same number');
    assert.equal(other.tool('Deleted folder').seq, lost);
    chat.say('fourth');
    chat.finish('first second third fourth');
    assert.deepEqual(chat.answers(), whole('first second third fourth'));
    assert.equal(other.events('tool.activity').length, 1);
    assert.deepEqual(chat.events('message.delta'), []);
    intact(store);
});

test('without a failure the answer replaces its own text and nothing else', (t) => {
    const { store, chat, other } = chats(t);
    chat.say('first ');
    other.say('their text');
    chat.tool('Read notes');
    chat.say('end');
    assert.equal(chat.events('message.delta').length, 2);
    chat.finish('first end');
    assert.deepEqual(chat.answers(), whole('first end'));
    assert.deepEqual(chat.events('message.delta'), []);
    assert.equal(chat.events('tool.activity').length, 1);
    assert.equal(other.events('message.delta').length, 1);
    intact(store);
});

function agentHome(t: TestContext) {
    const home = mkdtempSync(join(import.meta.dirname, '.test-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    installMock(bin, {});
    mkdirSync(join(home, '.hermes'));
    writeFileSync(join(home, '.hermes/config.yaml'), '');
    t.after(() => rmSync(home, { recursive: true, force: true }));
    return { home, bin };
}

for (const agent of ['hermes', 'simulated']) {
    test(agent + ' releases uploads after completion while retaining the send receipt', async t => {
        class Upload {
            name = 'sample.png';
            mimeType = 'image/png';
            sizeBytes = 2;
            dataBase64 = 'aGk=';
        }
        const { home, bin } = agentHome(t);
        const adapter = agent === 'simulated' ? new SimulatedAdapter()
            : new AcpAdapter({ agentKey: agent, homeDir: home, pathOverride: bin });
        t.after(() => adapter.disconnect());
        const workingDirectory = createWorkingDirectoryPolicy(evaluateWorkingDirectory(undefined, undefined, { homeDir: home }));
        await adapter.connect({ hostName: 'Office Mac', workingDirectory });
        const { remoteSessionId } = await adapter.openSession({ threadId: 'chat', workingDirectory });
        const request = { threadId: 'chat', remoteSessionId, requestId: 'photo', text: 'look' };
        const send = () => adapter.sendTurn({ ...request, attachments: [new Upload()], onEvent() {} });
        assert.equal((await send()).completed, true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(queryObjects(Upload, { format: 'count' }), 0);
        assert.equal(await adapter.reconcileTurn(request), 'completed');
    });
}

for (const saved of [true, false]) {
    test(`the agent client reports a turn whose answer was ${saved ? 'saved as completed' : 'not saved as uncertain'}`, async (t) => {
        const { home, bin } = agentHome(t);
        const adapter = new AcpAdapter({ agentKey: 'hermes', homeDir: home, pathOverride: bin, killGraceMs: 200 });
        t.after(() => adapter.disconnect());
        const workingDirectory = createWorkingDirectoryPolicy(evaluateWorkingDirectory(undefined, undefined, { homeDir: home }));
        await adapter.connect({ hostName: 'Office Mac', workingDirectory });
        const { remoteSessionId } = await adapter.openSession({ threadId: 'chat', workingDirectory });
        const events: AdapterEvent[] = [];
        const result = await adapter.sendTurn({
            threadId: 'chat', remoteSessionId, requestId: 'request', text: 'hello',
            onEvent: (event) => {
                if (!saved && event.type === 'message.complete') throw new Error('database or disk is full');
                events.push(event);
            },
        });
        const states = events.flatMap((event) => event.type === 'turn.state' ? [event.state] : []);
        assert.deepEqual(result, saved
            ? { accepted: true, completed: true }
            : { accepted: true, completed: false, uncertain: true });
        assert.equal(states.at(-1), saved ? 'completed' : 'uncertain');
        assert.equal(states.includes('completed'), saved);
        assert.deepEqual(events.flatMap((event) => event.type === 'message.complete' ? [event.text] : []),
            saved ? ['Hello from the mock.'] : []);
        const check = () => adapter.reconcileTurn({ remoteSessionId, requestId: 'request' });
        assert.equal(await check(), saved ? 'completed' : 'uncertain');
        assert.equal(await check(), saved ? 'completed' : 'uncertain', 'asking again changes nothing');
    });
}

for (const failure of ['none', 'the last text', 'the answer', 'the completed state'] as const) {
    test(`a chat and its Check button are honest when the save that fails is: ${failure}`, async (t) => {
        const { home, bin } = agentHome(t);
        const store = new JournalStore({ dataDir: join(home, 'data'), hostName: 'Test Computer' });
        const runtime = new ConnectorRuntime({ store, detection: { homeDir: home, pathOverride: bin, env: {} } });
        const api = new AgentApi({ store, runtime });
        t.after(async () => {
            await api.close();
            store.close();
        });
        await api.start();
        const client = api.connect({ kind: 'owner', from: 'window' });
        const request = async (method: string, path: string, body: unknown) => {
            const response = await client.request({ method, path: '/api/' + path, body });
            assert.equal(response.status, 200, JSON.stringify(response.body));
            return response.body as Record<string, any>;
        };
        await request('PATCH', 'host/toggles', { userEnabled: true });
        const { binding } = await request('POST', 'bindings', { agentKey: 'hermes' });
        const { thread } = await request('POST', 'threads', { bindingId: binding.id });

        let failed = () => {};
        const append = store.appendEvent.bind(store);
        store.appendEvent = (ownerId, event, files) => {
            const answer = event.type === 'message.complete';
            if (answer && failure === 'the answer') {
                store.flushDeltas();
                failed = fillDisk(store);
            }
            // The disk stays full from the last text until the answer has failed too.
            if (failure === 'the last text' && event.type === 'message.delta' && event.delta === 'there.') full = true;
            try {
                return append(ownerId, event, files);
            } finally {
                if (answer) full = false;
                // Store the first piece by itself, without waiting for the timer.
                if (event.type === 'message.delta' && event.delta === 'Hello ') store.flushDeltas();
            }
        };
        const db = database(store);
        const exec = db.exec.bind(db);
        let full = false;
        db.exec = (sql) => {
            if (full && sql === 'COMMIT') throw new Error('database or disk is full');
            return exec(sql);
        };
        if (failure === 'the completed state') {
            // Both the client and the caller of the turn try to save it.
            const complete = store.markCompleted.bind(store);
            let left = 2;
            store.markCompleted = (...args) => {
                if (left-- > 0) failed = fillDisk(store);
                return complete(...args);
            };
        }
        const { hostGeneration, bindingGeneration } = store.getBinding(owner, binding.id);
        const { turn } = await request('POST', `threads/${thread.id}/messages`, {
            text: '[think]' + JSON.stringify([{ reply: 'Hello ' }, { reply: 'there.' }]),
            idempotencyKey: randomUUID(), hostGeneration, bindingGeneration,
        });
        const state = () => store.getTurn(owner, turn.requestId).state;
        const settled = failure === 'none' ? 'completed' : 'uncertain';
        await t.waitFor(() => assert.ok(!['dispatched', 'agent_accepted'].includes(state())), { timeout: 5000, interval: 10 });
        failed();
        assert.equal(state(), settled);
        const answers = () => store.listMessages(owner, thread.id).filter((message) => message.role === 'assistant')
            .map(({ content, incomplete }) => ({ content, incomplete: !!incomplete }));
        // What was stored before the failure is kept and shown as unfinished.
        const kept = {
            none: whole('Hello there.'),
            'the last text': [{ content: 'Hello ', incomplete: true }],
            'the answer': [{ content: 'Hello there.', incomplete: true }],
            'the completed state': whole('Hello there.'),
        }[failure];
        assert.deepEqual(answers(), kept);

        await request('POST', `threads/${thread.id}/turns/${turn.requestId}/check`, {});
        assert.equal(state(), kept[0]!.incomplete ? 'uncertain' : 'completed');
        assert.deepEqual(answers(), kept);
        intact(store);
    });
}
