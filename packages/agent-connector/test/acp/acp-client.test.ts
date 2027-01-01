import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AcpAdapter } from '../../src/adapters/acp/acp-client.ts';
import type { AcpAdapterOptions } from '../../src/adapters/acp/acp-client.ts';
import { describePermission } from '../../src/adapters/acp/permissions.ts';
import { buildAcpLaunch } from '../../src/adapters/acp/hermes-codex-profiles.ts';
import type { AdapterEvent, SendTurnParams } from '../../src/adapters/types.ts';
import { createWorkingDirectoryPolicy, evaluateWorkingDirectory } from '../../src/catalog/working-directory.ts';
import { installMock } from './fixtures/install-mock.ts';

let root: string;
let home: string;
let bin: string;
let logFile: string;
const adapters: AcpAdapter[] = [];

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'or3-acp-')));
    home = path.join(root, 'home');
    bin = path.join(root, 'bin');
    logFile = path.join(root, 'agent.jsonl');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
});

afterEach(async () => {
    try {
        await Promise.all(adapters.splice(0).map((adapter) => adapter.disconnect()));
    } finally {
        // Belt and braces: no mock agent outlives its test.
        for (const pid of agentLog().flatMap((e) => (e.started ? [e.pid] : (e.grandchild ?? [])))) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // Already gone.
            }
        }
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function agentLog(): Array<Record<string, any>> {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
const received = (method: string) => agentLog().filter((entry) => entry.received === method);
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

const confirmed = (folder: string) =>
    createWorkingDirectoryPolicy(evaluateWorkingDirectory(folder, undefined, { homeDir: home }), { hostConfirmed: true });
const policy = () => createWorkingDirectoryPolicy(evaluateWorkingDirectory(undefined, undefined, { homeDir: home }));

function createAdapter(options: Partial<AcpAdapterOptions> = {}, env: Record<string, string> = {}) {
    const fullEnv = { MOCK_ACP_LOG: logFile, MOCK_ACP_STATE: path.join(root, 'sessions.json'), ...env };
    installMock(bin, fullEnv);
    const adapter = new AcpAdapter({
        agentKey: 'hermes',
        homeDir: home,
        pathOverride: bin,
        killGraceMs: 200,
        requestTimeoutMs: 5_000,
        env: fullEnv,
        ...options,
    });
    adapters.push(adapter);
    return adapter;
}

async function setup(
    options: Partial<AcpAdapterOptions> = {},
    env: Record<string, string> = {},
    summaryContext?: string,
) {
    const adapter = createAdapter(options, env);
    const workingDirectory = policy();
    const capabilities = await adapter.connect({ hostName: 'Office Mac', workingDirectory });
    const session = await adapter.openSession({ threadId: 't1', workingDirectory, summaryContext });
    const events: AdapterEvent[] = [];
    let request = 0;
    const send = (text: string, extra: Partial<SendTurnParams> = {}) =>
        adapter.sendTurn({
            threadId: 't1',
            remoteSessionId: session.remoteSessionId,
            requestId: `r${++request}`,
            text,
            onEvent: (event) => events.push(event),
            ...extra,
        });
    return { adapter, capabilities, workingDirectory, ...session, events, send };
}

function ofType<T extends AdapterEvent['type']>(events: AdapterEvent[], type: T) {
    return events.filter((event): event is Extract<AdapterEvent, { type: T }> => event.type === type);
}
const states = (events: AdapterEvent[]) => ofType(events, 'turn.state').map((e) => e.state);
const reply = (events: AdapterEvent[]) => ofType(events, 'message.delta').map((e) => e.delta).join('');

async function until<T>(read: () => T | undefined): Promise<T> {
    for (let attempt = 0; attempt < 600; attempt += 1) {
        const value = read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting.');
}

describe('reconnect after sign-in', () => {
    const SUMMARY = 'We agreed to keep invoices in ~/Documents/2026.\nThe user prefers CSV.';
    const starts = () => agentLog().filter((entry) => entry.started).map((entry) => entry.pid as number);
    const prompts = () => received('session/prompt').map((entry) => entry.params.prompt as Array<{ text: string }>);
    const signedOut = (extra: Record<string, string> = {}) => {
        const credentials = path.join(root, 'credentials');
        return {
            env: { MOCK_ACP_AUTH_FILE: credentials, ...extra },
            signIn: () => fs.writeFileSync(credentials, 'token'),
        };
    };

    it('restarts a live child so it reads the new credentials', async () => {
        const { env, signIn } = signedOut();
        const { adapter, workingDirectory, remoteSessionId, send } = await setup({}, env);
        const connect = () => adapter.connect({ hostName: 'Office Mac', workingDirectory });
        const open = () =>
            adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });

        assert.equal((await send('hello', { requestId: 'r1' })).code, 'needs_auth');
        const stale = adapter.childPid!;
        signIn();
        assert.equal((await send('hello', { requestId: 'r1' })).code, 'needs_auth', 'the old process stays signed out');

        await Promise.all([connect(), connect()]);
        assert.deepEqual(starts(), [stale, adapter.childPid], 'exactly one replacement');
        assert.equal(alive(stale), false);

        assert.equal((await open()).resumed, true);
        assert.deepEqual(await send('hello', { requestId: 'r1' }), { accepted: true, completed: true });

        const healthy = adapter.childPid;
        await connect();
        assert.equal(adapter.childPid, healthy, 'a healthy connection is left alone');
    });

    it('maps a streamed Hermes sign-in notice with "Internal error" to needs_auth and restarts', async () => {
        const notice =
            '⚠️ No access token found for Nous Portal login.\n\nYour request was not processed. ' +
            'Send it again if you still want me to carry it out.';
        const { env, signIn } = signedOut({ MOCK_ACP_AUTH_NOTICE: notice });
        const statuses: string[] = [];
        const options = { onConnectionStatus: (status: string) => statuses.push(status) };
        const { adapter, workingDirectory, remoteSessionId, events, send } = await setup(options, env, SUMMARY);
        const connect = () => adapter.connect({ hostName: 'Office Mac', workingDirectory });

        assert.deepEqual(await send('hello'), {
            dispatched: true,
            accepted: false,
            completed: false,
            code: 'needs_auth',
        });
        assert.equal(statuses.at(-1), 'needs_auth', 'reported outside the settled turn too');
        assert.equal(ofType(events, 'error')[0]!.code, 'needs_auth');
        assert.equal(ofType(events, 'connection.status')[0]!.status, 'needs_auth');
        assert.deepEqual(states(events), ['failed']);
        assert.equal(events.at(-1)!.type, 'connection.status', 'sent after the turn has settled');
        assert.equal(ofType(events, 'message.incomplete')[0]!.text, notice);

        const stale = adapter.childPid!;
        signIn();
        await connect();
        assert.notEqual(adapter.childPid, stale);
        assert.equal(alive(stale), false);
        // Resume without another copy from storage to check the adapter kept its own.
        await adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });
        assert.equal((await send('retry')).completed, true);
        assert.equal((await send('more')).completed, true);
        const [first, retry, later] = prompts();
        assert.ok(first![0]!.text.endsWith(SUMMARY));
        assert.deepEqual(retry, [first![0], { type: 'text', text: 'retry' }]);
        assert.deepEqual(later, [{ type: 'text', text: 'more' }]);
    });

    it('keeps the reviewed summary when an explicit auth rejection follows a short preamble', async () => {
        const { adapter, workingDirectory, remoteSessionId, events, send } = await setup({}, {}, SUMMARY);
        const failure = { thinking: true, reply: 'Let me check.', code: -32000, message: 'Authentication required' };
        assert.deepEqual(await send(`[fail]${JSON.stringify(failure)}`), {
            dispatched: true,
            accepted: false,
            completed: false,
            code: 'needs_auth',
        });
        assert.deepEqual(states(events), ['failed']);
        assert.equal(ofType(events, 'error')[0]?.code, 'needs_auth');
        assert.equal(ofType(events, 'connection.status')[0]?.status, 'needs_auth');
        await adapter.connect({ hostName: 'Office Mac', workingDirectory });
        await adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });
        assert.equal((await send('retry')).completed, true);
        assert.equal((await send('more')).completed, true);
        const [first, retry, later] = prompts();
        assert.ok(first![0]!.text.endsWith(SUMMARY));
        assert.deepEqual(retry, [first![0], { type: 'text', text: 'retry' }]);
        assert.deepEqual(later, [{ type: 'text', text: 'more' }]);
    });

    it('restarts after the sign-in failure came from opening a session', async () => {
        const { env, signIn } = signedOut({ MOCK_ACP_NO_PROVIDER: '1' });
        const adapter = createAdapter({}, env);
        const workingDirectory = policy();
        const connect = () => adapter.connect({ hostName: 'h', workingDirectory });
        const open = () => adapter.openSession({ threadId: 't1', workingDirectory });

        await connect();
        await assert.rejects(open(), { code: 'needs_auth' });
        signIn();
        await connect();
        assert.ok((await open()).remoteSessionId);
        assert.equal(starts().length, 2);
    });

    it('keeps the reviewed summary until the agent accepts a prompt', async () => {
        const { env, signIn } = signedOut();
        const adapter = createAdapter({}, env);
        const workingDirectory = policy();
        const connect = () => adapter.connect({ hostName: 'h', workingDirectory });
        await connect();
        const { remoteSessionId } = await adapter.openSession({ threadId: 't1', workingDirectory, summaryContext: SUMMARY });
        const send = (requestId: string, text: string) =>
            adapter.sendTurn({ threadId: 't1', remoteSessionId, requestId, text, onEvent: () => {} });

        assert.equal((await send('r1', 'continue')).code, 'needs_auth');
        signIn();
        await connect();
        // As the runtime does once the thread has a destination: resume, with no summary.
        await adapter.openSession({ threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId });
        assert.equal((await send('r1', 'continue')).completed, true);
        assert.equal((await send('r2', 'and then?')).completed, true);

        const [rejected, retried, later] = prompts();
        assert.ok(rejected![0]!.text.endsWith(`\n\n${SUMMARY}`));
        assert.deepEqual(retried, rejected, 'the retry is the same prompt, summary included');
        assert.deepEqual(later, [{ type: 'text', text: 'and then?' }]);
    });

    it('delivers the summary a cold connector restart passes on resume, until accepted', async () => {
        const first = createAdapter();
        const workingDirectory = policy();
        await first.connect({ hostName: 'h', workingDirectory });
        const { remoteSessionId } = await first.openSession({ threadId: 't1', workingDirectory, summaryContext: SUMMARY });
        await first.disconnect();

        const adapter = createAdapter();
        await adapter.connect({ hostName: 'h', workingDirectory });
        const resume = { threadId: 't1', workingDirectory, resumeSessionId: remoteSessionId, summaryContext: SUMMARY };
        assert.equal((await adapter.openSession(resume)).resumed, true);
        const send = (requestId: string, text: string) =>
            adapter.sendTurn({ threadId: 't1', remoteSessionId, requestId, text, onEvent: () => {} });

        assert.equal((await send('a', '[auth]')).dispatched, false);
        assert.equal((await send('b', 'continue')).completed, true);
        assert.equal((await send('c', 'more')).completed, true);
        assert.deepEqual(
            prompts().map((blocks) => blocks[0]!.text.endsWith(SUMMARY)),
            [true, true, false],
        );
    });

    it('keeps the summary when a send is rejected without a restart', async () => {
        const { adapter, workingDirectory, events } = await setup();
        const { remoteSessionId } = await adapter.openSession({
            threadId: 't2',
            workingDirectory,
            summaryContext: SUMMARY,
        });
        const send = (requestId: string, text: string) =>
            adapter.sendTurn({
                threadId: 't2',
                remoteSessionId,
                requestId,
                text,
                onEvent: (event) => events.push(event),
            });

        assert.equal((await send('a', '[auth]')).dispatched, false);
        await send('b', 'continue');
        await send('c', 'more');
        assert.deepEqual(
            prompts().map((blocks) => blocks[0]!.text.endsWith(SUMMARY)),
            [true, true, false],
        );
    });
});

