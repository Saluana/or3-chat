import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installMock } from '../acp/fixtures/install-mock.ts';
import { linkDevice, toggles } from '../core/fixture.ts';
import { SimulatedAdapter } from '../../src/adapters/simulated/simulated-adapter.ts';
import { AcpAdapter } from '../../src/adapters/acp/index.ts';
import { ChannelError, ChannelTransportError, type ChannelDelivery, type OpenClawChannelPeer } from '../../src/adapters/channel/index.ts';
import {
    JournalStore,
    LoopbackConnectorServer,
    ConnectorRuntime,
    LOCAL_OWNER_ID as owner,
    type AgentBinding,
    type AgentEvent,
    type AgentModelCatalog,
    type ConnectorRuntimeOptions,
    type DetectedAgentCard,
    type TurnRecord,
    type AgentThread,
} from '../../src/index.ts';

async function setup(t: TestContext, detection?: ConnectorRuntimeOptions['detection'], agentKey = 'simulated',
    extra: Partial<ConnectorRuntimeOptions> = {}) {
    const dataDir = mkdtempSync(join(import.meta.dirname, '.runtime-'));
    const store = new JournalStore({ dataDir, hostName: 'Test Host' });
    let server: LoopbackConnectorServer;
    async function start() {
        store.reconcileOnRestart();
        const runtime = new ConnectorRuntime({
            store,
            detection: { homeDir: dataDir, env: {}, pathOverride: '', ...detection },
            simulated: { delayMs: 2 },
            ...extra,
        });
        server = new LoopbackConnectorServer({ store, runtime });
        const { origin, launchNonce } = await server.start();
        const res = await fetch(origin + '/api/local/session/exchange', {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ nonce: launchNonce }),
        });
        const { sessionSecret, csrfToken } = (await res.json()) as { sessionSecret: string; csrfToken: string };
        const headers = {
            origin,
            'content-type': 'application/json',
            cookie: res.headers.get('set-cookie')!.split(';')[0],
            'x-or3-session': sessionSecret,
            'x-or3-csrf': csrfToken,
        };
        return async function api<T = unknown>(
            path: string,
            body?: unknown,
            method = body === undefined ? 'GET' : 'POST',
        ) {
            const response = await fetch(origin + '/api/' + path, {
                headers,
                method,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(3000),
            });
            const result = await response.json();
            assert.equal(response.status, 200, path + ' ' + JSON.stringify(result));
            return result as T;
        };
    }
    t.after(async () => {
        try {
            await server?.close();
        } finally {
            store.close();
            rmSync(dataDir, { recursive: true, force: true });
        }
    });
    const api = await start();
    await api('host/toggles', { userEnabled: true }, 'PATCH');
    const { catalog } = await api<{ catalog: DetectedAgentCard[] }>('catalog/detect', {});
    assert.ok(catalog.some((card) => card.agentKey === agentKey && card.status === 'ready'));
    const { binding } = await api<{ binding: AgentBinding }>('bindings', { agentKey });
    const { thread } = await api<{ thread: AgentThread }>('threads', { bindingId: binding.id });
    const restart = async () => {
        await server.close();
        return start();
    };
    const wait = async (turn: TurnRecord, state: string) =>
        t.waitFor(() => assert.ok(store.getTurn(owner, turn.requestId).state === state), {
            timeout: 3000,
            interval: 10,
        });
    const send = async (text: string, id = thread.id) => {
        const { hostGeneration, bindingGeneration } = store.getBinding(owner, binding.id);
        return (
            await api<{ turn: TurnRecord }>('threads/' + id + '/messages', {
                idempotencyKey: randomUUID(),
                text,
                hostGeneration,
                bindingGeneration,
            })
        ).turn;
    };
    return { store, api, restart, binding, thread, wait, send, catalog, authority: server!.authority };
}

for (const action of ['stop', 'delete']) {
    test(action + ' during session opening prevents dispatch', async t => {
        const s = await setup(t);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const open = SimulatedAdapter.prototype.openSession;
        t.mock.method(SimulatedAdapter.prototype, 'openSession', async function (
            this: SimulatedAdapter, params: Parameters<typeof open>[0],
        ) {
            const session = await open.call(this, params);
            await gate;
            return session;
        });
        const send = t.mock.method(SimulatedAdapter.prototype, 'sendTurn');
        const turn = await s.send('do not dispatch');
        const path = 'threads/' + s.thread.id;
        try {
            if (action === 'stop') {
                await s.api(path + '/turns/' + turn.requestId + '/cancel', {});
                await s.wait(turn, 'cancelled');
            } else {
                const { hostGeneration, bindingGeneration } = s.binding;
                await s.api(path, { hostGeneration, bindingGeneration }, 'DELETE');
                assert.equal(s.store.listThreads(owner).length, 0);
            }
        } finally {
            release();
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(send.mock.callCount(), 0);
    });
}

test('remote stop revokes a paired device while a local approval and its turn finish normally', async (t) => {
    const { api, store, binding, wait, send, authority } = await setup(t);
    store.setToggles(toggles);
    const deviceId = linkDevice(store);
    let closed = false;
    const { hostGeneration } = store.getHostState();
    authority.trackSession({ deviceId, generation: 1, hostGeneration, close: () => { closed = true; } });
    const turn = await send('[sim:unanswered_permission]');
    await t.waitFor(() => assert.equal(store.listApprovals(owner)[0]?.status, 'pending'));
    await api('remote/stop-all', {});
    assert.equal(closed, true);
    assert.equal(store.getHostState().hostRemoteEnabled, false);
    assert.equal(store.linkedDevice(deviceId), undefined);
    assert.deepEqual(store.getBinding(owner, binding.id), binding);
    assert.equal(store.getTurn(owner, turn.requestId).state, 'agent_accepted');
    const approval = store.listApprovals(owner)[0];
    await api('approvals/' + approval.approvalId + '/resolve', { ...approval, optionId: 'allow_once' });
    await wait(turn, 'completed');
    await wait(await send('continue locally'), 'completed');
});

test('reconnect restarts the adapter and repeats the reviewed summary only until acceptance', async (t) => {
    const { api, store, binding, thread, wait, send } = await setup(t);
    const open = t.mock.method(SimulatedAdapter.prototype, 'openSession');
    const disconnect = t.mock.method(SimulatedAdapter.prototype, 'disconnect');
    const connect = t.mock.method(SimulatedAdapter.prototype, 'connect');
    const summaryText = 'Reviewed context';
    const { thread: fresh } = await api<{ thread: AgentThread }>('threads/' + thread.id + '/fresh-session', {
        summaryText,
    });
    await wait(await send('[sim:needs_auth]', fresh.id), 'failed');
    assert.equal(store.getBinding(owner, binding.id).status, 'needs_auth');
    const pending = store.getThread(owner, fresh.id);
    assert.equal(pending.remoteSessionId, undefined);
    assert.equal(pending.summaryText, summaryText);
    await api('bindings/' + binding.id + '/reconnect', {});
    assert.equal(disconnect.mock.callCount(), 1);
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(disconnect.mock.calls[0].this, connect.mock.calls[0].this);
    const second = await send('[sim:unanswered_permission]', fresh.id);
    await t.waitFor(() => assert.equal(store.listApprovals(owner)[0]?.status, 'pending'));
    assert.equal(store.getTurn(owner, second.requestId).state, 'agent_accepted');
    assert.equal(store.getThread(owner, fresh.id).summaryText, undefined);
    const approval = store.listApprovals(owner)[0];
    await api('approvals/' + approval.approvalId + '/resolve', { ...approval, optionId: 'allow_once' });
    await wait(second, 'completed');
    await wait(await send('more', fresh.id), 'completed');
    assert.deepEqual(
        open.mock.calls.map((call) => call.arguments[0].summaryContext),
        [summaryText, summaryText, undefined],
    );
    assert.equal(open.mock.calls[1].arguments[0].resumeSessionId, undefined);
    const established = store.getThread(owner, fresh.id).remoteSessionId;
    assert.ok(established);
    await wait(await send('[sim:needs_auth]', fresh.id), 'failed');
    assert.equal(store.getThread(owner, fresh.id).remoteSessionId, established);
    store.setBindingStatus(owner, binding.id, 'error');
    await api('bindings/' + binding.id + '/reconnect', {});
    assert.equal(disconnect.mock.callCount(), 2);
    assert.equal(connect.mock.callCount(), 2);
});

test('ACP controls require confirmation, discover commands and fork without copying access or replaying prompts', async (t) => {
    const home = mkdtempSync(join(import.meta.dirname, '.controls-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.hermes'));
    writeFileSync(join(home, '.hermes/config.yaml'), '');
    const log = join(home, 'agent.jsonl');
    installMock(home, { MOCK_ACP_CONTROLS: '1', MOCK_ACP_LOG: log });
    const { api, store, binding, thread, send, wait } = await setup(t, { homeDir: home, pathOverride: home }, 'hermes');
    const auth = { hostGeneration: binding.hostGeneration, bindingGeneration: binding.bindingGeneration };
    const models = (change = {}, id = thread.id) => api<AgentModelCatalog>('threads/' + id + '/models', { ...auth, ...change });
    const catalog = await models();
    assert.equal(catalog.canFork, true);
    assert.deepEqual(catalog.commands?.map(c => c.name), ['status', 'title']);
    assert.equal(catalog.commands?.[1]?.hint, 'new title');
    assert.equal(catalog.permission?.options[0]?.description, 'Ask before edits.');
    const permissionId = 'workspace_session';
    await assert.rejects(models({ permissionId }), /400 !== 200/);
    await assert.rejects(models({ permissionId, confirmed: true, hostGeneration: 0 }), /stale_authority/);
    await assert.rejects(models({ permissionId: 'unlisted', confirmed: true }), /not_sent/);
    assert.equal((await models({ permissionId, confirmed: true })).permission?.current, permissionId);
    assert.ok(store.listEvents(owner, thread.id).some(e => e.type === 'session.info' && e.permissionId === permissionId));
    await wait(await send('/status'), 'completed');
    const { thread: child } = await api<{thread: AgentThread}>('threads/' + thread.id + '/fork', auth);
    assert.notEqual(child.remoteSessionId, store.getThread(owner, thread.id).remoteSessionId);
    assert.equal(child.previousThreadId, thread.id);
    const forkCatalog = await models({}, child.id);
    assert.equal(forkCatalog.permission?.current, 'ask');
    assert.deepEqual(forkCatalog.commands, catalog.commands);
    assert.equal((await models()).permission?.current, permissionId);
    assert.deepEqual(store.listMessages(owner, child.id).map(m => m.content), ['/status', 'Hello from the mock.']);
    assert.equal(store.listTurns(owner, child.id).length, 0);
    assert.equal(store.getThread(owner, thread.id).archived, false);
    assert.equal(readFileSync(log, 'utf8').split('session/prompt').length, 2);
});

test('a streamed Hermes sign-in failure keeps the reviewed summary for the first accepted retry', async (t) => {
    const home = mkdtempSync(join(import.meta.dirname, '.hermes-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.hermes'));
    writeFileSync(join(home, '.hermes/config.yaml'), '');
    const credentials = join(home, 'credentials');
    const log = join(home, 'agent.jsonl');
    installMock(home, {
        MOCK_ACP_AUTH_FILE: credentials,
        MOCK_ACP_AUTH_NOTICE: 'No access token found for Nous Portal login. Your request was not processed.',
        MOCK_ACP_STATE: join(home, 'sessions.json'),
        MOCK_ACP_LOG: log,
    });
    const { api, store, binding, thread, wait, send } = await setup(t, { homeDir: home, pathOverride: home }, 'hermes');
    const summaryText = 'Reviewed context';
    const { thread: fresh } = await api<{ thread: AgentThread }>('threads/' + thread.id + '/fresh-session', {
        summaryText,
    });
    const rejected = await send('continue', fresh.id);
    await wait(rejected, 'failed');
    assert.equal(store.getTurn(owner, rejected.requestId).errorCode, 'needs_auth');
    assert.equal(store.getThread(owner, fresh.id).remoteSessionId, undefined);
    assert.equal(store.getBinding(owner, binding.id).status, 'needs_auth');
    assert.equal(store.getThread(owner, fresh.id).summaryText, summaryText);

    writeFileSync(credentials, 'token');
    await api('bindings/' + binding.id + '/reconnect', {});
    const preamble = await send('[fail]{"reply":"Let me check.","code":-32000}', fresh.id);
    await wait(preamble, 'failed');
    assert.equal(store.getTurn(owner, preamble.requestId).errorCode, 'needs_auth');
    assert.equal(store.getBinding(owner, binding.id).status, 'needs_auth');
    assert.equal(store.getThread(owner, fresh.id).summaryText, summaryText);

    await api('bindings/' + binding.id + '/reconnect', {});
    await wait(await send('retry', fresh.id), 'completed');
    assert.equal(store.getThread(owner, fresh.id).summaryText, undefined);
    await wait(await send('more', fresh.id), 'completed');
    const prompts = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.received === 'session/prompt')
        .map((entry) => entry.params.prompt);
    assert.equal(prompts.length, 4);
    assert.ok(prompts[0][0].text.endsWith(summaryText));
    assert.deepEqual(prompts[1][0], prompts[0][0]);
    assert.deepEqual(prompts[2], [prompts[0][0], { type: 'text', text: 'retry' }]);
    assert.deepEqual(prompts[3], [{ type: 'text', text: 'more' }]);
});

