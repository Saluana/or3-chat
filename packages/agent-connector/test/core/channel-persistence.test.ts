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
