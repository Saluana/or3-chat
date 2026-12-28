import { expect, it, vi } from 'vitest';
import { connectorApi } from '~~/shared/agents/connector-api';
import { AgentRequestError } from '../agentTransport';
import { createAgentSession } from '../useAgentSession';
import { THREAD, agentBinding, agentThread, fakeConnector } from './fake-connector';

async function connected(connector = fakeConnector()) {
    let next = 0;
    const session = createAgentSession({ transport: connector.transport, createId: () => `local-${++next}` });
    expect(await session.connect()).toBe(true);
    return { session, connector };
}

it('opens the first chat after Connect without waiting for the agent list to catch up', async () => {
    const connector = fakeConnector({ threads: [] });
    connector.snapshot.bindings = [];
    const { session } = await connected(connector);
    const binding = agentBinding();
    const thread = agentThread();
    connector.on('POST ' + connectorApi.bindings(), () => ({ binding }));
    connector.on('POST ' + connectorApi.threads(), () => ({ thread }));
    let finish!: (value: unknown) => void;
    connector.on('GET ' + connectorApi.state(), () => new Promise(resolve => { finish = resolve; }));
    const result = await session.connectAgent({ ...binding, profileLabel: 'Default', status: 'ready' });
    expect(result).toMatchObject({ ok: true, threadId: THREAD, bindingId: binding.id });
    expect(session.bindingFor(THREAD)?.id).toBe(binding.id);
    finish({ ...connector.snapshot, bindings: [{ ...binding, displayName: 'Updated name' }], threads: [] });
    await vi.waitFor(() => expect(session.bindingFor(THREAD)?.displayName).toBe('Updated name'));
    expect(session.state.threads.map(t => t.id)).toEqual([THREAD]);
});

it('releases an orphaned held message when its agent disappears from a snapshot', async () => {
    const { session, connector } = await connected();
    const file = new File(['sample'], 'sample.txt');
    const draft = { text: 'Hold for agent A', attachments: [{ file }], largeTexts: [] };
    expect(session.holdMessage(THREAD, { text: draft.text, files: [file], draft })).toBe(true);
    expect(session.state.held?.threadId).toBe(THREAD);

    connector.snapshot.bindings[0]!.status = 'offline';
    await session.refresh();
    expect(session.state.held?.threadId).toBe(THREAD);

    session.setDraft(THREAD, { text: 'Later draft', attachments: [], largeTexts: [] });
    connector.snapshot.pastBindings = connector.snapshot.bindings.map((b) => ({
        ...b,
        status: 'disconnected',
    }));
    connector.snapshot.pastThreads = connector.snapshot.threads;
    connector.snapshot.bindings = [];
    connector.snapshot.threads = [];
    await session.refresh();
    await session.sendHeld(() => true);
    expect(session.state.held).toBeNull();
    expect(session.draft(THREAD)).toEqual({ ...draft, text: 'Hold for agent A\n\nLater draft' });
    expect(connector.sends()).toHaveLength(0);
});

it('skips full transcript requests for unread summaries', async () => {
    const threads = Array.from({ length: 40 }, (_, i) => agentThread({ id: `t-${i}`, unreadCount: 1 }));
    const connector = fakeConnector({ threads });
    connector.snapshot.needsYou = threads.map((t) => ({
        kind: 'unread_briefing',
        threadId: t.id,
    }));
    const session = createAgentSession({ transport: connector.transport });
    await session.connect();
    // Unread briefings do not trigger 40 simultaneous history downloads on connect.
    const reads = connector.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages')).length;
    expect(reads).toBe(0);
    connector.snapshot.needsYou.push({ threadId: 't-7', kind: 'question' });
    await session.refresh();
    expect(connector.calls.filter(c => c.path.endsWith('/messages')).map(c => c.path))
        .toEqual([connectorApi.messages('t-7')]);
});

it('avoids starting a second identical request when opening a preloading conversation', async () => {
    const { session, connector } = await connected(fakeConnector({ threads: [agentThread({ id: 't-0' })] }));

    let resolveRead!: (value: unknown) => void;
    connector.on(
        `GET ${connectorApi.messages('t-0')}`,
        () =>
            new Promise((resolve) => {
                resolveRead = resolve;
            }),
    );
    session.preload('t-0');
    const opening = session.openThread('t-0');
    expect(
        connector.calls.filter((c) => c.method === 'GET' && c.path === connectorApi.messages('t-0')),
    ).toHaveLength(1);
    resolveRead({ messages: [], turns: [], approvals: [] });
    await opening;
});

