/** Folder, questions, rename/delete, thinking, sending while busy, and sign-in. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { AgentRequestError } from '../agentTransport';
import { createAgentSession } from '../useAgentSession';
import { useAgentThreadIsolation } from '../useAgentThreadIsolation';
import type { AgentDraft, DetectedAgentCard } from '~~/shared/agents/types';
import { THREAD, agentBinding, agentThread, approvalRequest, fakeConnector } from './fake-connector';

const base = { threadId: THREAD, bindingId: 'binding-1', timestamp: 2 };
const folder = (path: string) => ({ path, isDefaultSafeDir: false, hostConfirmed: true, accessScopeLabel: 'Chosen folder' });
const draft = (text: string, attachments: unknown[] = []): AgentDraft => ({ text, attachments, largeTexts: [] });
const capable = (patch: object) => {
    const binding = agentBinding();
    return { ...binding, capabilities: { ...binding.capabilities, ...patch } };
};

async function connected(connector = fakeConnector()) {
    let next = 0;
    const session = createAgentSession({ transport: connector.transport, createId: () => `local-${++next}` });
    expect(await session.connect()).toBe(true);
    let seq = 100;
    const emit = (event: object) => connector.emit({ ...base, eventId: `e${++seq}`, seq, ...event });
    const turn = (requestId: string, state: string) => emit({ type: 'turn.state', requestId, state });
    return { session, connector, emit, turn };
}
/** A connected session with one reply already running. */
async function working(connector = fakeConnector()) {
    const setup = await connected(connector);
    let request = 0;
    connector.on(`POST /api/threads/${THREAD}/messages`, () => ({ turn: { requestId: `server-${++request}`, state: 'agent_accepted' } }));
    await setup.session.sendMessage(THREAD, { text: 'First' });
    const send = (text: string, attachments?: unknown[], files?: File[]) =>
        setup.session.sendWhileWorking(THREAD, { text, files, draft: draft(text, attachments) });
    return { ...setup, send };
}
const queuePath = `POST /api/threads/${THREAD}/queue`;
const texts = (connector: ReturnType<typeof fakeConnector>) => connector.sends().map(call => call.body!.text);
const queue = (session: Awaited<ReturnType<typeof connected>>['session']) =>
    (session.state.queue[THREAD] ?? []).map(item => `${item.text}:${item.state}`);

afterEach(() => vi.restoreAllMocks());

describe('choosing a folder', () => {
    it('sends only the choice, shows the folder the host confirmed, and reloads what the agent offers there', async () => {
        const { session, connector } = await connected();
        connector.on(`POST /api/threads/${THREAD}/folder`, () => ({ thread: agentThread({ infoSeq: 5, workingDirectory: folder('/Users/x/site') }) }));
        expect(await session.chooseFolder(THREAD, 'choose')).toEqual({ ok: true });
        expect(connector.calls.find(call => call.path.endsWith('/folder'))!.body)
            .toEqual({ choice: 'choose', hostGeneration: 1, bindingGeneration: 1 });
        expect(session.state.threads[0]!.workingDirectory!.path).toBe('/Users/x/site');
        expect(connector.calls.some(call => call.path.endsWith('/models'))).toBe(true);
    });

    it('keeps the folder after a cancelled or refused choice and says why', async () => {
        const { session, connector } = await connected();
        connector.on(`POST /api/threads/${THREAD}/folder`, () => ({ thread: agentThread() }));
        expect(await session.chooseFolder(THREAD, 'choose')).toEqual({ ok: true });
        expect(connector.calls.some(call => call.path.endsWith('/models'))).toBe(false);
        for (const code of ['folder_refused', 'folder_dialog_unavailable'] as const) {
            connector.on(`POST /api/threads/${THREAD}/folder`, () => { throw new AgentRequestError(409, code); });
            const result = await session.chooseFolder(THREAD, 'choose');
            expect(result).toMatchObject({ ok: false, code });
            expect(result.ok ? '' : result.error).toMatch(code === 'folder_refused' ? /project folder/ : /or3-agent-connector folder/);
        }
        expect(session.state.threads[0]!.workingDirectory).toBeUndefined();
    });

    it('follows a choice made elsewhere', async () => {
        const { session, emit } = await connected();
        emit({ type: 'session.info', workingDirectory: folder('/Users/x/other') });
        expect(session.state.threads[0]!.workingDirectory!.path).toBe('/Users/x/other');
    });
});

