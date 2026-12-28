import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fixture, binding, owner, toggles } from './fixture.ts';
import { isAgentBinding, isAgentEvent, isAgentThread, Envelope, LocalKeyStore } from '../../src/index.ts';

test('restart preserves stored work without replay and classifies interrupted turns honestly', (t) => {
    const f = fixture(t);
    const stored = f.queue(),
        sent = f.queue(),
        accepted = f.queue(),
        external = f.queue(),
        done = f.queue();
    for (const turn of [sent, accepted, external, done]) f.store.markDispatched(owner, turn.requestId);
    for (const turn of [accepted, external, done]) f.store.markAgentAccepted(owner, turn.requestId);
    f.store.appendEvent(owner, {
        eventId: 'tool',
        bindingId: 'binding',
        threadId: f.thread.id,
        requestId: external.requestId,
        timestamp: 1000,
        type: 'tool.activity',
        toolCallId: 'tool-call',
        toolName: 'write',
        summary: 'private',
        status: 'completed',
    });
    f.store.markCompleted(owner, done.requestId);
    const db = f.reopen();
    db.reconcileOnRestart();
    db.reconcileOnRestart();
    assert.deepEqual(
        db.listTurns(owner, f.thread.id).map((r) => r.state),
        ['failed', 'uncertain', 'uncertain', 'uncertain', 'completed'],
    );
    assert.equal(db.getNeedsYouItems(owner).length, 3);
    assert.throws(() => db.markDispatched(owner, accepted.requestId));
    assert.equal(db.getTurn(owner, stored.requestId).errorCode, 'not_sent');
    assert.equal(db.getBinding(owner, 'binding').status, 'offline');
    db.setBindingStatus(owner, 'binding', 'connected');
    assert.equal(f.queue(stored.idempotencyKey).requestId, stored.requestId);
    assert.equal(db.listMessages(owner, f.thread.id).length, 5);
    const events = db.listEvents(owner, f.thread.id);
    assert.ok(events.every(isAgentEvent));
    assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq));
    assert.equal(
        db.getTurn(owner, external.requestId).lastConfirmedSeq,
        events.filter((e) => e.requestId === external.requestId).at(-1)?.seq,
    );
});
test('only a restart identifies the previous binding for an unsent offline draft', t => {
    const f = fixture(t);
    const before = f.store.getBinding(owner, 'binding');
    const db = f.reopen();
    db.reconcileOnRestart();
    const after = db.setBindingStatus(owner, 'binding', 'connected');
    assert.equal(after.restartedFrom, before.bindingGeneration);
    assert.equal(after.bindingGeneration, before.bindingGeneration + 1);
    db.setBindingStatus(owner, 'binding', 'paused');
    assert.equal(db.setBindingStatus(owner, 'binding', 'connected').restartedFrom, undefined);
    db.setBindingStatus(owner, 'binding', 'offline');
    assert.equal(db.getBinding(owner, 'binding').restartedFrom, undefined);
});

