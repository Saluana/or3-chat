/** The disk fills while OpenClaw is working, so its approval cards and live text can't be saved for a while. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openClawChannelSessionKey } from '../../src/adapters/channel/index.ts';
import { AgentApi, ConnectorRuntime, JournalStore, type AgentBinding, type AgentThread } from '../../src/index.ts';
import { owner } from '../core/fixture.ts';

const diskFull = (): Error => Object.assign(Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
const newCard = /^INSERT INTO approvals/;
const closedCard = /^UPDATE approvals/;
/** The last write of a batch, so its text has been written and must be rolled back. */
const cursor = /channel_records/;

/** A turn that OpenClaw accepted. `orphan` leaves a card behind from before the watcher started. */
async function setup(t: TestContext, { orphan = false } = {}) {
    const home = mkdtempSync(join(import.meta.dirname, '.watchers-'));
    const store = new JournalStore({ dataDir: join(home, 'data'), hostName: 'Test Host' });
    store.setToggles({ userEnabled: true });

    // Statements fail inside the store's own transaction, as they do on a full disk.
    const fault = { sql: undefined as RegExp | undefined, left: 0, error: diskFull, hits: 0 };
    const inner = store as unknown as { run(sql: string, ...params: unknown[]): unknown };
    const run = inner.run;
    t.mock.method(inner, 'run', function (this: typeof inner, sql: string, ...params: unknown[]) {
        if (fault.left > 0 && fault.sql?.test(sql.trim()) && !/^SELECT/.test(sql.trim())) {
            fault.left--;
            fault.hits++;
            throw fault.error();
        }
        return run.call(this, sql, ...params);
    });
    const fail = (sql: RegExp, times = Infinity, error = diskFull) => Object.assign(fault, { sql, left: times, error, hits: 0 });
    const freeSpace = () => { fault.left = 0; };

    const now = Date.now();
    const peer = {
        approvals: [] as object[],
        events: [] as { seq: number; at: number; type: string; delta: string }[],
        promptPolls: 0,
        cursors: [] as number[],
        /** What OpenClaw was told about its approvals. */
        decisions: [] as string[],
    };
    const ask = (id: string) => ({ id, title: 'Remove ' + id, detail: 'rm ' + id, createdAt: now, expiresAt: now + 600_000, allowOnce: true });
    const say = (delta: string) => { peer.events.push({ seq: peer.events.length + 1, at: now, type: 'text', delta }); };
    const runtime = new ConnectorRuntime({
        store,
        detection: {
            homeDir: home, env: {}, pathOverride: '/test',
            fsProbe: {
                listDirectory: () => [], isDirectory: () => true, isFile: (file) => !file.endsWith('/setup-pending'), realPath: path => path,
                isExecutable: file => file.endsWith('/openclaw'),
                readTextFile: path => path.endsWith('openclaw.json')
                    ? '{"plugins":{"entries":{"or3":{"enabled":true}}}}' : '{"channels":["or3"]}',
            },
        },
        channelPeer: () => ({
            describe: async () => ({
                features: ['live'], approvals: true,
                identity: { pluginId: 'or3', agentId: 'main', instanceId: 'peer' },
                capabilities: { proactiveMessages: true, scheduling: true, sessionIsolationMode: 'per-conversation' },
            }),
            applyCredential: async () => {},
            resolveSessionKey: async input => openClawChannelSessionKey('main', input.bindingId, input.conversationId),
            flushQueue: async () => {},
            deliverReply: async ({ requestId }) => {
                if (orphan) {
                    const { hostGeneration, bindingGeneration } = store.getBinding(owner, id);
                    store.createApproval(owner, {
                        approvalId: 'orphan', requestId, threadId: thread.id, bindingId: id, hostGeneration, bindingGeneration,
                        kind: 'approval', hostName: 'Test Host', action: 'Old card', target: 'old', summary: 'old',
                        options: [{ id: 'deny', label: 'Deny', kind: 'deny' }],
                        createdAt: now, expiresAt: now + 600_000, status: 'pending',
                    });
                    fail(closedCard);
                }
                return { status: 'accepted' };
            },
            lookupReply: async () => ({ status: 'accepted' }),
            decideApproval: async ({ decision }) => { peer.decisions.push(decision); return { status: 'accepted' }; },
            pendingApprovals: async () => { peer.promptPolls++; return { approvals: peer.approvals, questions: [] }; },
            events: async ({ after }) => {
                peer.cursors.push(after);
                await delay(20);
                const events = peer.events.filter(event => event.seq > after);
                return { events, seq: events.at(-1)?.seq ?? after, known: true, done: false };
            },
        }),
    });
    const api = new AgentApi({ store, runtime });
    let closing: Promise<void> | undefined;
    const close = () => closing ??= Promise.resolve(api.close());
    t.after(async () => {
        freeSpace();
        await close();
        store.close();
        rmSync(home, { recursive: true, force: true });
    });
    await api.start();
    const client = api.connect({ kind: 'owner', from: 'window' });
    const post = async <T>(path: string, body: Record<string, unknown>) => {
        const answer = await client.request({ method: 'POST', path: '/api/' + path, body });
        assert.equal(answer.status, 200, path + ' ' + JSON.stringify(answer.body));
        return answer.body as T;
    };
    const { binding: { id, hostGeneration, bindingGeneration } } =
        await post<{ binding: AgentBinding }>('bindings', { agentKey: 'openclaw' });
    const { thread } = await post<{ thread: AgentThread }>('threads', { bindingId: id });
    await post('threads/' + thread.id + '/messages', { text: 'go', idempotencyKey: randomUUID(), hostGeneration, bindingGeneration });

    const until = (check: () => void) => t.waitFor(check, { timeout: 8000, interval: 10 });
    await until(() => assert.ok(peer.promptPolls > 0 && peer.cursors.length > 0));
    // Read without `listApprovals`, which also expires old cards.
    const cards = () => store.listEvents(owner, thread.id)
        .flatMap(event => event.type === 'approval.request' ? [event.approval.approvalId] : [])
        .map(card => store.getApproval(owner, card)).map(card => card.action + ' ' + card.status);
    const live = () => store.listEvents(owner, thread.id).flatMap(event => event.type === 'message.delta' ? [event.delta] : []);
    const morePolls = async (count = 2) => {
        const { promptPolls } = peer;
        await until(() => assert.ok(peer.promptPolls >= promptPolls + count));
    };
    return { peer, fault, fail, freeSpace, ask, say, close, post, id, until, cards, live, morePolls };
}

