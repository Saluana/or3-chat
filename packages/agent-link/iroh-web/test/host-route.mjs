import assert from 'node:assert/strict';
import test from 'node:test';
import { createIrohHostProvider } from '../../src/providers/iroh/host.ts';
import { readRoute } from '../../src/providers/iroh/route.ts';

test('a home relay change updates the address once and keeps the host identity', async (t) => {
    const id = '12'.repeat(32);
    const first = 'https://usw1-1.relay.n0.iroh.link./';
    const second = 'https://euc1-1.relay.n0.iroh.link./';
    const accepting = Promise.withResolvers();
    let home = first;
    let notify;
    let stopped = false;
    const endpoint = {
        id: () => id,
        homeRelayStatus: () => [{ url: home, isConnected: true }],
        addr: () => ({ relayUrl: () => home }),
        watchAddr(callback) {
            notify = callback;
            return {
                async stop() {
                    stopped = true;
                },
            };
        },
        acceptNext: () => accepting.promise,
        close: async () => accepting.resolve(null),
    };
    let minimal = false;
    const identity = crypto.getRandomValues(new Uint8Array(32));
    const builder = {
        applyMinimal() {
            minimal = true;
        },
        secretKey(key) {
            assert.deepEqual(key, identity);
        },
        alpns(protocols) {
            assert.equal(protocols.length, 1);
        },
        relayMode() {},
        bind: async () => endpoint,
    };
    t.mock.module('@number0/iroh', {
        exports: {
            Endpoint: { builder: () => builder },
            RelayMode: { defaultMode: () => ({}) },
        },
    });
    const changes = [];
    const provider = createIrohHostProvider({
        secretKey: identity,
        relayUrl: 'development',
        onRouteChange: (route) => changes.push(route),
    });
    const running = await provider.start();
    t.after(() => running.stop());
    assert.ok(minimal);
    const before = running.route;
    assert.deepEqual(readRoute(before, 'development'), { id, relay: first.replace('./', '/') });
    home = null;
    notify();
    assert.equal(running.route, before);
    home = second;
    notify();
    notify();
    assert.deepEqual(changes, [running.route]);
    assert.deepEqual(readRoute(running.route, 'development'), { id, relay: second.replace('./', '/') });
    await Promise.all([running.stop(), running.stop()]);
    assert.ok(stopped);
    home = first;
    notify();
    assert.equal(changes.length, 1);
});
