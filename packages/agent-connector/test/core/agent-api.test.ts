import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { connectorApi } from '../../../../shared/agents/connector-api.ts';
import { actions, matchAction, type AgentInstaller, type ApiEvent } from '../../../agent-link/src/contract/index.ts';
import { AgentApi, refusal, type AdapterRuntime, type Caller, type DeviceAccess, type Proven } from '../../src/index.ts';
import { binding, fixture, owner } from './fixture.ts';

const runtime = {
    detectCatalog: () => [], pauseBinding() {}, resumeBinding() {}, reconnectBinding() {}, disconnectBinding() {},
    cancelApproval() {}, connect: () => assert.fail(), sendTurn: () => ({ dispatched: true, accepted: true, completed: true }),
    resolve: () => true, cancel: () => true,
} as unknown as AdapterRuntime;

async function setup(t: TestContext, options: { installers?: AgentInstaller[]; runtime?: AdapterRuntime } = {}) {
    const f = fixture(t);
    const api = new AgentApi({ store: f.store, runtime, ...options });
    await api.start();
    t.after(() => api.close());
    const access: DeviceAccess = { agentIds: ['binding'], unlocked: true, approvals: false, lockReading: false };
    const linked: { access?: DeviceAccess } = { access };
    const device = api.connect({ kind: 'device', deviceId: 'tablet', access: () => linked.access });
    const ask = async (method: string, path: string, body?: unknown, proven?: Proven) => {
        const result = await device.request({ method, path, body, proven });
        return { status: result.status, ...(result.body as Record<string, any>) } as Record<string, any>;
    };
    const generations = { hostGeneration: 1, bindingGeneration: 1 };
    return { ...f, api, access, linked, device, ask, generations };
}

test('every connector route has a class, and an unknown one is refused', async (t) => {
    // These belong to local HTTP itself and never reach an agent.
    const httpOnly = ['exchange', 'challenge', 'resumeSession', 'session', 'eventTicket', 'events'];
    const covered = new Set<string>();
    for (const [name, build] of Object.entries(connectorApi)) {
        const path = (build as (...ids: string[]) => string)('one', 'two');
        const found = ['GET', 'POST', 'PATCH', 'DELETE'].flatMap((method) =>
            [{}, { title: '' }, { permissionId: '' }].flatMap((body) => matchAction(method, path, body) ?? []));
        if (httpOnly.includes(name)) assert.deepEqual(found, [], name);
        else assert.ok(found.length, `${name} (${path}) needs an entry in agent-link/src/contract/actions.ts`);
        for (const { name } of found) covered.add(name);
    }
    for (const [name, action] of Object.entries(actions)) {
        assert.ok(['read', 'stop', 'send', 'approve', 'host'].includes(action.class), name);
        if (!('shellOnly' in action))
            assert.ok(covered.has(name), `${name} has no path in connector-api.ts`);
    }
    const f = await setup(t);
    assert.deepEqual([(await f.ask('POST', '/api/new-idea')).code, (await f.ask('POST', '/api/threads/x/y')).code],
        ['unknown_action', 'unknown_action']);
    assert.equal((await f.api.connect({ kind: 'local' }).request({ method: 'POST', path: '/api/new-idea' })).status, 404);
});

test('a class that is not known here is refused for a device', () => {
    const access = { agentIds: ['binding'], unlocked: true, approvals: true, lockReading: false };
    const action = { ...matchAction('GET', '/api/state')!, class: 'later' as 'read' };
    const everything = { signed: true, approved: true };
    assert.equal(refusal({ kind: 'device', deviceId: 'a', access: () => access }, action, everything), 'host_only');
    assert.equal(refusal({ kind: 'someone' } as unknown as Caller, action, everything), 'removed');
});

test('a locked device can read and stop, but not send', async (t) => {
    const f = await setup(t);
    f.access.unlocked = false;
    const messages = connectorApi.messages(f.thread.id);
    const send = { ...f.generations, text: 'Hello', idempotencyKey: 'one' };
    assert.equal((await f.ask('GET', messages)).status, 200);
    assert.equal((await f.ask('PATCH', connectorApi.thread(f.thread.id), { markRead: true })).status, 200);
    assert.equal((await f.ask('PATCH', connectorApi.thread(f.thread.id), { title: 'New' })).code, 'locked');
    assert.equal((await f.ask('POST', messages, send, { signed: true })).code, 'locked');
    const turn = f.queue();
    f.store.markDispatched(owner, turn.requestId);
    assert.equal((await f.ask('POST', connectorApi.cancelTurn(f.thread.id, turn.requestId))).status, 200);
    f.access.unlocked = true;
    assert.equal((await f.ask('POST', messages, send)).code, 'signature_required');
    assert.equal(f.store.turnFor(owner, 'one'), undefined);
    assert.equal((await f.ask('POST', messages, send, { signed: true })).status, 200);
    Object.assign(f.access, { unlocked: false, lockReading: true });
    assert.equal((await f.ask('GET', messages)).code, 'locked');
    assert.equal((await f.ask('GET', '/api/state')).code, 'locked');
    f.linked.access = undefined;
    assert.equal((await f.ask('GET', messages)).code, 'removed');
});