test('an approval asked for while the disk is full appears once, when there is space', async t => {
    const s = await setup(t);
    s.fail(newCard);
    s.peer.approvals = [s.ask('a1')];
    await s.until(() => assert.ok(s.fault.hits > 0));
    assert.deepEqual(s.cards(), []);
    s.freeSpace();
    await s.until(() => assert.deepEqual(s.cards(), ['Remove a1 pending']));
    await s.morePolls();
    assert.deepEqual(s.cards(), ['Remove a1 pending']);
    // The card still reaches OpenClaw: pausing refuses what is waiting.
    await s.post('bindings/' + s.id + '/pause', {});
    await s.until(() => assert.deepEqual(s.peer.decisions, ['deny']));
});

test('an approval OpenClaw takes back while the disk is full closes once there is space', async t => {
    const s = await setup(t);
    s.peer.approvals = [s.ask('a1'), s.ask('a2')];
    await s.until(() => assert.equal(s.cards().length, 2));
    s.fail(closedCard);
    s.peer.approvals = [s.ask('a2')];
    await s.until(() => assert.ok(s.fault.hits > 0));
    assert.deepEqual(s.cards(), ['Remove a1 pending', 'Remove a2 pending']);
    s.freeSpace();
    await s.until(() => assert.deepEqual(s.cards(), ['Remove a1 cancelled', 'Remove a2 pending']));
    await s.morePolls();
    assert.deepEqual(s.cards(), ['Remove a1 cancelled', 'Remove a2 pending']);
    assert.deepEqual(s.peer.decisions, [], 'OpenClaw is not refused what it took back');
});

