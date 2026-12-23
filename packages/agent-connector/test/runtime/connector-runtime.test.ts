import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installMock } from '../acp/fixtures/install-mock.ts';
import { keys, toggles } from '../core/fixture.ts';
import { SimulatedAdapter } from '../../src/adapters/simulated/simulated-adapter.ts';
import { ChannelTransportError, type ChannelReply } from '../../src/adapters/channel/index.ts';
import {
    JournalStore,
    LoopbackConnectorServer,
    ConnectorRuntime,
    LOCAL_OWNER_ID as owner,
    type AgentBinding,
    type AgentModelCatalog,
    type ConnectorRuntimeOptions,
    type DetectedAgentCard,
    type TurnRecord,
    type AgentThread,
} from '../../src/index.ts';

async function setup(t: TestContext, detection?: ConnectorRuntimeOptions['detection'], agentKey = 'simulated') {
    const dataDir = mkdtempSync(join(import.meta.dirname, '.runtime-'));
    const store = new JournalStore({ dataDir, hostName: 'Test Host' });
    let server: LoopbackConnectorServer;
    async function start() {
        store.reconcileOnRestart();
        const runtime = new ConnectorRuntime({
            store,
            detection: { homeDir: dataDir, env: {}, pathOverride: '', ...detection },
            simulated: { delayMs: 2 },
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

test('remote stop revokes a paired device while a local approval and its turn finish normally', async (t) => {
    const { api, store, binding, wait, send, authority } = await setup(t);
    store.setToggles(toggles);
    const invitation = authority.createPairingInvitation({ agentIds: [binding.id] });
    const claim = authority.submitPairingClaim(keys().claim(invitation));
    const device = authority.approvePairingOnHost({
        invitationId: invitation.invitationId,
        confirmedCode: claim.verificationCode,
    });
    let closed = false;
    authority.trackSession(device, () => {
        closed = true;
    });
    const turn = await send('[sim:unanswered_permission]');
    await t.waitFor(() => assert.equal(store.listApprovals(owner)[0]?.status, 'pending'));
    await api('remote/stop-all', {});
    assert.equal(closed, true);
    assert.equal(store.getHostState().hostRemoteEnabled, false);
    assert.ok(store.listDevices()[0].revokedAt !== undefined);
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

test('catalog detection preserves version warnings and directs OpenClaw users to the local Channel plugin', async (t) => {
    const { catalog } = await setup(t, {
        pathOverride: '/test',
        fsProbe: {
            listDirectory: () => [],
            isDirectory: () => true,
            isFile: () => true,
            isExecutable: (path) => path.endsWith('/hermes') || path.endsWith('/openclaw'),
            realPath: (path) => path,
            readTextFile: (path) => (path.endsWith('/hermes_cli/__init__.py') ? '__version__ = "1.1.0"' : '{}'),
        },
    });
    const hermes = catalog.find((card) => card.agentKey === 'hermes');
    assert.equal(hermes?.installedVersion, '1.1.0');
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
    await wait(await send('hello'), 'completed');
    const events = store.listEvents(owner, thread.id);
    const deltas = events.filter((e) => e.type === 'message.delta');
    assert.ok(deltas.length > 0 && deltas.length < 20);
    assert.equal(deltas.map((e) => e.delta).join(''), store.listMessages(owner, thread.id)[1].content);
    assert.ok(events.some((e) => e.type === 'progress.update' && e.statusText === 'Thinking'));
    assert.ok(
        events.some((e) => e.type === 'tool.activity' && e.summary === 'Check the clock' && e.toolName === 'read'),
    );
    assert.equal(store.getThread(owner, thread.id).unreadCount, 1);
    await api(path, { markRead: true, viewed: true }, 'PATCH');
    await wait(await send('[sim:duplicate_delivery]'), 'completed');
    assert.equal(store.listMessages(owner, thread.id).length, 4);
    assert.equal(store.getThread(owner, thread.id).unreadCount, 0);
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
    assert.equal(store.getThread(owner, thread.id).archived, true);
    assert.equal(store.listMessages(owner, thread.id).length, 2);
    const next = await api<{ turn: TurnRecord }>('threads/' + fresh.id + '/messages', {
        ...message,
        idempotencyKey: 'next',
    });
    await wait(next.turn, 'completed');
});

async function setupChannel(t: TestContext) {
    const { openClawChannelSessionKey, CHANNEL_EVENTS_PATH } = await import('../../src/adapters/channel/index.ts');
    const dataDir = mkdtempSync(join(import.meta.dirname, '.channel-'));
    const store = new JournalStore({ dataDir, hostName: 'Test Host' });
    store.setToggles({ userEnabled: true });
    const replies: ChannelReply[] = [];
    const lookups: string[] = [];
    const flushes: string[] = [];
    let token = '',
        pluginBinding = '',
        notices = 0;
    const runtime = new ConnectorRuntime({
        store,
        detection: {
            homeDir: dataDir,
            env: {},
            pathOverride: '/test',
            fsProbe: {
                listDirectory: () => [],
                isDirectory: () => true,
                isExecutable: (file) => file.endsWith('/openclaw'),
                isFile: () => true,
                realPath: (path) => path,
                readTextFile: (path) =>
                    path.endsWith('openclaw.json')
                        ? '{"plugins":{"entries":{"or3":{"enabled":true}}}}'
                        : '{"channels":["or3"]}',
            },
        },
        channelPeer: (_profileId, origin) => ({
            describe: async () => ({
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
                if (reply.text === 'offline') throw new ChannelTransportError('connection refused', false);
                if (reply.text === 'refused') return { status: 'rejected', code: 'context_missing' };
                return { status: 'accepted' };
            },
            lookupReply: async (bindingId, requestId) => {
                assert.equal(bindingId, pluginBinding);
                lookups.push(requestId);
                return { status: 'accepted' };
            },
        }),
        notifyChannel: async () => {
            if (++notices === 1) throw Error('delivery_failed');
        },
    });
    const server = new LoopbackConnectorServer({ store, runtime });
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
            }),
        });
    return {
        store,
        runtime,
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
    await send('/approve once');
    await t.waitFor(() => assert.equal(store.listTurns(owner, thread.id)[0].errorCode, 'text_command_blocked'));
    assert.equal(replies.length, 0);
    await send('Thank you');
    await t.waitFor(() => assert.equal(store.listTurns(owner, thread.id)[1].state, 'agent_accepted'));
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