test('desktop startup is ready before a slow agent and manual reconnect shares the pending retry', async t => {
    const f = fixture(t);
    let finish!: () => void;
    const started = new Promise<void>(resolve => {
        finish = resolve;
    });
    let launches = 0;
    const api = new AgentApi({ store: f.store, runtime: {
        ...runtime,
        async reconnectBinding() {
            launches++;
            await started;
        },
    } });
    t.after(async () => { finish(); await api.close(); });
    f.store.createBinding(binding('paused'));
    f.store.setBindingStatus(owner, 'paused', 'paused');
    await api.start({ recoverBindings: true, backgroundRecovery: true });
    await t.waitFor(() => assert.equal(launches, 1));
    assert.equal(f.store.getBinding(owner, 'binding').status, 'offline');
    const window = api.connect({ kind: 'owner', from: 'window' });
    const retry = window.request({ method: 'POST', path: connectorApi.reconnect('binding'), body: {} });
    await wait(10);
    finish();
    assert.equal((await retry).status, 200);
    assert.equal(launches, 1);
    assert.equal(f.store.getBinding(owner, 'binding').status, 'connected');
    assert.equal(f.store.getBinding(owner, 'paused').status, 'paused');
});

test('opening an app requires a current, shared binding and only returns confirmation', async (t) => {
    const launches: string[] = [];
    const f = await setup(t, { runtime: {
        ...runtime, canOpenApp: (_binding, linked) => linked,
        async openApp(binding, _signal, requireCurrent, linked) {
            requireCurrent();
            assert.equal(linked, true);
            launches.push(binding.id);
        },
    } });
    const path = connectorApi.openApp('binding');
    const signed = { signed: true };
    const open = () => f.ask('POST', path, f.generations, signed);
    assert.equal((await f.ask('GET', '/api/state')).bindings[0].canOpenApp, true);
    assert.equal(f.store.getBinding(owner, 'binding').canOpenApp, undefined);
    assert.equal((await f.ask('POST', path, f.generations)).code, 'signature_required');
    f.access.unlocked = false;
    assert.equal((await open()).code, 'locked');
    f.access.unlocked = true;
    f.access.agentIds = [];
    assert.equal((await open()).code, 'agent_not_shared');
    f.access.agentIds = ['binding'];
    assert.equal((await f.ask('POST', path, { ...f.generations, url: 'file:///tmp/test' }, signed)).status, 400);
    assert.equal((await f.ask('POST', path, { ...f.generations, bindingGeneration: 2 }, signed)).code, 'stale_authority');
    const local = f.api.connect({ kind: 'local' });
    assert.equal((await local.request({ method: 'POST', path, body: f.generations })).status, 409);
    assert.deepEqual(await open(), { status: 200, opened: true });
    assert.equal((await open()).status, 429);
    f.store.createBinding({ ...binding('second'), agentKey: 'hermes' });
    f.access.agentIds = ['binding', 'second'];
    assert.deepEqual(await f.ask('POST', connectorApi.openApp('second'), f.generations, signed), { status: 200, opened: true });
    assert.equal((await open()).status, 429);
    f.store.setBindingStatus(owner, 'binding', 'offline');
    assert.equal((await f.ask('GET', '/api/state')).bindings[0].canOpenApp, undefined);
    assert.equal((await open()).status, 409);
    assert.deepEqual(launches, ['binding', 'second']);
});

test('a device losing access while the app is being verified cannot launch it', async (t) => {
    const f = await setup(t, { runtime: {
        ...runtime, canOpenApp: () => true,
        async openApp(_binding, _signal, requireCurrent) {
            f.access.unlocked = false;
            requireCurrent();
        },
    } });
    assert.equal((await f.ask('POST', connectorApi.openApp('binding'), f.generations, { signed: true })).code, 'locked');
});

test('a local launch error never sends a dashboard URL to the client', async (t) => {
    const f = await setup(t, { runtime: {
        ...runtime, canOpenApp: () => true,
        async openApp() { throw new Error('http://localhost:9999/#private'); },
    } });
    const result = await f.ask('POST', connectorApi.openApp('binding'), f.generations, { signed: true });
    assert.equal(result.code, 'open_app_failed');
    assert.doesNotMatch(JSON.stringify(result), /private|localhost/);
});

test('a device never reaches host-only actions, including the permission level', async (t) => {
    const f = await setup(t);
    const everything = { signed: true, approved: true };
    f.access.approvals = true;
    for (const action of Object.values(actions)) {
        if (action.class !== 'host') continue;
        const path = action.path.replace(':thread', f.thread.id).replace(':binding', 'binding').replace(/:\w+/g, 'x');
        const result = await f.ask(action.method, path, 'when' in action ? { permissionId: 'full' } : {}, everything);
        assert.deepEqual([result.status, result.code, result.message], [403, 'host_only', 'Do this on Test Computer.'], action.path);
    }
});