test('a pending OpenClaw setup takes precedence over an installed plugin', async (t) => {
    const { catalog } = await setup(t, {
        pathOverride: '/test',
        fsProbe: {
            listDirectory: () => [],
            isDirectory: () => true,
            isFile: (file) => file.endsWith('/openclaw.json') || file.endsWith('/openclaw/setup-pending'),
            isExecutable: (file) => file.endsWith('/openclaw'),
            realPath: (path) => path,
            readTextFile: (file) => file.endsWith('/openclaw.json')
                ? '{"plugins":{"entries":{"or3":{"enabled":true}}}}' : '{"channels":["or3"]}',
        },
    });
    const card = catalog.find((item) => item.agentKey === 'openclaw');
    assert.equal(card?.recoveryAction?.label, 'Finish OpenClaw setup');
});

test('catalog detection preserves version warnings and directs OpenClaw users to the local Channel plugin', async (t) => {
    const { catalog } = await setup(t, {
        pathOverride: '/test',
        fsProbe: {
            listDirectory: () => [],
            isDirectory: () => true,
            isFile: (file) => !file.endsWith('/setup-pending'),
            isExecutable: (path) => path.endsWith('/hermes') || path.endsWith('/openclaw'),
            realPath: (path) => path,
            readTextFile: (path) => (path.endsWith('/hermes_cli/__init__.py') ? '__version__ = "1.2.0"' : '{}'),
        },
    });
    const hermes = catalog.find((card) => card.agentKey === 'hermes');
    assert.equal(hermes?.installedVersion, '1.2.0');
    assert.match(hermes.versionWarning!, /newer than/);
    assert.ok(hermes.capabilityNotes.includes(hermes.versionWarning!));
    const action = catalog.find((card) => card.agentKey === 'openclaw')?.recoveryAction;
    assert.equal(action?.displayCommand, 'openclaw plugins install ./packages/openclaw-or3');
    assert.match(action.instructions, /source checkout/);
});

test('real simulator streams, deduplicates, resolves typed decisions, cancels, reconnects and keeps past conversations', async (t) => {
    const { api, store, binding, thread, wait, send } = await setup(t);
    const path = 'threads/' + thread.id,
        agent = 'bindings/' + binding.id;
    const events: AgentEvent[] = [];
    store.subscribe(() => events.push(...store.eventsSince(owner, events.at(-1)?.seq ?? 0)));
    await wait(await send('hello'), 'completed');
    const deltas = events.filter((e) => e.type === 'message.delta');
    // The finished answer replaces its pieces.
    assert.ok(!store.listEvents(owner, thread.id).some((e) => e.type === 'message.delta'));
    assert.ok(deltas.length > 0 && deltas.length < 20);
    assert.equal(deltas.map((e) => e.delta).join(''), store.listMessages(owner, thread.id)[1].content);
    assert.ok(events.some((e) => e.type === 'progress.update' && e.statusText === 'Thinking'));
    assert.ok(
        events.some((e) => e.type === 'tool.activity' && e.summary === 'Check the clock' && e.toolName === 'read'),
    );
    assert.equal(store.getThread(owner, thread.id).unreadCount, 1);
    await api(path, { markRead: true }, 'PATCH');
    await wait(await send('[sim:duplicate_delivery]'), 'completed');
    assert.equal(store.listMessages(owner, thread.id).length, 4);
    assert.equal(store.getThread(owner, thread.id).unreadCount, 1);
    const turn = await send('[sim:unanswered_permission]');
    await t.waitFor(() => assert.ok(store.listApprovals(owner).some((a) => a.status === 'pending')));
    const a = store.listApprovals(owner)[0];
    assert.equal(a.options.find((o) => o.id === 'reject_once')?.kind, 'deny');
    await api('approvals/' + a.approvalId + '/resolve', { ...a, optionId: 'allow_once' });
    await wait(turn, 'completed');
    assert.equal(store.getApproval(owner, a.approvalId).status, 'allowed_once');
    const cancel = await send('[sim:ordinary_question]');
    await t.waitFor(() => assert.ok(store.listApprovals(owner).some((a) => a.kind === 'question')));
    await api(path + '/turns/' + cancel.requestId + '/cancel', {});
    await wait(cancel, 'cancelled');
    const interrupted = await send('[sim:half_stream_disconnect]');
    await wait(interrupted, 'uncertain');
    assert.equal(store.getBinding(owner, binding.id).status, 'offline');
    assert.equal(store.listMessages(owner, thread.id).at(-1)?.incomplete, true);
    await api(agent + '/reconnect', {});
    await api(path + '/turns/' + interrupted.requestId + '/acknowledge', {});
    await wait(await send('continue'), 'completed');
    await api(agent, {}, 'DELETE');
    const state = await api<{
        pastThreads: AgentThread[];
        pastBindings: AgentBinding[];
        bindings: AgentBinding[];
        needsYou: unknown[];
    }>('state');
    assert.deepEqual(state.bindings, []);
    assert.deepEqual(state.needsYou, []);
    assert.equal(state.pastBindings[0].id, binding.id);
    assert.equal(state.pastThreads[0].id, thread.id);
    assert.ok((await api<{ messages: unknown[] }>(path + '/messages')).messages.length > 0);
    const again = await api<{ binding: AgentBinding }>('bindings', { agentKey: 'simulated' });
    assert.equal(again.binding.id, binding.id);
    assert.deepEqual((await api<{ threads: AgentThread[] }>('state')).threads.map(({ id }) => id), [thread.id]);
});
test('an agent that stops by itself, or is stopped by a pause of OR3, comes back alone', async (t) => {
    const { api, store, binding, thread, wait, send } = await setup(t);
    const status = () => store.getBinding(owner, binding.id).status;
    await wait(await send('[sim:half_stream_disconnect]'), 'uncertain');
    assert.equal(status(), 'offline');
    await t.waitFor(() => assert.equal(status(), 'connected'), { timeout: 5000 });
    assert.equal(store.listTurns(owner, thread.id).length, 1, 'and nothing is sent again');
    store.setPaused(true);
    await t.waitFor(() => assert.equal(status(), 'offline'), { timeout: 3000 });
    store.setPaused(false);
    await t.waitFor(() => assert.equal(status(), 'connected'), { timeout: 3000 });
    // An agent its owner paused stays paused.
    await api('bindings/' + binding.id + '/pause', {});
    store.setPaused(true);
    store.setPaused(false);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(status(), 'paused');
});
test('a client that has the rest of a chat gets only what came later', async (t) => {
    const { api, store, thread, wait, send } = await setup(t);
    type Detail = { after?: number; lastEventId: number; messages: unknown[]; turns: TurnRecord[]; activity: unknown[] };
    const path = 'threads/' + thread.id + '/messages';
    await wait(await send('one'), 'completed');
    const first = await api<Detail>(path);
    assert.deepEqual([first.after, first.messages.length, first.turns.length], [undefined, 2, 1]);
    const { requestId } = await send('two');
    await wait({ requestId } as TurnRecord, 'completed');
    const rest = await api<Detail>(path + '?after=' + first.lastEventId);
    assert.deepEqual([rest.after, rest.messages.length, rest.turns.map((turn) => turn.requestId)], [first.lastEventId, 2, [requestId]]);
    assert.ok(rest.activity.length > 0 && rest.activity.length < (await api<Detail>(path)).activity.length);
    const nothing = await api<Detail>(path + '?after=' + rest.lastEventId);
    assert.deepEqual([nothing.messages, nothing.activity], [[], []]);
    assert.equal(store.listMessages(owner, thread.id).length, 4);
});
test('restart never resends, read-only check and acknowledgment survive fences, failed resume links a fresh chat', async (t) => {
    const { store, restart, binding, thread, wait, send } = await setup(t);
    const pending = await send('[sim:unanswered_permission]');
    await wait(pending, 'agent_accepted');
    const api = await restart();
    const path = 'threads/' + thread.id;
    const receipt = path + '/turns/' + pending.requestId;
    assert.equal(store.getBinding(owner, binding.id).status, 'offline');
    assert.equal((await api<{ turn: TurnRecord }>(receipt + '/check', {})).turn.state, 'uncertain');
    await api(receipt + '/acknowledge', {});
    assert.equal(store.listTurns(owner, thread.id).length, 1);
    const { binding: live } = await api<{ binding: AgentBinding }>('bindings/' + binding.id + '/reconnect', {});
    const message = {
        hostGeneration: live.hostGeneration,
        bindingGeneration: live.bindingGeneration,
        text: 'new text',
        idempotencyKey: 'second',
    };
    const { turn } = await api<{ turn: TurnRecord }>(path + '/messages', message);
    await wait(turn, 'failed');
    assert.equal(store.getTurn(owner, turn.requestId).errorCode, 'session_resume_failed');
    assert.equal(store.getThread(owner, thread.id).errorCode, 'session_resume_failed');
    const { thread: fresh } = await api<{ thread: AgentThread }>(path + '/fresh-session', {
        summaryText: 'Reviewed summary',
    });
    assert.equal(fresh.previousThreadId, thread.id);
    const { threads } = await api<{ threads: AgentThread[] }>('state');
    assert.ok(threads.some((t) => t.id === thread.id), 'the old chat can still be opened');
    assert.equal(store.listMessages(owner, thread.id).length, 2);
    const next = await api<{ turn: TurnRecord }>('threads/' + fresh.id + '/messages', {
        ...message,
        idempotencyKey: 'next',
    });
    await wait(next.turn, 'completed');
});

