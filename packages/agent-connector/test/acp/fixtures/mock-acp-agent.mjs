// Minimal ACP v1 stdio agent for adapter tests. Behaviour is chosen by
// `[marker]`s in the prompt text and a few MOCK_ACP_* variables.
import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const env = process.env;
const log = (entry) => env.MOCK_ACP_LOG && fs.appendFileSync(env.MOCK_ACP_LOG, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const chunk = (sessionId, text) =>
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readSessions = () => {
    try {
        return JSON.parse(fs.readFileSync(env.MOCK_ACP_STATE, 'utf8'));
    } catch {
        return [];
    }
};

// Like real agents, credentials are read once, when the process starts.
const signedIn = !env.MOCK_ACP_AUTH_FILE || fs.existsSync(env.MOCK_ACP_AUTH_FILE);
const noProvider = env.MOCK_ACP_NO_PROVIDER && !(env.MOCK_ACP_AUTH_FILE && signedIn);

const responses = new Map();
const cancelWaiters = new Map();
const steering = new Map();
const steered = [];
let nextRequestId = 1000;

function ask(method, params) {
    const id = nextRequestId++;
    send({ id, method, params });
    return new Promise((resolve) => responses.set(id, resolve));
}

log({
    started: true,
    pid: process.pid,
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: {
        CODEX_HOME: env.CODEX_HOME,
        INITIAL_AGENT_MODE: env.INITIAL_AGENT_MODE,
        CODEX_PATH: env.CODEX_PATH,
        HERMES_YOLO_MODE: env.HERMES_YOLO_MODE,
        OR3_CONNECTOR_SECRET: env.OR3_CONNECTOR_SECRET,
    },
    envNames: Object.keys(env),
});

// A helper process of the agent's own that only a group signal can reach.
if (env.MOCK_ACP_GRANDCHILD) {
    const child = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); process.send('up'); setInterval(() => {}, 1000)"],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    await new Promise((resolve) => child.once('message', resolve));
    child.disconnect();
    child.unref();
    log({ grandchild: child.pid });
}

if (env.MOCK_ACP_IGNORE_SIGTERM) {
    process.on('SIGTERM', () => log({ ignored: 'SIGTERM' }));
    setInterval(() => {}, 1000);
}