it('does not let an old snapshot remove a chat visible in a newer snapshot', async () => {
    const { session, connector } = await connected();
    const old = { ...structuredClone(connector.snapshot), lastEventId: 9 };
    let release!: (value: unknown) => void;
    let calls = 0;
    connector.on('GET ' + connectorApi.state(), () =>
        ++calls === 1
            ? new Promise((r) => {
                  release = r;
              })
            : { ...old, lastEventId: 10, threads: [...old.threads, agentThread({ id: 'new-chat' })] },
    );
    const slow = session.refresh();
    await session.refresh();
    expect(session.state.threads.some((t) => t.id === 'new-chat')).toBe(true);
    release(old);
    await slow;
    expect(session.state.threads.some((t) => t.id === 'new-chat')).toBe(true);
});

it('keeps a newly forked chat when an older list returns after the fork', async () => {
    const { session, connector } = await connected();
    session.state.modelCatalogs[THREAD] = { models: [], canFork: true };
    let release!: (value: unknown) => void;
    connector.on('GET ' + connectorApi.state(), () => new Promise(resolve => { release = resolve; }));
    const refreshing = session.refresh();
    const fork = agentThread({ id: 'fork-new', previousThreadId: THREAD });
    connector.on('POST ' + connectorApi.fork(THREAD), () => ({ thread: fork }));
    expect(await session.forkThread(THREAD)).toMatchObject({ ok: true });
    release(structuredClone(connector.snapshot));
    await refreshing;
    expect(session.bindingFor(fork.id)?.id).toBe(fork.bindingId);
    connector.on('GET ' + connectorApi.state(), () => structuredClone(connector.snapshot));
    await session.refresh();
    expect(session.bindingFor(fork.id)).toBeUndefined();
});

it.each(['new', 'fresh'])('can open the returned %s chat if the next snapshot fails', async kind => {
    const { session, connector } = await connected();
    const thread = agentThread({ id: 'or3-agent-next' });
    const path = kind === 'new' ? connectorApi.threads() : connectorApi.freshSession(THREAD);
    connector.on('POST ' + path, () => ({ thread }));
    connector.on('GET ' + connectorApi.state(), () => { throw new AgentRequestError(503); });
    try {
        const result = kind === 'new' ? await session.newSession(thread.bindingId) : await session.freshSession(THREAD);
        expect(result).toEqual({ ok: true, threadId: thread.id });
        expect(session.bindingFor(thread.id)?.id).toBe(thread.bindingId);
    } finally {
        session.disconnect();
    }
});

it('retries a missed reply when a single history read fails on reconnect', async () => {
    vi.useFakeTimers();
    try {
        const connector = fakeConnector();
        let lost!: () => void;
        const subscribe = connector.transport.subscribe;
        connector.transport.subscribe = (handlers, seq) => {
            lost = () => handlers.lost();
            return subscribe(handlers, seq);
        };
        const { session } = await connected(connector);
        await session.openThread(THREAD);
        await session.sendMessage(THREAD, { text: 'Get my report' });
        expect(session.state.turns['server-1']?.state).toBe('agent_accepted');
        lost();
        connector.snapshot.lastEventId = 10;
        let attempts = 0;
        connector.on('GET ' + connectorApi.messages(THREAD), () => {
            if (++attempts === 1) throw new AgentRequestError(503);
            return {
                lastEventId: 10,
                messages: [
                    {
                        type: 'message.complete',
                        messageId: 'prompt',
                        requestId: 'server-1',
                        role: 'user',
                        content: 'Get my report',
                        timestamp: 99,
                    },
                    {
                        type: 'message.complete',
                        messageId: 'reply',
                        requestId: 'server-1',
                        role: 'assistant',
                        content: 'Finished',
                        timestamp: 100,
                    },
                ],
                turns: [
                    {
                        requestId: 'server-1',
                        idempotencyKey: 'local-1',
                        threadId: THREAD,
                        state: 'completed',
                        lastConfirmedSeq: 10,
                    },
                ],
                approvals: [],
            };
        });
        await vi.advanceTimersByTimeAsync(120000);
        expect(attempts).toBe(2);
        expect(session.state.messages[THREAD]?.at(-1)?.content).toBe('Finished');
        expect(session.state.turns['server-1']?.state).toBe('completed');
    } finally {
        vi.useRealTimers();
    }
});