describe('answering a question', () => {
    it('sends the answers with the question that was shown and keeps the card when they are refused', async () => {
        const { session, connector } = await connected();
        session.state.approvals = [approvalRequest({
            kind: 'question', options: [{ id: 'submit', label: 'Send', kind: 'answer' }, { id: 'or3-deny', label: 'Skip', kind: 'deny' }],
            form: [{ id: 'name', label: 'Name', type: 'text', required: true }],
        })];
        const path = 'POST /api/approvals/approval-1/resolve';
        connector.on(path, () => { throw new AgentRequestError(422, 'invalid_answer'); });
        expect((await session.decide('approval-1', 'submit', { name: 'x' })).ok).toBe(false);
        expect(session.state.approvals[0]!.status).toBe('pending');
        expect(session.state.decisionErrors['approval-1']).toContain('Check your answers');
        connector.on(path, () => ({}));
        expect((await session.decide('approval-1', 'submit', { name: 'Ada' })).ok).toBe(true);
        expect(connector.calls.at(-1)!.body).toMatchObject({ optionId: 'submit', answers: { name: 'Ada' }, bindingGeneration: 1 });
        expect(session.state.approvals[0]!.status).toBe('answered');
    });
});

describe('a question the agent did not wait for', () => {
    it('is answered with today’s access after a reconnect, and shows the answer waiting its turn', async () => {
        const { session, connector } = await connected(fakeConnector({ binding: { ...agentBinding(), bindingGeneration: 4 } }));
        const ask = approvalRequest({
            kind: 'question', detached: true, options: [{ id: 'submit', label: 'Send', kind: 'answer' }],
            form: [{ id: 'name', label: 'Name', type: 'text', required: false }],
        });
        session.state.approvals = [ask];
        const path = 'POST /api/approvals/approval-1/resolve';
        connector.on(path, () => { throw new AgentRequestError(409, 'agent_offline'); });
        expect((await session.decide('approval-1', 'submit', { name: 'Ada' })).ok).toBe(false);
        expect(session.state.approvals[0]!.status).toBe('pending');
        expect(session.state.decisionErrors['approval-1']).toContain('offline');
        connector.on(path, () => ({
            approval: { ...ask, status: 'answered' }, queueRevision: 3,
            queue: [{ id: 'approval-1', text: '> Name\n\nAda', state: 'waiting', fileNames: [] }],
        }));
        expect((await session.decide('approval-1', 'submit', { name: 'Ada' })).ok).toBe(true);
        expect(connector.calls.at(-1)!.body).toMatchObject({ bindingGeneration: 4 });
        expect(queue(session)).toEqual(['> Name\n\nAda:waiting']);
    });
});