test('approving needs the setting, a fresh passkey and a signature; answering a question is sending', async (t) => {
    const f = await setup(t);
    const answer = (a: { approvalId: string; optionId: string; action: string; target: string }, proven: Proven) =>
        f.ask('POST', connectorApi.resolveApproval(a.approvalId), { ...f.generations, optionId: a.optionId, action: a.action, target: a.target }, proven);
    const approval = f.approval();
    assert.equal((await answer(approval, { signed: true, approved: true })).code, 'approvals_off');
    f.access.approvals = true;
    assert.equal((await answer(approval, { signed: true })).code, 'passkey_required');
    assert.equal((await answer(approval, { approved: true })).code, 'signature_required');
    assert.equal(f.store.getApproval(owner, approval.approvalId).status, 'pending');
    assert.equal((await answer(approval, { signed: true, approved: true })).approval.status, 'allowed_once');
    f.access.approvals = false;
    const question = f.approval('question');
    assert.equal((await answer(question, { signed: true })).approval.status, 'answered');
});

test('a device sees and hears only the agents shared with it', async (t) => {
    const f = await setup(t);
    f.store.createBinding(binding('private'));
    const hidden = f.store.createThread(owner, { bindingId: 'private', title: 'Private Thread' });
    const heard: ApiEvent[] = [];
    f.device.subscribe({ send: (item) => void heard.push(item), end() {} });
    f.store.updateThread(owner, hidden.id, { muted: true });
    for (const bindingId of ['private', 'binding']) f.store.storeTurn(owner, {
        threadId: bindingId === 'private' ? hidden.id : f.thread.id, idempotencyKey: bindingId, userText: 'Hello', ...f.generations,
    });
    await wait(20);
    const events = heard.flatMap((item) => item.type === 'event' ? (item.event as { threadId: string }).threadId : []);
    assert.ok(events.length > 0);
    assert.ok(events.every((id) => id === f.thread.id));
    const state = await f.ask('GET', '/api/state');
    assert.deepEqual([state.bindings.length, state.threads.length, state.catalog], [1, 1, []]);
    const search = await f.ask('GET', connectorApi.search('private'));
    assert.deepEqual(search.results.map((r: any) => r.thread.id), [f.thread.id]);
    assert.equal((await f.ask('GET', connectorApi.messages(hidden.id))).code, 'agent_not_shared');
    assert.equal((await f.ask('POST', '/api/threads', { bindingId: 'private' }, { signed: true })).code, 'agent_not_shared');
});

test('a linked device can distinguish older named Hermes bindings without seeing their paths', async t => {
    const f = await setup(t);
    f.store.createBinding({ ...binding('older'), agentKey: 'hermes', displayName: 'Hermes', profileId: 'work' });
    f.store.setBindingStatus(owner, 'older', 'needs_auth');
    f.access.agentIds = ['older'];
    const state = await f.ask('GET', '/api/state');
    assert.equal(state.bindings[0].profileId, 'default');
    assert.equal(state.bindings[0].displayName, 'Hermes · work');
    assert.equal(state.needsYou[0].agentName, 'Hermes · work');
    assert.doesNotMatch(JSON.stringify(state), /\/private\/example/);
    f.store.renameBinding(owner, 'older', 'Lab');
    assert.equal((await f.ask('GET', '/api/state')).bindings[0].displayName, 'Lab');
});

test('the outcome of a lost send is known without sending again', async (t) => {
    const f = await setup(t);
    const path = (key: string) => connectorApi.sendOutcome(f.thread.id, key);
    assert.equal((await f.ask('GET', path('one'))).outcome, 'none');
    f.queue('one');
    const found = await f.ask('GET', path('one'));
    assert.deepEqual([found.outcome, found.turn.threadId], ['sent', f.thread.id]);
    const other = f.store.createThread(owner, { bindingId: 'binding', title: 'Other' });
    assert.equal((await f.ask('GET', connectorApi.sendOutcome(other.id, 'one'))).outcome, 'none');
    f.store.enqueue(owner, f.thread.id, { id: 'two', text: 'Later', files: [], state: 'held' });
    assert.equal((await f.ask('GET', path('two'))).outcome, 'queued');
    // What waits can be looked at, and stays.
    for (let twice = 0; twice < 2; twice++)
        assert.deepEqual((await f.ask('GET', connectorApi.queued(f.thread.id, 'two'))).message, { text: 'Later', attachments: [] });
    assert.equal((await f.ask('GET', connectorApi.queued(other.id, 'two'))).status, 404);
});

test('a returning listener reloads when deleted chats no longer fit in replay', async t => {
    const { api, store, generations } = await setup(t);
    const client = api.connect({ kind: 'owner', from: 'window' });
    const chats = Array.from({ length: 65 }, (_, i) =>
        store.createThread(owner, { bindingId: 'binding', title: 'Chat ' + i }));
    const cursor = store.latestSeq();
    const replay = () => {
        const events: ApiEvent[] = [];
        const close = client.subscribe({ send: item => void events.push(item), end() {} }, cursor);
        close();
        return events;
    };
    for (const [i, chat] of chats.entries()) {
        if (i === 64) assert.equal(replay().filter(item => item.type === 'deleted').length, 64);
        const result = await client.request({ method: 'DELETE', path: connectorApi.thread(chat.id), body: generations });
        assert.equal(result.status, 200);
    }
    assert.ok(replay().some(item => item.type === 'reset' && item.seq === store.latestSeq()));
});