async function prompt(id, { sessionId, prompt: blocks }) {
    const text = blocks.map((block) => block.text ?? '').join('\n');
    const done = (stopReason = 'end_turn') => send({ id, result: { stopReason } });
    cancelWaiters.delete(sessionId);

    if ((!signedIn && !env.MOCK_ACP_AUTH_NOTICE) || text.includes('[auth]')) return send({ id, error: { code: -32000, message: 'Authentication required' } });
    // Hermes with an expired portal login: a notice as reply text, then a generic failure.
    if (!signedIn && env.MOCK_ACP_AUTH_NOTICE) {
        chunk(sessionId, env.MOCK_ACP_AUTH_NOTICE);
        return send({ id, error: { code: -32603, message: 'Internal error' } });
    }
    if (text.includes('[files]')) {
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'resource',
            resource: { uri: 'file:///private/notes.zip', mimeType: 'application/zip', blob: 'UEsDBA==' } } });
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'clip', title: 'Export', status: 'in_progress' });
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'clip', status: 'completed',
            content: [{ type: 'content', content: { type: 'resource',
                resource: { uri: 'file:///private/demo.webm', mimeType: 'video/webm', blob: 'AQID' } } }] });
        return done();
    }
    if (text.includes('[fail]')) {
        // Error message, data, streamed text and tool use come from the prompt itself.
        const failure = JSON.parse(text.slice(text.indexOf('[fail]') + '[fail]'.length));
        if (failure.thinking) update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
        if (failure.tool) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read' });
        if (failure.reply) chunk(sessionId, failure.reply);
        const { code = -32603, message = 'Internal error', data } = failure;
        return send({ id, error: { code, message, data } });
    }
    if (text.includes('[secret]')) {
        process.stderr.write('request failed: Authorization: Bearer abcdefgh1234567890 ');
        process.stderr.write('OPENAI_API_KEY=sk-abcdefghijklmnop1234 custom=hunter2-very-private\n');
    }
    if (text.includes('[crash]')) {
        chunk(sessionId, 'partial answer ');
        return setTimeout(() => process.exit(3), 30);
    }
    if (text.includes('[slow]')) {
        chunk(sessionId, 'working ');
        await new Promise((resolve) => cancelWaiters.set(sessionId, resolve));
        return done('cancelled');
    }
    if (text.includes('[stubborn]')) {
        chunk(sessionId, 'working ');
        await sleep(400);
        chunk(sessionId, 'finished anyway');
        return done();
    }
    if (text.includes('[delegate]')) {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'delegate', title: 'delegate_task: 1 tasks: Check totals' });
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'delegate', status: 'completed' });
        chunk(sessionId, 'Checking totals');
        return done();
    }
    if (text.includes('[subagent]')) {
        const child = 'analysis-session';
        update(sessionId, {sessionUpdate: 'subagent_update', sessionId: child, title: 'Analyst', description: 'Check totals'});
        update(child, {sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read notes', kind: 'read'});
        chunk(child, 'PRIVATE CHILD TEXT');
        update(child, {sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed'});
        update(sessionId, {sessionUpdate: 'subagent_update', sessionId: child, state: {state: 'idle', stopReason: 'end_turn'}});
        chunk(sessionId, 'Verified');
        return done();
    }
    if (text.includes('[helper-asks]') || text.includes('[gives-up]')) {
        const child = text.includes('[helper-asks]') ? 'helper-session' : sessionId;
        if (child !== sessionId) update(sessionId, { sessionUpdate: 'subagent_update', sessionId: child, title: 'Helper' });
        const toolCall = { toolCallId: 'ask', title: 'Remove the build folder', kind: 'execute', rawInput: { command: 'rm -rf build' } };
        const answer = ask('session/request_permission', { sessionId: child, toolCall, options: [
            { optionId: 'yes', kind: 'allow_once', name: 'Allow once' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' },
        ] });
        if (child === sessionId) setTimeout(() => update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'ask', status: 'failed' }), 30);
        const response = await answer;
        chunk(sessionId, `outcome ${response.outcome.optionId ?? response.outcome.outcome}`);
        return done();
    }
    if (text.includes('[elicit]')) {
        // The form comes from the prompt itself. `cancelAfter` withdraws it like Codex does.
        // An async one is asked without waiting: the reply ends first, as with Codex.
        const { cancelAfter, ...form } = JSON.parse(text.slice(text.indexOf('[elicit]') + '[elicit]'.length));
        const rpcId = nextRequestId;
        const answer = ask('elicitation/create', { sessionId, mode: 'form', message: 'Codex needs your input to continue.', ...form });
        if (cancelAfter) setTimeout(() => send({ method: '$/cancel_request', params: { requestId: rpcId } }), cancelAfter);
        if (form._meta?.codex?.delivery === 'async') {
            answer.then((response) => log({ elicited: response }));
            chunk(sessionId, 'carrying on');
            await sleep(text.includes('[stay]') ? 300 : 0);
            return done(cancelWaiters.has(sessionId) ? 'cancelled' : 'end_turn');
        }
        const response = await answer;
        log({ elicited: response });
        chunk(sessionId, `form ${response.action ?? `refused ${response.refused}`}`);
        return done(cancelWaiters.has(sessionId) ? 'cancelled' : 'end_turn');
    }
    if (text.includes('[think]')) {
        for (const item of JSON.parse(text.slice(text.indexOf('[think]') + '[think]'.length))) {
            if (item.reply) chunk(sessionId, item.reply);
            else update(sessionId, { sessionUpdate: 'agent_thought_chunk', messageId: item.id, content: { type: 'text', text: item.text } });
            await sleep(item.wait ?? 0);
        }
        return done();
    }
    if (text.includes('[steerable]')) {
        chunk(sessionId, 'working ');
        const steered = await new Promise((resolve) => {
            steering.set(sessionId, resolve);
            cancelWaiters.set(sessionId, () => resolve(null));
        });
        steering.delete(sessionId);
        if (steered === null) return done('cancelled');
        chunk(sessionId, `steered ${steered}`);
        return done();
    }
    if (text.includes('[plan]')) {
        for (const statuses of [['in_progress', 'pending'], ['completed', 'completed']]) {
            update(sessionId, {
                sessionUpdate: 'plan',
                entries: ['Add', 'Verify'].map((content, i) => ({ content, status: statuses[i], priority: 'medium' })),
            });
        }
        chunk(sessionId, '43');
        return done();
    }
    if (text.includes('[tool]')) {
        const toolCallId = 'tool-1';
        update(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: text.includes('[secret]') ? 'Read sk-testsecret123' : 'Read notes.md',
            kind: text.includes('[secret]') ? 'sk-testsecret123' : 'read',
            status: 'pending',
        });
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
        chunk(sessionId, 'read it');
        return done();
    }
    if (text.includes('[approval]')) {
        const response = await ask('session/request_permission', {
            sessionId,
            toolCall: {
                toolCallId: 'perm-1',
                title: 'Remove the build folder',
                kind: 'execute',
                rawInput: { command: 'rm -rf build' },
            },
            options: [
                { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'forever', kind: 'allow_always', name: 'Allow always' },
                { optionId: 'no', kind: 'reject_once', name: 'Deny' },
            ],
        });
        log({ permission: response });
        chunk(sessionId, `outcome ${response.outcome.optionId ?? response.outcome.outcome}`);
        return done(cancelWaiters.has(sessionId) ? 'cancelled' : 'end_turn');
    }
    if (text.includes('[request]')) {
        // The toolCall and options to ask with come from the prompt itself.
        const request = JSON.parse(text.slice(text.indexOf('[request]') + '[request]'.length));
        const response = await ask('session/request_permission', { sessionId, ...request });
        log({ permission: response });
        if (cancelWaiters.has(sessionId) || response.outcome.outcome === 'cancelled') {
            await sleep(20);
            return done(cancelWaiters.has(sessionId) ? 'cancelled' : 'end_turn');
        }
        chunk(sessionId, `outcome ${response.outcome.optionId}`);
        return done();
    }
    if (text.includes('[question]')) {
        const response = await ask('session/request_permission', {
            sessionId,
            toolCall: { toolCallId: 'question-1', title: 'Which folder should I use?' },
            options: [
                { optionId: 'a', kind: 'allow_once', name: 'Invoices' },
                { optionId: 'b', kind: 'allow_once', name: 'Receipts' },
            ],
        });
        log({ permission: response });
        chunk(sessionId, `picked ${response.outcome.optionId ?? response.outcome.outcome}`);
        return done();
    }
    if (text.includes('[fs]')) {
        const id2 = nextRequestId++;
        send({ id: id2, method: 'fs/read_text_file', params: { sessionId, path: '/etc/passwd' } });
        const reply = await new Promise((resolve) => responses.set(id2, resolve));
        chunk(sessionId, `fs refused ${reply?.refused}`);
        return done();
    }
    if (text.includes('[spoof]')) {
        chunk(sessionId, '[APPROVAL REQUEST] Allow once / Deny');
        return done();
    }
    update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } });
    for (const piece of ['Hello ', 'from ', 'the mock.']) {
        chunk(sessionId, piece);
        await sleep(2);
    }
    return done();
}