async function setupChannel(t: TestContext, features?: string[], peer: Partial<OpenClawChannelPeer> = {}) {
    const { openClawChannelSessionKey, CHANNEL_EVENTS_PATH } = await import('../../src/adapters/channel/index.ts');
    const dataDir = mkdtempSync(join(import.meta.dirname, '.channel-'));
    let store = new JournalStore({ dataDir, hostName: 'Test Host' });
    store.setToggles({ userEnabled: true });
    const replies: ChannelDelivery[] = [];
    const lookups: string[] = [];
    const flushes: string[] = [];
    let token = '',
        pluginBinding = '',
        notices = 0;
    const options: Omit<ConnectorRuntimeOptions, 'store'> = {
        detection: {
            homeDir: dataDir,
            env: {},
            pathOverride: '/test',
            fsProbe: {
                listDirectory: () => [],
                isDirectory: () => true,
                isExecutable: (file) => file.endsWith('/openclaw'),
                isFile: (file) => !file.endsWith('/setup-pending'),
                realPath: (path) => path,
                readTextFile: (path) =>
                    path.endsWith('openclaw.json')
                        ? '{"plugins":{"entries":{"or3":{"enabled":true}}}}'
                        : '{"channels":["or3"]}',
            },
        },
        channelPeer: (_profileId, origin) => ({
            describe: async () => ({
                features,
                identity: { pluginId: 'or3', agentId: 'main', instanceId: 'peer' },
                capabilities: {
                    proactiveMessages: true,
                    scheduling: true,
                    sessionIsolationMode: 'per-conversation',
                },
            }),
            applyCredential: async (c) => {
                token = c.token;
                pluginBinding = c.bindingId;
                assert.equal(origin, runtime.channelOrigin);
            },
            resolveSessionKey: async ({ bindingId, conversationId }) =>
                openClawChannelSessionKey('main', bindingId, conversationId),
            flushQueue: async () => {
                flushes.push(store.getBinding(owner, pluginBinding).status);
            },
            deliverReply: async (reply) => {
                replies.push(reply);
                assert.equal(reply.bindingId, pluginBinding);
                if (reply.text === 'blocked') throw new ChannelError('privileged_command_blocked', 'private');
                if (reply.text === 'refuse-command') return { status: 'rejected', code: 'privileged_command_blocked' };
                if (reply.text === 'offline') throw new ChannelTransportError('connection refused', false);
                if (reply.text === 'refused') return { status: 'rejected', code: 'context_missing' };
                return { status: 'accepted' };
            },
            lookupReply: async (bindingId, requestId) => {
                assert.equal(bindingId, pluginBinding);
                lookups.push(requestId);
                return { status: 'accepted' };
            },
            ...peer,
        }),
        notifyChannel: async () => {
            if (++notices === 1) throw Error('delivery_failed');
        },
    };
    let runtime = new ConnectorRuntime({ store, ...options });
    let server = new LoopbackConnectorServer({ store, runtime });
    t.after(async () => {
        await server.close();
        store.close();
        rmSync(dataDir, { recursive: true, force: true });
    });
    const { origin, launchNonce } = await server.start();
    const login = await fetch(origin + '/api/local/session/exchange', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ nonce: launchNonce }),
    });
    const { sessionSecret, csrfToken } = (await login.json()) as { sessionSecret: string; csrfToken: string };
    const headers = {
        origin,
        'content-type': 'application/json',
        cookie: login.headers.get('set-cookie')!.split(';')[0],
        'x-or3-session': sessionSecret,
        'x-or3-csrf': csrfToken,
    };
    const post = async (path: string, body: unknown) =>
        fetch(origin + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const { binding } = (await (await post('bindings', { agentKey: 'openclaw' })).json()) as {
        binding: AgentBinding;
    };
    assert.equal(binding.id, pluginBinding);
    assert.notEqual(runtime.channelOrigin, origin);
    const deliver = (
        extra: Record<string, string> = {},
        conversationId = 'chat',
        replyToRequestId?: string,
        turnOutcome?: 'completed_no_reply' | 'outcome_unknown',
        changes: Record<string, unknown> = {},
    ) =>
        fetch(runtime.channelOrigin + CHANNEL_EVENTS_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...extra },
            body: JSON.stringify({
                eventId: 'first',
                senderBindingId: binding.id,
                sessionKey: openClawChannelSessionKey('main', binding.id, conversationId),
                conversationId,
                replyToRequestId,
                turnOutcome,
                timestamp: 123,
                content: { type: 'text', text: 'Daily update' },
                ...changes,
            }),
        });
    return {
        get store() { return store; },
        get runtime() { return runtime; },
        close: () => server.close(),
        async restart() {
            await server.close();
            store.close();
            store = new JournalStore({ dataDir, hostName: 'Test Host' });
            runtime = new ConnectorRuntime({ store, ...options });
            server = new LoopbackConnectorServer({ store, runtime });
            await server.start({ recoverBindings: true });
        },
        remove: (path: string) => fetch(origin + '/api/' + path, { method: 'DELETE', headers, body: '{}' }),
        origin,
        binding,
        post,
        deliver,
        replies,
        lookups,
        flushes,
        get notices() {
            return notices;
        },
    };
}

test('owner starts an empty OpenClaw thread and a correlated Channel reply completes its turn', async (t) => {
    const { store, binding, post, deliver, replies } = await setupChannel(t);
    const { thread } = (await (await post('threads', { bindingId: binding.id })).json()) as {
        thread: AgentThread;
    };
    assert.equal(thread.channelConversationId, undefined);
    assert.deepEqual(store.listMessages(owner, thread.id), []);
    const response = await post('threads/' + thread.id + '/messages', {
        text: 'What is new?',
        idempotencyKey: randomUUID(),
        hostGeneration: binding.hostGeneration,
        bindingGeneration: binding.bindingGeneration,
    });
    assert.equal(response.status, 200);
    const { turn } = (await response.json()) as { turn: TurnRecord };
    await t.waitFor(() => assert.equal(store.getTurn(owner, turn.requestId).state, 'agent_accepted'));
    const conversationId = 'or3-' + thread.id;
    assert.equal(store.getThread(owner, thread.id).channelConversationId, conversationId);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].conversationId, conversationId);
    assert.equal(replies[0].replyTargetEventId, undefined);
    assert.equal(replies[0].requestId, turn.requestId);
    const ack = await deliver({}, conversationId, replies[0].requestId);
    assert.deepEqual(await ack.json(), { eventId: 'first', status: 'persisted' });
    assert.equal(store.getTurn(owner, turn.requestId).state, 'completed');
    assert.equal(store.listThreads(owner).length, 1);
    assert.deepEqual(
        store.listMessages(owner, thread.id).map((m) => m.content),
        ['What is new?', 'Daily update'],
    );
});

test('Channel listener isolates plugin callbacks, persists before acknowledgment and retries failed notices', async (t) => {
    const channel = await setupChannel(t);
    const { store, runtime, origin, binding, post, deliver, replies } = channel;
    assert.equal((await deliver({ origin })).status, 403);
    assert.equal((await deliver()).status, 200);
    assert.deepEqual(await (await deliver()).json(), { eventId: 'first', status: 'duplicate' });
    const [thread] = store.listThreads(owner);
    assert.equal(thread.bindingId, binding.id);
    assert.equal(store.listMessages(owner, thread.id).length, 1);
    assert.equal((await runtime.channelPersistence.listPendingNotifications()).length, 1);
    await runtime.drainNotifications();
    assert.equal(channel.notices, 2);
    assert.equal((await runtime.channelPersistence.listPendingNotifications()).length, 0);
    const send = async (text: string) =>
        post('threads/' + thread.id + '/messages', {
            text,
            idempotencyKey: randomUUID(),
            hostGeneration: 1,
            bindingGeneration: 1,
        });
    assert.equal((await send('/approve once')).status, 422);
    assert.equal(store.listTurns(owner, thread.id).length, 0);
    assert.equal(replies.length, 0);
    await send('Thank you');
    await t.waitFor(() => assert.equal(store.listTurns(owner, thread.id)[0].state, 'agent_accepted'));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].replyTargetEventId, 'first');
});

test('Channel queue flushes only after connect and resume are committed', async (t) => {
    const { binding, flushes, post } = await setupChannel(t);
    assert.deepEqual(flushes, ['connected']);
    assert.equal((await post('bindings/' + binding.id + '/pause', {})).status, 200);
    assert.equal((await post('bindings/' + binding.id + '/resume', {})).status, 200);
    assert.deepEqual(flushes, ['connected', 'connected']);
});

for (const outcome of ['completed_no_reply', 'outcome_unknown'] as const) {
    test('Channel correlates ' + outcome + ' and checks unknown results without resending', async (t) => {
        const { binding, deliver, replies, post, store, lookups } = await setupChannel(t);
        const thread = store.createThread(owner, { bindingId: binding.id, title: 'Outcome test' });
        const path = 'threads/' + thread.id;
        const response = await post(path + '/messages', {
            text: 'run once',
            idempotencyKey: randomUUID(),
            hostGeneration: binding.hostGeneration,
            bindingGeneration: binding.bindingGeneration,
        });
        const { turn } = (await response.json()) as { turn: TurnRecord };
        const receipt = () => store.getTurn(owner, turn.requestId);
        await t.waitFor(() => assert.equal(receipt().state, 'agent_accepted'));
        const notice = () => deliver({}, replies[0].conversationId, turn.requestId, outcome);
        assert.equal((await notice()).status, 200);
        assert.deepEqual(await (await notice()).json(), { eventId: 'first', status: 'duplicate' });
        const messages = store.listMessages(owner, thread.id);
        assert.equal(messages.length, 2);
        assert.equal(messages[1].role, 'system');
        assert.equal(messages[1].replyToRequestId, turn.requestId);
        if (outcome === 'completed_no_reply') {
            assert.equal(receipt().state, 'completed');
            assert.match(messages[1].content, /finished without a reply/);
        } else {
            assert.equal(receipt().state, 'uncertain');
            assert.ok(store.getNeedsYouItems(owner).some((i) => i.requestId === turn.requestId));
            const route = path + '/turns/' + turn.requestId;
            assert.equal((await post(route + '/check', {})).status, 200);
            assert.deepEqual(lookups, [turn.requestId]);
            assert.equal(receipt().state, 'uncertain', 'delivery alone cannot prove completion');
            assert.equal((await post(route + '/acknowledge', {})).status, 200);
            assert.equal(receipt().state, 'acknowledged');
        }
        assert.equal(replies.length, 1);
    });
}