test('a card left from before is closed once there is space, and new ones appear', async t => {
    const s = await setup(t, { orphan: true });
    s.peer.approvals = [s.ask('a1')];
    await s.until(() => assert.ok(s.fault.hits > 0));
    assert.deepEqual(s.cards(), ['Old card pending']);
    s.freeSpace();
    await s.until(() => assert.deepEqual(s.cards(), ['Old card cancelled', 'Remove a1 pending']));
    await s.morePolls();
    assert.deepEqual(s.cards(), ['Old card cancelled', 'Remove a1 pending']);
    assert.deepEqual(s.peer.decisions, []);
});

test('live text that could not be saved is asked for again from the same place', async t => {
    const s = await setup(t);
    s.say('one ');
    await s.until(() => assert.deepEqual(s.live(), ['one ']));
    s.fail(cursor);
    s.say('two ');
    await s.until(() => assert.ok(s.fault.hits > 0));
    assert.deepEqual(s.live(), ['one '], 'nothing is half saved');
    s.say('three');
    s.freeSpace();
    await s.until(() => assert.deepEqual(s.live(), ['one ', 'two ', 'three']));
    await s.until(() => assert.equal(s.peer.cursors.at(-1), 3));
    assert.deepEqual([...new Set(s.peer.cursors)], [0, 1, 3], 'the cursor never moved past unsaved text');
    s.say('!');
    await s.until(() => assert.deepEqual(s.live(), ['one ', 'two ', 'three', '!']));
});

test('a second failure in a row is tried again, for cards, closing cards and live text', async t => {
    const s = await setup(t);
    s.fail(newCard, 2);
    s.peer.approvals = [s.ask('a1')];
    await s.until(() => assert.deepEqual(s.cards(), ['Remove a1 pending']));
    assert.equal(s.fault.hits, 2);
    s.fail(closedCard, 2);
    s.peer.approvals = [];
    await s.until(() => assert.deepEqual(s.cards(), ['Remove a1 cancelled']));
    assert.equal(s.fault.hits, 2);
    const started = Date.now();
    s.fail(cursor, 2);
    s.say('one');
    await s.until(() => assert.deepEqual(s.live(), ['one']));
    assert.equal(s.fault.hits, 2);
    assert.ok(Date.now() - started >= 700, 'waits 250 ms, then 500 ms');
});

for (const code of ['stale_authority', 'turn_closed']) {
    test('a store refusal (' + code + ') still ends both watchers', async t => {
        const s = await setup(t);
        s.fail(newCard, 1, () => Error(code));
        s.peer.approvals = [s.ask('a1')];
        await s.until(() => assert.equal(s.fault.hits, 1));
        const { promptPolls } = s.peer;
        s.fail(cursor, 1, () => Error(code));
        s.say('one');
        await s.until(() => assert.equal(s.fault.hits, 1));
        const polls = s.peer.cursors.length;
        await delay(1200);
        assert.equal(s.peer.promptPolls, promptPolls);
        assert.equal(s.peer.cursors.length, polls);
        assert.deepEqual([s.cards(), s.live()], [[], []]);
    });
}

for (const how of ['pausing OpenClaw', 'closing the connector']) {
    test(how + ' while waiting for space stops both watchers and refuses nothing', async t => {
        const s = await setup(t);
        s.peer.approvals = [s.ask('a1')];
        await s.until(() => assert.equal(s.cards().length, 1));
        // The card can't be closed, then neither can the text be saved.
        s.fail(closedCard);
        s.peer.approvals = [];
        await s.until(() => assert.ok(s.fault.hits > 0));
        s.fail(new RegExp(closedCard.source + '|' + cursor.source));
        s.say('one');
        const polls = s.peer.cursors.length;
        await s.until(() => assert.ok(s.fault.hits > 1 && s.peer.cursors.length > polls));
        s.freeSpace();
        if (how === 'pausing OpenClaw') await s.post('bindings/' + s.id + '/pause', {});
        else await s.close();
        const { promptPolls, cursors: { length } } = s.peer;
        const text = s.live();
        await delay(1200);
        assert.deepEqual([s.peer.promptPolls, s.peer.cursors.length, s.live()], [promptPolls, length, text]);
        assert.deepEqual(s.peer.decisions, []);
    });
}
