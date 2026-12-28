/** An agent ends while the disk is full, so the connector can't save that it is gone. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentApi, ConnectorRuntime, JournalStore, type AgentBinding, type AgentThread } from '../../src/index.ts';
import { installMock } from '../acp/fixtures/install-mock.ts';
import { owner } from '../core/fixture.ts';

/** Longer than the pause between two tries. */
const oneTry = 1500;

/** `failures`: how many times saving the lost connection fails before there is space again. */
async function setup(t: TestContext, failures: number) {
    const home = mkdtempSync(join(import.meta.dirname, '.status-'));
    mkdirSync(join(home, '.hermes'));
    writeFileSync(join(home, '.hermes', 'config.yaml'), '');
    installMock(home, {});
    const store = new JournalStore({ dataDir: join(home, 'data'), hostName: 'Test Host' });
    const runtime = new ConnectorRuntime({ store, detection: { homeDir: home, pathOverride: home, env: {} } });
    const api = new AgentApi({ store, runtime });
    t.after(async () => {
        try {
            // An error thrown while the agent ends would leave this waiting for it forever.
            const closed = await Promise.race([api.close().then(() => true), delay(3000, false)]);
            assert.ok(closed, 'the connector could not close');
        } finally {
            store.close();
            rmSync(home, { recursive: true, force: true });
        }
    });
    await api.start();
    const client = api.connect({ kind: 'owner', from: 'window' });
    const request = async <T>(method: string, path: string, body?: Record<string, unknown>) => {
        const answer = await client.request({ method, path: '/api/' + path, body });
        assert.equal(answer.status, 200, path + ' ' + JSON.stringify(answer.body));
        return answer.body as T;
    };
    await request('PATCH', 'host/toggles', { userEnabled: true });
    const { binding: { id } } = await request<{ binding: AgentBinding }>('POST', 'bindings', { agentKey: 'hermes' });
    const { thread } = await request<{ thread: AgentThread }>('POST', 'threads', { bindingId: id });

    const save = store.setBindingStatus;
    const seen = { tries: 0, lost: [] as string[] };
    t.mock.method(store, 'setBindingStatus', function (this: JournalStore, ...args: Parameters<typeof save>) {
        if (args[2] === 'offline' && ++seen.tries <= failures)
            throw Object.assign(Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
        return save.apply(this, args);
    });
    const bringBack = runtime.onLost!;
    runtime.onLost = lost => {
        seen.lost.push(lost + ' ' + store.getBinding(owner, lost).status);
        bringBack(lost);
    };
    const status = () => store.getBinding(owner, id).status;
    const until = (check: () => void) => t.waitFor(check, { timeout: 8000, interval: 10 });
    /** The agent's process ends in the middle of a reply. */
    const exit = async () => {
        const { hostGeneration, bindingGeneration } = store.getBinding(owner, id);
        await request('POST', 'threads/' + thread.id + '/messages', {
            text: '[crash]', idempotencyKey: randomUUID(), hostGeneration, bindingGeneration,
        });
        await until(() => assert.ok(seen.tries > 0));
    };
    return { api, runtime, store, id, request, seen, status, until, exit };
}

test('an agent that ends with space available is offline at once', async t => {
    const s = await setup(t, 0);
    await s.exit();
    assert.equal(s.status(), 'offline');
    assert.deepEqual(s.seen, { tries: 1, lost: [s.id + ' offline'] });
    await delay(oneTry);
    assert.deepEqual(s.seen, { tries: 1, lost: [s.id + ' offline'] });
});

test('an agent that ends while the disk is full is offline, then back, once there is space', async t => {
    const s = await setup(t, 1);
    await s.exit();
    assert.equal(s.status(), 'connected');
    assert.deepEqual(s.seen.lost, []);
    await s.until(() => assert.equal(s.status(), 'offline'));
    assert.deepEqual(s.seen, { tries: 2, lost: [s.id + ' offline'] });
    await s.until(() => assert.equal(s.status(), 'connected'));
    await delay(oneTry);
    assert.equal(s.status(), 'connected');
    assert.deepEqual(s.seen, { tries: 2, lost: [s.id + ' offline'] });
});

test('it keeps trying while the disk stays full', async t => {
    // The exit itself, then two more tries. The third one is saved.
    const s = await setup(t, 3);
    await s.exit();
    await s.until(() => assert.equal(s.seen.tries, 3));
    assert.equal(s.status(), 'connected');
    assert.deepEqual(s.seen.lost, []);
    await s.until(() => assert.equal(s.status(), 'offline'));
    assert.deepEqual(s.seen, { tries: 4, lost: [s.id + ' offline'] });
});

for (const [action, status] of [['pause', 'paused'], ['disconnect', 'disconnected']] as const) {
    test(`the owner's ${action} is kept when it comes before the next try`, async t => {
        const s = await setup(t, Infinity);
        await s.exit();
        if (action === 'pause') await s.request('POST', `bindings/${s.id}/pause`, {});
        else await s.request('DELETE', 'bindings/' + s.id);
        const { tries } = s.seen;
        await delay(oneTry);
        assert.equal(s.status(), status);
        assert.deepEqual(s.seen, { tries, lost: [] });
    });
}

test('an agent that is back before the next try stays connected', async t => {
    const s = await setup(t, Infinity);
    await s.exit();
    await s.request('POST', `bindings/${s.id}/pause`, {});
    await s.request('POST', `bindings/${s.id}/resume`, {});
    const { tries } = s.seen;
    await delay(oneTry);
    assert.equal(s.status(), 'connected');
    assert.deepEqual(s.seen, { tries, lost: [] });
});

test('closing the connector ends the tries', async t => {
    const s = await setup(t, Infinity);
    const start = t.mock.method(globalThis, 'setTimeout');
    const clear = t.mock.method(globalThis, 'clearTimeout');
    await s.exit();
    const waiting = start.mock.calls.filter(call => call.arguments[1] === 1000).at(-1)?.result;
    assert.ok(waiting);
    assert.equal(waiting.hasRef(), false);
    await s.api.close();
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === waiting));
    const { tries } = s.seen;
    const reads = t.mock.method(s.store, 'getBinding');
    await delay(oneTry);
    assert.equal(reads.mock.callCount(), 0);
    assert.deepEqual(s.seen, { tries, lost: [] });
});
