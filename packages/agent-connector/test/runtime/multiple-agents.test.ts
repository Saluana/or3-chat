/** The normal connector and journal with a stand-in for the owner-only gateway endpoint. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, renameSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openClawChannelSessionKey } from '../../src/adapters/channel/index.ts';
import { parseOpenClawAgents } from '../../src/catalog/detector.ts';
import { AgentApi, ConnectorRuntime, JournalStore, type AgentBinding, type DetectedAgentCard } from '../../src/index.ts';
import { installMock } from '../acp/fixtures/install-mock.ts';
import { owner } from '../core/fixture.ts';
import { sandbox, write } from '../install/helpers.ts';

const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const primary = { id: 'main', primary: true, name: 'Atlas' };
const research = { id: 'research', primary: false, name: 'Researcher', avatar };
const listed = [primary, research, { id: 'books', primary: false }];

async function setup(t: TestContext, profile = 'default') {
    const box = sandbox();
    const { home, bin } = box;
    const root = join(home, profile === 'default' ? '.openclaw' : '.openclaw-' + profile);
    const file = join(root, 'or3-channel', 'peer.json');
    const secret = randomUUID();
    const calls: { operation: string; body: Record<string, string> }[] = [];
    const gateway = { agents: listed, slow: '', wrong: false, status: 200, hang: false, removed: false };
    const server = createServer(async (req, res) => {
        assert.equal(req.headers.authorization, 'Bearer ' + secret);
        assert.equal(req.method, 'POST');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, string>;
        const operation = req.url!.split('/').at(-1)!;
        calls.push({ operation, body });
        const agentId = body.agentId ?? 'main';
        const send = (answer: object) => res.end(JSON.stringify(answer));
        switch (operation) {
            case 'agents':
                assert.deepEqual(body, {});
                if (gateway.hang) return;
                res.statusCode = gateway.status;
                return send({ agents: gateway.agents });
            case 'describe':
                if (gateway.slow === agentId) await delay(100);
                if (gateway.removed) {
                    res.statusCode = 422;
                    return send({ error: { code: 'agent_offline' } });
                }
                return send({
                    identity: { pluginId: 'or3', instanceId: 'test', agentId: gateway.wrong ? 'other' : agentId },
                    capabilities: { proactiveMessages: true, scheduling: false, sessionIsolationMode: 'per-conversation' },
                });
            case 'resolve-session':
                return send({ sessionKey: openClawChannelSessionKey(agentId, body.bindingId, body.conversationId) });
            case 'credential':
            case 'flush':
                return send({});
            case 'reply':
                return send({ status: 'accepted' });
            default:
                return assert.fail(operation);
        }
    });
    t.after(async () => {
        await api.close();
        store.close();
        server.closeAllConnections();
        server.close();
        box.cleanup();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    write(file, JSON.stringify({ url: 'http://127.0.0.1:' + address.port, secret }));
    write(join(bin, 'openclaw'), '#!/bin/sh\nexit 1\n', 0o755);
    write(join(root, 'openclaw.json'), '{"plugins":{"entries":{"or3":{}}}}');
    write(join(root, 'extensions', 'or3', 'openclaw.plugin.json'), '{"channels":["or3"]}');
    const dataDir = join(home, 'connector');
    const detection = { homeDir: home, env: {}, pathOverride: bin };
    let store: JournalStore, runtime: ConnectorRuntime, api: AgentApi, client: ReturnType<AgentApi['connect']>;
    async function start(recoverBindings: boolean) {
        store = new JournalStore({ dataDir, hostName: 'Test' });
        if (!recoverBindings) store.setToggles({ userEnabled: true });
        runtime = new ConnectorRuntime({ store, detection });
        api = new AgentApi({ store, runtime });
        await api.start({ recoverBindings });
        client = api.connect({ kind: 'owner', from: 'window' });
    }
    await start(false);
    const ask = async (path: string, body?: object, method = body ? 'POST' : 'GET') => {
        const result = await client.request({ method, path: '/api/' + path, body });
        assert.equal(result.status, 200, path + ' ' + JSON.stringify(result.body));
        return result.body as { catalog: DetectedAgentCard[]; binding: AgentBinding; thread: { id: string } };
    };
    const connect = async (profileId: string, agentKey = 'openclaw') => (await ask('bindings', { agentKey, profileId })).binding;
    const cards = async (rescan = true) => (await (rescan ? ask('catalog/detect', {}) : ask('state')))
        .catalog.filter(c => c.agentKey === 'openclaw');
    const restart = async () => {
        await api.close();
        store.close();
        await start(true);
    };
    const send = async (binding: AgentBinding, text: string) => {
        const { thread } = await ask('threads', { bindingId: binding.id });
        const { bindingGeneration, hostGeneration } = store.getBinding(owner, binding.id);
        await ask('threads/' + thread.id + '/messages', { text, idempotencyKey: randomUUID(), bindingGeneration, hostGeneration });
        return thread.id;
    };
    return {
        file, home, bin, calls: (operation: string) => calls.filter(c => c.operation === operation).map(c => c.body),
        gateway, cards, ask, connect, restart, send,
        get store() { return store; }, get runtime() { return runtime; }, get api() { return api; },
    };
}

test('only well-formed, unambiguous rosters can expand the catalog, and a bad name or picture is left out', () => {
    assert.deepEqual(parseOpenClawAgents({ agents: listed }), listed);
    for (const agents of [
        [primary, primary], [primary, { ...research, primary: true }], [research, primary], [research, research],
        [{ ...research, primary: 0 }], [null],
        Array.from({ length: 65 }, (_, i) => ({ id: String(i), primary: false })),
        ...['../x', 'Other', 'work/extra', '', 'a'.repeat(65)].map(id => [{ ...research, id }]),
    ]) assert.deepEqual(parseOpenClawAgents({ agents }), []);
    const bare = { id: 'research', primary: false };
    for (const agent of [
        ...[' ', 'x\ny', 'a\u202eb', 'a\u2067b', 'x\u2028y', 'a'.repeat(81), '/private/folder', 'default/research']
            .map(name => ({ ...bare, name })),
        ...['https://example.org', 'file:///private/photo', 'data:image/svg+xml;base64,PHN2Zz4=',
            'data:image/png;base64,PHN2Zz4=', avatar + '?', avatar.replace('png', 'webp'), avatar + 'A'.repeat(65536)]
            .map(avatar => ({ ...bare, avatar })),
        // A newer plugin may say more. It is not passed on.
        { ...bare, profileId: 'evil' },
    ]) assert.deepEqual(parseOpenClawAgents({ agents: [primary, agent], extra: true }), [primary, bare]);
    const dev = { ...bare, name: '👩‍💻 Dev' };
    assert.deepEqual(parseOpenClawAgents({ agents: [dev] }), [dev]);
});

test('404, bad answers and an unsafe peer file leave the original single card. A rescan always asks again', async t => {
    const f = await setup(t);
    f.gateway.status = 404;
    const original = await f.cards();
    assert.equal(original.length, 1);
    assert.equal(original[0].profileId, 'default');
    assert.equal(original[0].agentName, undefined);
    f.gateway.status = 200;
    assert.deepEqual(await f.cards(false), original);
    assert.equal(f.calls('agents').length, 1);
    f.gateway.agents = [primary, research, research];
    assert.deepEqual(await f.cards(), original);
    f.gateway.agents = [primary];
    assert.equal((await f.cards())[0].agentName, 'Atlas');
    assert.equal((await f.connect('default')).displayName, 'OpenClaw');
    if (process.platform !== 'win32') {
        // Nothing is sent to it, and what was known stays.
        chmodSync(f.file, 0o644);
        assert.equal((await f.cards())[0].agentName, 'Atlas');
    }
    assert.equal(f.calls('agents').length, 3);
});

test('an OpenClaw that stops keeps the agents it had, and connected ones even after a restart', async t => {
    const f = await setup(t);
    const ids = async () => (await f.cards()).map(c => [c.profileId, c.agentName]);
    const all = [['default', 'Atlas'], ['default/research', 'Researcher'], ['default/books', undefined]];
    assert.deepEqual(await ids(), all);
    await f.connect('default/research');
    renameSync(f.file, f.file + '.gone');
    assert.deepEqual(await ids(), all);
    await assert.rejects(f.connect('default/books'), /agent_offline/);
    await f.restart();
    assert.deepEqual(await ids(), [['default', undefined], ['default/research', 'Researcher']]);
    renameSync(f.file + '.gone', f.file);
    assert.deepEqual(await ids(), all);
});

test('a missing primary is offered only to preserve an existing primary binding', async t => {
    const f = await setup(t, 'work');
    f.gateway.agents = listed.slice(1);
    const ids = async () => (await f.cards()).map(c => c.profileId);
    assert.deepEqual(await ids(), ['work/research', 'work/books']);
    f.gateway.status = 404;
    await f.cards();
    const legacy = await f.connect('work');
    f.gateway.status = 200;
    assert.deepEqual(await ids(), ['work', 'work/research', 'work/books']);
    assert.equal((await f.connect('work/books')).displayName, 'books');
    await f.ask('bindings/' + legacy.id, undefined, 'DELETE');
    assert.deepEqual(await ids(), ['work/research', 'work/books']);
});

test('a mismatch stops before enrollment, including a changed primary and a plugin ignoring agentId', async t => {
    const f = await setup(t);
    f.gateway.wrong = true;
    await assert.rejects(f.connect('default/research'), /agent_offline/);
    await assert.rejects(f.connect('default'), /agent_offline/);
    assert.equal(f.calls('describe').length, 2);
    assert.deepEqual(f.calls('resolve-session'), []);
    assert.deepEqual(f.calls('credential'), []);
    assert.deepEqual(await f.runtime.channelPersistence.listBindings(), []);
    f.gateway.wrong = false;
    f.gateway.removed = true;
    await assert.rejects(f.connect('default/research'), /agent_offline/);
    assert.deepEqual(f.calls('credential'), []);
    f.gateway.removed = false;
    const b = await f.connect('default/research');
    f.gateway.wrong = true;
    const probes = f.calls('resolve-session').length;
    await f.restart();
    assert.equal(f.store.getBinding(owner, b.id).status, 'offline');
    assert.equal(f.calls('credential').length, 1);
    assert.equal(f.calls('resolve-session').length, probes);
});

test('concurrent connections, pause, restart, sharing and removal stay with the chosen agent', async t => {
    const f = await setup(t);
    f.gateway.slow = 'main';
    const [a, b] = await Promise.all([f.connect('default'), f.connect('default/research')]);
    assert.deepEqual(f.store.listBindings(owner).map(({ id }) => id), [a.id, b.id], 'the order they were asked for in');
    assert.deepEqual([a.displayName, b.displayName, b.avatar], ['Atlas', 'Researcher', avatar]);
    assert.notEqual(a.id, b.id);
    assert.equal(f.calls('agents').length, 1);
    await assert.rejects(f.connect('default/research'), /duplicate_binding/);
    const credentials = f.calls('credential');
    assert.equal(credentials.length, 2);
    assert.notEqual(credentials[0].token, credentials[1].token);
    assert.equal(credentials.find(c => c.bindingId === a.id)!.agentId, undefined);
    assert.equal(credentials.find(c => c.bindingId === b.id)!.agentId, 'research');
    await f.ask('bindings/' + b.id + '/pause', {});
    assert.equal(f.store.getBinding(owner, a.id).status, 'connected');
    await f.ask('bindings/' + b.id + '/resume', {});
    await f.restart();
    for (const { id } of [a, b]) assert.equal(f.store.getBinding(owner, id).status, 'connected');
    assert.equal(f.calls('credential').length, 2);
    const [first, second] = await Promise.all([f.send(a, 'one'), f.send(b, 'two')]);
    await t.waitFor(() => assert.equal(f.calls('reply').length, 2));
    for (const call of [...f.calls('reply'), ...f.calls('resolve-session')]) {
        assert.equal(call.agentId, call.bindingId === a.id ? undefined : 'research');
    }
    const device = f.api.connect({ kind: 'device', deviceId: 'phone', access: () =>
        ({ agentIds: [b.id], unlocked: true, approvals: false, lockReading: false }) });
    const state = (await device.request({ method: 'GET', path: '/api/state' })).body as {
        bindings: AgentBinding[]; threads: { id: string }[];
    };
    assert.deepEqual(state.bindings.map(c => [c.displayName, c.avatar, c.profileId]), [['Researcher', avatar, 'default']]);
    assert.deepEqual(state.threads.map(t => t.id), [second]);
    assert.ok(!JSON.stringify(state).includes(f.home));
    assert.doesNotMatch(JSON.stringify(state), /default\/research|Atlas/);
    assert.equal((await device.request({ method: 'GET', path: '/api/threads/' + first + '/messages' })).status, 403);
    await f.ask('bindings/' + a.id, undefined, 'DELETE');
    assert.ok((await f.runtime.channelPersistence.getBinding(a.id))!.revokedAt);
    assert.equal((await f.runtime.channelPersistence.getBinding(b.id))!.revokedAt, undefined);
    await f.send(b, 'still here');
    await t.waitFor(() => assert.equal(f.calls('reply').length, 3));
    assert.equal(f.calls('reply').at(-1)!.agentId, 'research');
});

test('connecting an agent again brings back its chats, name and memory with a new credential', async t => {
    const world = await setup(t);
    const first = await world.connect('default');
    await world.ask('bindings/' + first.id, { displayName: 'Bookkeeper' }, 'PATCH');
    const thread = await world.send(first, 'Which invoice is oldest?');
    await t.waitFor(() => assert.equal(world.store.runningTurn(owner, thread)?.state, 'agent_accepted'));
    await world.ask('bindings/' + first.id, {}, 'DELETE');
    const state = async () => await world.ask('state') as unknown as { bindings: AgentBinding[]; threads: { id: string }[] };
    assert.deepEqual([(await state()).bindings, (await state()).threads], [[], []]);
    const again = await world.connect('default');
    assert.deepEqual([again.id, again.displayName, again.status], [first.id, 'Bookkeeper', 'connected']);
    assert.ok(again.bindingGeneration > first.bindingGeneration);
    assert.deepEqual((await state()).threads.map(({ id }) => id), [thread]);
    const tokens = world.calls('credential');
    assert.deepEqual(tokens.map(({ bindingId }) => bindingId), [first.id, first.id]);
    assert.notEqual(tokens[0]!.token, tokens[1]!.token);
    // The old chat goes on in the session it had, once the owner has seen that the last answer was cut off.
    const { turns } = await world.ask('threads/' + thread + '/messages') as unknown as { turns: { requestId: string }[] };
    await world.ask('threads/' + thread + '/turns/' + turns[0]!.requestId + '/acknowledge', {});
    await world.ask('threads/' + thread + '/messages', {
        text: 'And the newest?', idempotencyKey: randomUUID(),
        bindingGeneration: again.bindingGeneration, hostGeneration: again.hostGeneration,
    });
    await t.waitFor(() => assert.equal(world.calls('reply').length, 2));
    const [one, two] = world.calls('reply');
    assert.deepEqual([two!.bindingId, two!.conversationId], [one!.bindingId, one!.conversationId]);
});

test('opening state stays responsive while a single shared gateway request hangs', async t => {
    const f = await setup(t);
    f.gateway.hang = true;
    const start = performance.now();
    const reads = Promise.all([f.runtime.detectCatalog(), f.runtime.detectCatalog()]);
    assert.equal((await f.cards(false)).length, 1);
    const opening = performance.now() - start;
    assert.ok(opening < 500, String(opening));
    for (const cards of await reads) assert.equal(cards.filter(c => c.agentKey === 'openclaw').length, 1);
    const duration = performance.now() - start;
    assert.ok(duration >= 800 && duration < 1800, String(duration));
    const cached = performance.now();
    assert.equal((await f.cards(false)).length, 1);
    assert.equal(f.calls('agents').length, 1);
    t.diagnostic('GET /api/state ' + opening.toFixed() + ' ms, shared discovery ' + duration.toFixed() +
        ' ms, cached state ' + (performance.now() - cached).toFixed() + ' ms');
});

test('a slow gateway doesn’t hide agents that were already found', async t => {
    const f = await setup(t);
    assert.equal((await f.cards()).length, 3);
    f.gateway.hang = true;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6000 });
    assert.equal((await f.cards(false)).length, 3);
    assert.equal(f.calls('agents').length, 2);
});

test('two Hermes profiles run in separate ACP processes and one can continue after removal of the other', async t => {
    const f = await setup(t);
    const log = join(f.home, 'acp.log');
    installMock(f.bin, { MOCK_ACP_LOG: log });
    write(join(f.home, '.hermes', 'config.yaml'), '');
    write(join(f.home, '.hermes', 'profile.yaml'), 'display_name: Studio');
    write(join(f.home, '.hermes', 'profiles', 'work', 'config.yaml'), '');
    const [a, b] = await Promise.all([f.connect('default', 'hermes'), f.connect('work', 'hermes')]);
    assert.deepEqual([a.displayName, b.displayName], ['Studio', 'Hermes · work']);
    const started = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.started);
    assert.equal(new Set(started.map(row => row.pid)).size, 2);
    assert.deepEqual(started.map(row => row.argv).sort(), [['-p', 'default', 'acp'], ['-p', 'work', 'acp']]);
    const threads = await Promise.all([f.send(a, 'personal'), f.send(b, 'work')]);
    for (const id of threads) await t.waitFor(() => assert.equal(f.store.listTurns(owner, id)[0]?.state, 'completed'));
    await f.ask('bindings/' + a.id, undefined, 'DELETE');
    const id = await f.send(b, 'still working');
    await t.waitFor(() => assert.equal(f.store.listTurns(owner, id)[0]?.state, 'completed'));
    assert.equal(f.calls('agents').length, 0);
});
