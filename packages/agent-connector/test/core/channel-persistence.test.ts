import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteChannelPersistencePort, type ChannelInboundRecord } from '../../src/index.ts';
import { fixture, binding, owner, workspaceId } from './fixture.ts';

test('Channel persists transcript and outbox together, detects conflicts and completes only correlated replies', async (t) => {
    const f = fixture(t);
    const scope = { bindingId: 'chb_1', ownerId: owner, workspaceId };
    f.store.createBinding({ ...binding(scope.bindingId), protocol: 'channel' });
    let port = new SqliteChannelPersistencePort(f.store);
    await port.saveBinding({
        ...scope,
        plugin: { agentId: 'main', pluginId: 'or3', instanceId: 'a' },
        capabilities: { sessionIsolationMode: 'per-conversation', proactiveMessages: true, scheduling: true },
        tokenHash: 'digest',
        createdAt: 1,
        authorizationGeneration: 1,
    });
    const route = { ...scope, conversationId: 'one', remoteSessionKey: 'session' };
    assert.equal(await port.claimConversationRoute(route), 'claimed');
    assert.equal(await port.claimConversationRoute({ ...route, conversationId: 'two' }), 'conflict');
    const event: ChannelInboundRecord = {
        ...scope,
        conversationId: 'one',
        sessionKey: 'session',
        eventId: 'brief',
        senderBindingId: scope.bindingId,
        content: { type: 'text', text: 'private briefing' },
        timestamp: 10,
        receivedAt: 11,
        trust: 'untrusted',
    };
    await assert.rejects(port.persistInboundEvent({ ...event, replyToRequestId: 'wrong' }));
    assert.deepEqual(await port.listPendingNotifications(), []);
    assert.equal((await port.persistInboundEvent(event)).persisted, true);
    const store = f.reopen();
    port = new SqliteChannelPersistencePort(store);
    assert.equal((await port.persistInboundEvent(event)).duplicate, true);
    assert.equal(
        (await port.persistInboundEvent({ ...event, content: { type: 'text', text: 'changed' } })).conflict,
        true,
    );
    assert.equal((await port.listPendingNotifications())[0].eventId, 'brief');
    await port.markNotified(scope.bindingId, event.eventId);
    assert.deepEqual(await port.listPendingNotifications(), []);
    const thread = store.listThreads(owner).find((t) => t.bindingId === scope.bindingId)!;
    assert.equal(thread.unreadCount, 1);
    store.updateThread(owner, thread.id, { markRead: true });
    const { turn } = store.storeTurn(owner, {
        threadId: thread.id,
        userText: 'question',
        idempotencyKey: 'key',
        hostGeneration: 1,
        bindingGeneration: 1,
    });
    store.markDispatched(owner, turn.requestId);
    const record = {
        ...route,
        text: 'question',
        requestId: turn.requestId,
        replyTargetEventId: 'brief',
        authorizationGeneration: 1,
        state: 'sending' as const,
        createdAt: 11,
        updatedAt: 11,
        consumed: false,
    };
    assert.equal((await port.createReply(record)).created, true);
    assert.equal((await port.createReply(record)).created, false);
    await port.updateReply({ ...record, state: 'accepted', consumed: true });
    store.markAgentAccepted(owner, turn.requestId);
    await port.persistInboundEvent({ ...event, eventId: 'other' });
    assert.equal(store.getTurn(owner, turn.requestId).state, 'agent_accepted');
    const notice = { ...event, eventId: 'notice', turnOutcome: 'outcome_unknown' as const };
    await assert.rejects(port.persistInboundEvent(notice), /invalid_event/);
    await port.persistInboundEvent({ ...notice, replyToRequestId: turn.requestId });
    assert.equal(store.getTurn(owner, turn.requestId).state, 'uncertain');
    const conflict = await port.persistInboundEvent({
        ...notice,
        replyToRequestId: turn.requestId,
        turnOutcome: 'completed_no_reply',
    });
    assert.equal(conflict.conflict, true);
    assert.equal(store.getTurn(owner, turn.requestId).state, 'uncertain');
    await port.persistInboundEvent({ ...event, eventId: 'answer', replyToRequestId: turn.requestId });
    assert.equal(store.getTurn(owner, turn.requestId).state, 'completed');
    assert.equal(store.getThread(owner, thread.id).unreadCount, 2);
    assert.equal(store.listMessages(owner, thread.id).at(-1)?.replyToRequestId, turn.requestId);
    assert.equal(
        (await new SqliteChannelPersistencePort(f.reopen()).getReply(scope.bindingId, turn.requestId))?.consumed,
        true,
    );
});

