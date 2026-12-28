import { describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
import { bannerCopy } from '~~/shared/agents/copy';
import { connectorApi } from '~~/shared/agents/connector-api';
import { AgentRequestError } from '../agentTransport';
import { createAgentSession } from '../useAgentSession';
import { evaluateAgentSendReadiness, checkAgentAttachments } from '../useAgentThreadIsolation';
import {
    createAgentAccessTracker,
    evaluateExperimentalAgentsAccess,
    type AgentAccessInputs,
} from '~~/shared/agents/policy';
import { THREAD, agentBinding, agentThread, approvalRequest, fakeConnector } from './fake-connector';

async function connected(connector = fakeConnector()) {
    let next = 0;
    const session = createAgentSession({ transport: connector.transport, createId: () => `local-${++next}` });
    expect(await session.connect()).toBe(true);
    return { session, connector };
}

describe('experimental access', () => {
    const combos = Array.from({ length: 16 }, (_, bits): AgentAccessInputs => ({
        instanceEnabled: !!(bits & 1),
        userEnabled: !!(bits & 2),
        hostRemoteEnabled: !!(bits & 4),
        isStaticBuild: !!(bits & 8),
    }));

    it.each(combos)('needs every switch for remote access %o', (input) => {
        const access = evaluateExperimentalAgentsAccess(input);
        expect(access.relayAllowed).toBe(
            input.instanceEnabled && input.userEnabled && input.hostRemoteEnabled && !input.isStaticBuild
        );
        // The local OR3 app works without a hosted server.
        expect(access.localPreviewAllowed).toBe(input.userEnabled);
        expect(access.featureEnabled).toBe(input.userEnabled && (input.isStaticBuild || input.instanceEnabled));
    });

    it('bumps the generation on every switch-off and never restores it on re-enable', () => {
        const tracker = createAgentAccessTracker();
        const on = { instanceEnabled: true, userEnabled: true, hostRemoteEnabled: true, isStaticBuild: false };
        expect(tracker.update(on)).toMatchObject({ authorizationGeneration: 0, disconnect: null });
        expect(tracker.update({ ...on, userEnabled: false })).toMatchObject({ authorizationGeneration: 1, disconnect: 'all' });
        expect(tracker.update(on)).toMatchObject({ authorizationGeneration: 1, disconnect: null });
        expect(tracker.update({ ...on, instanceEnabled: false })).toMatchObject({ authorizationGeneration: 2, disconnect: 'all' });
        tracker.update(on);
        expect(tracker.update({ ...on, hostRemoteEnabled: false })).toMatchObject({ authorizationGeneration: 3, disconnect: 'relay' });
    });
});

describe('send readiness', () => {
    it('depends on the agent connection, not on any OR3 model', () => {
        expect(evaluateAgentSendReadiness({ linked: true, binding: agentBinding() }).ready).toBe(true);
        for (const [status, reason] of [['offline', 'offline'], ['paused', 'paused'], ['needs_auth', 'sign_in']] as const) {
            expect(evaluateAgentSendReadiness({ linked: true, binding: agentBinding({ status }) })).toMatchObject({ ready: false, reason });
        }
    });

    it('explains an unsupported attachment before anything is uploaded', () => {
        const check = checkAgentAttachments(agentBinding().capabilities, [{ name: 'photo.png', type: 'image/png', size: 10 }], 'Hermes');
        expect(check).toMatchObject({ ok: false, blockedNames: ['photo.png'] });
    });
});

describe('agent session', () => {
    const base = { threadId: THREAD, bindingId: 'binding-1', requestId: 'r1', timestamp: 2 };
    const answer = { ...base, type: 'message.complete', eventId: 'done', messageId: 'm1',
        role: 'assistant', content: 'Complete', seq: 5 } as const;

    it.each(['event', 'preview'])('keeps an unread reply from a %s when an older snapshot arrives after it', async source => {
        const { connector, session } = await connected();
        let finish!: (value: unknown) => void;
        connector.on('GET ' + connectorApi.state(), () => new Promise(resolve => { finish = resolve; }));
        const refreshing = session.refresh();
        if (source === 'preview') {
            connector.on('GET ' + connectorApi.messages(THREAD), () => ({
                ...connector.detail, lastEventId: answer.seq, messages: [answer],
                thread: agentThread({ updatedAt: answer.timestamp, unreadCount: 1 }),
            }));
            session.preload(THREAD);
            await vi.waitFor(() => expect(session.state.messages[THREAD]).toHaveLength(1));
        }
        connector.emit(answer);
        expect(session.unreadCount.value).toBe(1);
        finish({ ...connector.snapshot, lastEventId: 4 });
        await refreshing;
        expect(session.state.threads[0]).toMatchObject({ updatedAt: answer.timestamp, unreadCount: 1 });
        connector.on('GET ' + connectorApi.state(), () => ({
            ...connector.snapshot, lastEventId: 5, threads: [agentThread({ updatedAt: answer.timestamp, unreadCount: 0 })],
        }));
        await session.refresh();
        expect(session.unreadCount.value).toBe(0);
    });

    it('retries a failed first open while the pane is still visible', async () => {
        vi.useFakeTimers();
        try {
            const { connector, session } = await connected();
            let reads = 0;
            connector.on('GET ' + connectorApi.messages(THREAD), () => {
                if (++reads === 1) throw new AgentRequestError(503);
                return { ...connector.detail, lastEventId: 5, messages: [answer], thread: agentThread({ unreadCount: 1 }) };
            });
            await session.openThread(THREAD);
            expect(connector.calls.some(c => c.body?.markRead)).toBe(false);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(session.state.messages[THREAD]?.at(-1)?.content).toBe('Complete');
            expect(reads).toBe(2);
            expect(connector.calls.filter(c => c.body?.markRead)).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('abandons a failed first open when its pane closes', async () => {
        vi.useFakeTimers();
        try {
            const { connector, session } = await connected();
            const path = connectorApi.messages(THREAD);
            connector.on('GET ' + path, () => { throw new AgentRequestError(null); });
            await session.openThread(THREAD);
            await session.openThread(null);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(connector.calls.filter(c => c.path === path)).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('merges a partial snapshot with newer live text and skips replayed deltas', async () => {
        const { connector, session } = await connected();
        const delta = (seq: number, text: string) => connector.emit({ ...base, type: 'message.delta',
            role: 'assistant', eventId: 'part-' + seq, seq, delta: text });
        connector.detail.partials = [{ requestId: 'r1', timestamp: 1, text: 'First' }];
        connector.detail.lastEventId = 2;
        await session.openThread(THREAD);
        delta(2, 'First');
        delta(3, ' second');
        await session.openThread(THREAD);
        expect(session.state.messages[THREAD]).toMatchObject([{ streaming: true, content: 'First second' }]);
        connector.emit(answer);
        await session.openThread(THREAD);
        expect(session.state.messages[THREAD]).toMatchObject([{ streaming: false, content: 'Complete' }]);
    });

    it('coalesces unknown thread events and discovers the new binding and approvals', async () => {
        const { connector, session } = await connected();
        const threadId = 'or3-agent-other';
        const bindingId = 'second';
        connector.snapshot.bindings.push(agentBinding({ id: bindingId }));
        connector.snapshot.threads.push(agentThread({ id: threadId, bindingId }));
        connector.snapshot.needsYou.push({ threadId });
        connector.detail.approvals = [approvalRequest({ threadId, bindingId })];
        for (let seq = 1; seq <= 10; seq++) connector.emit({ ...base, bindingId, threadId,
            eventId: 'new-' + seq, seq, type: 'message.delta', role: 'assistant', delta: 'a' });
        await vi.waitFor(() => expect(session.bindingFor(threadId)?.id).toBe(bindingId));
        expect(session.state.approvals[0]?.threadId).toBe(threadId);
        expect(connector.calls.filter(c => c.path === '/api/state')).toHaveLength(2);
    });

    it('marks the reply read when history arrives before the completion event', async () => {
        const { connector, session } = await connected();
        connector.detail.lastEventId = answer.seq;
        connector.detail.thread = agentThread({ unreadCount: 1 });
        connector.detail.messages = [answer];
        await session.openThread(THREAD);
        connector.emit(answer);
        expect(connector.calls.filter(c => c.body?.markRead)).toHaveLength(1);
        expect(session.unreadCount.value).toBe(0);
    });

    it('acknowledges both split panes and stops when one is deactivated', async () => {
        const other = 'or3-agent-2';
        const { connector, session } = await connected(fakeConnector({ threads: [agentThread(), agentThread({ id: other })] }));
        const left = Symbol();
        await session.openThread(THREAD, left);
        await session.openThread(other, Symbol());
        connector.emit(answer);
        connector.emit({ ...answer, eventId: 'right', threadId: other, seq: 6 });
        expect(session.unreadCount.value).toBe(0);
        await session.openThread(null, left);
        connector.emit({ ...answer, eventId: 'later', messageId: 'later', seq: 7 });
        expect(session.unreadCount.value).toBe(1);
        expect(connector.calls.some(c => c.body?.viewed)).toBe(false);
    });

    it('keeps a finished answer when an older history read arrives late', async () => {
        const { connector, session } = await connected();
        let resolve!: (value: unknown) => void;
        connector.on(`GET /api/threads/${THREAD}/messages`, () => new Promise(done => { resolve = done; }));
        const opening = session.openThread(THREAD);
        connector.emit(answer);
        connector.emit({ ...base, eventId: 'finished', seq: 6, type: 'turn.state', state: 'completed' });
        resolve({ messages: [], turns: [{ ...base, state: 'agent_accepted', lastConfirmedSeq: 3 }],
            approvals: [], lastEventId: 3 });
        await opening;
        expect(session.state.messages[THREAD]).toMatchObject([{ content: 'Complete' }]);
        expect(session.state.turns.r1?.state).toBe('completed');
        expect(session.activeTurn(THREAD)).toBeUndefined();
    });

    it('keeps one answer when a history read races the stream and its final event', async () => {
        const { connector, session } = await connected();
        connector.detail.messages = [answer];
        await session.openThread(THREAD);
        connector.emit({ ...base, eventId: 'delta', seq: 4, type: 'message.delta', role: 'assistant', delta: 'Com' });
        connector.emit(answer);
        expect(session.state.messages[THREAD]).toMatchObject([{ content: 'Complete', streaming: false }]);
    });

    it('matches an interrupted send by its key on reconnect and never resends it', async () => {
        const { connector, session } = await connected();
        connector.on(`POST /api/threads/${THREAD}/messages`, () => { throw new AgentRequestError(null); });
        await session.sendMessage(THREAD, { text: 'Test' });
        connector.detail.messages = [{ ...answer, role: 'user', content: 'Test' }];
        connector.detail.turns = [{ ...base, idempotencyKey: 'local-1', state: 'completed', lastConfirmedSeq: 6 } as never];
        await session.refresh();
        expect(session.state.messages[THREAD]).toMatchObject([{ id: 'm1', requestId: 'r1' }]);
        expect(session.activeTurn(THREAD)).toBeUndefined();
        expect(connector.sends()).toHaveLength(1);
    });

    it('shows the connector failure detail immediately', async () => {
        const { connector, session } = await connected();
        const errorMessage = 'Nothing was sent. Review your draft and try again.';
        connector.emit({ ...base, type: 'turn.state', eventId: 'failed', seq: 7, state: 'failed',
            reason: 'not_sent', errorMessage });
        expect(session.state.turns.r1?.reason).toBe(errorMessage);
    });

    it('keeps enrollment separate from clearing a workspace or disabling Agents', async () => {
        const { session, connector } = await connected();
        const clear = connector.transport.clear = vi.fn();
        session.disconnect('scope');
        session.disconnect('disabled');
        session.disconnect('logout');
        expect(clear.mock.calls).toEqual([[false], [false], [true]]);
    });

    it('makes a page or drawing from an agent download only', async () => {
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport });
        await session.connect();
        await session.openThread(THREAD);
        const request = connector.transport.request;
        connector.transport.request = (async (method, path, ...rest) => path.includes('/media/')
            ? { dataBase64: btoa('<p>') } : request(method, path, ...rest)) as typeof request;
        const typeOf = async (mimeType: string) => {
            const file = { id: 'file', name: 'file', mimeType, sizeBytes: 3 };
            session.state.messages[THREAD]!.push({ id: mimeType, media: [file] } as never);
            return (await session.loadMedia(THREAD, file))?.type;
        };
        for (const mimeType of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml'])
            expect(await typeOf(mimeType)).toBe('application/octet-stream');
        for (const mimeType of ['image/png', 'audio/mpeg', 'video/mp4']) expect(await typeOf(mimeType)).toBe(mimeType);
    });

    it('distinguishes a terminal pause from a paused agent', () => {
        const host = bannerCopy({ kind: 'paused', hostPaused: true }, 'Hermes', 'Mac');
        expect(host.detail).toContain('or3-agent-connector resume');
        expect(host.action?.id).toBe('retry');
        const inApp = bannerCopy({ kind: 'paused', hostPaused: true }, 'Hermes', 'Mac', true);
        expect(inApp.detail).toBe('Choose Resume in the menu bar.');
        expect(bannerCopy({ kind: 'paused' }, 'Hermes', 'Mac').action?.id).toBe('resume');
    });

    it('loads history when a restored pane opens as the first snapshot arrives', async () => {
        const connector = fakeConnector();
        const session = createAgentSession({ transport: connector.transport });
        const stop = watch(() => session.state.threads[0]?.id, id => {
            if (id) void session.openThread(id);
        });
        await session.connect();
        stop();
        expect(connector.calls.filter(c => c.method === 'GET' && c.path === `/api/threads/${THREAD}/messages`)).toHaveLength(1);
    });

    it('asks an open chat only for what is new, and adds it to what is there', async () => {
        const { session, connector } = await connected();
        const [first, second, third] = [1, 2, 3].map(at => ({ ...answer, messageId: `m${at}`, content: `Part ${at}`, timestamp: at }));
        connector.detail.messages = [first!, second!] as never;
        connector.detail.lastEventId = 9;
        await session.openThread(THREAD);
        connector.on(`GET /api/threads/${THREAD}/messages?after=9`, () =>
            ({ messages: [second, third], turns: [], approvals: [], lastEventId: 12, after: 9 }));
        await session.openThread(THREAD);
        expect(session.state.messages[THREAD]!.map(m => m.content)).toEqual(['Part 1', 'Part 2', 'Part 3']);
        await session.openThread(THREAD);
        expect(connector.calls.map(c => c.path)).toContain(`/api/threads/${THREAD}/messages?after=12`);
    });

    it('reads a chat ahead once, without marking it as read', async () => {
        const { session, connector } = await connected();
        const calls = () => connector.calls.filter(c => c.path === `/api/threads/${THREAD}/messages`).length;
        const before = connector.calls.length;
        session.preload(THREAD);
        session.preload(THREAD);
        await vi.waitFor(() => expect(session.state.messages[THREAD]).toBeDefined());
        session.preload(THREAD);
        expect(calls()).toBe(1);
        expect(connector.calls.slice(before).every(c => c.method === 'GET')).toBe(true);
    });

    it('waits for a stopped connector on a fresh page, preserving drafts and cancelling retries on logout', async () => {
        vi.useFakeTimers();
        try {
            const connector = fakeConnector();
            let online = false;
            connector.on('GET /api/state', () => {
                if (!online) throw new AgentRequestError(null);
                return connector.snapshot;
            });
            const session = createAgentSession({ transport: connector.transport });
            session.setDraft(THREAD, { text: 'Unsent', attachments: [], largeTexts: [] });
            await session.connect();
            expect(session.state.status).toBe('reconnecting');
            online = true;
            await vi.advanceTimersByTimeAsync(1000);
            expect(session.state.status).toBe('ready');
            expect(session.draft(THREAD)?.text).toBe('Unsent');
            expect(connector.sends()).toHaveLength(0);
            online = false;
            await session.refresh();
            session.disconnect('logout');
            const count = connector.calls.length;
            await vi.advanceTimersByTimeAsync(30000);
            expect(connector.calls).toHaveLength(count);
            expect(session.state.status).toBe('idle');
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops retrying an unlinked browser until it gets a new link', async () => {
        const connector = fakeConnector();
        connector.on('GET /api/state', () => { throw new AgentRequestError(401, 'session_required'); });
        const session = createAgentSession({ transport: connector.transport });
        await session.connect();
        expect(session.state.status).toBe('unavailable');
    });

    it('sends to the connector with its own key and keeps one copy of the message', async () => {
        const { session, connector } = await connected();
        connector.on(`POST /api/threads/${THREAD}/messages`, () => {
            // The journal echo can arrive before the response does.
            connector.emit({ eventId: 'e1', seq: 1, threadId: THREAD, bindingId: 'binding-1', requestId: 'server-1', timestamp: 2,
                type: 'message.complete', messageId: 'm1', role: 'user', content: 'Hello' });
            return { turn: { requestId: 'server-1', state: 'agent_accepted' } };
        });
        await expect(session.sendMessage(THREAD, { text: 'Hello' })).resolves.toMatchObject({ outcome: 'accepted', requestId: 'server-1' });
        expect(connector.sends()[0]!.body).toEqual({ text: 'Hello', idempotencyKey: 'local-1', hostGeneration: 1, bindingGeneration: 1 });
        expect(session.state.messages[THREAD]).toHaveLength(1);
    });

    it('never resends an unconfirmed message; Check result asks about it', async () => {
        const { session, connector } = await connected();
        connector.on(`POST /api/threads/${THREAD}/messages`, () => {
            throw new AgentRequestError(null);
        });
        await expect(session.sendMessage(THREAD, { text: 'Pay the invoice' })).resolves.toMatchObject({ outcome: 'uncertain' });
        await session.refresh();
        expect(session.state.messages[THREAD]).toMatchObject([{ content: 'Pay the invoice' }]);
        expect(session.activeTurn(THREAD)?.state).toBe('uncertain');

        connector.detail.turns = [{ requestId: 'server-9', idempotencyKey: 'local-1', threadId: THREAD, state: 'uncertain' } as never];
        connector.on(`POST /api/threads/${THREAD}/turns/server-9/check`, () => ({ turn: { state: 'completed' } }));
        await expect(session.checkResult(THREAD)).resolves.toMatchObject({ ok: true, state: 'completed' });
        expect(connector.sends()).toHaveLength(1);
    });

    it('drops everything on disconnect, ignores late answers and stays isolated', async () => {
        const { session, connector } = await connected();
        let answer!: (value: unknown) => void;
        connector.on(`POST /api/threads/${THREAD}/messages`, () => new Promise((resolve) => (answer = resolve)));
        session.setDraft(THREAD, { text: 'private draft', attachments: [], largeTexts: [] });
        const sending = session.sendMessage(THREAD, { text: 'Hello' });
        session.disconnect('logout');
        answer({ turn: { requestId: 'server-1', state: 'agent_accepted' } });
        await expect(sending).resolves.toMatchObject({ outcome: 'stale' });
        expect(session.state.messages).toEqual({});
        expect(session.state.threads).toEqual([]);
        expect(session.draft(THREAD)).toBeUndefined();
        expect(session.isAgentThread(THREAD)).toBe(true);
    });

    it('answers a permission once, with exactly what was shown, and leaves expiry to the computer', async () => {
        const connector = fakeConnector();
        connector.snapshot.needsYou = [{ threadId: THREAD }];
        connector.detail.approvals = [approvalRequest(), approvalRequest({ approvalId: 'fast-clock', expiresAt: Date.now() - 1 })];
        const { session } = await connected(connector);
        connector.on('POST /api/approvals/approval-1/resolve', () => ({ approval: { status: 'allowed_once' } }));
        const results = await Promise.all([session.decide('approval-1', 'yes'), session.decide('approval-1', 'no')]);
        expect(results.map((r) => r.ok)).toEqual([true, false]);
        const resolves = connector.calls.filter((c) => c.path.endsWith('/resolve'));
        expect(resolves).toHaveLength(1);
        expect(session.state.approvals.find((a) => a.approvalId === 'fast-clock')?.status).toBe('pending');
        expect(resolves[0]!.body).toEqual({ optionId: 'yes', action: 'Delete a file', target: '/tmp/scratch', hostGeneration: 1, bindingGeneration: 1 });
    });

    it('cancels a permission whose connection has since changed', async () => {
        const connector = fakeConnector({ binding: agentBinding({ bindingGeneration: 2 }) });
        connector.snapshot.needsYou = [{ threadId: THREAD }];
        connector.detail.approvals = [approvalRequest()];
        const { session } = await connected(connector);
        await expect(session.decide('approval-1', 'yes')).resolves.toMatchObject({ ok: false });
        expect(connector.calls.some((c) => c.path.endsWith('/resolve'))).toBe(false);
    });

    it('unlocks an uncertain conversation without resending', async () => {
        const { session, connector } = await connected();
        connector.on(`POST /api/threads/${THREAD}/messages`, () => {
            throw new AgentRequestError(null);
        });
        await session.sendMessage(THREAD, { text: 'Pay the invoice' });
        connector.detail.turns = [{ requestId: 'server-9', idempotencyKey: 'local-1', threadId: THREAD, state: 'uncertain' } as never];
        connector.on(`POST /api/threads/${THREAD}/turns/server-9/acknowledge`, () => {
            connector.detail.turns = [{ requestId: 'server-9', idempotencyKey: 'local-1', threadId: THREAD, state: 'acknowledged' } as never];
            return { turn: { state: 'acknowledged' } };
        });
        await expect(session.acknowledgeTurn(THREAD)).resolves.toMatchObject({ ok: true, state: 'acknowledged' });
        expect(session.activeTurn(THREAD)).toBeUndefined();
        expect(connector.sends()).toHaveLength(1);
    });

    it('keeps history isolated and starts fresh with only the reviewed summary', async () => {
        const connector = fakeConnector();
        connector.snapshot.pastThreads = [agentThread({ id: 'old-thread', bindingId: 'gone' })];
        connector.snapshot.pastBindings = [agentBinding({ id: 'gone', status: 'disconnected' })];
        const { session } = await connected(connector);
        expect(session.state.pastThreads.map((t) => t.id)).toEqual(['old-thread']);
        expect(session.isAgentThread('old-thread')).toBe(true);

        connector.on(`POST /api/threads/${THREAD}/fresh-session`, () => ({ thread: agentThread({ id: 'or3-agent-next' }) }));
        await expect(session.freshSession(THREAD, '  We were fixing the fence.  ')).resolves.toEqual({ ok: true, threadId: 'or3-agent-next' });
        expect(connector.calls.find((c) => c.path.endsWith('/fresh-session'))?.body).toEqual({ summaryText: 'We were fixing the fence.' });
        await session.reconnect('binding-1');
        expect(connector.calls.some((c) => c.path === '/api/bindings/binding-1/reconnect')).toBe(true);
    });

    it('takes a message the agent never got along to the new chat, unsent', async () => {
        const { session, connector } = await connected();
        session.state.bindings[0]!.capabilities.attachments.supported = true;
        const file = new File(['fence'], 'fence.txt', { type: 'text/plain' });
        const draft = { text: 'Do you remember?', attachments: [{ file, name: 'fence.txt' }], largeTexts: [] };
        connector.on(`POST /api/threads/${THREAD}/messages`, () => ({ turn: { requestId: 'server-1', state: 'dispatched' } }));
        const { outcome, requestId } = await session.sendMessage(THREAD, { text: draft.text, files: [file], draft });
        expect(outcome).toBe('accepted');
        connector.emit({ ...base, type: 'turn.state', requestId: requestId!, state: 'failed',
            reason: 'session_resume_failed', seq: 9, eventId: 'lost' });
        connector.on(`POST /api/threads/${THREAD}/fresh-session`, () => ({ thread: agentThread({ id: 'or3-agent-next' }) }));
        const sent = connector.calls.filter(c => c.path.endsWith('/messages') && c.method === 'POST').length;
        await expect(session.freshSession(THREAD)).resolves.toMatchObject({ ok: true });
        expect(session.draft('or3-agent-next')).toMatchObject({ text: 'Do you remember?', attachments: [{ name: 'fence.txt' }] });
        expect(session.draft(THREAD)).toBeUndefined();
        expect(connector.calls.filter(c => c.path.endsWith('/messages') && c.method === 'POST')).toHaveLength(sent);
    });

    it('targets the real request once when Stop beats the send receipt', async () => {
        const { session, connector } = await connected();
        let finishSend!: (reply: unknown) => void;
        connector.on('POST ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finishSend = resolve; }));
        connector.on('GET ' + connectorApi.sendOutcome(THREAD, 'local-1'), () => ({ outcome: 'none' }));
        const sending = session.sendMessage(THREAD, { text: 'Long job' });
        const stopping = session.cancelTurn(THREAD);
        await session.cancelTurn(THREAD);
        finishSend({ turn: { requestId: 'server-99', state: 'dispatched' } });
        await sending;
        await expect(stopping).resolves.toMatchObject({ ok: true });
        expect(connector.calls.filter(c => c.path.endsWith('/cancel')).map(c => c.path))
            .toEqual([connectorApi.cancelTurn(THREAD, 'server-99')]);
    });

    it('can stop via the journal while Send is stalled and reports an ignored Stop', async () => {
        const { session, connector } = await connected();
        const turn = { requestId: 'server-99', state: 'dispatched' };
        let finishSend!: (reply: unknown) => void;
        connector.on('POST ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finishSend = resolve; }));
        connector.on('GET ' + connectorApi.sendOutcome(THREAD, 'local-1'), () => ({ outcome: 'sent', turn }));
        connector.on('POST ' + connectorApi.cancelTurn(THREAD, turn.requestId), () => { throw new AgentRequestError(409, 'agent_still_running'); });
        const sending = session.sendMessage(THREAD, { text: 'Long job' });
        await expect(session.cancelTurn(THREAD)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('has not stopped yet') });
        finishSend({ turn });
        await sending;
        expect(connector.calls.filter(c => c.path.endsWith('/cancel'))).toHaveLength(1);
    });

    it('keeps a queued send held when its original receipt arrives after Stop', async () => {
        const { session, connector } = await connected();
        const item = { id: 'local-1', text: 'Follow up', fileNames: [] };
        let finishSend!: (reply: unknown) => void;
        connector.on('POST ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finishSend = resolve; }));
        connector.on('GET ' + connectorApi.sendOutcome(THREAD, item.id), () => ({ outcome: 'queued' }));
        connector.on('POST ' + connectorApi.cancelTurn(THREAD, item.id), () => ({
            outcome: 'queued', queueRevision: 2, queue: [{ ...item, state: 'held' }],
        }));
        const sending = session.sendMessage(THREAD, { text: item.text });
        await expect(session.cancelTurn(THREAD)).resolves.toMatchObject({ ok: true });
        finishSend({ outcome: 'queued', queueRevision: 1, queue: [{ ...item, state: 'waiting' }] });
        await sending;
        expect(session.state.queue[THREAD]).toEqual([{ ...item, state: 'held' }]);
    });

    it('drops pending Stop when the user signs out before the receipt arrives', async () => {
        const { session, connector } = await connected();
        let finishSend!: (reply: unknown) => void;
        connector.on('POST ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finishSend = resolve; }));
        const sending = session.sendMessage(THREAD, { text: 'Long job' });
        const stopping = session.cancelTurn(THREAD);
        session.disconnect('logout');
        await expect(stopping).resolves.toMatchObject({ ok: false });
        finishSend({ turn: { requestId: 'server-99', state: 'dispatched' } });
        await sending;
        expect(connector.calls.some(c => c.path.endsWith('/cancel'))).toBe(false);
    });

    it('ignores late Send and Stop receipts for a deleted chat', async () => {
        const { session, connector } = await connected();
        let finishSend!: (reply: unknown) => void;
        connector.on('POST ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finishSend = resolve; }));
        const sending = session.sendMessage(THREAD, { text: 'Long job' });
        const stopping = session.cancelTurn(THREAD);
        connector.deleted(THREAD);
        finishSend({ turn: { requestId: 'server-99', state: 'dispatched' } });
        await Promise.all([sending, stopping]);
        expect(session.activeTurn(THREAD)).toBeUndefined();
        expect(session.state.messages[THREAD]).toBeUndefined();
        expect(connector.calls.some(c => c.path.endsWith('/cancel'))).toBe(false);
    });

    it('says that the agent is still working when it ignored Stop', async () => {
        const { session, connector } = await connected();
        const { requestId } = await session.sendMessage(THREAD, { text: 'A long job' });
        connector.on('POST ' + connectorApi.cancelTurn(THREAD, requestId!), () => { throw new AgentRequestError(409, 'agent_still_running'); });
        await expect(session.cancelTurn(THREAD)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('has not stopped yet') });
    });

    it('tells unavailable detection apart from finding nothing', async () => {
        const { session, connector } = await connected();
        connector.on('POST /api/catalog/detect', () => ({ catalog: [] }));
        await session.rescan();
        expect(session.state.detection).toBe('ready');
        connector.on('POST /api/catalog/detect', () => {
            throw new AgentRequestError(500);
        });
        await expect(session.rescan()).resolves.toMatchObject({ ok: false });
        expect(session.state.detection).toBe('unavailable');
    });

    it('offers nothing private on a hosted page', async () => {
        const session = createAgentSession({ transport: null });
        await expect(session.connect()).resolves.toBe(false);
        expect(session.state.status).toBe('launcher');
        await expect(session.sendMessage(THREAD, { text: 'Hello' })).resolves.toMatchObject({ outcome: 'rejected' });
    });
});
