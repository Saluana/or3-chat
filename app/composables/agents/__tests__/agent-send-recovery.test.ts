import { expect, it } from 'vitest';
import { connectorApi } from '~~/shared/agents/connector-api';
import { AgentRequestError } from '../agentTransport';
import { createAgentSession } from '../useAgentSession';
import { THREAD, fakeConnector } from './fake-connector';

const messages = connectorApi.messages(THREAD);
const check = connectorApi.sendOutcome(THREAD, 'local-1');
const lost = () => { throw new AgentRequestError(null); };

async function connected() {
    const connector = fakeConnector();
    let next = 0;
    const session = createAgentSession({ transport: connector.transport, createId: () => `local-${++next}` });
    expect(await session.connect()).toBe(true);
    connector.on(`POST ${messages}`, lost);
    return { session, connector };
}

it('keeps the prefetched file for an edit when both the removal response and refresh are lost', async () => {
    const { session, connector } = await connected();
    connector.detail.queue = [{ id: 'q', text: 'Send invoice', state: 'held', fileNames: ['bill.txt'] }];
    connector.detail.queueRevision = 1;
    await session.openThread(THREAD);
    const path = connectorApi.queued(THREAD, 'q');
    connector.on(`GET ${path}`, () => ({
        message: {
            text: 'Send invoice',
            attachments: [{ name: 'bill.txt', mimeType: 'text/plain', sizeBytes: 4, dataBase64: 'YmlsbA==' }],
        },
    }));
    connector.on(`DELETE ${path}`, () => {
        connector.detail.queue = [];
        connector.detail.queueRevision = 2;
        throw new AgentRequestError(503);
    });
    connector.on(`GET ${messages}`, lost);
    const pending = session.takeQueued(THREAD, 'q', 'edit');
    expect(session.isQueueChanging('q')).toBe(true);
    expect(await session.takeQueued(THREAD, 'q', 'edit')).toMatchObject({ ok: false });
    const edit = await pending;
    expect(session.isQueueChanging('q')).toBe(false);
    if (!edit.ok) throw new Error(edit.error);
    expect(edit.unconfirmed).toBe(true);
    expect(connector.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
    expect(edit.text).toBe('Send invoice');
    expect(await edit.files[0]?.text()).toBe('bill');
    connector.on(`GET ${messages}`, () => structuredClone(connector.detail));
    await session.openThread(THREAD);
    expect(session.state.queue[THREAD]).toBeUndefined();
});

it('does not claim an offline or unconfirmed removal succeeded, or copy a still-queued message', async () => {
    const { session, connector } = await connected();
    connector.detail.queue = [{ id: 'q', text: 'Wait', state: 'held', fileNames: [] }];
    await session.openThread(THREAD);
    connector.on(`DELETE ${connectorApi.queued(THREAD, 'q')}`, lost);
    expect(await session.takeQueued(THREAD, 'q', 'edit')).toMatchObject({ ok: false });
    connector.on(`GET ${messages}`, lost);
    expect(await session.takeQueued(THREAD, 'q', 'remove')).toMatchObject({ ok: false });
    session.state.status = 'reconnecting';
    expect(await session.takeQueued(THREAD, 'q', 'remove')).toMatchObject({ ok: false });
    expect(connector.calls.filter(c => c.method === 'DELETE')).toHaveLength(2);
});

it.each(['supported', 'legacy'])('recognizes a lost send queued behind a turn from another device (%s)', async mode => {
    const { session, connector } = await connected();
    expect(await session.sendMessage(THREAD, { text: 'Reply once' })).toMatchObject({ outcome: 'uncertain' });
    connector.detail.queue = [{ id: 'local-1', text: 'Reply once', state: 'waiting', fileNames: [] }];
    connector.detail.queueRevision = 1;
    connector.on(`GET ${check}`, () => {
        if (mode === 'legacy') throw new AgentRequestError(404);
        return { outcome: 'queued', queue: connector.detail.queue, queueRevision: 1 };
    });
    expect(await session.checkResult(THREAD)).toEqual({ ok: true, state: 'stored' });
    expect(session.state.queue[THREAD]).toEqual(connector.detail.queue);
    expect(session.state.messages[THREAD]).toEqual([]);
    expect(session.activeTurn(THREAD)).toBeUndefined();
    expect(session.draft(THREAD)).toBeUndefined();
    expect(connector.sends()).toHaveLength(1);
});

it('shows a message that joined another turn only once after its response was lost', async () => {
    const { session, connector } = await connected();
    await session.sendMessage(THREAD, { text: 'Steer' });
    connector.on(`GET ${check}`, () => ({
        outcome: 'sent', message: { messageId: 'local-1', content: 'Steer', role: 'user', timestamp: 1 },
    }));
    expect(await session.checkResult(THREAD)).toEqual({ ok: true, state: 'completed' });
    expect(session.state.messages[THREAD]).toMatchObject([{ id: 'local-1', content: 'Steer' }]);
    expect(session.activeTurn(THREAD)).toBeUndefined();
    expect(session.draft(THREAD)).toBeUndefined();
});

it('restores a missing send with its files and pasted text exactly once, keeping newer typing', async () => {
    const { session, connector } = await connected();
    session.state.bindings[0]!.capabilities.attachments.supported = true;
    const file = new File(['abc'], 'note.txt', { type: 'text/plain' });
    const draft = { text: 'Review', attachments: [{ file, name: file.name }], largeTexts: [{ text: 'Pasted' }] };
    expect(await session.sendMessage(THREAD, { text: 'Review\n\nPasted', files: [file], draft })).toMatchObject({ outcome: 'uncertain' });
    session.setDraft(THREAD, { text: 'More', attachments: [], largeTexts: [] });
    connector.on(`GET ${check}`, lost);
    expect(await session.checkResult(THREAD)).toMatchObject({ ok: false });
    expect(session.draft(THREAD)?.text).toBe('More');
    connector.on(`GET ${check}`, () => ({ outcome: 'none' }));
    await Promise.all([session.checkResult(THREAD), session.checkResult(THREAD)]);
    expect(session.draft(THREAD)).toMatchObject({ ...draft, text: 'Review\n\nMore' });
    expect(session.state.messages[THREAD]).toEqual([]);
    expect(session.activeTurn(THREAD)).toBeUndefined();
    expect(connector.sends()).toHaveLength(1);
});

it('keeps the connector’s request id and draft through a later refusal even if the history read fails', async () => {
    const { session, connector } = await connected();
    await session.sendMessage(THREAD, { text: 'Review' });
    connector.on(`GET ${check}`, () => ({
        outcome: 'sent',
        turn: { requestId: 'server-9', idempotencyKey: 'local-1', state: 'dispatched', lastConfirmedSeq: 2 },
    }));
    connector.on(`GET ${messages}`, lost);
    expect(await session.checkResult(THREAD)).toEqual({ ok: true, state: 'dispatched' });
    expect(session.activeTurn(THREAD)?.requestId).toBe('server-9');
    expect(session.draft(THREAD)).toBeUndefined();
    connector.on(`GET ${messages}`, () => ({
        lastEventId: 3, messages: [], approvals: [],
        turns: [{
            requestId: 'server-9', idempotencyKey: 'local-1', threadId: THREAD, state: 'failed',
            lastConfirmedSeq: 3, errorCode: 'session_resume_failed',
        }],
    }));
    await session.openThread(THREAD);
    expect(session.draft(THREAD)?.text).toBe('Review');
    expect(connector.sends()).toHaveLength(1);
});

it('ignores a late check after logout', async () => {
    const { session, connector } = await connected();
    await session.sendMessage(THREAD, { text: 'Private' });
    let release!: () => void;
    connector.on(`GET ${check}`, () => new Promise(resolve => {
        release = () => resolve({ outcome: 'none' });
    }));
    const checking = session.checkResult(THREAD);
    session.disconnect('logout');
    release();
    await checking;
    expect(session.draft(THREAD)).toBeUndefined();
    expect(session.state.messages).toEqual({});
});