describe('renaming and deleting', () => {
    it('renames through the connector and keeps the old name on failure', async () => {
        const { session, connector } = await connected();
        connector.on(`PATCH /api/threads/${THREAD}`, body => ({ thread: agentThread({ ...(body as object), infoSeq: 9, titleLocked: true }) }));
        expect(await session.renameThread(THREAD, '  Budget ')).toEqual({ ok: true });
        expect(session.state.threads[0]).toMatchObject({ title: 'Budget', titleLocked: true });
        connector.on(`PATCH /api/threads/${THREAD}`, () => { throw new AgentRequestError(500); });
        expect((await session.renameThread(THREAD, 'Other')).ok).toBe(false);
        expect(session.state.threads[0]!.title).toBe('Budget');
    });

    it('forgets everything about a deleted chat, tells open tabs, and never lets late data restore it', async () => {
        const { session, connector, emit, send } = await working();
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        await send('Later', [{ url: 'blob:queued' }]);
        session.setDraft(THREAD, draft('secret', [{ url: 'blob:draft' }]));
        emit({ type: 'reasoning.delta', requestId: 'server-1', delta: 'hmm' });
        emit({ type: 'approval.request', requestId: 'server-1', approval: approvalRequest() });
        const heard = vi.fn();
        session.onThreadDeleted(heard);
        expect(await session.deleteThread(THREAD)).toEqual({ ok: true });
        expect(connector.calls.at(-1)).toMatchObject({ method: 'DELETE', body: { hostGeneration: 1, bindingGeneration: 1 } });
        expect(connector.calls.at(-1)!.body).not.toHaveProperty('deleteAgentCopy');
        expect(heard.mock.calls).toEqual([[THREAD]]);
        expect(revoke.mock.calls.flat().sort()).toEqual(['blob:draft', 'blob:queued']);
        emit({ type: 'message.complete', requestId: 'server-1', messageId: 'late', role: 'assistant', content: 'Late' });
        await session.refresh();
        session.setDraft(THREAD, draft('secret'));
        const { threads, messages, turns, approvals, reasoning, queue: queued, activeThreadId } = session.state;
        expect({ threads, messages, turns, approvals, reasoning, queued, activeThreadId }).toEqual({
            threads: [], messages: {}, turns: {}, approvals: [], reasoning: {}, queued: {}, activeThreadId: null,
        });
        expect(session.draft(THREAD)).toBeUndefined();
        expect(session.isAgentThread(THREAD)).toBe(true);
    });

    it('keeps the chat when the agent has not stopped, or its own copy could not be deleted', async () => {
        const { session, connector } = await connected();
        connector.on(`DELETE /api/threads/${THREAD}`, () => { throw new AgentRequestError(409, 'agent_still_running'); });
        expect(await session.deleteThread(THREAD)).toMatchObject({ ok: false, error: expect.stringContaining('not stopped yet') });
        connector.on(`DELETE /api/threads/${THREAD}`, () => { throw new AgentRequestError(502, 'agent_error'); });
        expect(await session.deleteThread(THREAD, true)).toMatchObject({ ok: false, error: expect.stringContaining('was kept') });
        expect(connector.calls.at(-1)!.body).toMatchObject({ deleteAgentCopy: true });
        expect(session.state.threads).toHaveLength(1);
    });

    it('hears about a chat deleted in another tab', async () => {
        const { session, connector } = await connected();
        connector.deleted(THREAD);
        expect(session.state.threads).toEqual([]);
    });
});

describe('thinking', () => {
    it('joins saved and live thinking without repeating or losing any', async () => {
        const { session, connector, emit } = await connected();
        const say = (seq: number, delta: string) => emit({ type: 'reasoning.delta', requestId: 'r1', seq, eventId: `t${seq}`, delta });
        say(101, 'one ');
        say(102, 'two ');
        // This read began before the second part was written.
        connector.detail.reasoning = [{ requestId: 'r1', text: 'zero one ' }];
        connector.detail.lastEventId = 101;
        await session.openThread(THREAD);
        expect(session.state.reasoning.r1).toBe('zero one two ');
        connector.detail.reasoning = [{ requestId: 'r1', text: 'zero one two three ' }];
        connector.detail.lastEventId = 103;
        await session.openThread(THREAD);
        say(103, 'three ');
        say(104, 'four');
        expect(session.state.reasoning.r1).toBe('zero one two three four');
    });
});