test('a slow listener is told to reload instead of missing events', async (t) => {
    const f = await setup(t);
    const heard: ApiEvent[] = [];
    let release = () => {};
    f.device.subscribe({
        send: (item) => {
            heard.push(item);
            if (heard.length === 1) return new Promise<void>((resolve) => (release = resolve));
        },
        end() {},
    });
    const turn = f.queue();
    f.store.markDispatched(owner, turn.requestId);
    for (let index = 0; index < 150; index++) f.store.recordSteer(owner, f.thread.id, 'm' + index, 'Hello', []);
    await wait(20);
    assert.equal(heard.length, 1);
    release();
    await wait(20);
    assert.equal(heard[1]?.type, 'reset');
    assert.ok(heard.length < 100);
});

test('installing waits for the Mac app’s own dialog', async (t) => {
    const ran: string[] = [];
    const installer: AgentInstaller = {
        agentKey: 'codex',
        plan: async () => ({ agentKey: 'codex', kind: 'install', what: 'Codex 1.0', from: 'OpenAI', downloadBytes: 90_000_000 }),
        install: async (_plan, report, signal) => {
            ran.push('install');
            report({ phase: 'downloading', sentence: 'Downloading Codex.', progress: 0.5 });
            if (ran.length === 1) await new Promise((_resolve, reject) => signal.addEventListener('abort', reject));
        },
    };
    const f = await setup(t, { installers: [installer] });
    const window = f.api.connect({ kind: 'owner', from: 'window' });
    const shell = f.api.connect({ kind: 'owner', from: 'shell' });
    const start = () => window.request({ method: 'POST', path: '/api/installs', body: { agentKey: 'codex' } });
    const phases = async () => ((await window.request({ method: 'GET', path: '/api/installs' })).body as any).installs.map((i: any) => i.phase);
    const prompts = async () => ((await shell.request({ method: 'GET', path: '/api/prompts' })).body as any).prompts;
    assert.equal(((await start()).body as any).code, 'mac_app_required');
    const heard: ApiEvent[] = [];
    const seen: ApiEvent[] = [];
    window.subscribe({ send: (item) => void seen.push(item), end() {} });
    const stop = shell.subscribe({ send: (item) => void heard.push(item), end() {} });
    assert.equal((await start()).status, 200);
    await wait(5);
    const [prompt] = await prompts();
    assert.equal(prompt.title, 'Install Codex 1.0?');
    assert.equal(prompt.message, 'From OpenAI. Download: 90 MB.');
    const answer = { method: 'POST', path: `/api/prompts/${prompt.id}/answer`, body: { allow: true } };
    assert.equal(((await window.request(answer)).body as any).code, 'mac_app_required');
    assert.equal((await window.request({ method: 'GET', path: '/api/prompts' })).status, 403);
    assert.deepEqual(ran, []);
    assert.ok(heard.some((item) => item.type === 'changed' && item.what === 'prompts'));
    assert.ok(!seen.some((item) => item.type === 'changed' && item.what === 'prompts'));
    assert.equal((await shell.request(answer)).status, 200);
    await wait(5);
    assert.deepEqual(await phases(), ['downloading']);
    assert.equal((await window.request({ method: 'DELETE', path: '/api/installs/codex' })).status, 200);
    assert.deepEqual(await phases(), []);
    await start();
    await wait(5);
    stop();
    await wait(5);
    assert.deepEqual([await prompts(), await phases(), ran.length], [[], [], 1]);
});

test('the installer signs its agent in, and says how big things are in plain sizes', async (t) => {
    let finish!: () => void;
    let outcome: 'works' | 'fails' = 'works';
    const installer: AgentInstaller & { signIn: unknown } = {
        agentKey: 'hermes',
        plan: async () => ({ agentKey: 'hermes', kind: 'install', what: 'Hermes 1.0', from: 'Nous Research', downloadBytes: 1_460_000_000, diskBytes: 4_000_000_000 }),
        install: async (_plan, report) => report({ phase: 'needs_sign_in', sentence: 'Sign in to Hermes.' }),
        signIn: async (report: (item: object) => void, signal: AbortSignal) => {
            report({ phase: 'needs_sign_in', sentence: 'Waiting for your browser.' });
            await new Promise<void>((resolve, reject) => {
                finish = resolve;
                signal.addEventListener('abort', reject);
            });
            if (outcome === 'fails') throw Error('private detail');
        },
    };
    const f = await setup(t, { installers: [installer] });
    const window = f.api.connect({ kind: 'owner', from: 'window' });
    f.api.connect({ kind: 'owner', from: 'shell' }).subscribe({ send() {}, end() {} });
    f.store.setToggles({ userEnabled: true });
    const install = async () => ((await window.request({ method: 'GET', path: '/api/installs' })).body as any).installs[0];
    await window.request({ method: 'POST', path: '/api/installs', body: { agentKey: 'hermes' } });
    await wait(5);
    const [prompt] = f.api.prompts.list();
    assert.equal(prompt!.message, 'From Nous Research. Download: 1.5 GB. Space used: 4 GB.');
    f.api.prompts.answer(prompt!.id, true);
    await wait(5);
    assert.equal((await install()).phase, 'needs_sign_in');

    const signIn = (signal?: AbortSignal) => window.request({ method: 'POST', path: '/api/sign-in', body: { agentKey: 'hermes' }, signal });
    const first = signIn();
    await wait(5);
    assert.equal((await install()).sentence, 'Waiting for your browser.');
    assert.equal(((await signIn()).body as any).code, 'sign_in_failed');
    finish();
    assert.equal((await first).status, 200);
    assert.equal((await install()).phase, 'ready');
    outcome = 'fails';
    const second = signIn();
    await wait(5);
    finish();
    const failed = await second;
    assert.deepEqual([failed.status === 200, JSON.stringify(failed.body).includes('private detail')], [false, false]);
    assert.equal((await f.ask('POST', '/api/sign-in', { agentKey: 'hermes' })).code, 'host_only');
});