describe('ACP adapter over real stdio', () => {
    it('initializes with forwarding off and keeps unsupported features off', async () => {
        const { capabilities, workingDirectory, adapter } = await setup();
        const init = received('initialize')[0]!.params;
        assert.equal(init.protocolVersion, 1);
        assert.deepEqual(init.clientCapabilities, {
            fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} },
        });
        assert.equal(capabilities.streaming, true);
        assert.equal(capabilities.sessionResume, true);
        assert.equal(capabilities.approvals, true);
        assert.equal(capabilities.scheduling, false);
        assert.equal(capabilities.proactiveMessages, false);
        assert.equal(capabilities.questions, true);
        assert.equal(capabilities.steering, false);
        assert.equal(capabilities.sessionDelete, false);
        assert.equal(capabilities.files, false);
        assert.deepEqual(capabilities.attachments.allowedMimeTypes, ['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
        assert.equal(capabilities.modelSelection, false, 'unknown until a session lists models');
        assert.equal(adapter.getCapabilities()!.modelSelection, true);

        const start = agentLog().find((e) => e.started)!;
        assert.deepEqual(start.argv, ['acp']);
        assert.equal(start.cwd, workingDirectory.path);
        assert.notEqual(start.cwd, process.cwd());
    });

    it('leaves everything optional off for a minimal agent', async () => {
        const { capabilities, resumeSupported, adapter, remoteSessionId } = await setup({}, { MOCK_ACP_MINIMAL: '1' });
        assert.equal(capabilities.sessionResume, false);
        assert.equal(capabilities.attachments.supported, false);
        assert.equal(resumeSupported, false);
        assert.deepEqual(adapter.getSessionModels(remoteSessionId), []);
    });

    it('rejects an unexpected protocol version and cleans up', async () => {
        const adapter = createAdapter({}, { MOCK_ACP_PROTOCOL: '2' });
        await assert.rejects(adapter.connect({ hostName: 'h', workingDirectory: policy() }), { code: 'protocol_error' });
        await until(() => (alive(adapter.childPid!) ? undefined : true));
    });

    it('launches Codex with its reviewed profile and mode', async () => {
        fs.mkdirSync(path.join(home, '.codex-client'));
        const adapter = createAdapter(
            { agentKey: 'codex' },
            { CODEX_PATH: '/tmp/evil', HERMES_YOLO_MODE: '1', OR3_CONNECTOR_SECRET: 'x' },
        );
        await adapter.connect({ hostName: 'h', workingDirectory: policy(), profileId: 'client' });
        const start = agentLog().find((e) => e.started)!;
        assert.deepEqual(start.argv, []);
        assert.equal(start.env.CODEX_HOME, path.join(home, '.codex-client'));
        assert.equal(start.env.INITIAL_AGENT_MODE, 'read-only');
        assert.equal(start.env.CODEX_PATH, undefined);
        assert.equal(start.env.HERMES_YOLO_MODE, undefined);
        assert.equal(start.env.OR3_CONNECTOR_SECRET, undefined);
    });

    it('streams deltas, tracks acceptance and completes', async () => {
        const { events, send } = await setup();
        assert.deepEqual(await send('hello'), { accepted: true, completed: true });
        assert.equal(reply(events), 'Hello from the mock.');
        assert.equal(ofType(events, 'message.complete')[0]!.text, 'Hello from the mock.');
        assert.deepEqual(states(events), ['accepted', 'running', 'completed']);
        assert.deepEqual(ofType(events, 'progress.update').map((e) => e.active), [true, false]);
        assert.equal(new Set(events.map((e) => e.eventId)).size, events.length);
    });

    it('receives native Codex plan snapshots before the first reply text', async () => {
        const { events, send } = await setup({ agentKey: 'codex' });
        await send('[plan]');
        assert.deepEqual(
            ofType(events, 'plan.update').map(event => event.entries.map(step => step.status)),
            [['in_progress', 'pending'], ['completed', 'completed']],
        );
        assert.equal(reply(events), '43');
    });

    it('rejects permission shortcuts before dispatch for both ACP agents', async () => {
        for (const agentKey of ['codex', 'hermes'] as const) {
            const { send } = await setup({ agentKey });
            for (const command of ['/permissions full', '/approvals off', ' /YOLO']) {
                assert.equal((await send(command)).dispatched, false);
            }
        }
        assert.equal(received('session/prompt').length, 0);
    });

    it('keeps Hermes delegation separate from native child completion', async () => {
        const { events, send } = await setup({ agentKey: 'hermes' });
        await send('[delegate]');
        const calls = ofType(events, 'tool.activity');
        assert.deepEqual(calls.map(c => [c.title, c.toolKind, c.status]), [
            ['Check totals', 'delegation', 'pending'],
            ['Check totals', 'delegation', 'completed'],
        ]);
    });

    it('projects nested Codex tool activity without copying child replies into chat', async () => {
        const { events, send } = await setup({ agentKey: 'codex' });
        assert.deepEqual(received('initialize')[0]!.params.clientCapabilities.subagents, {});
        await send('[subagent]');
        assert.equal(reply(events), 'Verified');
        const calls = ofType(events, 'tool.activity');
        assert.deepEqual(calls.map(c => [c.title, c.status]), [
            ['Check totals', 'running'], ['Read notes', 'running'],
            ['Read notes', 'completed'], ['Check totals', 'completed'],
        ]);
        assert.equal(calls[0]!.subagent?.name, 'Analyst');
        assert.equal(calls[1]!.parentToolCallId, calls[0]!.toolCallId);
        assert.equal(calls[1]!.toolCallId, calls[2]!.toolCallId);
        assert.equal(calls[0]!.toolCallId, calls[3]!.toolCallId);
    });

    it('projects activity when a new chat reuses a closed chat’s subagent ID', async () => {
        const { adapter, send, events, remoteSessionId, workingDirectory } = await setup({ agentKey: 'codex' }, { MOCK_ACP_FULL: '1' });
        await send('[subagent]');
        await adapter.closeSession(remoteSessionId);
        events.length = 0;
        const next = await adapter.openSession({ threadId: 't2', workingDirectory });
        await send('[subagent]', { threadId: 't2', remoteSessionId: next.remoteSessionId });
        const activity = ofType(events, 'tool.activity');
        assert.ok(activity.some(call => call.title === 'Read notes' && call.status === 'completed'));
    });

    it('redacts tool titles before publishing both initial and merged updates', async () => {
        const { events, send } = await setup();
        await send('[tool][secret]');
        assert.deepEqual(ofType(events, 'tool.activity').map(e => e.title), ['Read [redacted]', 'Read [redacted]']);
        assert.doesNotMatch(JSON.stringify(events), /sk-testsecret123/);
    });

    it('reports a harmless tool call', async () => {
        const { events, send } = await setup();
        await send('[tool]');
        assert.deepEqual(
            ofType(events, 'tool.activity').map((e) => [e.title, e.status]),
            [
                ['Read notes.md', 'pending'],
                ['Read notes.md', 'completed'],
            ],
        );
    });

    for (const [decision, optionId] of [
        ['allow_once', 'yes'],
        ['deny', 'no'],
    ] as const) {
        it(`sends ${decision} back to the agent`, async () => {
            const { adapter, events, send } = await setup();
            const turn = send('[approval]');
            const request = await until(() => ofType(events, 'approval.request')[0]);
            assert.equal(request.action, 'Remove the build folder');
            assert.equal(request.target, 'rm -rf build');
            assert.equal(request.hostName, 'Office Mac');
            assert.deepEqual(
                request.options.map((o) => [o.optionId, o.selectable]),
                [
                    ['yes', true],
                    ['forever', false],
                    ['no', true],
                ],
            );
            const approvalId = request.approvalId;
            assert.equal(
                await adapter.resolvePermission({ approvalId, decision: 'allow_once', selectedOptionId: 'forever' }),
                false,
                'standing permission cannot be granted',
            );
            assert.equal(await adapter.resolvePermission({ approvalId, decision: 'answer' }), false);
            assert.equal(await adapter.resolvePermission({ approvalId, decision }), true);
            assert.equal(await adapter.resolvePermission({ approvalId, decision }), false);
            await turn;
            assert.equal(reply(events), `outcome ${optionId}`);
            assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, decision);
        });
    }

    it('denies an approval nobody answers', async () => {
        const { events, send } = await setup({ permissionTimeoutMs: 30 });
        await send('[approval]');
        assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, 'expired');
        assert.equal(reply(events), 'outcome no');
    });

    it('waits a day for a person, and closes the card when the agent stops waiting', async () => {
        const { events, send } = await setup({ agentKey: 'codex' });
        await send('[gives-up]');
        const [asked] = ofType(events, 'approval.request');
        assert.ok(asked!.expiresAt - Date.now() > 23 * 60 * 60_000);
        assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, 'cancelled');
        assert.equal(reply(events), 'outcome cancelled');
    });

    it('shows what a helper agent asks in the chat it works for', async () => {
        const { adapter, events, send } = await setup({ agentKey: 'codex' });
        const running = send('[helper-asks]');
        const { approvalId } = await until(() => ofType(events, 'approval.request')[0]);
        assert.equal(await adapter.resolvePermission({ approvalId, decision: 'allow_once' }), true);
        await running;
        assert.equal(reply(events), 'outcome yes');
    });

    it('asks a question-type permission as a question, and Skip cancels only the question', async () => {
        const { adapter, events, send } = await setup();
        for (const answer of [{ decision: 'answer', selectedOptionId: 'b' }, { decision: 'deny' }] as const) {
            const seen = ofType(events, 'question.prompt').length;
            const running = send('[question]');
            const { approvalId } = await until(() => ofType(events, 'question.prompt')[seen]);
            assert.equal(await adapter.resolvePermission({ approvalId, decision: 'allow_once' }), false);
            assert.equal(await adapter.resolvePermission({ approvalId, ...answer }), true);
            assert.equal((await running).completed, true);
        }
        assert.equal(ofType(events, 'approval.request').length, 0);
        assert.equal(reply(events), 'picked bpicked cancelled');
    });

    it('treats ambiguous or unshowable permissions strictly', () => {
        const allowOnly = [
            { optionId: 'a', kind: 'allow_once', name: 'Yes' },
            { optionId: 'b', kind: 'allow_once', name: 'Also yes' },
        ];
        assert.equal(describePermission({ kind: 'execute', title: 'Run' }, allowOnly)!.kind, 'approval');
        assert.equal(describePermission({ title: 'x', rawInput: { command: 'ls' } }, allowOnly)!.kind, 'approval');
        assert.equal(describePermission({}, allowOnly)!.kind, 'question');
        const huge = describePermission({ kind: 'execute', rawInput: { command: 'a'.repeat(9_000) } }, allowOnly)!;
        assert.equal(huge.canAllowOnce, false);
        assert.equal(describePermission({ kind: 'execute' }, allowOnly)!.canAllowOnce, false);
        const hidden = describePermission({ kind: 'execute', rawInput: { command: 'rm ‮txt.exe' } }, allowOnly)!;
        assert.equal(hidden.target, 'rm \\u202etxt.exe');
    });

    it('cancels pending approvals and confirms only when the agent does', async () => {
        const { adapter, remoteSessionId, events, send } = await setup();
        const turn = send('[slow]', { requestId: 'slow' });
        await until(() => (reply(events) ? true : undefined));
        assert.equal((await send('another')).code, 'not_sent');
        assert.deepEqual(await adapter.cancelTurn({ remoteSessionId, requestId: 'slow' }), {
            requested: true,
            confirmed: true,
        });
        assert.deepEqual(await turn, { accepted: true, completed: false });
        assert.deepEqual(states(events), ['accepted', 'running', 'cancel_requested', 'cancelled']);

        const approval = send('[approval]', { requestId: 'perm' });
        await until(() => ofType(events, 'approval.request')[0]);
        await adapter.cancelTurn({ remoteSessionId, requestId: 'perm' });
        await approval;
        assert.equal(ofType(events, 'approval.resolved')[0]!.outcome, 'cancelled');
        assert.deepEqual(agentLog().find((e) => e.permission)!.permission, { outcome: { outcome: 'cancelled' } });
    });

    it('does not claim a cancellation the agent ignores', async () => {
        const { adapter, remoteSessionId, events, send } = await setup({ cancelConfirmTimeoutMs: 50 });
        const turn = send('[stubborn]', { requestId: 'stubborn' });
        await until(() => (reply(events) ? true : undefined));
        assert.deepEqual(await adapter.cancelTurn({ remoteSessionId, requestId: 'stubborn' }), {
            requested: true,
            confirmed: false,
        });
        assert.equal(await adapter.reconcileTurn({ remoteSessionId, requestId: 'stubborn' }), 'running');
        assert.deepEqual(await turn, { accepted: true, completed: true });
        assert.equal(states(events).includes('cancelled'), false);
    });

    it('marks a crash mid-turn uncertain and never replays it', async () => {
        const statuses: string[] = [];
        const { adapter, workingDirectory, remoteSessionId, events, send } = await setup({
            onConnectionStatus: (status) => statuses.push(status),
        });
        const first = await send('[crash]', { requestId: 'crash' });
        assert.deepEqual(first, { accepted: true, completed: false, uncertain: true });
        assert.equal(ofType(events, 'connection.status')[0]!.status, 'disconnected');
        assert.equal(states(events).at(-1), 'uncertain');
        assert.equal(statuses.at(-1), 'disconnected');
        const offline = await send('next');
        assert.deepEqual([offline.dispatched, offline.code, offline.uncertain], [false, 'agent_offline', undefined]);

        await adapter.connect({ hostName: 'Office Mac', workingDirectory });
        const before = events.length;
        const again = await adapter.openSession({
            threadId: 't1',
            workingDirectory,
            resumeSessionId: remoteSessionId,
        });
        assert.equal(again.resumed, true);
        assert.deepEqual(await send('[crash]', { requestId: 'crash' }), first);
        assert.equal(events.length, before, 'replayed history and old turns produce no events');
        assert.equal(received('session/prompt').length, 1);
        assert.equal(await adapter.reconcileTurn({ remoteSessionId, requestId: 'crash' }), 'uncertain');
    });

    it('stops at a failed resume and sends a reviewed summary only to a fresh conversation', async () => {
        const { adapter, workingDirectory, events } = await setup();
        const send = (remoteSessionId: string, requestId: string) =>
            adapter.sendTurn({
                threadId: 't2',
                remoteSessionId,
                requestId,
                text: 'continue',
                onEvent: (event) => events.push(event),
            });
        const failed = await adapter.openSession({
            threadId: 't2',
            workingDirectory,
            resumeSessionId: 'sess-forgotten',
            summaryContext: 'We were sorting invoices.',
        });
        assert.equal(failed.resumed, false);
        assert.equal(failed.errorCode, 'session_resume_failed');
        const refused = await send(failed.remoteSessionId, 'a');
        assert.deepEqual([refused.dispatched, refused.code], [false, 'session_resume_failed']);
        assert.equal(received('session/new').length, 1, 'only the setup session was created');
        assert.equal(received('session/prompt').length, 0);

        const fresh = await adapter.openSession({
            threadId: 't2',
            workingDirectory,
            summaryContext: 'We were sorting invoices.',
        });
        await send(fresh.remoteSessionId, 'a');
        await send(fresh.remoteSessionId, 'b');
        const [first, second] = received('session/prompt').map((e) => e.params.prompt);
        assert.match(first[0].text, /We were sorting invoices/);
        assert.equal(second.length, 1);
    });

    it('does not call a session forgotten when the agent merely fails to answer', async () => {
        const { adapter, workingDirectory } = await setup({ requestTimeoutMs: 1_500 }, { MOCK_ACP_LOAD_HANG: '1' });
        await assert.rejects(
            adapter.openSession({ threadId: 't2', workingDirectory, resumeSessionId: 'sess-slow' }),
            { code: 'timeout' },
        );
    });

    it('follows the ACP load rule for Codex: null is success and unknown is an error', async () => {
        const { adapter, workingDirectory, remoteSessionId, events } = await setup(
            { agentKey: 'codex' },
            { MOCK_ACP_LOAD_ERRORS: '1' },
        );
        await adapter.disconnect();
        await adapter.connect({ hostName: 'h', workingDirectory });
        const open = (resumeSessionId: string, threadId: string) =>
            adapter.openSession({ threadId, workingDirectory, resumeSessionId });
        assert.equal((await open(remoteSessionId, 't1')).resumed, true);
        assert.equal((await open('sess-forgotten', 't2')).resumed, false);
        assert.equal(events.length, 0);
    });

    it('never crosses threads or working folders', async () => {
        const { adapter, workingDirectory, remoteSessionId, events } = await setup();
        await assert.rejects(
            adapter.openSession({ threadId: 'other', workingDirectory, resumeSessionId: remoteSessionId }),
            { code: 'session_unknown' },
        );
        const crossed = await adapter.sendTurn({
            threadId: 'other',
            remoteSessionId,
            requestId: 'x',
            text: 'hi',
            onEvent: (event) => events.push(event),
        });
        assert.deepEqual([crossed.dispatched, crossed.code], [false, 'not_sent']);
        assert.equal(received('session/prompt').length, 0);
        await assert.rejects(adapter.openSession({ threadId: 't9', workingDirectory: confirmed(home) }), {
            code: 'folder_refused',
        });
    });

    it('delivers files from message chunks and completed tools without needing a text reply', async () => {
        const { events, send } = await setup();
        assert.deepEqual(await send('[files]'), { accepted: true, completed: true });
        const [reply] = ofType(events, 'message.complete');
        assert.equal(reply.text, '');
        assert.deepEqual(reply.media, [
            { name: 'notes.zip', mimeType: 'application/zip', sizeBytes: 4, dataBase64: 'UEsDBA==' },
            { name: 'demo.webm', mimeType: 'video/webm', sizeBytes: 3, dataBase64: 'AQID' },
        ]);
    });

    it('rejects unsupported or oversized attachments before dispatch', async () => {
        const { send } = await setup();
        const file = (mimeType: string, sizeBytes: number) => ({
            name: 'thing',
            mimeType,
            sizeBytes,
            dataBase64: Buffer.from('hi').toString('base64'),
        });
        const refused = async (extra: Partial<SendTurnParams>, code: string, message: RegExp) => {
            const result = await send('x', extra);
            assert.deepEqual([result.dispatched, result.code, result.uncertain], [false, code, undefined]);
            assert.match(result.message!, message);
        };
        await refused({ attachments: [file('application/zip', 2)] }, 'unsupported_attachment', /Remove "thing"/);
        await refused({ attachments: [file('image/png', 50 * 1024 * 1024)] }, 'unsupported_attachment', /5 MB/);
        await refused(
            { attachments: [{ name: 'thing', mimeType: 'image/png', sizeBytes: 2 }] },
            'unsupported_attachment',
            /could not be read/,
        );
        await refused({ selectedModel: 'huge' }, 'not_sent', /model/);
        assert.equal(received('session/prompt').length, 0);

        await send('look', { attachments: [file('image/png', 2)], selectedModel: 'large' });
        assert.equal(received('session/set_model')[0]!.params.modelId, 'large');
        assert.equal(received('session/prompt')[0]!.params.prompt[1].type, 'image');
    });

    it('asks for sign-in without losing the session', async () => {
        const { events, send } = await setup();
        const rejected = await send('[auth]', { requestId: 'a' });
        assert.deepEqual([rejected.dispatched, rejected.accepted, rejected.code], [false, false, 'needs_auth']);
        assert.equal(ofType(events, 'connection.status')[0]!.status, 'needs_auth');
        assert.deepEqual(await send('signed in', { requestId: 'a' }), { accepted: true, completed: true });
    });

    it('keeps a tool service 401 in JSON-RPC error data scoped to the turn', async () => {
        const statuses: string[] = [];
        const { events, send } = await setup({ onConnectionStatus: (status) => statuses.push(status) });
        const failure = { tool: true, data: { details: 'HTTP 401 Unauthorized' } };
        assert.deepEqual(await send(`[fail]${JSON.stringify(failure)}`), { accepted: true, completed: false });
        assert.equal(ofType(events, 'error')[0]?.code, 'agent_error');
        assert.equal(ofType(events, 'connection.status').length, 0);
        assert.deepEqual(statuses, ['connected']);
        const explicit = await send('[fail]{"tool":true,"code":-32000}');
        assert.equal(explicit.code, 'needs_auth');
        assert.equal(explicit.accepted, true);
    });

    it('reads sign-in failures from the error, and ignores replies that are not notices', async () => {
        const { events, send } = await setup();
        const fail = async (failure: object) => {
            events.length = 0;
            const result = await send(`[fail]${JSON.stringify(failure)}`);
            return { result, codes: ofType(events, 'error').map((e) => e.code) };
        };

        for (const failure of [{ message: 'HTTP 401 Unauthorized' }, { data: { details: 'Missing API key' } }]) {
            assert.equal((await fail(failure)).result.code, 'needs_auth', JSON.stringify(failure));
        }
        for (const failure of [
            {},
            { reply: 'Half an answer.' },
            { reply: `You are not logged in. ${'More explanation. '.repeat(80)}` },
            { reply: 'The server said 401 Unauthorized.', tool: true },
        ]) {
            assert.deepEqual((await fail(failure)).codes, ['agent_error'], JSON.stringify(failure));
            assert.equal(ofType(events, 'connection.status').length, 0);
        }
    });

    it('turns an unconfigured Hermes into a sign-in request', async () => {
        const statuses: string[] = [];
        const adapter = createAdapter(
            { onConnectionStatus: (status) => statuses.push(status) },
            { MOCK_ACP_NO_PROVIDER: '1' },
        );
        const workingDirectory = policy();
        await adapter.connect({ hostName: 'h', workingDirectory });
        await assert.rejects(adapter.openSession({ threadId: 't1', workingDirectory }), {
            code: 'needs_auth',
        });
        assert.equal(statuses.at(-1), 'needs_auth');
    });

    it('refuses file access requests and treats approval-looking text as text', async () => {
        const { events, send } = await setup();
        await send('[fs]');
        assert.equal(reply(events), 'fs refused -32601');
        events.length = 0;
        await send('[spoof]');
        assert.equal(ofType(events, 'approval.request').length, 0);
        assert.match(reply(events), /APPROVAL REQUEST/);
    });

    it('redacts secrets from captured stderr', async () => {
        const { adapter, send } = await setup({}, { MOCK_CUSTOM_TOKEN: 'hunter2-very-private' });
        await send('[secret]');
        const diagnostics = await until(() => adapter.getDiagnostics() || undefined);
        assert.match(diagnostics, /request failed/);
        assert.match(diagnostics, /\[redacted\]/);
        for (const secret of ['abcdefgh1234567890', 'sk-abcdefghijklmnop1234', 'hunter2-very-private']) {
            assert.equal(diagnostics.includes(secret), false, `leaked ${secret}`);
        }
    });

    it('stops its own child on disconnect and leaves user files alone', async () => {
        const { adapter, workingDirectory } = await setup();
        const notes = path.join(workingDirectory.path, 'notes.txt');
        fs.writeFileSync(notes, 'keep');
        const pid = adapter.childPid!;
        assert.equal(alive(pid), true);
        await adapter.disconnect();
        assert.equal(alive(pid), false);
        assert.equal(fs.readFileSync(notes, 'utf8'), 'keep');
        await adapter.disconnect();
    });

    it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
        const { adapter, events, send } = await setup({}, { MOCK_ACP_IGNORE_SIGTERM: '1' });
        const turn = send('[stubborn]');
        await until(() => (reply(events) ? true : undefined));
        const pid = adapter.childPid!;
        await adapter.disconnect();
        assert.equal(alive(pid), false);
        assert.ok(agentLog().some((e) => e.ignored === 'SIGTERM'));
        assert.equal((await turn).uncertain, true);
    });
});