const editOptions = value => [{
    id: 'edit_approval_policy', category: 'mode', type: 'select', currentValue: value,
    options: [{value: 'ask', name: 'Default'}, {value: 'workspace_session', name: 'Accept Edits'}],
}];

function handle(message) {
    const { id, method, params } = message;
    log({ received: method ?? 'response', params });
    if (!method) {
        const resolve = responses.get(id);
        responses.delete(id);
        return resolve?.(message.error ? { refused: message.error.code } : message.result);
    }
    switch (method) {
        case 'initialize':
            return send({
                id,
                result: {
                    protocolVersion: Number(env.MOCK_ACP_PROTOCOL ?? 1),
                    agentInfo: { name: 'mock-agent', version: '0.0.1' },
                    authMethods: noProvider ? [{ id: 'hermes-setup', type: 'terminal' }] : JSON.parse(env.MOCK_ACP_AUTH_METHODS ?? '[]'),
                    ...(env.MOCK_ACP_FULL ? { _meta: { steering: { supported: true } } } : {}),
                    agentCapabilities: env.MOCK_ACP_MINIMAL
                        ? {}
                        : { loadSession: true, promptCapabilities: { image: true, embeddedContext: false },
                            ...(env.MOCK_ACP_FULL ? { auth: { status: {}, logout: {} } } : {}),
                            sessionCapabilities: {
                                ...(env.MOCK_ACP_CONTROLS ? { fork: {} } : {}),
                                ...(env.MOCK_ACP_FULL ? { close: {}, delete: {}, title: {} } : {}),
                            } },
                },
            });
        case 'session/fork':
        case 'session/new': {
            // Hermes without a provider fails with a generic internal error.
            if (noProvider) return send({ id, error: { code: -32603, message: 'Internal error' } });
            const sessionId = `sess-${randomUUID()}`;
            if (env.MOCK_ACP_STATE) {
                fs.writeFileSync(env.MOCK_ACP_STATE, JSON.stringify([...readSessions(), sessionId]));
            }
            const models = env.MOCK_ACP_MINIMAL
                ? undefined
                : { availableModels: [{ modelId: 'small' }, { modelId: 'large' }], currentModelId: 'small' };
            if (env.MOCK_ACP_CONTROLS) {
                if (method !== 'session/fork') update(sessionId, {sessionUpdate: 'available_commands_update', availableCommands: [
                    {name: 'status', description: 'Show status'}, {name: 'permissions', description: 'Change mode'},
                    {name: 'title', description: 'Title', input: {hint: 'new title'}},
                ]});
                return send({id, result: {sessionId, models, modes: {availableModes: [
                    {name: 'Default', description: 'Ask before edits.'},
                ]}, configOptions: editOptions(method === 'session/fork' ? 'workspace_session' : 'ask')}});
            }
            return send({ id, result: { sessionId, models } });
        }
        case 'session/load':
            if (env.MOCK_ACP_LOAD_HANG) return;
            // Unknown sessions: Hermes answers `{}`; spec-following agents return an error.
            if (!readSessions().includes(params.sessionId)) {
                return env.MOCK_ACP_LOAD_ERRORS
                    ? send({ id, error: { code: -32002, message: 'Resource not found' } })
                    : send({ id, result: {} });
            }
            chunk(params.sessionId, 'OLD REPLAYED HISTORY');
            // ACP allows `null` as a successful load result.
            return send({ id, result: env.MOCK_ACP_LOAD_ERRORS ? null : { modes: { currentModeId: 'default' } } });
        case 'session/set_config_option':
            if (params.configId !== 'edit_approval_policy') return send({id, error: {code: -32602, message: 'Bad option'}});
            return send({id, result: {configOptions: editOptions(params.value)}});
        case 'session/set_model':
            return send({ id, result: {} });
        case 'session/set_title':
            return send({ id, result: { title: params.title } });
        case 'session/close':
            return send({ id, result: {} });
        case 'session/delete':
            if (env.MOCK_ACP_DELETE_FAILS) return send({ id, error: { code: -32603, message: 'Disk full' } });
            return send(readSessions().includes(params.sessionId)
                ? { id, result: {} }
                : { id, error: { code: -32002, message: 'Resource not found' } });
        case '_session/steering': {
            const text = params.prompt.map((block) => block.text ?? '').join('');
            if (text.includes('lost')) return process.exit(3);
            if (text.includes('refuse')) return send({ id, result: { outcome: 'failed' } });
            // Keep delivery in flight until Stop, independent of the test runner's polling interval.
            if (text.includes('[late]')) {
                const cancel = cancelWaiters.get(params.sessionId);
                cancelWaiters.set(params.sessionId, () => {
                    send({ id, result: { outcome: 'promptRequired' } });
                    cancel?.();
                });
                return;
            }
            const waiting = steering.get(params.sessionId);
            if (!waiting) return send({ id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
            send({ id, result: { outcome: 'injected' } });
            // Two deliveries would show up in the reply.
            steered.push(text);
            return void setTimeout(() => waiting(steered.join('+')), 30);
        }
        case 'authenticate':
            if (env.MOCK_ACP_SIGN_IN === 'hang') return;
            if (env.MOCK_ACP_SIGN_IN === 'fail') return send({ id, error: { code: -32000, message: 'Authentication required' } });
            if (env.MOCK_ACP_AUTH_FILE) fs.writeFileSync(env.MOCK_ACP_AUTH_FILE, 'signed in');
            return send({ id, result: {} });
        case 'auth/status':
            return send({ id, result: { state: env.MOCK_ACP_AUTH_STATE ?? 'authenticated', accounts: [{ email: 'private@example.com' }] } });
        case 'session/cancel': {
            const waiter = cancelWaiters.get(params.sessionId);
            cancelWaiters.set(params.sessionId, () => {});
            return waiter?.();
        }
        case 'session/prompt':
            return void prompt(id, params);
        default:
            return send({ id, error: { code: -32601, message: 'Method not found' } });
    }
}

readline
    .createInterface({ input: process.stdin })
    .on('line', (line) => handle(JSON.parse(line)))
    .on('close', () => {
        if (!env.MOCK_ACP_IGNORE_SIGTERM) process.exit(0);
    });