test('disable and re-enable permanently fences queued work, preserves history and rejects stale sends', (t) => {
    const { store, thread, queue } = fixture(t);
    store.setToggles(toggles);
    const queued = queue();
    store.setToggles({ instanceEnabled: false });
    store.setToggles(toggles);
    assert.equal(store.getTurn(owner, queued.requestId).state, 'cancelled');
    assert.throws(() => store.markDispatched(owner, queued.requestId));
    assert.throws(() => store.storeTurn(owner, { ...queued, idempotencyKey: 'new' }));
    assert.equal(store.listMessages(owner, thread.id).length, 1);
    assert.equal(queue().hostGeneration, 2);
    store.setBindingStatus(owner, 'binding', 'disconnected');
    assert.throws(() => queue());
    assert.throws(() => store.setBindingStatus(owner, 'binding', 'connected'));
    assert.equal(store.listMessages(owner, thread.id).length, 2);
});
test('atomic channel persistence deduplicates per binding before notifying and preserves destination', (t) => {
    const f = fixture(t);
    const db = f.store;
    for (const id of ['a', 'b']) db.createBinding({ ...binding(id), protocol: 'channel' });
    const input = {
        bindingId: 'a',
        conversationId: 'context',
        eventId: 'stable',
        content: 'Private briefing',
        title: 'Title',
        timestamp: 1000,
    };
    const seen: number[] = [];
    db.subscribe((e) => seen.push(db.listMessages(owner, e.threadId).length));
    assert.throws(() => db.persistChannelMessage(owner, { ...input, timestamp: -1 }));
    const first = db.persistChannelMessage(owner, input);
    assert.equal(first.duplicate, false);
    assert.equal(first.thread.channelConversationId, 'context');
    assert.equal(first.thread.unreadCount, 1);
    assert.equal(db.persistChannelMessage(owner, input).duplicate, true);
    db.persistChannelMessage(owner, { ...input, bindingId: 'b' });
    db.persistChannelMessage(owner, { ...input, conversationId: 'other', eventId: 'next' });
    assert.deepEqual(seen, [1, 1, 1]);
    assert.equal(db.getNeedsYouItems(owner).length, 3);
    db.updateThread(owner, first.thread.id, { muted: true });
    assert.equal(db.getNeedsYouItems(owner).length, 2);
    assert.equal(f.reopen().persistChannelMessage(owner, input).duplicate, true);
});
test('private data is owner-scoped and encrypted in SQLite, WAL and other host files', (t) => {
    const { store, dataDir, thread, approval } = fixture(t);
    const a = approval();
    store.createBinding(binding('second', 'other'));
    assert.equal(store.search(owner, 'private').results.length, 2);
    assert.deepEqual(store.search('other', 'private'), { results: [], partial: false });
    assert.deepEqual([store.search(owner, 'private', 1).partial, store.search(owner, 'private').partial], [true, false]);
    assert.deepEqual(store.listMessages('other', thread.id), []);
    assert.deepEqual(store.getNeedsYouItems('other'), []);
    assert.throws(() => store.getTurn('other', a.requestId));
    assert.throws(() => store.getThread('other', thread.id));
    assert.throws(() => store.getBinding('other', 'binding'));
    assert.throws(() => store.getApproval('other', a.approvalId));
    assert.equal(statSync(join(dataDir, 'owner.key')).mode & 0o777, 0o600);
    for (const file of readdirSync(dataDir)) {
        const bytes = readFileSync(join(dataDir, file));
        for (const marker of [
            'Private Agent',
            'Private Prompt',
            'Private Thread',
            'Private Summary',
            'Private Target',
            'PRIVATE KEY',
        ])
            assert.equal(bytes.includes(marker), false);
    }
    const codec = new Envelope(new LocalKeyStore(dataDir));
    const sealed = codec.encrypt('Private Prompt', 'a');
    assert.throws(() => codec.decrypt(sealed, 'b'), /private_record_unavailable/);
    assert.throws(() => codec.decrypt(sealed.slice(0, -4), 'a'));
});
test('exclusive foreground claim and offline controls use separate handles', (t) => {
    const { store, open, queue } = fixture(t);
    const second = open();
    try {
        store.claimForeground();
        assert.throws(() => second.claimForeground());
        second.setPaused(true);
        assert.throws(() => queue());
        second.setPaused(false);
        assert.equal(queue().state, 'stored');
        store.releaseForeground();
        second.claimForeground();
        second.releaseForeground();
    } finally {
        second.close();
    }
});
test('contract validators reject unknown versions, remote dashboards and ambiguous routing', (t) => {
    const { thread } = fixture(t);
    const b = binding();
    assert.ok(isAgentBinding(b));
    assert.ok(!isAgentBinding({ ...b, schemaVersion: 2 }));
    assert.ok(
        !isAgentBinding({ ...b, capabilities: { ...b.capabilities, localDashboardUrl: 'https://example.org' } }),
    );
    assert.ok(!isAgentThread({ ...thread, remoteSessionId: 'one', channelConversationId: 'two' }));
});

test('recover committed WAL records after an abrupt writer exit', (t) => {
    const f = fixture(t);
    f.close();
    const writer = fileURLToPath(new URL('./interrupted-writer.ts', import.meta.url));
    const child = spawnSync(process.execPath, ['--experimental-strip-types', writer, f.dataDir, f.thread.id], {
        timeout: 5000,
    });
    assert.equal(child.status, 17);
    const db = f.reopen();
    db.reconcileOnRestart();
    assert.deepEqual(
        db.listTurns(owner, f.thread.id).map((turn) => turn.state),
        ['failed', 'uncertain', 'uncertain'],
    );
    assert.equal(db.listMessages(owner, f.thread.id).length, 3);
    db.setBindingStatus(owner, 'binding', 'connected');
    assert.equal(f.queue('in-flight').state, 'uncertain');
    assert.equal(db.listMessages(owner, f.thread.id).length, 3);
});