test('only the host chooses a catalog bird and only the active choice is shared', async (t) => {
    const f = await setup(t);
    const host = f.api.connect({ kind: 'local' });
    const path = connectorApi.binding('binding');
    const patch = (body: object) => host.request({ method: 'PATCH', path, body });
    const hatch = { bird: { kind: 'hatched', id: 'pip' } };
    assert.equal((await f.ask('PATCH', path, hatch)).code, 'host_only');
    for (const body of [{ bird: null }, { bird: 'pip' }, { bird: { kind: 'base', id: 'pip' } },
        { bird: { kind: 'preset', id: '../untrusted' } }, { bird: { kind: 'preset', id: 'pebble' } },
        { bird: { kind: 'hatched', id: '../untrusted' } }, { ...hatch, displayName: 'New' }]) {
        assert.equal((await patch(body)).status, 400);
    }
    assert.equal(f.store.getBinding(owner, 'binding').bird, undefined);
    assert.equal((await patch(hatch)).status, 200);
    assert.equal((await patch({ displayName: 'Personal' })).status, 200);
    const state = await f.ask('GET', '/api/state');
    assert.equal(state.birdIds, undefined);
    assert.equal(state.birdPresetIds, undefined);
    assert.deepEqual(state.bindings[0].bird, { mode: 'hatched', lastHatch: 'pip' });
    const preset = { bird: { kind: 'preset', id: 'maple' } };
    assert.equal((await f.ask('PATCH', path, preset)).code, 'host_only');
    assert.equal((await patch(preset)).status, 200);
    assert.deepEqual(f.store.getBinding(owner, 'binding').bird, { mode: 'preset', id: 'maple', lastHatch: 'pip' });
    assert.deepEqual((await f.ask('GET', '/api/state')).bindings[0].bird, { mode: 'preset', id: 'maple' });
    assert.equal((await patch({ bird: { kind: 'base' } })).status, 200);
    assert.deepEqual((await f.ask('GET', '/api/state')).bindings[0].bird, { mode: 'base' });
    assert.deepEqual(f.store.getBinding(owner, 'binding').bird, { mode: 'base', lastHatch: 'pip' });
    f.access.agentIds = [];
    assert.deepEqual((await f.ask('GET', '/api/state')).bindings, []);
});

test('a hatch stays with one profile across pause, restart and restoring its disconnected binding', t => {
    const f = fixture(t);
    f.store.createBinding(binding('other'));
    f.store.chooseBird(owner, 'binding', { kind: 'hatched', id: 'pip' });
    f.store.chooseBird(owner, 'binding', { kind: 'hatched', id: 'crow' });
    f.store.setBindingStatus(owner, 'binding', 'paused');
    const store = f.reopen();
    assert.equal(store.getBinding(owner, 'binding').bird?.lastHatch, 'crow');
    const old = store.setBindingStatus(owner, 'binding', 'disconnected');
    const restored = store.createBinding({ ...binding(), bindingGeneration: old.bindingGeneration + 1 });
    assert.deepEqual(restored.bird, { mode: 'hatched', lastHatch: 'crow' });
    assert.equal(store.getBinding(owner, 'other').bird, undefined);
    assert.throws(() => store.chooseBird('other-owner', 'binding', { kind: 'base' }));
});