describe('sending while the agent works', () => {
    it('shows a message that joined the running reply before that reply', async () => {
        const { session, connector, emit, send } = await working(fakeConnector({ binding: capable({ steering: true }) }));
        emit({ type: 'message.complete', requestId: 'server-1', messageId: 'u1', role: 'user', content: 'First' });
        emit({ type: 'message.delta', requestId: 'server-1', role: 'assistant', delta: 'Work' });
        connector.on(queuePath, body => {
            const { idempotencyKey, text } = body as Record<string, string>;
            const message = { ...base, type: 'message.complete', eventId: 's', seq: 150, messageId: idempotencyKey, role: 'user', content: text };
            connector.emit(message);
            return { outcome: 'sent', message, queue: [], queueRevision: 1 };
        });
        expect((await send('Use blue')).outcome).toBe('accepted');
        expect(session.state.messages[THREAD]!.map(m => m.content)).toEqual(['First', 'Use blue', 'Work']);
        expect(session.state.queue[THREAD]).toBeUndefined();
        expect(texts(connector)).toEqual(['First']);
        expect(connector.calls.at(-1)!.body).toMatchObject({ hostGeneration: 1, bindingGeneration: 1 });
    });

    it('leaves the queue to the connector: it survives a reload and never sends from the page', async () => {
        const { session, connector, turn, send } = await working();
        await send('Two');
        await send('Three');
        expect(queue(session)).toEqual(['Two:waiting', 'Three:waiting']);
        // A new page has nothing but what the connector tells it.
        const reloaded = await connected(connector);
        await reloaded.session.openThread(THREAD);
        expect(queue(reloaded.session)).toEqual(['Two:waiting', 'Three:waiting']);
        turn('server-1', 'completed');
        await flushPromises();
        expect(texts(connector)).toEqual(['First']);
    });

    it('swaps a queued message for the sent one, whichever news arrives first', async () => {
        const { session, connector, emit, send } = await working();
        await send('Two');
        const { id } = session.state.queue[THREAD]![0]!;
        const stale = structuredClone(connector.detail);
        emit({ type: 'message.complete', requestId: 'server-2', messageId: id, role: 'user', content: 'Two' });
        expect(session.state.queue[THREAD]).toBeUndefined();
        connector.on(`GET /api/threads/${THREAD}/messages`, () => stale);
        await session.openThread(THREAD);
        expect(session.state.queue[THREAD]).toBeUndefined();
        expect(session.state.messages[THREAD]!.filter(m => m.content === 'Two')).toHaveLength(1);
    });

    it('ignores a read of the queue that is older than what it shows', async () => {
        const { session, connector, send } = await working();
        const before = { ...structuredClone(connector.detail), queue: [], queueRevision: 0 };
        await send('Two');
        connector.on(`GET /api/threads/${THREAD}/messages`, () => before);
        await session.openThread(THREAD);
        expect(queue(session)).toEqual(['Two:waiting']);
    });

    it.each([
        ['kept it', true, 'queued'],
        ['never got it', false, 'rejected'],
    ])('asks the connector after a lost answer, when it %s', async (_, arrived, outcome) => {
        const { session, connector, send } = await working();
        connector.on(queuePath, (body) => {
            const { idempotencyKey: id, text } = body as Record<string, string>;
            if (arrived) Object.assign(connector.detail, { queue: [{ id, text, state: 'waiting', fileNames: [] }], queueRevision: 5 });
            throw new AgentRequestError(null);
        });
        expect((await send('Maybe')).outcome).toBe(outcome);
        expect(queue(session)).toEqual(arrived ? ['Maybe:waiting'] : []);
        expect(connector.calls.filter(call => call.path.endsWith('/queue'))).toHaveLength(1);
    });

    it.each(['queued', 'sent'])('recovers a %s follow-up by its key even when reloading history fails', async outcome => {
        const { session, connector, send } = await working();
        const id = 'local-2';
        const text = 'Follow up';
        connector.on(queuePath, () => { throw new AgentRequestError(null); });
        connector.on(`GET /api/threads/${THREAD}/messages`, () => { throw new AgentRequestError(503); });
        connector.on(`GET /api/threads/${THREAD}/sends/${id}`, () => outcome === 'queued'
            ? { outcome, queue: [{ id, text, state: 'waiting', fileNames: [] }], queueRevision: 5 }
            : { outcome, message: { messageId: id, role: 'user', content: text, timestamp: 5 } });
        expect((await send(text)).outcome).toBe(outcome === 'queued' ? 'queued' : 'accepted');
        expect(queue(session)).toEqual(outcome === 'queued' ? ['Follow up:waiting'] : []);
        expect(session.state.messages[THREAD]?.filter(m => m.content === text)).toHaveLength(outcome === 'queued' ? 0 : 1);
        expect(connector.calls.filter(call => call.path.endsWith('/queue'))).toHaveLength(1);
    });

    it('keeps a follow-up visible when it already started a turn and history is unavailable', async () => {
        const { session, connector, turn, emit, send } = await working();
        const text = 'Already running';
        connector.on(queuePath, () => {
            turn('server-1', 'completed');
            throw new AgentRequestError(null);
        });
        connector.on(`GET /api/threads/${THREAD}/messages`, () => { throw new AgentRequestError(503); });
        connector.on(`GET /api/threads/${THREAD}/sends/local-2`, () => ({
            outcome: 'sent',
            turn: { requestId: 'server-2', idempotencyKey: 'local-2', state: 'agent_accepted', lastConfirmedSeq: 120 },
        }));
        expect(await send(text)).toMatchObject({ outcome: 'accepted', requestId: 'server-2' });
        await flushPromises();
        const copies = () => session.state.messages[THREAD]?.filter(m => m.content === text);
        expect(copies()).toHaveLength(1);
        emit({ type: 'message.complete', seq: 121, requestId: 'server-2', messageId: 'local-2', role: 'user', content: text });
        expect(copies()).toHaveLength(1);
        expect(connector.calls.filter(call => call.path.endsWith('/queue'))).toHaveLength(1);
    });

    it('hands the text back when the agent refuses it', async () => {
        const { session, connector, send } = await working();
        connector.on(queuePath, () => { throw new AgentRequestError(409, 'stale_authority'); });
        expect(await send('No')).toMatchObject({ outcome: 'rejected' });
        expect(session.state.queue[THREAD]).toBeUndefined();
        connector.on(queuePath, () => { throw new AgentRequestError(409, 'queue_full'); });
        expect(await send('No')).toMatchObject({ error: expect.stringContaining('Too many messages are waiting') });
    });

    it('shows a message while the agent decides whether to take it', async () => {
        const { session, connector, send } = await working();
        let answer!: (value: unknown) => void;
        connector.on(queuePath, () => new Promise(resolve => { answer = resolve; }));
        const pending = send('Two');
        expect(queue(session)).toEqual(['Two:sending']);
        await session.openThread(THREAD);
        expect(queue(session)).toEqual(['Two:sending']);
        answer({ outcome: 'sent', queue: [], queueRevision: 5 });
        expect((await pending).outcome).toBe('accepted');
        expect(session.state.queue[THREAD]).toBeUndefined();
    });

    it('queues a message for a reply this tab had not heard of', async () => {
        const connector = fakeConnector();
        const { session } = await connected(connector);
        connector.on(`POST /api/threads/${THREAD}/messages`, body => {
            const { idempotencyKey: id, text } = body as Record<string, string>;
            return { outcome: 'queued', queue: [{ id, text, state: 'waiting', fileNames: [] }], queueRevision: 3 };
        });
        expect((await session.sendMessage(THREAD, { text: 'Two' })).outcome).toBe('queued');
        expect([queue(session), session.state.messages[THREAD], session.activeTurn(THREAD)]).toEqual([['Two:waiting'], [], undefined]);
    });

    it('takes Send after an unknown result as the decision to continue', async () => {
        const { session, connector, turn, send } = await working();
        await send('Two');
        turn('server-1', 'uncertain');
        connector.detail.turns = [{ requestId: 'server-1', threadId: THREAD, state: 'uncertain' } as never];
        connector.on(`POST /api/threads/${THREAD}/turns/server-1/acknowledge`, () => ({ turn: { requestId: 'server-1', state: 'acknowledged' } }));
        expect(await session.sendQueued(THREAD, session.state.queue[THREAD]![0]!.id)).toMatchObject({ ok: true });
        expect(connector.calls.filter(call => /acknowledge|send$/.test(call.path)).map(call => call.path.split('/').at(-1))).toEqual(['acknowledge', 'send']);
    });

    it('keeps the text when the answer to Edit is lost', async () => {
        const { session, connector, send } = await working();
        await send('Two');
        const { id } = session.state.queue[THREAD]![0]!;
        connector.on(`DELETE /api/threads/${THREAD}/queue/${id}`, () => {
            Object.assign(connector.detail, { queue: [], queueRevision: 9 });
            throw new AgentRequestError(null);
        });
        expect(await session.takeQueued(THREAD, id)).toMatchObject({ ok: true, text: 'Two', draft: { text: 'Two' } });
    });

    it('sends a held message once however often it is pressed, and is quiet when it is already gone', async () => {
        const { session, connector, send } = await working();
        await send('Two');
        const { id } = session.state.queue[THREAD]![0]!;
        connector.detail.queue![0]!.state = 'held';
        await session.openThread(THREAD);
        expect(queue(session)).toEqual(['Two:held']);
        const [first, second] = await Promise.all([session.sendQueued(THREAD, id), session.sendQueued(THREAD, id)]);
        expect([first, second]).toMatchObject([{ ok: true }, { ok: false, error: '' }]);
        expect(connector.calls.filter(call => call.path.endsWith('/send'))).toHaveLength(1);
        expect(queue(session)).toEqual(['Two:waiting']);
        connector.detail.queue = [];
        connector.detail.queueRevision = 9;
        expect(await session.takeQueued(THREAD, id)).toMatchObject({ ok: false, error: '' });
        expect(session.state.queue[THREAD]).toBeUndefined();
    });

    it('gives a queued message back for editing, with its files, in this tab and after a reload', async () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const { session, connector, send } = await working(fakeConnector({
            binding: capable({ attachments: { supported: true, allowedMimeTypes: ['image/png'] } }),
        }));
        const file = new File(['hi'], 'a.png', { type: 'image/png' });
        const attachment = { file, url: 'blob:preview' };
        await send('Look', [attachment], [file]);
        expect(session.state.queue[THREAD]![0]!.fileNames).toEqual(['a.png']);
        const taken = await session.takeQueued(THREAD, session.state.queue[THREAD]![0]!.id);
        expect(taken).toMatchObject({ ok: true, text: 'Look', draft: { text: 'Look', attachments: [attachment] }, files: [] });
        expect(session.state.queue[THREAD]).toBeUndefined();
        expect(revoke).not.toHaveBeenCalled();

        await send('Again', [attachment], [file]);
        const reloaded = await connected(connector);
        await reloaded.session.openThread(THREAD);
        const rebuilt = await reloaded.session.takeQueued(THREAD, reloaded.session.state.queue[THREAD]![0]!.id);
        if (!rebuilt.ok) throw new Error(rebuilt.error);
        expect([rebuilt.draft, rebuilt.text, rebuilt.files[0]!.name, rebuilt.files[0]!.type]).toEqual([undefined, 'Again', 'a.png', 'image/png']);
        expect(await rebuilt.files[0]!.text()).toBe('hi');
        // This tab hears that its message is gone, and frees the preview.
        await session.openThread(THREAD);
        expect(revoke).toHaveBeenCalledWith('blob:preview');
    });

    it('keeps the files after a reload even when the answer to Edit is lost, and takes nothing it could not read', async () => {
        const { connector, send } = await working(fakeConnector({
            binding: capable({ attachments: { supported: true, allowedMimeTypes: ['image/png'] } }),
        }));
        const file = new File(['hi'], 'a.png', { type: 'image/png' });
        await send('Look', [{ file, url: 'blob:preview' }], [file]);
        const { session } = await connected(connector);
        await session.openThread(THREAD);
        const { id } = session.state.queue[THREAD]![0]!;
        const path = `/api/threads/${THREAD}/queue/${id}`;
        let reads = 0;
        connector.on(`GET ${path}`, () => {
            if (!reads++) throw new AgentRequestError(null);
            return { message: { text: 'Look', attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'aGk=' }] } };
        });
        connector.on(`DELETE ${path}`, () => {
            Object.assign(connector.detail, { queue: [], queueRevision: 9 });
            throw new AgentRequestError(null);
        });
        expect(await session.takeQueued(THREAD, id)).toMatchObject({ ok: false });
        expect(connector.calls.some(call => call.method === 'DELETE')).toBe(false);
        const taken = await session.takeQueued(THREAD, id);
        if (!taken.ok) throw new Error(taken.error);
        expect([taken.text, taken.files[0]!.name, await taken.files[0]!.text()]).toEqual(['Look', 'a.png', 'hi']);
    });

    it('drops the queue with everything else on logout', async () => {
        const { session, send } = await working();
        await send('Two');
        session.disconnect('logout');
        await flushPromises();
        expect(session.state.queue).toEqual({});
    });
});