test('a reviewed summary stays encrypted through refusal and restart until acceptance commits', async (t) => {
    const { DatabaseSync } = await import('node:sqlite');
    const f = fixture(t);
    const summary = 'Reviewed private handoff';
    const fresh = f.store.freshSession(owner, f.thread.id, summary);
    f.store.setDestination(owner, fresh.id, 'remote-first');
    const first = f.store.storeTurn(owner, {
        userText: 'initial prompt',
        threadId: fresh.id,
        idempotencyKey: 'first',
        hostGeneration: 1,
        bindingGeneration: 1,
    }).turn;
    f.store.markDispatched(owner, first.requestId);
    f.store.markFailed(owner, first.requestId, 'needs_auth', true);
    const store = f.reopen();
    store.reconcileOnRestart();
    const binding = store.setBindingStatus(owner, fresh.bindingId, 'connected');
    const db = new DatabaseSync(store.databasePath, { readOnly: true });
    try {
        const column = () =>
            db.prepare('SELECT pending_summary_text FROM agent_threads WHERE id=?').get(fresh.id)!
                .pending_summary_text;
        assert.equal(typeof column(), 'string');
        for (const file of readdirSync(f.dataDir))
            assert.equal(readFileSync(join(f.dataDir, file)).includes(summary), false);
        assert.equal(store.getThread(owner, fresh.id).summaryText, summary);
        const retry = store.storeTurn(owner, {
            threadId: fresh.id,
            userText: 'retry prompt',
            idempotencyKey: 'retry',
            hostGeneration: binding.hostGeneration,
            bindingGeneration: binding.bindingGeneration,
        }).turn;
        store.markDispatched(owner, retry.requestId);
        assert.throws(
            () =>
                store.transaction(() => {
                    store.markAgentAccepted(owner, retry.requestId);
                    throw Error('rollback');
                }),
            /rollback/,
        );
        assert.equal(store.getThread(owner, fresh.id).summaryText, summary);
        store.markAgentAccepted(owner, retry.requestId);
        assert.equal(column(), null);
        assert.equal(store.getThread(owner, fresh.id).summaryText, undefined);
    } finally {
        db.close();
    }
    assert.equal(f.reopen().getThread(owner, fresh.id).summaryText, undefined);
});

test('upgrading the preview schema preserves existing threads and supports fresh summaries', async (t) => {
    const { DatabaseSync } = await import('node:sqlite');
    const f = fixture(t);
    f.queue();
    const path = f.store.databasePath;
    f.close();
    const legacy = new DatabaseSync(path);
    try {
        legacy.exec(
            'ALTER TABLE host_meta DROP COLUMN remote_generation; ALTER TABLE agent_threads DROP COLUMN pending_summary_text',
        );
    } finally {
        legacy.close();
    }
    const upgraded = f.reopen();
    assert.equal(upgraded.getHostState().remoteGeneration, 1);
    assert.equal(upgraded.listMessages(owner, f.thread.id)[0].content, 'Private Prompt');
    const original = upgraded.createThread(owner, { bindingId: 'binding', title: 'Before handoff' });
    const fresh = upgraded.freshSession(owner, original.id, 'Keep this');
    assert.equal(f.reopen().getThread(owner, fresh.id).summaryText, 'Keep this');
});

test('sidebar search scopes hits before limiting and previews retire a resolved request', t => {
    const { store, thread, approval, advance } = fixture(t);
    const a = approval();
    const reply = (content: string, timestamp: number) => store.appendEvent(owner, {
        eventId: String(timestamp), bindingId: 'binding', threadId: thread.id, requestId: a.requestId, timestamp,
        type: 'message.complete', messageId: String(timestamp), role: 'assistant', content,
    });
    reply('Please allow flight.txt', 1001);
    advance(2);
    store.resolveLocalApprovalOnce(owner, a);
    assert.equal(store.latestMessagePreview(owner, thread.id), 'Permission granted');
    reply('Saved flight.txt', 1003);
    assert.equal(store.latestMessagePreview(owner, thread.id), 'Saved flight.txt');
    assert.deepEqual(store.search(owner, 'flight.txt', 50, 'elsewhere').results, []);
    assert.deepEqual(store.search(owner, 'flight.txt', 50, thread.workspaceId).results.map(r => r.message?.content), ['Saved flight.txt']);
});