test('generated art is local until kept, shared only while active, and replaced atomically', async t => {
    const f = await setup(t);
    const host = f.api.connect({ kind: 'local' });
    const patch = (body: object) => host.request({ method: 'PATCH', path: connectorApi.binding('binding'), body });
    const id = 'custom-12345678-1234-4123-8123-123456789abc';
    const birdAppearance = { bodyColor: '#ccff00', hat: 'wingedCap', irises: true, irisColor: '#7f4abe', eyeSize: 1 };
    const recipe = JSON.stringify({ version: 1, pose: 'portrait', preset: 'private', seed: 829,
        config: { ...birdAppearance, name: 'Private', photo: 'https://example.invalid', speed: 1, prop: 'none' } });
    function image(frames: number) {
        const header = Buffer.alloc(30);
        header.write('RIFF');
        header.write('WEBPVP8X', 8);
        header.writeUIntLE(96 * frames - 1, 24, 3);
        header.writeUIntLE(95, 27, 3);
        return 'data:image/webp;base64,' + header.toString('base64');
    }
    const portrait = image(2);
    const poses = image(41);
    const bird = { kind: 'hatched', id, art: { recipe, portrait } };
    const get = connectorApi.birdImage('binding', id, 'portrait');
    const animate = { birdAnimation: { id, poses } };
    assert.equal((await patch({ bird: { ...bird, art: { recipe, portrait: poses } } })).status, 400);
    assert.equal((await patch({ bird: { ...bird, art: { recipe, portrait: 'https://example.invalid' } } })).status, 400);
    assert.equal((await patch({ bird })).status, 200);
    assert.equal((await f.ask('PATCH', connectorApi.binding('binding'), animate)).code, 'host_only');
    const pending = connectorApi.pendingHatch('binding', id);
    assert.equal((await f.ask('GET', pending)).code, 'host_only');
    assert.deepEqual((await host.request({ method: 'GET', path: pending })).body, { recipe });
    const visible = { birdImage: portrait, birdAppearance };
    assert.deepEqual(await f.ask('GET', get), { status: 200, ...visible });
    assert.deepEqual((await host.request({ method: 'GET', path: get })).body, visible);
    Object.assign(f.access, { unlocked: false, lockReading: true });
    assert.equal((await f.ask('GET', get)).code, 'locked');
    f.access.unlocked = true;
    assert.equal((await f.ask('GET', connectorApi.birdImage('binding', id, 'poses'))).status, 404);
    f.access.agentIds = [];
    assert.equal((await f.ask('GET', get)).code, 'agent_not_shared');
    f.access.agentIds = ['binding'];
    await patch({ bird: { kind: 'base' } });
    assert.equal((await f.ask('GET', get)).status, 404);
    assert.deepEqual((await host.request({ method: 'GET', path: get })).body, { birdImage: portrait });
    assert.equal((await patch(animate)).status, 200);
    assert.deepEqual((await host.request({ method: 'GET', path: pending })).body, { animated: true });
    assert.equal(f.store.getBinding(owner, 'binding').bird?.mode, 'base');
    await patch({ bird: { kind: 'hatched', id } });
    assert.deepEqual((await f.ask('GET', '/api/state')).bindings[0].bird, { mode: 'hatched', lastHatch: id, animated: true });
    assert.deepEqual(await f.ask('GET', connectorApi.birdImage('binding', id, 'poses')), { status: 200, birdImage: poses });
    assert.deepEqual(await f.ask('GET', get), { status: 200, ...visible });
    const next = id.replace('1234', '5678');
    const unsupported = recipe.replace('wingedCap', 'https://example.invalid');
    assert.equal((await patch({ bird: { ...bird, id: next, art: { recipe: unsupported, portrait } } })).status, 200);
    assert.equal((await f.ask('GET', get)).status, 404);
    assert.deepEqual(await f.ask('GET', connectorApi.birdImage('binding', next, 'portrait')), { status: 200, birdImage: portrait });
    assert.notEqual((await patch(animate)).status, 200);
    assert.equal((await host.request({ method: 'GET', path: pending })).status, 404);
    assert.equal(f.store.readBird(owner, 'binding', id, 'portrait'), undefined);
    assert.equal(f.store.readBird(owner, 'binding', next, 'poses'), undefined);
});

test('a completed hatch saved before restart renders locally and on a linked device without re-export', async t => {
    const f = fixture(t);
    const id = 'custom-aa345678-1234-4123-8123-123456789abc';
    const portrait = 'data:image/webp;base64,QUJD';
    const birdAppearance = { bodyColor: '#7758bc', hat: 'wingedCap', irises: true, irisColor: '#8451c4' };
    const recipe = JSON.stringify({ version: 1, pose: 'portrait', preset: 'barry',
        config: { ...birdAppearance, name: 'Local', prop: 'none', speed: 1, accessory: 'none' } });
    f.store.chooseBird(owner, 'binding', { kind: 'hatched', id, art: { recipe, portrait } });
    f.store.saveBirdPoses(owner, 'binding', id, 'saved strip');

    const store = f.reopen();
    const api = new AgentApi({ store, runtime });
    await api.start();
    t.after(() => api.close());
    const host = api.connect({ kind: 'local' });
    const device = api.connect({ kind: 'device', deviceId: 'tablet',
        access: () => ({ agentIds: ['binding'], unlocked: true, approvals: false, lockReading: false }) });
    for (const client of [host, device]) {
        const path = connectorApi.birdImage('binding', id, 'portrait');
        assert.deepEqual(await client.request({ method: 'GET', path }), { status: 200, body: { birdImage: portrait, birdAppearance } });
    }
    assert.equal(store.readBird(owner, 'binding', id, 'recipe'), recipe);
    assert.equal(store.readBird(owner, 'binding', id, 'poses'), 'saved strip');
});