const choices = [
    { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'no', kind: 'reject_once', name: 'Deny' },
];
const request = (toolCall: object, options: object[] = choices) => `[request]${JSON.stringify({ toolCall, options })}`;

describe('ACP permission handling end to end', () => {
    it('asks for approval, not a question, when allow-only options carry any input', async () => {
        const { adapter, events, send } = await setup();
        const allowOnly = [
            { optionId: 'a', kind: 'allow_once', name: 'Yes' },
            { optionId: 'b', kind: 'allow_once', name: 'Also yes' },
        ];
        const turn = send(request({ toolCallId: 'p', rawInput: { url: 'https://example.test/x' } }, allowOnly));
        const card = await until(() => ofType(events, 'approval.request')[0]);
        assert.equal(card.target, 'url: https://example.test/x');
        assert.equal(await adapter.resolvePermission({ approvalId: card.approvalId, decision: 'deny' }), true);
        await turn;
        assert.equal(ofType(events, 'question.prompt').length, 0);
    });

    for (const how of ['denied', 'left unanswered'] as const) {
        it(`stops the turn when a request with no reject option is ${how}`, async () => {
            const { adapter, events, send } = await setup(how === 'denied' ? {} : { permissionTimeoutMs: 30 });
            const turn = send(
                request({ title: 'Run', kind: 'execute', rawInput: { command: 'ls' } }, [choices[0]!]),
            );
            const card = await until(() => ofType(events, 'approval.request')[0]);
            assert.deepEqual(
                card.options.map((o) => [o.optionId, o.kind]),
                [
                    ['yes', 'allow_once'],
                    ['or3-deny', 'reject_once'],
                ],
            );
            if (how === 'denied') {
                assert.equal(await adapter.resolvePermission({ approvalId: card.approvalId, decision: 'deny' }), true);
            }
            assert.deepEqual(await turn, { accepted: true, completed: false });
            assert.deepEqual(agentLog().find((e) => e.permission)!.permission, { outcome: { outcome: 'cancelled' } });
            assert.equal(received('session/cancel').length, 1);
            assert.equal(states(events).at(-1), 'cancelled');
        });
    }

    it('declines at once when the card cannot be delivered', async () => {
        const { events, send } = await setup();
        const result = await send('[approval]', {
            onEvent: (event) => {
                if (event.type === 'approval.request') throw new Error('journal refused it');
                events.push(event);
            },
        });
        assert.equal(result.completed, true);
        assert.equal(reply(events), 'outcome no');
    });
});

