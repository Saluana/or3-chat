import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_MESSAGE_BYTES, type PipeEnd } from '../src/contract/index.ts';
import { createThisMacProvider, findThisMac, fromBase64, THIS_MAC_KEY, THIS_MAC_ROUTE, toBase64, type ThisMac } from '../src/providers/this-mac/device.ts';
import { createThisMacHost } from '../src/providers/this-mac/host.ts';
import { localPipe } from '../src/providers/this-mac/pipe.ts';
import { runHostChecks, runProviderChecks, serveProviderChecks } from '../test-kit/index.ts';

/** What the Mac app's shell does: number the pipes, name the page and pass frames on in order. */
function shell(origin = 'https://or3.example') {
    const host = createThisMacHost();
    let next = 1;
    const cuts = new Set<() => void>();
    const mac: ThisMac = {
        version: 1,
        showAgents() {},
        openPipe(listener) {
            const id = next++;
            const later = (run: () => void) => void setImmediate(run);
            let open = true;
            const stop = (reason: PipeEnd) => {
                open = false;
                cuts.delete(cut);
                later(() => listener.ended(reason));
            };
            const cut = () => {
                host.end(id, 'lost');
                stop('lost');
            };
            cuts.add(cut);
            const taken = host.open(id, origin, {
                send: (frame) => later(() => listener.message(toBase64(frame))),
                close: () => stop('closed'),
            });
            if (!taken) stop('refused');
            return {
                async send(base64) {
                    if (!open) throw Error('gone');
                    later(() => host.receive(id, fromBase64(base64)));
                },
                close: () => {
                    cuts.delete(cut);
                    later(() => host.end(id, 'closed'));
                },
            };
        },
    };
    return { host, mac, cut: () => { for (const cut of [...cuts]) cut(); } };
}

test('the this-mac pipe passes the provider test set', async () => {
    const { host, mac, cut } = shell();
    const device = createThisMacProvider(mac);
    const served = await serveProviderChecks(host);
    const results = await runProviderChecks({ device, route: served.route, cut });
    await served.stop();
    const again = await runHostChecks(() => host, device);
    assert.deepEqual([...results, ...again].filter(({ ok, skipped }) => !ok || skipped), []);
    assert.equal(results.length, 13);
    assert.equal(again.length, 1);
});

test('the host learns the address from the shell, and nobody can open too many', async () => {
    const { host, mac } = shell('https://chat.example.com');
    assert.equal(host.open(900, 'https://early.example', { send() {}, close() {} }), false);
    const running = await host.start();
    const device = createThisMacProvider(mac);
    const pipe = await device.connect(THIS_MAC_ROUTE, AbortSignal.timeout(1000));
    const { value } = await running.pipes[Symbol.asyncIterator]().next();
    assert.equal(value!.origin, 'https://chat.example.com');
    assert.equal(pipe.origin, undefined);
    assert.equal(host.open(1, 'https://twice.example', { send() {}, close() {} }), false);
    for (let id = 100; id < 115; id++) assert.equal(host.open(id, 'https://a.example', { send() {}, close() {} }), true);
    assert.equal(host.open(200, 'https://a.example', { send() {}, close() {} }), false);
    await running.stop();
    await assert.rejects(device.connect({ provider: 'iroh', version: 1, data: '{}' }, AbortSignal.timeout(1000)), { code: 'host_unreachable' });
    await assert.rejects(createThisMacProvider({ version: 1, showAgents() {} }).connect(THIS_MAC_ROUTE, AbortSignal.timeout(1000)), { code: 'host_unreachable' });
});

test('an end that breaks the rules loses the pipe, not the Mac', async () => {
    for (const frame of [new Uint8Array(0), Uint8Array.of(9), Uint8Array.of(2, 1), Uint8Array.of(2), new Uint8Array(MAX_MESSAGE_BYTES + 2).fill(1)]) {
        let closed = 0;
        const local = localPipe({ send() {}, close: () => void closed++ });
        local.receive(frame);
        assert.equal(await local.pipe.closed, 'lost');
        assert.equal(closed, 1);
    }
    // More than was allowed to be on its way.
    const local = localPipe({ send() {}, close() {} });
    for (let count = 0; count < 33; count++) local.receive(Uint8Array.of(1, 1));
    assert.equal(await local.pipe.closed, 'lost');
});

test('only a real one on the page counts', () => {
    assert.equal(findThisMac({}), undefined);
    assert.equal(findThisMac({ [THIS_MAC_KEY]: { version: 2, showAgents() {} } }), undefined);
    assert.ok(findThisMac({ [THIS_MAC_KEY]: { version: 1, showAgents() {} } }));
});