it('ignores a late failure and subscribes from the latest snapshot', async () => {
    const connector = fakeConnector();
    const subscribe = vi.spyOn(connector.transport, 'subscribe');
    const session = createAgentSession({ transport: connector.transport });
    let fail!: (e: Error) => void;
    connector.on('GET ' + connectorApi.state(), () => new Promise((_, reject) => { fail = reject; }));
    const connecting = session.connect();
    connector.on('GET ' + connectorApi.state(), () => ({ ...connector.snapshot, lastEventId: 1 }));
    await session.refresh();
    fail(new AgentRequestError(503));
    expect(await connecting).toBe(true);
    expect(subscribe.mock.calls[0]?.[1]).toBe(1);
    expect(session.state.status).toBe('ready');
});

it.each(['scope', 'lock'])('stops retrying failed histories on %s change', async (reason) => {
    vi.useFakeTimers();
    try {
        const { session, connector } = await connected();
        await session.openThread(THREAD);
        connector.on('GET ' + connectorApi.messages(THREAD), () => { throw new AgentRequestError(503); });
        await session.refresh();
        await vi.advanceTimersByTimeAsync(1000);
        const count = connector.calls.length;
        if (reason === 'scope') session.disconnect('scope');
        else session.hideUntilUnlocked();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(connector.calls).toHaveLength(count);
        expect(session.state.messages[THREAD]).toBeUndefined();
    } finally {
        vi.useRealTimers();
    }
});

it('only refreshes a closed cached thread after its snapshot advances, preserving the cursor', async () => {
    const { session, connector } = await connected();
    connector.detail.lastEventId = 5;
    await session.openThread(THREAD);
    await session.openThread(null);
    await session.refresh();
    const more = connectorApi.messages(THREAD, 5);
    expect(connector.calls.some(c => c.path === more)).toBe(false);
    connector.on('GET ' + more, () => ({ ...connector.detail, after: 5, lastEventId: 6 }));
    connector.snapshot.threads[0]!.updatedAt++;
    await session.refresh();
    await session.refresh();
    expect(connector.calls.filter(c => c.path === more)).toHaveLength(1);
});

it('does not make the session readable when a snapshot arrives after locking', async () => {
    const { session, connector } = await connected();
    let finish!: (value: unknown) => void;
    connector.on('GET ' + connectorApi.state(), () => new Promise(resolve => { finish = resolve; }));
    const refreshing = session.refresh();
    session.hideUntilUnlocked();
    finish(connector.snapshot);
    expect(await refreshing).toBe(false);
    expect(session.state.readingLocked).toBe(true);
    expect(session.state.threads).toHaveLength(0);
});

it('does not restore a prior read after locking and then unlocking again', async () => {
    const { session, connector } = await connected();
    let finish!: (value: unknown) => void;
    connector.on('GET ' + connectorApi.messages(THREAD), () => new Promise(resolve => { finish = resolve; }));
    const opening = session.openThread(THREAD);
    session.hideUntilUnlocked();
    connector.on('GET ' + connectorApi.messages(THREAD), () => connector.detail);
    expect(await session.connect()).toBe(true);
    finish({ ...connector.detail, messages: [{ messageId: 'stale', role: 'assistant', content: 'Old history' }] });
    await opening;
    expect(session.state.messages[THREAD]).toEqual([]);
});

it.each(['connecting', 'reconnecting'] as const)('keeps looking for the computer when chats are hidden while %s', async (status) => {
    const connector = fakeConnector();
    const session = createAgentSession({ transport: connector.transport, retryDelays: [1] });
    if (status === 'reconnecting') {
        const subscribe = vi.spyOn(connector.transport, 'subscribe');
        await session.connect();
        subscribe.mock.calls[0]![0].lost();
    }
    const held = Promise.withResolvers<unknown>();
    connector.on('GET ' + connectorApi.state(), () => held.promise);
    const attempt = session.connect();
    expect(session.state.status).toBe(status);
    // The unlocked time runs out before this attempt has its answer.
    session.hideUntilUnlocked(status);
    connector.on('GET ' + connectorApi.state(), () => connector.snapshot);
    held.resolve(connector.snapshot);
    expect(await attempt).toBe(false);
    await vi.waitFor(() => expect(session.state.status).toBe('ready'));
    session.disconnect();
});
