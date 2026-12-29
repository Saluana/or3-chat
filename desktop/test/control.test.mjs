import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { AcpAdapter } from '../../packages/agent-connector/src/adapters/acp/acp-client.ts';
import { useAgentSearchPath } from '../../packages/agent-connector/src/catalog/agent-path.ts';
import { findExecutable } from '../../packages/agent-connector/src/catalog/executables.ts';
import {
    createWorkingDirectoryPolicy,
    evaluateWorkingDirectory,
} from '../../packages/agent-connector/src/catalog/working-directory.ts';
import { markFormat, prepareData } from '../../packages/agent-connector/src/control/data.ts';
import { listenDesktop } from '../../packages/agent-connector/src/control/socket.ts';
import { AgentApi } from '../../packages/agent-connector/src/server/agent-api.ts';
import { JournalStore } from '../../packages/agent-connector/src/storage/index.ts';
import { installMock } from '../../packages/agent-connector/test/acp/fixtures/install-mock.ts';

function directory(t) {
    const root = mkdtempSync(join(tmpdir(), 'or3-shell-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

test('a manually installed Codex adapter starts with a private default home only', async (t) => {
    const homeDir = directory(t);
    const bin = join(homeDir, 'bin');
    mkdirSync(bin);
    const log = join(homeDir, 'adapter.jsonl');
    installMock(bin, { MOCK_ACP_LOG: log });
    const adapter = new AcpAdapter({ agentKey: 'codex', homeDir, pathOverride: bin, env: {} });
    const workingDirectory = createWorkingDirectoryPolicy(
        evaluateWorkingDirectory(undefined, undefined, { homeDir }),
    );
    const connect = (profileId) => adapter.connect({ hostName: 'Test', workingDirectory, profileId });
    try {
        await assert.rejects(connect('missing'), { code: 'unreviewed_agent' });
        assert.equal(existsSync(join(homeDir, '.codex-missing')), false);
        assert.equal(existsSync(join(homeDir, '.codex')), false);
        await connect('default');
        const start = JSON.parse(readFileSync(log, 'utf8').split('\n')[0]);
        assert.equal(start.env.CODEX_HOME, join(homeDir, '.codex'));
        const home = lstatSync(start.env.CODEX_HOME);
        assert.ok(home.isDirectory());
        assert.equal(home.mode & 0o777, 0o700);
    } finally {
        await adapter.disconnect();
    }
});

test('first upgrade takes a restorable private snapshot, subsequent launches skip it', (t) => {
    const root = directory(t);
    const dir = join(root, 'data');
    const old = new JournalStore(dir);
    const id = old.getHostState().hostId;
    old.setPaused(true);
    old.close();
    symlinkSync('/dev/null', join(dir, 'ignored'));
    assert.equal(prepareData(dir), undefined);
    markFormat(dir);
    assert.equal(prepareData(dir), undefined);
    const backups = readdirSync(root).filter((name) => name.startsWith('data.before-upgrade-'));
    assert.equal(backups.length, 1);
    const backup = join(root, backups[0]);
    assert.equal(lstatSync(backup).mode & 0o077, 0);
    assert.ok(!readdirSync(backup).includes('ignored'));
    const restored = new JournalStore(backup);
    try {
        assert.equal(restored.getHostState().hostId, id);
        assert.equal(restored.getHostState().paused, true);
    } finally {
        restored.close();
    }
    // An upgrade that failed and is tried again keeps the first copy. One from last week goes.
    writeFileSync(join(dir, 'desktop-format'), 'older');
    prepareData(dir);
    const copies = () => readdirSync(root).filter((name) => name.startsWith('data.before-upgrade-'));
    assert.deepEqual(copies(), backups);
    const past = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    utimesSync(backup, past, past);
    prepareData(dir);
    assert.equal(copies().length, 2);
    markFormat(dir);
    assert.ok(copies().length === 1 && !existsSync(backup));
    chmodSync(dir, 0o755);
    assert.throws(() => prepareData(dir), /unsafe_data_directory/);
});

test(
    'a desktop request may initiate an install, only the authenticated shell may say yes',
    { timeout: 10000 },
    async (t) => {
        const dir = join(directory(t), 'a'.repeat(120));
        const previous = process.cwd();
        const store = new JournalStore(dir);
        store.claimForeground();
        process.chdir(dir);
        let ran = 0;
        const api = new AgentApi({
            store,
            installers: [
                {
                    agentKey: 'codex',
                    async plan() {
                        return {
                            agentKey: 'codex',
                            kind: 'install',
                            what: 'Test only',
                            from: 'Example',
                            diskBytes: 42000000,
                        };
                    },
                    async install() {
                        ran++;
                    },
                },
            ],
        });
        await api.start();
        const power = [];
        const key = 'a'.repeat(64);
        let stopped = false;
        const close = await listenDesktop(
            api,
            key,
            () => {
                stopped = true;
            },
            {
                power: (state) => power.push(state),
                chatPipe: (origin, thread) => origin === 'https://chat.example.com' && thread === 'chat' ? 15 : undefined,
            },
        );
        try {
            assert.equal(lstatSync('desktop.sock').mode & 0o777, 0o600);
            for (const bad of [
                { type: 'hello', key: 'b'.repeat(64), version: 1 },
                { type: 'power', state: 'awake' },
            ]) {
                const intruder = connect('desktop.sock');
                intruder.write(JSON.stringify(bad) + '\n');
                await once(intruder, 'close');
                assert.equal(stopped, false);
            }
            const peer = connect('desktop.sock');
            const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
            const frames = [];
            const send = (frame) => peer.write(JSON.stringify(frame) + '\n');
            async function read(until) {
                for (;;) {
                    const { value, done } = await lines.next();
                    assert.equal(done, false);
                    const item = JSON.parse(value);
                    frames.push(item);
                    if (until(item)) return item;
                }
            }
            peer.write('{"type":"hel');
            peer.write('lo","key":"' + key + '","version":1}\n');
            await read((m) => m.type === 'hello');
            send({ type: 'subscribe', id: 1, from: 'shell' });
            send({ type: 'subscribe', id: 2, from: 'window' });
            await read((m) => m.id === 2 && m.item.type === 'ready');
            send({ type: 'power', state: 'sleeping' });
            send({ type: 'power', state: 'awake' });
            let id = 10;
            function request(from, method, path, body) {
                send({ type: 'request', id: ++id, from, method, path, body });
                return read((m) => m.type === 'response' && m.id === id);
            }
            assert.equal((await request('window', 'GET', '/api/prompts')).status, 403);
            assert.equal((await request('window', 'GET', '/api/desktop/status')).status, 404);
            const chat = { origin: 'https://chat.example.com', threadId: 'chat' };
            assert.equal((await request('window', 'GET', '/api/desktop/chat-pipe', chat)).status, 404);
            assert.deepEqual((await request('shell', 'GET', '/api/desktop/chat-pipe', chat)).body, { pipe: 15 });
            assert.deepEqual((await request('shell', 'GET', '/api/desktop/chat-pipe', { ...chat, threadId: 'other' })).body, { pipe: null });
            const threads = t.mock.method(store, 'listThreads', () => [{ id: 'chat', bindingId: 'agent', title: 'A\nnew chat' }]);
            const agents = t.mock.method(store, 'listBindings', () => [{ id: 'agent', displayName: 'Pip' }]);
            const turn = t.mock.method(store, 'runningTurn', () => ({ requestId: 'turn', createdAt: 12 }));
            const needs = t.mock.method(store, 'getNeedsYouItems', () => [
                { kind: 'question', id: 'ask', threadId: 'other', title: 'Private text' },
                { kind: 'approval', id: 'allow', threadId: 'chat', title: 'Private action' },
                { kind: 'needs_auth', id: 'account' },
            ]);
            const { body } = await request('shell', 'GET', '/api/desktop/status');
            assert.equal(body.linking, false, 'no menu entry without a relay');
            const label = { agent: 'Pip', title: 'A new chat' };
            assert.deepEqual(body.running, [{ id: 'turn', since: 12, threadId: 'chat', ...label }]);
            assert.deepEqual(body.questions, [
                { id: 'ask', threadId: 'other', kind: 'question' },
                { id: 'allow', threadId: 'chat', kind: 'approval', ...label },
            ]);
            assert.deepEqual(body.finished, []);
            const snapshot = async () => (await request('shell', 'GET', '/api/desktop/status')).body;
            const ended = t.mock.method(store, 'getTurn', () => ({ state: 'completed', createdAt: 12 }));
            turn.mock.mockImplementation(() => undefined);
            assert.deepEqual((await snapshot()).finished, body.running);
            assert.deepEqual((await snapshot()).finished, []);
            turn.mock.mockImplementation(() => ({ requestId: 'new', createdAt: 15 }));
            await snapshot();
            turn.mock.mockImplementation(() => undefined);
            ended.mock.mockImplementation(() => ({ state: 'cancelled' }));
            assert.deepEqual((await snapshot()).finished, []);
            threads.mock.mockImplementation(() => [{ id: 'chat', bindingId: 'agent', muted: true }]);
            const muted = await snapshot();
            assert.equal(muted.questions.length, 2);
            assert.equal(muted.questions[1].muted, true);
            assert.equal(muted.questions[1].id, 'allow');
            for (const method of [threads, agents, turn, needs, ended]) method.mock.restore();
            assert.equal(
                (await request('window', 'POST', '/api/installs', { agentKey: 'codex' })).status,
                200,
            );
            const [prompt] = (await request('shell', 'GET', '/api/prompts')).body.prompts;
            assert.equal(prompt.title, 'Install Test only?');
            assert.equal(prompt.message, 'From Example. Space used: 42 MB.');
            assert.ok(frames.some((m) => m.id === 1 && m.item.what === 'prompts'));
            assert.ok(!frames.some((m) => m.id === 2 && m.item.what === 'prompts'));
            const path = '/api/prompts/' + prompt.id + '/answer';
            assert.equal((await request('window', 'POST', path, { allow: true })).status, 403);
            assert.equal(ran, 0);
            assert.equal((await request('shell', 'POST', path, { allow: true })).status, 200);
            assert.equal(ran, 1);
            assert.deepEqual(power, ['sleeping', 'awake']);
            assert.equal(
                (await request('shell', 'PATCH', '/api/desktop/status', { paused: true })).body.paused,
                true,
            );
            const answer = api.prompts.ask({
                kind: 'allow_device',
                title: 'Test',
                message: '123 456',
                confirm: 'Allow',
                cancel: 'Cancel',
            });
            peer.destroy();
            assert.equal(await answer, false);
            assert.equal(stopped, true);
        } finally {
            await close();
            await api.close();
            store.close();
            process.chdir(previous);
        }
    },
);

test(
    'Finder PATH finds local tools, accepts a noisy shell and bounds a slow one',
    { timeout: 8000 },
    async (t) => {
        const home = directory(t);
        const local = join(home, '.local/bin');
        const extra = join(home, 'custom');
        mkdirSync(local, { recursive: true });
        mkdirSync(extra);
        const program = join(local, 'or3-practice');
        writeFileSync(program, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        const shell = join(home, 'odd-shell');
        writeFileSync(
            shell,
            '#!/bin/sh\necho noise\necho __OR3_PATH__\necho "$HOME/custom:relative"\necho __OR3_END__\n',
            { mode: 0o700 },
        );
        const env = { HOME: home, SHELL: shell, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
        const first = await useAgentSearchPath(env);
        assert.equal(findExecutable('or3-practice', first), program);
        assert.ok(first.split(':').includes(extra));
        assert.ok(!first.split(':').includes('relative'));
        writeFileSync(shell, '#!/bin/sh\nsleep 60\n');
        assert.equal(await useAgentSearchPath(env), first);
        const start = Date.now();
        const slow = await useAgentSearchPath({ HOME: home, SHELL: shell, PATH: '/usr/bin:/bin' });
        assert.equal(findExecutable('or3-practice', slow), program);
        assert.ok(Date.now() - start < 5000);
    },
);