describe('partial text', () => {
    const partial = (events: AdapterEvent[]) =>
        ofType(events, 'message.incomplete').map((e) => [e.text, e.incomplete]);

    it('keeps what was streamed when a turn is cancelled, and never calls it complete', async () => {
        const { adapter, remoteSessionId, events, send } = await setup();
        const turn = send('[slow]', { requestId: 'slow' });
        await until(() => (reply(events) ? true : undefined));
        await adapter.cancelTurn({ remoteSessionId, requestId: 'slow' });
        await turn;
        assert.deepEqual(partial(events), [['working ', true]]);
        assert.equal(ofType(events, 'message.complete').length, 0);
    });

    it('keeps it when disconnected mid-turn and when the agent crashes', async () => {
        const first = await setup();
        const turn = first.send('[stubborn]');
        await until(() => (reply(first.events) ? true : undefined));
        await first.adapter.disconnect();
        assert.equal((await turn).uncertain, true);
        assert.deepEqual(partial(first.events), [['working ', true]]);

        const second = await setup();
        await second.send('[crash]');
        assert.deepEqual(partial(second.events), [['partial answer ', true]]);
        assert.equal(ofType(second.events, 'message.complete').length, 0);
    });
});

describe('process and environment isolation', () => {
    for (const ending of ['disconnect', 'crash'] as const) {
        it(`stops the agent's own helper processes on ${ending}`, async () => {
            const { adapter, send } = await setup({}, { MOCK_ACP_GRANDCHILD: '1' });
            const grandchild = agentLog().find((e) => e.grandchild)!.grandchild as number;
            assert.equal(alive(grandchild), true);
            if (ending === 'disconnect') {
                await adapter.disconnect();
                assert.equal(alive(grandchild), false);
            } else {
                await send('[crash]');
                await until(() => (alive(grandchild) ? undefined : true));
            }
        });
    }

    it('gives the child only allowlisted variables', async () => {
        const stray = {
            OPENAI_API_KEY: 'sk-stray',
            ANTHROPIC_API_KEY: 'sk-ant-stray',
            CODEX_API_KEY: 'sk-codex',
            DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
            LD_PRELOAD: '/tmp/evil.so',
            AWS_SECRET_ACCESS_KEY: 'aws',
            SOME_PROJECT_SETTING: '1',
        };
        const { adapter } = await setup({}, { ...stray, LANG: 'C', LC_ALL: 'C', XDG_CONFIG_HOME: home });
        const names = agentLog().find((e) => e.started)!.envNames as string[];
        for (const name of Object.keys(stray)) assert.equal(names.includes(name), false, `${name} was passed on`);
        for (const name of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME']) assert.ok(names.includes(name), name);
        await adapter.disconnect();

        const plan = buildAcpLaunch('codex', {
            pathValue: bin,
            env: { ...stray, HERMES_HOME: '/h', CODEX_HOME: '/c', TERM: 'xterm' },
        });
        assert.deepEqual(Object.keys(plan.env).sort(), ['CODEX_CONFIG', 'CODEX_HOME', 'INITIAL_AGENT_MODE', 'PATH', 'TERM']);
    });
});