describe('signing in', () => {
    const signIn = { kind: 'sign_in' as const, label: 'Sign in with Codex', instructions: '', displayCommand: 'codex login', methodId: 'chat-gpt', requiresConfirmation: true };
    const card = { agentKey: 'codex', profileId: 'default', displayName: 'Codex', signIn } as DetectedAgentCard;
    async function signedOut() {
        const connector = fakeConnector({ binding: agentBinding({ agentKey: 'codex', displayName: 'Codex', status: 'needs_auth' }) });
        connector.snapshot.catalog = [card];
        const { session } = await connected(connector);
        const { banner } = useAgentThreadIsolation(() => THREAD, session);
        return { connector, session, banner };
    }

    it('starts the agent’s own sign-in, then reconnects and keeps the draft', async () => {
        const { connector, session, banner } = await signedOut();
        session.setDraft(THREAD, draft('Keep me'));
        expect(banner.value).toEqual({ kind: 'sign_in', command: undefined });
        let finish!: (value: unknown) => void;
        connector.on('POST /api/sign-in', () => new Promise(resolve => { finish = resolve; }));
        const result = session.signIn(session.cardFor(session.state.bindings[0]!)!);
        expect(banner.value).toEqual({ kind: 'sign_in', signingIn: true });
        finish({ ok: true });
        expect(await result).toEqual({ ok: true });
        expect(connector.calls.find(call => call.path === '/api/sign-in')!.body).toEqual({ agentKey: 'codex', profileId: 'default' });
        expect(connector.calls.some(call => call.path === '/api/bindings/binding-1/reconnect')).toBe(true);
        expect(session.draft(THREAD)?.text).toBe('Keep me');
        expect(session.state.signingIn).toBeNull();
    });

    it('cancels quietly', async () => {
        const { connector, session, banner } = await signedOut();
        connector.on('POST /api/sign-in', (_, signal) => new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(new AgentRequestError(null)));
        }));
        const result = session.signIn(session.state.detected[0]!);
        await flushPromises();
        session.cancelSignIn();
        expect(await result).toEqual({ ok: false, error: '' });
        expect(banner.value).toEqual({ kind: 'sign_in', command: undefined });
        expect(connector.calls.some(call => call.path.endsWith('/reconnect'))).toBe(false);
    });

    it('falls back to the agent’s command when OR3 can’t start the sign-in', async () => {
        const { connector, session, banner } = await signedOut();
        connector.on('POST /api/sign-in', () => { throw new AgentRequestError(409, 'sign_in_unavailable'); });
        expect((await session.signIn(session.state.detected[0]!)).ok).toBe(false);
        expect(banner.value).toEqual({ kind: 'sign_in', command: 'codex login' });
    });
});
