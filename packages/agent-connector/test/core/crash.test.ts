import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

type Answer = { status: number; body: { turn?: { state: string }; turns?: { state: string; userText: string }[]; bindings?: { hostGeneration: number; bindingGeneration: number; status: string }[] } };

// What the owner sees after the program was killed at each moment, and how often the agent did the thing.
for (const [point, state, done] of [
    ['fetched', undefined, 0],
    ['saved', 'uncertain', 0],
    ['accepted', 'uncertain', 0],
    ['acted', 'uncertain', 1],
] as const) {
    test(`killed after a message is ${point}: says so honestly and never does it twice`, async (t) => {
        const dataDir = mkdtempSync(join(import.meta.dirname, '.test-'));
        const running = new Set<ChildProcess>();
        t.after(() => {
            for (const child of running) child.kill('SIGKILL');
            rmSync(dataDir, { recursive: true, force: true });
        });
        async function start(at = '') {
            const child = fork(join(import.meta.dirname, 'crash-host.ts'), [dataDir, at], { execArgv: ['--experimental-strip-types'] });
            running.add(child);
            const [{ thread }] = await once(child, 'message') as [{ thread: string }];
            const ask = async (method: string, path: string, body?: unknown) => {
                child.send({ method, path, body });
                return await Promise.race([
                    once(child, 'message').then(([answer]) => answer as Answer),
                    once(child, 'exit').then(([, signal]) => signal as string),
                ]);
            };
            return { child, ask, path: `/api/threads/${thread}/messages` };
        }
        const message = async (ask: Awaited<ReturnType<typeof start>>['ask'], idempotencyKey: string) => {
            const { bindings } = (await ask('GET', '/api/state') as Answer).body;
            const { hostGeneration, bindingGeneration, status } = bindings![0]!;
            assert.equal(status, 'connected');
            return { text: 'Pay the invoice', idempotencyKey, hostGeneration, bindingGeneration };
        };
        const count = () => existsSync(join(dataDir, 'done.txt')) ? readFileSync(join(dataDir, 'done.txt'), 'utf8').split('\n').length - 1 : 0;

        const first = await start(point);
        const sent = await message(first.ask, 'the-same-message');
        assert.equal(await first.ask('POST', first.path, sent), 'SIGKILL');
        assert.equal(count(), done);

        const { child, ask, path } = await start();
        const turns = async () => (await ask('GET', path) as Answer).body.turns!.map(turn => turn.state);
        assert.deepEqual(await turns(), state ? [state] : []);
        assert.equal(count(), done, 'Starting again does nothing by itself');

        // The browser never heard back, so it sends the same message again.
        const again = await ask('POST', path, { ...sent, ...await message(ask, 'the-same-message') }) as Answer;
        if (state) {
            assert.notEqual(again.body.turn?.state, 'completed', JSON.stringify(again));
            assert.deepEqual(await turns(), [state]);
            assert.equal(count(), done);
        } else {
            assert.equal(again.status, 200);
            assert.equal(count(), 1, 'It never arrived, so now it is done once');
            await ask('POST', path, sent);
            assert.equal(count(), 1);
            assert.deepEqual(await turns(), ['completed']);
        }
        child.kill();
        await once(child, 'exit');
    });
}