test('sends, queue mutations and detached answers are rejected while a chat is being deleted', async t => {
    const f = fixture(t);
    let releaseDelete!: () => void;
    let enteredDelete!: () => void;
    const deleteStarted = new Promise<void>(resolve => { enteredDelete = resolve; });
    const waitDelete = new Promise<void>(resolve => { releaseDelete = resolve; });
    const slowRuntime = {
        ...runtime,
        removeThread: async () => { enteredDelete(); await waitDelete; },
    } as unknown as AdapterRuntime;
    const api = new AgentApi({ store: f.store, runtime: slowRuntime });
    await api.start();
    t.after(() => api.close());
    const host = api.connect({ kind: 'local' });
    const device = api.connect({ kind: 'device', deviceId: 'tablet',
        access: () => ({ agentIds: ['binding'], unlocked: true, approvals: false, lockReading: false }) });
    const generations = { hostGeneration: 1, bindingGeneration: 1 };
    const thread = f.thread;
    const prev = f.queue();
    f.store.markDispatched(owner, prev.requestId);
    const question = {
        kind: 'question' as const,
        approvalId: 'detached-q',
        requestId: prev.requestId,
        bindingId: 'binding',
        threadId: thread.id,
        hostName: 'Test Computer',
        hostGeneration: 1,
        bindingGeneration: 1,
        status: 'pending' as const,
        detached: true as const,
        createdAt: 1000,
        expiresAt: 10_000,
        action: 'Ask',
        target: 'Pick one',
        summary: 'Pick one',
        options: [{ id: 'answer', label: 'Send', kind: 'answer' as const }],
        form: [{ id: 'q1', type: 'text' as const, label: 'Pick one', required: true }],
    };
    f.store.createApproval(owner, question);
    f.store.markCompleted(owner, prev.requestId);

    const deleting = host.request({ method: 'DELETE', path: connectorApi.thread(thread.id), body: generations });
    await deleteStarted;
    try {
        const sent = await device.request({
            method: 'POST',
            path: connectorApi.messages(thread.id),
            body: { text: 'do not lose me', idempotencyKey: 'key-during-delete', ...generations },
            proven: { signed: true },
        });
        const queued = await device.request({
            method: 'POST',
            path: connectorApi.queue(thread.id),
            body: { text: 'also do not lose me', idempotencyKey: 'queue-during-delete', ...generations },
            proven: { signed: true },
        });
        const answered = await device.request({
            method: 'POST',
            path: connectorApi.resolveApproval(question.approvalId),
            body: { optionId: 'answer', action: 'Ask', target: 'Pick one', answers: { q1: 'Yes' }, ...generations },
            proven: { signed: true },
        });
        assert.equal(sent.status, 409);
        assert.equal(queued.status, 409);
        assert.equal(answered.status, 409);
        assert.equal(f.store.listQueued(owner, thread.id).length, 0);
    } finally {
        releaseDelete();
    }
    assert.equal((await deleting).status, 200);
});

test('device search skips unshared bindings before applying limits and keeps partial', async t => {
    const f = await setup(t);
    f.store.createBinding(binding('private'));
    const shared = f.store.createThread(owner, { bindingId: 'binding', title: 'Shared chat' });
    const turn = f.store.storeTurn(owner, {
        threadId: shared.id, idempotencyKey: 'older-shared', userText: 'Shared needle', ...f.generations,
    }).turn;
    f.store.markDispatched(owner, turn.requestId);
    f.store.markCompleted(owner, turn.requestId);
    f.advance(10);
    // 55 newer private threads matching the query would exhaust the 50-result cap if scanned first.
    for (let i = 0; i < 55; i++) {
        f.store.createThread(owner, { bindingId: 'private', title: `Private needle ${i}` });
    }
    const first = await f.ask('GET', connectorApi.search('needle'));
    assert.equal(first.status, 200);
    assert.deepEqual(first.results.map((r: { thread: { id: string } }) => r.thread.id), [shared.id]);
    assert.equal(first.partial, false);

    // 50 more shared matches make the device search partial, and `partial` must survive filtering.
    for (let i = 0; i < 50; i++) {
        f.store.createThread(owner, { bindingId: 'binding', title: `Shared needle extra ${i}` });
    }
    const capped = await f.ask('GET', connectorApi.search('needle'));
    assert.equal(capped.status, 200);
    assert.equal(capped.results.length, 50);
    assert.equal(capped.partial, true);
});

test('a failed deletion releases the thread for further messages', async t => {
    const f = fixture(t);
    const api = new AgentApi({ store: f.store, runtime: {
        ...runtime, removeThread: async () => { throw new Error('agent_offline'); },
    } as AdapterRuntime });
    await api.start();
    t.after(() => api.close());
    const host = api.connect({ kind: 'local' });
    const generations = { hostGeneration: 1, bindingGeneration: 1 };
    const deletion = await host.request({ method: 'DELETE', path: connectorApi.thread(f.thread.id), body: generations });
    assert.equal(deletion.status, 409);
    const sent = await host.request({
        method: 'POST', path: connectorApi.messages(f.thread.id),
        body: { text: 'still here', idempotencyKey: 'after-deletion-failed', ...generations },
    });
    assert.equal(sent.status, 200);
});