test('channel preview cursors, media and final answers commit atomically and respect the authority fence', t => {
    const f = fixture(t);
    let db = f.store;
    const b = db.createBinding({ ...binding('channel-live'), protocol: 'channel' });
    const thread = db.createThread(owner, { bindingId: b.id, title: 'Live', channelConversationId: 'chat' });
    const begin = (key: string) => {
        const { turn } = db.storeTurn(owner, {
            threadId: thread.id, hostGeneration: 1, bindingGeneration: 1, userText: 'hello', idempotencyKey: key,
        });
        db.markDispatched(owner, turn.requestId);
        return turn.requestId;
    };
    const requestId = begin('first');
    const poll = {
        known: true, done: false, seq: 2,
        events: [1, 2].map(seq => ({ type: 'message.delta' as const, timestamp: seq, seq,
            role: 'assistant' as const, delta: String(seq) })),
    };
    db.appendChannelEvents(owner, requestId, poll);
    db.appendChannelEvents(owner, requestId, poll);
    assert.equal(db.listActivity(owner, thread.id).partials[0].text, '12');
    db.markUncertain(owner, requestId);
    const answer = {
        bindingId: b.id, conversationId: 'chat', timestamp: 4, title: 'hello', eventId: 'answer',
        content: 'final', replyToRequestId: requestId,
        media: [{ name: 'test.csv', mimeType: 'text/csv', dataBase64: 'YWJj', sizeBytes: 3 }],
    };
    assert.throws(() => db.transaction(() => {
        db.persistChannelMessage(owner, answer);
        throw Error('rollback');
    }), /rollback/);
    assert.equal(db.getTurn(owner, requestId).state, 'uncertain');
    assert.equal(db.listMessages(owner, thread.id).length, 1);
    assert.equal(db.persistChannelMessage(owner, answer).duplicate, false);
    db = f.reopen();
    assert.deepEqual(db.listActivity(owner, thread.id).partials, []);
    const messages = db.listMessages(owner, thread.id);
    assert.deepEqual(messages.map(m => m.content), ['hello', 'final']);
    assert.equal(db.readMedia(owner, thread.id, messages[1].media![0].id), 'YWJj');
    const next = begin('next');
    db.setBindingStatus(owner, b.id, 'paused');
    const resumed = db.setBindingStatus(owner, b.id, 'connected');
    assert.deepEqual(db.openChannelTurns(owner, resumed), []);
    assert.throws(() => db.appendChannelEvents(owner, next, poll), /stale_authority/);
    assert.throws(() => db.persistChannelMessage(owner, {
        ...answer, eventId: 'late', replyToRequestId: next,
    }), /stale_authority/);
});

test('a channel question requires the negotiated question capability, independently of approvals', t => {
    const { store } = fixture(t);
    const b = binding('channel-questions');
    b.capabilities.questions = false;
    store.createBinding({ ...b, protocol: 'channel' });
    const thread = store.createThread(owner, { bindingId: b.id, title: 'Questions' });
    const { turn } = store.storeTurn(owner, {
        threadId: thread.id, userText: 'test', hostGeneration: 1, bindingGeneration: 1, idempotencyKey: 'unique',
    });
    store.markDispatched(owner, turn.requestId);
    const ask = () => store.createApproval(owner, {
        kind: 'question', approvalId: 'question', hostName: b.hostName, bindingId: b.id, requestId: turn.requestId,
        threadId: thread.id, hostGeneration: 1, bindingGeneration: 1, options: [{ id: 'skip', label: 'Skip', kind: 'deny' }],
        action: 'Choose', target: '', summary: 'Choose', createdAt: 1000, expiresAt: 2000, status: 'pending',
    });
    assert.throws(ask);
    store.setBindingStatus(owner, b.id, 'connected', { ...b.capabilities, approvals: false, questions: true });
    ask();
    assert.equal(store.getApproval(owner, 'question').kind, 'question');
});