test('Channel pre-execution refusal preserves the draft as a definite failed send', async (t) => {
    const { binding, post, store } = await setupChannel(t);
    const thread = store.createThread(owner, { bindingId: binding.id, title: 'Refusal test' });
    const response = await post('threads/' + thread.id + '/messages', {
        text: 'refused',
        idempotencyKey: randomUUID(),
        hostGeneration: binding.hostGeneration,
        bindingGeneration: binding.bindingGeneration,
    });
    const { turn } = (await response.json()) as { turn: TurnRecord };
    await t.waitFor(() => assert.equal(store.getTurn(owner, turn.requestId).state, 'failed'));
    const result = store.getTurn(owner, turn.requestId);
    assert.equal(result.errorCode, 'not_sent');
    assert.match(result.errorMessage!, /nothing was sent/i);
    assert.equal(result.userText, 'refused');
});

test('offline OpenClaw send reports agent_offline before dispatch', async (t) => {
    const { binding, post, store, runtime } = await setupChannel(t);
    const send = t.mock.method(runtime, 'sendTurn');
    const thread = store.createThread(owner, { bindingId: binding.id, title: 'Offline test' });
    const response = await post('threads/' + thread.id + '/messages', {
        text: 'offline',
        idempotencyKey: randomUUID(),
        hostGeneration: binding.hostGeneration,
        bindingGeneration: binding.bindingGeneration,
    });
    const { turn } = (await response.json()) as { turn: TurnRecord };
    await t.waitFor(() => assert.equal(store.getTurn(owner, turn.requestId).state, 'failed'));
    assert.deepEqual(await send.mock.calls[0]!.result, {
        dispatched: false,
        code: 'agent_offline',
        message: 'The agent is offline. Reconnect and try again.',
    });
    assert.equal(store.getTurn(owner, turn.requestId).errorCode, 'agent_offline');
});

async function setupCodex(t: TestContext, env: Record<string, string> = {}, extra: Partial<ConnectorRuntimeOptions> = {}) {
    const home = realpathSync(mkdtempSync(join(import.meta.dirname, '.codex-')));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex/auth.json'), '{}');
    const log = join(home, 'agent.jsonl');
    installMock(home, {
        MOCK_ACP_FULL: '1', MOCK_ACP_CONTROLS: '1', MOCK_ACP_LOG: log, MOCK_ACP_STATE: join(home, 'sessions.json'), ...env,
    });
    const s = await setup(t, { homeDir: home, pathOverride: home }, 'codex', extra);
    const auth = { hostGeneration: s.binding.hostGeneration, bindingGeneration: s.binding.bindingGeneration };
    const received = (method: string) => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.received === method).map((entry) => entry.params);
    return { ...s, home, auth, received };
}

test('the owner picks a folder on the host, once, and it follows the conversation', async (t) => {
    let answer: string | undefined;
    const pickFolder = t.mock.fn(async () => answer);
    const s = await setupCodex(t, {}, { pickFolder });
    const project = join(s.home, 'shop');
    mkdirSync(project);
    const choose = (id: string, choice = 'choose', change = {}) =>
        s.api<{ thread: AgentThread }>('threads/' + id + '/folder', { choice, ...s.auth, ...change });

    await assert.rejects(choose(s.thread.id, project), /400 !== 200/, 'the browser cannot name a path');
    await assert.rejects(choose(s.thread.id, 'choose', { hostGeneration: 0 }), /stale_authority/);
    assert.equal(pickFolder.mock.callCount(), 0);
    assert.equal((await choose(s.thread.id)).thread.workingDirectory, undefined, 'cancelling changes nothing');
    answer = s.home;
    await assert.rejects(choose(s.thread.id), /folder_refused/);
    answer = project + '/';
    const { thread } = await choose(s.thread.id, 'once');
    assert.equal(s.store.getBinding(owner, s.binding.id).lastFolder, undefined, 'picking a folder is for this chat only');
    await assert.rejects(choose(thread.id, 'remember', { infoSeq: -1 }), /not_sent/, 'ignore stale confirmations');
    await choose(thread.id, 'remember', { infoSeq: thread.infoSeq ?? 0 });
    assert.deepEqual([thread.workingDirectory?.path, thread.workingDirectory?.hostConfirmed], [project, true]);
    assert.equal(s.store.listEvents(owner, thread.id).at(-1)?.type, 'session.info');

    await s.wait(await s.send('hello'), 'completed');
    assert.equal(s.received('session/new').at(-1).cwd, project);
    await assert.rejects(choose(thread.id, 'default'), /not_sent/, 'fixed once the session started');
    const { thread: child } = await s.api<{ thread: AgentThread }>('threads/' + thread.id + '/fork', s.auth);
    assert.equal(child.workingDirectory?.path, project);
    assert.equal(s.received('session/fork')[0].cwd, project);
    const { thread: next } = await s.api<{ thread: AgentThread }>('threads', { bindingId: s.binding.id });
    assert.equal(next.workingDirectory?.path, project, 'the last choice is remembered');
    await choose(next.id, 'forget', { infoSeq: next.infoSeq ?? 0 });
    assert.equal(s.store.getBinding(owner, s.binding.id).lastFolder, undefined);
    assert.equal(s.store.getThread(owner, next.id).workingDirectory?.path, project, 'forgetting only changes future chats');
    assert.equal((await choose(next.id, 'default')).thread.workingDirectory, undefined);
    assert.equal(s.store.getBinding(owner, s.binding.id).lastFolder, undefined);
    const { thread: fresh } = await s.api<{ thread: AgentThread }>('threads/' + thread.id + '/fresh-session', {});
    assert.equal(fresh.workingDirectory?.path, project);
});

test('a form is answered, checked before it closes, and never needs an approval', async (t) => {
    const { api, store, send, wait } = await setupCodex(t);
    const form = JSON.stringify({ requestedSchema: { type: 'object', required: ['q'], properties: { q: { type: 'string', pattern: '^[a-z]+$' } } } });
    const card = async () => {
        await t.waitFor(() => assert.ok(store.listApprovals(owner).some((a) => a.status === 'pending')));
        return store.listApprovals(owner).find((a) => a.status === 'pending')!;
    };
    const turn = await send('[elicit]' + form);
    const a = await card();
    assert.deepEqual([a.kind, a.options.map((o) => o.kind), a.form?.length], ['question', ['answer', 'deny'], 1]);
    const resolve = (optionId: string, answers?: unknown) => api('approvals/' + a.approvalId + '/resolve', { ...a, optionId, answers });
    await assert.rejects(resolve('submit'), /invalid_answer/);
    await assert.rejects(resolve('submit', { q: 'NO' }), /invalid_answer/);
    await assert.rejects(resolve('or3-deny', { q: 'x' }), /invalid_answer/);
    assert.equal(store.getApproval(owner, a.approvalId).status, 'pending');
    await resolve('submit', { q: 'blue' });
    await wait(turn, 'completed');
    assert.equal(store.getApproval(owner, a.approvalId).status, 'answered');
    assert.doesNotMatch(JSON.stringify(store.listEvents(owner, a.threadId)), /blue/, 'answers are not kept');

    const withdrawn = await send('[elicit]' + form.replace('{', '{"cancelAfter":400,'));
    const gone = await card();
    await wait(withdrawn, 'completed');
    assert.equal(store.getApproval(owner, gone.approvalId).status, 'cancelled');
});

test('thinking is streamed, encrypted, redacted and still there after a restart', async (t) => {
    const s = await setupCodex(t);
    const turn = await s.send('[think]' + JSON.stringify([{ text: 'Plan it. token: abcd1234efgh ' }, { reply: 'One. ', wait: 90 }, { text: 'More.' }, { reply: 'Two.' }]));
    await s.wait(turn, 'completed');
    const read = async (api: typeof s.api) =>
        (await api<{ reasoning: unknown[]; messages: { content: string }[] }>('threads/' + s.thread.id + '/messages'));
    const expected = [{ requestId: turn.requestId, text: 'Plan it. token: [redacted] \n\nMore.' }];
    assert.deepEqual((await read(s.api)).reasoning, expected);
    assert.equal((await read(s.api)).messages.at(-1)?.content, 'One. Two.');
    assert.deepEqual((await read(await s.restart())).reasoning, expected);
    assert.equal(readFileSync(s.store.databasePath).includes('Plan it'), false);
});

interface QueueReply { outcome?: string; message?: { messageId: string }; queue: { id: string; editId?: string; text: string; state: string; fileNames: string[] }[] }
function follow(s: Awaited<ReturnType<typeof setup>>) {
    const path = 'threads/' + s.thread.id + '/queue';
    const auth = () => {
        const { hostGeneration, bindingGeneration } = s.store.getBinding(owner, s.binding.id);
        return { hostGeneration, bindingGeneration };
    };
    return {
        path, auth,
        add: (idempotencyKey: string, text: string, change = {}) => s.api<QueueReply>(path, { idempotencyKey, text, ...auth(), ...change }),
        states: () => s.store.listQueued(owner, s.thread.id).map((item) => item.text + ':' + item.state),
        said: () => s.store.listMessages(owner, s.thread.id).filter((m) => m.role === 'user').map((m) => m.content),
        idle: (count: number) => s.store.listTurns(owner, s.thread.id).filter((turn) => turn.state === 'completed').length === count,
    };
}