test('early Stop accepts the send key only for a turn in the same thread', async t => {
    const f = await setup(t);
    const active = f.queue('local-1');
    f.store.markDispatched(owner, active.requestId);
    const other = f.store.createThread(owner, { bindingId: 'binding', title: 'Other thread' });
    assert.equal((await f.ask('POST', connectorApi.cancelTurn(other.id, 'local-1'))).status, 409);
    assert.equal((await f.ask('POST', connectorApi.cancelTurn(f.thread.id, 'unknown'))).status, 409);
    assert.equal((await f.ask('POST', connectorApi.checkTurn(f.thread.id, 'local-1'))).status, 409);
    assert.equal(f.store.getTurn(owner, active.requestId).state, 'dispatched');
    const stopped = await f.ask('POST', connectorApi.cancelTurn(f.thread.id, 'local-1'));
    assert.equal(stopped.status, 200);
    assert.equal(stopped.turn.requestId, active.requestId);
    assert.equal(f.store.getTurn(owner, active.requestId).state, 'cancelled');
});

test('early Stop holds the exact queued item with its files without cancelling another turn', async t => {
    const f = await setup(t);
    const active = f.queue();
    f.store.markDispatched(owner, active.requestId);
    const files = [{ name: 'hi.txt', mimeType: 'text/plain', sizeBytes: 2, dataBase64: 'aGk=' }];
    f.store.enqueue(owner, f.thread.id, { id: 'earlier', text: 'first', files: [], state: 'waiting' });
    f.store.enqueue(owner, f.thread.id, { id: 'mine', text: 'second', files, state: 'waiting' });
    const other = f.store.createThread(owner, { bindingId: 'binding', title: 'Other thread' });
    assert.equal((await f.ask('POST', connectorApi.cancelTurn(other.id, 'mine'))).status, 409);
    assert.equal(f.store.getQueued(owner, f.thread.id, 'mine')?.state, 'waiting');
    const stopped = await f.ask('POST', connectorApi.cancelTurn(f.thread.id, 'mine'));
    assert.equal(stopped.status, 200);
    assert.equal(stopped.outcome, 'queued');
    assert.deepEqual(stopped.queue.map((item: { state: string }) => item.state), ['waiting', 'held']);
    assert.deepEqual(f.store.getQueued(owner, f.thread.id, 'mine')?.files, files);
    assert.equal(f.store.getTurn(owner, active.requestId).state, 'dispatched');
});

test('late Stop leaves an unrelated new send and its queue alone', async t => {
    const f = await setup(t);
    const first = f.queue();
    f.store.markDispatched(owner, first.requestId);
    f.store.markCompleted(owner, first.requestId);
    const active = f.queue();
    f.store.markDispatched(owner, active.requestId);
    f.store.enqueue(owner, f.thread.id, { id: 'later', text: 'third', files: [], state: 'waiting' });
    const stopped = await f.ask('POST', connectorApi.cancelTurn(f.thread.id, first.requestId));
    assert.equal(stopped.status, 200);
    assert.equal(stopped.turn.state, 'completed');
    assert.equal(f.store.getTurn(owner, active.requestId).state, 'dispatched');
    assert.equal(f.store.getQueued(owner, f.thread.id, 'later')?.state, 'waiting');
});

test('device state projection resolves access once and notifies subscribers when a failed turn holds queued follow-ups', async t => {
    const f = fixture(t);
    for (let i = 0; i < 40; i++) f.store.createThread(owner, { bindingId: 'binding', title: `Chat ${i}` });
    const api = new AgentApi({ store: f.store, runtime });
    await api.start();
    t.after(() => api.close());

    let accessReads = 0;
    const device = api.connect({
        kind: 'device',
        deviceId: 'tablet',
        access: () => {
            accessReads++;
            return { agentIds: ['binding'], unlocked: true, approvals: false, lockReading: false };
        },
    });
    const state = await device.request({ method: 'GET', path: connectorApi.state() });
    assert.equal(state.status, 200);
    // Once for authorization, once for projecting the entire 41-thread response.
    assert.ok(accessReads <= 3, `expected constant access reads, got ${accessReads}`);

    const events: ApiEvent[] = [];
    const unsubscribe = device.subscribe({ send: (event) => { events.push(event); }, end() {} });
    t.after(unsubscribe);
    const turn = f.queue('turn-fail-hold');
    f.store.markDispatched(owner, turn.requestId);
    f.store.enqueue(owner, f.thread.id, { id: 'follow-up-1', text: 'Next step', files: [], state: 'waiting' });
    events.length = 0;

    f.store.markFailed(owner, turn.requestId, 'agent_error');
    await wait(20);
    assert.ok(events.some(e => e.type === 'reset'));
    assert.equal(f.store.listQueued(owner, f.thread.id)[0]?.state, 'held');
});