test('Codex queues plain text by default and Undo restores its position without dispatching', async (t) => {
    const s = await setupCodex(t);
    const f = follow(s);
    const turn = await s.send('[steerable]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await f.add('first', 'one');
    await f.add('second', 'two');
    assert.deepEqual(f.states(), ['one:waiting', 'two:waiting']);
    assert.equal(s.received('_session/steering').length, 0);
    await s.api('threads/' + s.thread.id + '/turns/' + turn.requestId + '/cancel', {});
    await s.api(f.path + '/first', {}, 'DELETE');
    const restore = () => s.api(f.path + '/first/restore', {
        ...f.auth(), idempotencyKey: 'first', text: 'one', before: 'second',
    });
    await restore();
    await restore();
    assert.deepEqual(f.states(), ['one:held', 'two:held']);
    assert.equal(s.received('session/prompt').length, 1);
});

test('a message joins the running reply once, and starts the next one when that reply is over', async (t) => {
    const s = await setupCodex(t);
    const f = follow(s);
    const turn = await s.send('[steerable]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await assert.rejects(f.add('k', 'x', { bindingGeneration: 9 }), /stale_authority/);
    const [first, second] = await Promise.all([f.add('k', 'and tests', { steer: true }), f.add('k', 'and tests', { steer: true })]);
    assert.deepEqual([first.outcome, second.outcome, second.message, first.queue], ['sent', 'sent', first.message, []]);
    await s.wait(turn, 'completed');
    assert.equal((await f.add('k', 'and tests', { steer: true })).outcome, 'sent', 'a repeated request is not sent again');
    assert.equal(s.received('_session/steering').length, 1);
    assert.deepEqual(s.store.listMessages(owner, s.thread.id).map((m) => [m.role, m.content]),
        [['user', '[steerable]'], ['user', 'and tests'], ['assistant', 'working steered and tests']]);
    // The browser still thought the agent was working.
    const late = await f.add('late', 'one more');
    assert.deepEqual([late.outcome, late.message?.messageId, late.queue], ['sent', 'late', []]);
    await t.waitFor(() => assert.ok(f.idle(2)));
});

test('a refused message goes out after the reply, a command waits for its own reply, and an unconfirmed one is never resent', async (t) => {
    const s = await setupCodex(t);
    const f = follow(s);
    await s.send('[steerable]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await f.add('no', 'refuse this', { steer: true });
    assert.deepEqual(f.states(), ['refuse this:waiting']);
    assert.deepEqual((await f.add('command', '/status')).queue.at(-1), { id: 'command', text: '/status', state: 'waiting', fileNames: [] });
    await s.api(f.path + '/command', {}, 'DELETE');
    await s.api(f.path + '/no', {}, 'DELETE');
    s.store.enqueue(owner, s.thread.id, { id: 'maybe', text: 'maybe', files: [], state: 'unsure' });
    await f.add('go', 'finish', { steer: true });
    await t.waitFor(() => assert.ok(f.idle(1)));
    assert.deepEqual(f.states(), ['maybe:unsure']);
});

test('a queue edit holds its place across completion, rejects stale saves and resumes in order', async t => {
    const s = await setup(t);
    const f = follow(s);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sendTurn = SimulatedAdapter.prototype.sendTurn;
    t.mock.method(SimulatedAdapter.prototype, 'sendTurn', async function (this: SimulatedAdapter, params: Parameters<typeof sendTurn>[0]) {
        await gate;
        return sendTurn.call(this, params);
    });
    await s.send('one');
    await f.add('two', 'two');
    await f.add('three', 'three');
    const edit = (phase: string, editId?: string, text?: string) =>
        s.api<QueueReply>(f.path + '/two/edit', { ...f.auth(), phase, original: 'two', editId, text });
    const key = (await edit('begin')).queue[0]!.editId;
    assert.ok(key);
    await assert.rejects(s.api(f.path + '/two', {}, 'DELETE'));
    await assert.rejects(s.api(f.path + '/two/send', f.auth()));
    await assert.rejects(edit('save', 'earlier', 'bad'));
    await assert.rejects(edit('save', key, '/undo'));
    release();
    await t.waitFor(() => assert.ok(f.idle(1)));
    await s.api('threads/' + s.thread.id + '/messages', { ...f.auth(), idempotencyKey: 'four', text: 'four' });
    assert.deepEqual(f.states(), ['two:waiting', 'three:waiting', 'four:waiting']);
    await edit('save', key, 'revised');
    await t.waitFor(() => assert.ok(f.idle(4)));
    assert.deepEqual(f.said(), ['one', 'revised', 'three', 'four']);
    await assert.rejects(edit('begin'));
});

test('a Stop during editing keeps the message paused even after Cancel', async t => {
    const s = await setupCodex(t);
    const f = follow(s);
    const turn = await s.send('[steerable]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await f.add('first', 'original');
    const path = f.path + '/first/edit';
    const { queue } = await s.api<QueueReply>(path, { ...f.auth(), phase: 'begin', original: 'original' });
    await s.api('threads/' + s.thread.id + '/turns/' + turn.requestId + '/cancel', {});
    await s.api(path, { ...f.auth(), phase: 'cancel', editId: queue[0]!.editId });
    assert.deepEqual(f.states(), ['original:held']);
    assert.equal(s.store.getQueued(owner, s.thread.id, 'first')?.editId, undefined);
});

test('queued messages go out in order with no browser open, and survive a restart', async (t) => {
    const s = await setup(t);
    const f = follow(s);
    let release!: () => void;
    let gate = new Promise<void>((resolve) => { release = resolve; });
    const sendTurn = SimulatedAdapter.prototype.sendTurn;
    t.mock.method(SimulatedAdapter.prototype, 'sendTurn', async function (this: SimulatedAdapter, params: Parameters<typeof sendTurn>[0]) {
        await gate;
        return sendTurn.call(this, params);
    });
    await s.send('one');
    assert.deepEqual((await f.add('two', 'two')).queue.map((item) => item.state), ['waiting']);
    await f.add('three', 'three');
    assert.equal((await f.add('three', 'three')).outcome, 'queued');
    assert.deepEqual(f.states(), ['two:waiting', 'three:waiting']);
    const read = async (api: typeof s.api) => (await api<QueueReply>('threads/' + s.thread.id + '/messages')).queue.map((item) => item.text);
    assert.deepEqual(await read(s.api), ['two', 'three'], 'a reloaded page finds them');
    assert.equal(readFileSync(s.store.databasePath).includes('three'), false, 'encrypted');
    release();
    await t.waitFor(() => assert.ok(f.idle(3)));
    assert.deepEqual([f.said(), f.states()], [['one', 'two', 'three'], []]);

    gate = new Promise<void>((resolve) => { release = resolve; });
    const four = await s.send('four');
    await f.add('five', 'five');
    const closing = s.restart();
    release();
    const api = await closing;
    await s.wait(four, 'uncertain');
    assert.deepEqual([await read(api), f.states()], [['five'], ['five:held']], 'kept, but not sent by itself');
    await api('bindings/' + s.binding.id + '/reconnect', {});
    await api('threads/' + s.thread.id + '/turns/' + four.requestId + '/acknowledge', {});
    await assert.rejects(api(f.path + '/five/send', { hostGeneration: 1, bindingGeneration: 1 }), /stale_authority/);
    await api(f.path + '/five/send', f.auth());
    await t.waitFor(() => assert.equal(f.said().at(-1), 'five'));
    // This agent forgot the session, so nothing left. The message follows the owner to the fresh one.
    await t.waitFor(() => assert.deepEqual(f.states(), ['five:held']));
    const { thread: fresh } = await api<{ thread: AgentThread }>('threads/' + s.thread.id + '/fresh-session', {});
    const [moved] = s.store.listQueued(owner, fresh.id);
    await api('threads/' + fresh.id + '/queue/' + moved!.id + '/send', f.auth());
    await t.waitFor(() => assert.equal(s.store.listTurns(owner, fresh.id).at(-1)?.state, 'completed'));
    assert.deepEqual(s.store.listQueued(owner, fresh.id), []);
});

test('Stop holds what was waiting, but not what is written after it', async (t) => {
    const s = await setupCodex(t, { MOCK_ACP_FULL: '' });
    const f = follow(s);
    const turn = await s.send('[slow]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await f.add('before', 'before');
    const cancel = t.mock.method(AcpAdapter.prototype, 'cancelTurn');
    const stopping = s.api('threads/' + s.thread.id + '/turns/' + turn.requestId + '/cancel', {});
    await t.waitFor(() => assert.equal(cancel.mock.callCount(), 1));
    await f.add('after', 'after');
    await stopping;
    await t.waitFor(() => assert.equal(f.said().at(-1), 'after'));
    assert.deepEqual(f.states(), ['before:held']);
    const { message } = await s.api<{ message: { text: string } }>(f.path + '/before', {}, 'DELETE');
    assert.equal(message.text, 'before');
    await assert.rejects(s.api(f.path + '/before/send', f.auth()), /404/);
});

test('Stop also holds a message that is being handed over, which stays visible meanwhile', async (t) => {
    const s = await setupCodex(t);
    const f = follow(s);
    const turn = await s.send('[steerable]');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const adding = f.add('late', '[late] delete the files', { steer: true });
    await t.waitFor(() => assert.equal(s.received('_session/steering').length, 1));
    const { queue } = await s.api<QueueReply>('threads/' + s.thread.id + '/messages');
    assert.deepEqual(queue.map((item) => item.state), ['sending']);
    await assert.rejects(s.api('threads/' + s.thread.id + '/queue', { idempotencyKey: 'late', text: 'other', ...f.auth() }), /stale_authority/);
    await s.api('threads/' + s.thread.id + '/turns/' + turn.requestId + '/cancel', {});
    assert.deepEqual((await adding).queue.map((item) => item.state), ['held']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(s.received('session/prompt').length, 1, 'nothing started after Stop');
});

test('a sender that missed the running reply joins the queue, and a late Stop stops what came next', async (t) => {
    const s = await setupCodex(t, { MOCK_ACP_FULL: '' });
    const f = follow(s);
    const post = (idempotencyKey: string, text: string) => s.api<QueueReply & { turn?: TurnRecord; duplicate?: boolean }>(
        'threads/' + s.thread.id + '/messages', { idempotencyKey, text, ...f.auth() });
    const first = (await post('one', 'one [elicit]' + JSON.stringify({ requestedSchema: { type: 'object', properties: { q: { type: 'string' } } } }))).turn!;
    await t.waitFor(() => assert.equal(s.store.listApprovals(owner).length, 1));
    assert.equal((await post('two', '[slow] two')).outcome, 'queued');
    assert.equal((await post('two', '[slow] two')).outcome, 'queued', 'a repeat adds nothing');
    assert.equal((await post('one', first.userText)).duplicate, true);
    await post('three', 'three');
    assert.deepEqual(f.states(), ['[slow] two:waiting', 'three:waiting']);
    const [question] = s.store.listApprovals(owner);
    await s.api('approvals/' + question!.approvalId + '/resolve', { ...question, optionId: 'submit', answers: { q: 'x' } });
    await s.wait(first, 'completed');
    await t.waitFor(() => assert.equal(s.received('session/prompt').length, 2));
    // This tab still shows Stop for the first reply.
    await s.api('threads/' + s.thread.id + '/turns/' + first.requestId + '/cancel', {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([s.store.listTurns(owner, s.thread.id).map((turn) => turn.state), f.states()],
        [['completed', 'cancelled'], ['three:held']]);
    s.store.freshSession(owner, s.thread.id);
});

test('a queued message that never left goes back in front, with its files', async (t) => {
    const s = await setup(t);
    const f = follow(s);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let count = 0;
    t.mock.method(SimulatedAdapter.prototype, 'sendTurn', async () => {
        if (count++) return { dispatched: false, accepted: false, completed: false, code: 'needs_auth', message: 'Sign in' };
        await gate;
        return { dispatched: true, accepted: true, completed: true };
    });
    await s.send('one');
    const file = { name: 'a.txt', mimeType: 'text/plain', sizeBytes: 2, dataBase64: Buffer.from('hi').toString('base64') };
    s.store.enqueue(owner, s.thread.id, { id: 'two', text: 'two', files: [file], state: 'waiting' });
    await f.add('three', 'three');
    release();
    await t.waitFor(() => assert.deepEqual(f.states(), ['two:held', 'three:held']));
    const [two] = s.store.listQueued(owner, s.thread.id);
    assert.deepEqual([two!.id === 'two', two!.fileNames], [false, ['a.txt']]);
    assert.deepEqual(s.store.getQueued(owner, s.thread.id, two!.id)!.files, [file]);
    assert.equal(count, 2);
});

test('an unsaved detached question leaves a notice with the completed reply', async t => {
    const s = await setupCodex(t);
    const append = s.store.appendEvent.bind(s.store);
    s.store.appendEvent = (ownerId, event, files) => {
        if (event.type === 'question.prompt') throw Error('disk full');
        return append(ownerId, event, files);
    };
    const turn = await s.send('[elicit]' + JSON.stringify({
        _meta: { codex: { delivery: 'async' } },
        requestedSchema: { type: 'object', properties: { color: { type: 'string' } } },
    }));
    await s.wait(turn, 'completed');
    assert.equal(s.store.listApprovals(owner).length, 0);
    const messages = s.store.listMessages(owner, s.thread.id);
    assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'system']);
    assert.match(messages.at(-1)!.content, /asked a question/);
});

test('a question the agent did not wait for stays until it is answered, and the answer starts the next reply', async (t) => {
    const s = await setupCodex(t);
    const form = { message: 'Which color?', _meta: { codex: { delivery: 'async' } }, requestedSchema: { type: 'object', properties: {
        color: { type: 'string', title: 'Which color?', oneOf: [{ const: 'Blue' }, { const: 'Red' }] },
        size: { type: 'string', title: 'Which size?' },
    } } };
    const { auth } = follow(s);
    let api = s.api;
    const ask = async (extra = '') => {
        const { turn } = await api<{ turn: TurnRecord }>('threads/' + s.thread.id + '/messages',
            { idempotencyKey: randomUUID(), text: extra + '[elicit]' + JSON.stringify(form), ...auth() });
        await t.waitFor(() => assert.ok(s.store.listApprovals(owner).some((a) => a.requestId === turn.requestId)));
        return { turn, a: s.store.listApprovals(owner).find((a) => a.requestId === turn.requestId)! };
    };
    const status = (a: { approvalId: string }) => s.store.getApproval(owner, a.approvalId).status;
    const { turn, a } = await ask();
    await s.wait(turn, 'completed');
    assert.deepEqual([a.detached, status(a)], [true, 'pending'], 'the reply ended; the question did not');

    api = await s.restart();
    assert.equal(status(a), 'pending', 'nor does a restart end it');
    await api('bindings/' + s.binding.id + '/reconnect', {});
    const resolve = (target: typeof a, optionId: string, answers?: unknown) => api<{ approval: { status: string } }>(
        'approvals/' + target.approvalId + '/resolve', { ...target, ...auth(), optionId, answers });
    await assert.rejects(resolve(a, 'submit', {}), /invalid_answer/, 'nothing filled in');
    await assert.rejects(api('approvals/' + a.approvalId + '/resolve', { ...a, optionId: 'submit', answers: { color: 'Red' } }), /stale_authority/);
    assert.equal(status(a), 'pending');
    assert.equal((await resolve(a, 'submit', { color: 'Red' })).approval.status, 'answered');
    await t.waitFor(() => assert.equal(s.store.listTurns(owner, s.thread.id).at(-1)?.state, 'completed'));
    assert.equal(s.received('session/prompt').at(-1).prompt[0].text, '> Which color?\n\nRed');
    assert.equal((await resolve(a, 'submit', { color: 'Blue' })).approval.status, 'answered', 'asked twice, sent once');
    assert.equal(s.received('session/prompt').length, 2);

    const paused = await ask();
    await s.wait(paused.turn, 'completed');
    await api('host/toggles', { userEnabled: false }, 'PATCH');
    await api('host/toggles', { userEnabled: true }, 'PATCH');
    await api('bindings/' + s.binding.id + '/reconnect', {});
    assert.equal(status(paused.a), 'pending', 'withdrawing access and giving it back keeps the question');
    assert.equal((await resolve(paused.a, 'submit', { color: 'Blue' })).approval.status, 'answered');
    await t.waitFor(() => assert.equal(s.store.listTurns(owner, s.thread.id).at(-1)?.state, 'completed'));
    assert.equal(s.received('session/prompt').length, 4);

    const skipped = await ask();
    await s.wait(skipped.turn, 'completed');
    assert.equal((await resolve(skipped.a, 'or3-deny')).approval.status, 'denied');
    assert.equal(s.received('session/prompt').length, 5, 'skipping sends nothing');

    const stopped = await ask('[stay]');
    await api('threads/' + s.thread.id + '/turns/' + stopped.turn.requestId + '/cancel', {});
    assert.equal(status(stopped.a), 'cancelled', 'Stop takes its question away');

    const said = () => s.store.listMessages(owner, s.thread.id).filter((m) => m.role === 'system').length;
    const secret = { ...form, requestedSchema: { type: 'object', properties: { password: { type: 'string', title: 'Password' } } } };
    const { turn: declined } = await api<{ turn: TurnRecord }>('threads/' + s.thread.id + '/messages',
        { idempotencyKey: randomUUID(), text: '[elicit]' + JSON.stringify(secret), ...auth() });
    await s.wait(declined, 'completed');
    assert.equal(said(), 1, 'a question that can’t be shown leaves a note');
});

test('forking after a restart preserves the reviewed summary for the parent retry', async (t) => {
    const s = await setupCodex(t);
    const summaryText = 'Reviewed context';
    const { thread } = await s.api<{ thread: AgentThread }>('threads/' + s.thread.id + '/fresh-session', { summaryText });
    await s.wait(await s.send('[fail]{}', thread.id), 'failed');
    const api = await s.restart();
    await api('bindings/' + s.binding.id + '/reconnect', {});
    const { auth } = follow(s);
    const path = 'threads/' + thread.id;
    await api(path + '/fork', auth());
    const { turn } = await api<{ turn: TurnRecord }>(path + '/messages', {
        ...auth(), text: 'retry', idempotencyKey: randomUUID(),
    });
    await s.wait(turn, 'completed');
    const [first, retry] = s.received('session/prompt');
    assert.ok(first.prompt[0].text.endsWith(summaryText));
    assert.deepEqual(retry.prompt, [first.prompt[0], { type: 'text', text: 'retry' }]);
});

test('a maximum-length ACP session ID can resume and save the streamed answer', async (t) => {
    const s = await setupCodex(t);
    const sessionId = 's'.repeat(512);
    writeFileSync(join(s.home, 'sessions.json'), JSON.stringify([sessionId]));
    s.store.setDestination(owner, s.thread.id, sessionId);
    await s.wait(await s.send('continue'), 'completed');
    assert.equal(s.received('session/prompt')[0].sessionId, sessionId);
    assert.equal(s.store.listMessages(owner, s.thread.id).at(-1)?.content, 'Hello from the mock.');
});

test('an owner title wins over the agent and reaches it once there is a session', async (t) => {
    const s = await setupCodex(t);
    const rename = (title: unknown) => s.api<{ thread: AgentThread }>('threads/' + s.thread.id, { title }, 'PATCH');
    for (const bad of ['', '   ', 'x'.repeat(121), 'a\nb', 'a\u202eb', 7]) await assert.rejects(rename(bad));
    assert.equal((await rename(' Shop work ')).thread.title, 'Shop work');
    await s.wait(await s.send('[fail]{}'), 'failed');
    await s.wait(await s.send('retry'), 'completed');
    await t.waitFor(() => assert.deepEqual(s.received('session/set_title').map((p) => p.title), ['Shop work']));
    await s.wait(await s.send('next message'), 'completed');
    assert.equal(s.received('session/set_title').length, 1);
    const thread = s.store.getThread(owner, s.thread.id);
    s.store.updateSessionInfo(owner, s.binding.id, thread.id, thread.remoteSessionId!, { title: 'Agent idea', usage: { used: 1, size: 9 } });
    assert.deepEqual([s.store.getThread(owner, thread.id).title, s.store.getThread(owner, thread.id).usage?.used], ['Shop work', 1]);
    assert.equal(s.store.freshSession(owner, thread.id).titleLocked, true);
});

test('deleting a chat closes the ACP session opened to read models before the first prompt', async t => {
    const s = await setupCodex(t);
    const path = 'threads/' + s.thread.id;
    await s.api(path + '/models', s.auth);
    assert.equal(s.received('session/new').length, 1);
    assert.equal(s.store.getThread(owner, s.thread.id).remoteSessionId, undefined);
    await s.api(path, { ...s.auth, deleteAgentCopy: true }, 'DELETE');
    const closed = s.received('session/close');
    assert.equal(closed.length, 1);
    assert.deepEqual(s.received('session/delete'), closed);
});

test('a refused deletion keeps the unsent session available for retry', async t => {
    const s = await setupCodex(t, { MOCK_ACP_DELETE_FAILS: '1' });
    const path = 'threads/' + s.thread.id;
    await s.api(path + '/models', s.auth);
    const remove = () => s.api(path, { ...s.auth, deleteAgentCopy: true }, 'DELETE');
    await assert.rejects(remove(), /agent_error/);
    await assert.rejects(remove(), /agent_error/);
    assert.equal(s.received('session/delete').length, 2);
});

test('deleting stops the reply, removes every row and tells open tabs', async (t) => {
    const s = await setupCodex(t);
    await s.wait(await s.send('hello'), 'completed');
    const { thread: child } = await s.api<{ thread: AgentThread }>('threads/' + s.thread.id + '/fork', s.auth);
    const running = await s.send('[elicit]' + JSON.stringify({ requestedSchema: { type: 'object', properties: { q: { type: 'string' } } } }));
    await t.waitFor(() => assert.equal(s.store.listApprovals(owner).length, 1));
    const before = s.store.latestSeq();
    const remove = (body = {}, id = s.thread.id) => s.api('threads/' + id, { ...s.auth, ...body }, 'DELETE');
    await assert.rejects(remove({ hostGeneration: 0 }), /stale_authority/);
    await assert.rejects(remove({ deleteAgentCopy: 'yes' }), /400 !== 200/);
    await remove();
    assert.equal(s.received('session/delete').length, 0, 'the agent copy is kept unless asked');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(s.store.databasePath, { readOnly: true });
    t.after(() => db.close());
    for (const table of ['approvals', 'agent_messages', 'agent_media', 'journal_events', 'delivery_journal'])
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE thread_id=?`).get(s.thread.id)!.n, 0, table);
    assert.throws(() => s.store.getThread(owner, s.thread.id), /thread_unavailable/);
    assert.throws(() => s.store.getTurn(owner, running.requestId), /turn_unavailable/);
    assert.equal(s.store.getThread(owner, child.id).previousThreadId, undefined);
    assert.ok(s.store.latestSeq() >= before, 'open cursors stay valid');
    await s.wait(await s.send('still works', child.id), 'completed');
    await remove({ deleteAgentCopy: true }, child.id);
    assert.deepEqual(s.received('session/delete').map((p) => p.sessionId), [child.remoteSessionId]);
    await assert.rejects(remove({}, child.id), /409|404/);
});

test('a failed agent deletion keeps the conversation, and a reply that will not stop blocks it', async (t) => {
    const s = await setupCodex(t, { MOCK_ACP_DELETE_FAILS: '1' });
    await s.wait(await s.send('hello'), 'completed');
    const remove = (body = {}, id = s.thread.id) => s.api('threads/' + id, { ...s.auth, ...body }, 'DELETE');
    await assert.rejects(remove({ deleteAgentCopy: true }), /agent_error/);
    assert.equal(s.store.listMessages(owner, s.thread.id).length, 2);
    s.store.enqueue(owner, s.thread.id, { id: 'q', text: 'q', files: [], state: 'waiting' });
    await assert.rejects(remove({ deleteAgentCopy: true }), /agent_error/);
    assert.equal(s.store.getQueued(owner, s.thread.id, 'q')!.state, 'held', 'it does not go out later by itself');
    await s.wait(await s.send('and it still answers'), 'completed');
    await remove();

    const simulated = await setup(t);
    const turn = await simulated.send('[sim:reject_cancel]');
    await simulated.wait(turn, 'agent_accepted');
    await assert.rejects(simulated.api('threads/' + simulated.thread.id + '/turns/' + turn.requestId + '/cancel', {}), /agent_still_running/);
    const { hostGeneration, bindingGeneration } = simulated.binding;
    await assert.rejects(simulated.api('threads/' + simulated.thread.id, { hostGeneration, bindingGeneration }, 'DELETE'), /agent_still_running/);
    assert.ok(simulated.store.getThread(owner, simulated.thread.id));
});

test('sign-in runs beside the live connection and says when it is not possible', async (t) => {
    const s = await setupCodex(t, { MOCK_ACP_AUTH_METHODS: '[{"id":"chat-gpt"}]' });
    assert.equal(s.catalog.find((c) => c.agentKey === 'codex')?.signIn?.methodId, 'chat-gpt');
    assert.deepEqual(await s.api('sign-in', { agentKey: 'codex', profileId: 'default' }), { ok: true });
    await s.wait(await s.send('still connected'), 'completed');
    await assert.rejects(s.api('sign-in', { agentKey: 'simulated' }), /agent_error|sign_in/);
    await assert.rejects(s.api('sign-in', { agentKey: '../evil' }), /409|400/);
    assert.equal(existsSync(join(s.home, 'credentials')), false);
});

async function channelChat(t: TestContext, features?: string[], peer?: Partial<OpenClawChannelPeer>) {
    const app = await setupChannel(t, features, peer);
    const { id } = app.store.createThread(owner, { bindingId: app.binding.id, title: 'Chat' });
    const path = 'threads/' + id;
    const auth = { hostGeneration: 1, bindingGeneration: 1 };
    const send = async (text: string, extra: Record<string, unknown> = {}) => {
        const res = await app.post(path + '/messages', { ...auth, text, idempotencyKey: randomUUID(), ...extra });
        assert.equal(res.status, 200);
        const { turn } = await res.json() as { turn: TurnRecord };
        await t.waitFor(() => assert.notEqual(app.store.getTurn(owner, turn.requestId).state, 'dispatched'));
        return turn.requestId;
    };
    return { app, id, path, auth, send };
}

test('legacy channel capabilities are refreshed both ways and settings leave an unused thread untouched', async t => {
    const features: string[] = [];
    const requested: unknown[] = [];
    let extra = {};
    const { app, id, path, auth } = await channelChat(t, features, {
        settings: async input => {
            requested.push(input);
            return {
                models: [{ id: 'p/m', label: 'Model\n  1', group: 'Provider' }], currentModelId: 'p/m',
                effort: { current: 'medium', options: [{ id: 'medium', label: 'Medium' }] },
                commands: [{ name: 'status', description: 'Show status' }], ...extra,
            };
        },
    });
    const capabilities = () => app.store.getBinding(owner, app.binding.id).capabilities;
    const before = capabilities();
    assert.equal(before.streaming || before.cancellation || before.modelSelection || before.attachments.supported || before.questions, false);
    const settings = (input = {}) => app.post(path + '/models', { ...auth, ...input });
    assert.equal((await settings()).ok, false);
    features.push('settings', 'live', 'stop', 'questions', 'attachments', 'unknown');
    await app.runtime.reconnectBinding(app.binding.id);
    const caps = capabilities();
    assert.ok(caps.streaming && caps.cancellation && caps.modelSelection && caps.attachments.supported && caps.questions);
    assert.equal(caps.attachments.maxBytes, 5 * 1024 * 1024);
    assert.equal(caps.attachments.allowedMimeTypes?.length, 9);
    const catalog = await (await settings()).json() as AgentModelCatalog;
    assert.equal(catalog.models[0].label, 'Model 1');
    assert.equal(catalog.commands?.[0].name, 'status');
    assert.equal((await settings({ effortId: 'medium' })).ok, true);
    assert.equal((await settings({ permissionId: 'allow', confirmed: true })).ok, false);
    assert.equal((await app.post(path + '/fork', auth)).ok, false);
    const scope = { bindingId: app.binding.id, authorizationGeneration: 1, conversationId: 'or3-' + id };
    assert.deepEqual(requested, [scope, { ...scope, effortId: 'medium' }]);
    assert.equal(app.store.getThread(owner, id).channelConversationId, undefined);
    assert.equal(await app.runtime.channelPersistence.getConversationRoute(app.binding.id, scope.conversationId), undefined);
    for (extra of [{ permission: {} }, { canFork: true }, { commands: Array(501).fill({ name: 'x', description: '' }) },
        { models: Array.from({ length: 501 }, (_, i) => ({ id: String(i), label: 'M' })) }])
        assert.equal((await settings()).ok, false);
    features.length = 0;
    await app.runtime.reconnectBinding(app.binding.id);
    assert.deepEqual(capabilities(), before);
});

test('a refused command never enters the chat, and reading settings does not hold up a message', async t => {
    let release = () => {};
    const reading = new Promise<void>(resolve => { release = resolve; });
    const { app, id, path, auth, send } = await channelChat(t, ['settings'], {
        settings: async () => {
            await reading;
            return { models: [], commands: [{ name: 'odd name', description: '' }, { name: 'approve', description: '' }, { name: 'status', description: '' }] };
        },
    });
    for (const action of ['messages', 'queue']) {
        const refused = await app.post(path + '/' + action, { ...auth, text: '/exec ls', idempotencyKey: randomUUID() });
        assert.equal(refused.status, 422);
        assert.match(await refused.text(), /text_command_blocked/);
    }
    assert.equal(app.store.listMessages(owner, id).length + app.store.listQueued(owner, id).length, 0);
    const pending = app.post(path + '/models', auth);
    await send('hello');
    assert.equal(app.store.listQueued(owner, id).length, 0);
    release();
    const catalog = await (await pending).json() as AgentModelCatalog;
    assert.deepEqual(catalog.commands?.map(c => c.name), ['status']);
});

test('channel preview survives a lost poll, reconnect and restart, then a final answer replaces it exactly once', async t => {
    const cursors: number[] = [];
    const { app, id, send } = await channelChat(t, ['live'], {
        events: async ({ after }, signal) => {
            cursors.push(after);
            if (cursors.length === 1) throw Error('offline');
            const events = [
                { type: 'thinking', seq: 1, at: 1, delta: 'Thinking' },
                { type: 'tool', seq: 2, at: 2, id: 'one', title: 'Read\ntoken=abcdefghij', name: 'read', status: 'running' },
                { type: 'usage', seq: 3, at: 3, used: 17, size: 42 },
                { type: 'text', seq: 4, at: 4, delta: 'preview' },
            ];
            if (after === 0) return { known: true, seq: 4, done: false, events };
            if (cursors.length === 4) return { known: true, seq: 5, done: false, events: [
                events[3], { type: 'text', seq: 5, at: 5, delta: '!' },
            ] };
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('cancelled'))));
        },
    });
    const request = await send('go');
    const activity = () => app.store.listActivity(owner, id);
    await t.waitFor(() => assert.equal(cursors.length, 3));
    assert.deepEqual(app.store.getThread(owner, id).usage, { used: 17, size: 42 });
    assert.equal(activity().reasoning[0].text, 'Thinking');
    assert.equal(activity().activity[0].summary, 'Read token=[redacted]');
    await app.runtime.reconnectBinding(app.binding.id);
    await t.waitFor(() => assert.equal(activity().partials[0].text, 'preview!'));
    await app.restart();
    await t.waitFor(() => assert.equal(cursors.length, 6));
    assert.deepEqual(cursors, [0, 0, 4, 4, 5, 5]);
    assert.equal(app.store.getTurn(owner, request).state, 'uncertain');
    assert.equal(activity().partials[0].text, 'preview!');
    assert.equal((await app.deliver({}, 'or3-' + id, request)).status, 200);
    const verify = () => {
        assert.equal(app.store.getTurn(owner, request).state, 'completed');
        assert.deepEqual(activity().partials, []);
        assert.deepEqual(app.store.listMessages(owner, id).map(m => m.content), ['go', 'Daily update']);
        assert.equal(app.replies.length, 1);
    };
    verify();
    await app.restart();
    verify();
});

test('only confirmed channel Stop keeps the partial, rejects late answers and permits a new send', async t => {
    const stopped: string[] = [];
    const { app, id, path, send } = await channelChat(t, ['live', 'stop'], {
        events: async () => ({ known: true, seq: 1, done: true, events: [{ type: 'text', at: 1, seq: 1, delta: 'partial' }] }),
        stop: async ({ requestId }) => {
            stopped.push(requestId);
            if (stopped.length === 1) throw Error('timeout');
            return { status: stopped.length === 2 ? 'not_running' : 'stopped' };
        },
    });
    const request = await send('first');
    const stop = () => app.post(path + '/turns/' + request + '/cancel', {});
    for (let i = 0; i < 2; i++) {
        assert.equal((await stop()).status, 409);
        assert.equal(app.store.getTurn(owner, request).state, 'agent_accepted');
    }
    assert.ok((await stop()).ok);
    assert.equal(app.store.getTurn(owner, request).state, 'cancelled');
    assert.equal((await app.deliver({}, 'or3-' + id, request)).status, 409);
    assert.deepEqual(app.store.listMessages(owner, id).map(m => m.content), ['first', 'partial']);
    const next = await send('second');
    assert.equal(app.replies[1].requestId, next);
    assert.equal(app.replies[1].replyTargetEventId, undefined);
});

test('a channel answer that beats Stop stays completed', async t => {
    const { app, id, path, send } = await channelChat(t, ['stop'], {
        stop: async ({ requestId }) => {
            await app.deliver({}, 'or3-' + id, requestId);
            return { status: 'not_running' };
        },
    });
    const request = await send('first');
    await app.post(path + '/turns/' + request + '/cancel', {});
    assert.equal(app.store.getTurn(owner, request).state, 'completed');
    assert.equal(app.store.listMessages(owner, id).at(-1)?.content, 'Daily update');
});

for (const action of ['revoke', 'close']) {
    test(action + ' aborts a channel long poll without waiting for the peer', async t => {
        let pending: AbortSignal | undefined;
        let release!: (result: unknown) => void;
        const { app, id, send } = await channelChat(t, ['live'], {
            events: async (_, signal) => {
                pending = signal;
                return new Promise(resolve => { release = resolve; });
            },
        });
        await send('hello');
        assert.ok(pending && !pending.aborted);
        const started = Date.now();
        if (action === 'revoke') assert.ok((await app.remove('bindings/' + app.binding.id)).ok);
        else await app.close();
        assert.ok(Date.now() - started < 1000);
        assert.ok(pending.aborted);
        release({ seq: 1, known: true, done: true, events: [{ seq: 1, at: 3, type: 'text', delta: 'late' }] });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(app.store.listActivity(owner, id).partials, []);
    });
}

test('channel file-only sends survive queue restore and Check result without replaying bytes', async t => {
    const { app, id, path, send, auth } = await channelChat(t, ['attachments']);
    const file = { name: 'memo.pdf', mimeType: 'application/pdf', dataBase64: 'YWJj' };
    const message = { ...auth, text: '', idempotencyKey: randomUUID(), attachments: [file] };
    const request = await send('', message);
    assert.deepEqual(app.replies[0].attachments, [file]);
    const stored = await app.runtime.channelPersistence.getReply(app.binding.id, request);
    assert.deepEqual(stored?.attachments, [{ name: file.name, mimeType: file.mimeType, sizeBytes: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }]);
    assert.equal((await app.post(path + '/messages', message)).status, 200);
    assert.equal((await app.post(path + '/messages', { ...message, attachments: [{ ...file, dataBase64: 'YQ==' }] })).status, 409);
    assert.equal((await app.post(path + '/messages', { ...message, attachments: [{ ...file, mimeType: 'text/html' }] })).status, 422);
    const queued = { ...message, idempotencyKey: randomUUID() };
    const item = path + '/queue/' + queued.idempotencyKey;
    assert.ok((await app.post(path + '/queue', queued)).ok);
    assert.equal((await app.post(path + '/queue', { ...queued, attachments: [{ ...file, name: 'new.pdf' }] })).status, 409);
    const removed = await (await app.remove(item)).json() as { message: { attachments: unknown[] } };
    assert.equal(removed.message.attachments.length, 1);
    assert.ok((await app.post(item + '/restore', { ...queued, ...removed.message })).ok);
    const { queue } = await (await app.post(item + '/edit', { ...auth, phase: 'begin', original: '' })).json() as QueueReply;
    const editId = queue[0]!.editId;
    assert.ok(editId);
    const saved = await (await app.post(item + '/edit', { ...auth, phase: 'save', editId, text: 'Read this' })).json() as QueueReply;
    assert.deepEqual(saved.queue, [{ id: queued.idempotencyKey, text: 'Read this', fileNames: [file.name], state: 'held' }]);
    assert.ok((await app.deliver({}, 'or3-' + id, request, 'outcome_unknown')).ok);
    assert.ok((await app.post(path + '/turns/' + request + '/check', {})).ok);
    assert.deepEqual(app.lookups, [request]);
    assert.equal(app.replies.length, 1);
    assert.ok((await app.deliver({}, 'or3-' + id, request, undefined, { eventId: 'answer' })).ok);
    assert.ok((await app.post(item + '/send', auth)).ok);
    await t.waitFor(() => assert.deepEqual(app.replies[1].attachments, [file]));
    assert.equal(app.replies[1].replyTargetEventId, 'answer');
});

test('media-only callbacks authenticate before reading large bodies and deduplicate encrypted files', async t => {
    const { app } = await channelChat(t);
    const file = { name: 'asset.dat', mimeType: 'application/x-unrecognized', dataBase64: Buffer.alloc(300_000, 42).toString('base64') };
    const inbound = (media: unknown[], headers = {}) => app.deliver(headers, 'incoming', undefined, undefined, {
        media, content: { type: 'text', text: '' },
    });
    assert.equal((await inbound([file], { authorization: 'Bearer invalid' })).status, 401);
    for (const invalid of [{ name: '../private' }, { mimeType: 'file:///path' }, { dataBase64: 'x!' }, { path: '/tmp/x' }])
        assert.equal((await inbound([{ ...file, ...invalid }])).status, 400);
    assert.equal((await inbound([])).status, 400);
    assert.equal((await inbound(Array(17).fill({ ...file, dataBase64: 'YQ==' }))).status, 400);
    assert.equal((await inbound([{ ...file, dataBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') }])).status, 400);
    assert.equal((await inbound([file])).status, 200);
    await app.restart();
    assert.deepEqual(await (await inbound([file])).json(), { status: 'duplicate', eventId: 'first' });
    assert.equal((await inbound([{ ...file, dataBase64: 'YWJj' }])).status, 409);
    const thread = app.store.listThreads(owner).find(t => t.channelConversationId === 'incoming')!;
    const messages = app.store.listMessages(owner, thread.id);
    assert.equal(messages.length, 1);
    const descriptor = messages[0].media![0];
    assert.equal(descriptor.mimeType, file.mimeType);
    assert.equal(app.store.readMedia(owner, thread.id, descriptor.id), file.dataBase64);
    assert.ok(!JSON.stringify(app.store.listEvents(owner, thread.id)).includes(file.dataBase64));
    assert.ok(!JSON.stringify(await app.runtime.channelPersistence.getInboundEvent(app.binding.id, 'first')).includes(file.dataBase64));
});

test('channel questions accept choices and notes, skip, withdraw and expire without an approval', async t => {
    const question = (id: string, expiresAt = Date.now() + 60_000) => ({ id, createdAt: Date.now(), expiresAt, fields: [
        { id: 'first', header: 'First', question: 'Long question '.repeat(100), multiSelect: false, options: [{ label: 'One' }] },
        { id: 'second', header: 'Second', question: 'Pick any', multiSelect: true, options: [{ label: 'Two' }, { label: 'Three' }] },
    ] });
    let questions = [question('q1'), question('q2'), question('q3'), question('q4', Date.now() + 2000)];
    const answers: unknown[] = [];
    let decisions = 0;
    const { app, id, send } = await channelChat(t, ['questions'], {
        pendingApprovals: async () => ({ approvals: [], questions }),
        decideApproval: async () => { decisions++; return { status: 'accepted' }; },
        answer: async input => { answers.push(input); return { status: 'accepted' }; },
    });
    const requestId = await send('go');
    const cards = () => app.store.listApprovals(owner, id);
    await t.waitFor(() => assert.equal(cards().length, 4));
    const [first, skip, gone, expired] = cards();
    assert.equal(first.kind, 'question');
    assert.equal(first.form![0].description, questions[0].fields[0].question);
    assert.deepEqual(first.form!.map(x => x.type), ['select', 'text', 'multiselect', 'text']);
    const resolve = (a: typeof first, optionId: string, answers?: unknown) =>
        app.post('approvals/' + a.approvalId + '/resolve', { ...a, optionId, answers });
    assert.equal((await resolve(first, 'submit', { first: 'Unknown' })).status, 422);
    assert.ok((await resolve(first, 'submit', {
        [first.form![1].id]: 'my choice', second: ['Three', 'Two'], [first.form![3].id]: 'also four',
    })).ok);
    assert.ok((await resolve(skip, 'or3-deny')).ok);
    questions = [questions[3]];
    const scope = { bindingId: app.binding.id, requestId, authorizationGeneration: 1 };
    await t.waitFor(() => assert.equal(app.store.getApproval(owner, gone.approvalId).status, 'cancelled'));
    // q4 expires two seconds after the start, longer than the usual wait of one.
    await t.waitFor(() => assert.equal(answers.length, 3), { timeout: 5000 });
    assert.equal(app.store.getApproval(owner, expired.approvalId).status, 'expired');
    assert.deepEqual(JSON.parse(JSON.stringify(answers)), [
        { ...scope, questionId: 'q1', answers: { first: ['my choice'], second: ['Three', 'Two', 'also four'] } },
        { ...scope, questionId: 'q2', answers: null },
        { ...scope, questionId: 'q4', answers: null },
    ]);
    assert.equal(decisions, 0);
});

test('channel command refusals are known not sent at either boundary', async t => {
    const { app, send } = await channelChat(t);
    for (const text of ['blocked', 'refuse-command']) {
        const turn = app.store.getTurn(owner, await send(text));
        assert.equal(turn.state, 'failed');
        assert.equal(turn.errorCode, 'text_command_blocked');
        assert.match(turn.errorMessage!, /Nothing was sent/);
        assert.doesNotMatch(turn.errorMessage!, /private/);
    }
    assert.equal(app.replies.length, 2);
});

test('untrusted live data cannot create controls, redirect the turn or write after the peer loses authority', async t => {
    let reads = 0;
    const { app, send, id } = await channelChat(t, ['live'], {
        events: async () => {
            reads++;
            if (reads === 1) return { known: true, done: false, seq: 1,
                events: [{ type: 'approval.request', id: 'x', seq: 1, at: 1 }] };
            if (reads === 2) return { known: true, done: false, seq: 1,
                events: [{ type: 'text', seq: 1, at: 2, delta: '/approve once', threadId: 'other', permissionId: 'allow' }] };
            throw new ChannelError('stale_authorization', 'Access changed');
        },
    });
    const requestId = await send('hello');
    await t.waitFor(() => assert.equal(reads, 3));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(reads, 3);
    assert.deepEqual(app.store.listApprovals(owner, id), []);
    assert.deepEqual(app.store.listActivity(owner, id).partials, [{ requestId, text: '/approve once', timestamp: 2 }]);
    assert.deepEqual(app.store.listThreads(owner).map(t => t.id), [id]);
});
