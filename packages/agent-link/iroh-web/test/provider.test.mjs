import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { AsyncQueue } from '../../src/queue.ts';
import { createIrohDeviceProvider } from '../../src/providers/iroh/device.ts';
import { createIrohHostProvider } from '../../src/providers/iroh/host.ts';
import { messagePipe } from '../../src/providers/iroh/pipe.ts';
import { makeRoute, readRelaySetting, readRoute } from '../../src/providers/iroh/route.ts';

const id = 'd2'.repeat(32);
const local = 'http://127.0.0.1:24687/';
const home = 'https://usw1-1.relay.n0.iroh.link/';

test('only the selected relay can be dialed, never a URL from an untrusted offer', () => {
    const free = 'development';
    assert.deepEqual(readRoute(makeRoute(id, home.replace('link/', 'link./')), free), { id, relay: home });
    assert.deepEqual(readRoute(makeRoute(id, local), local), { id, relay: local });
    // A relay that moved keeps the link, and an offer naming another one changes nothing.
    assert.deepEqual(readRoute(makeRoute(id, home), local), { id, relay: local });
    assert.deepEqual(readRoute(makeRoute(id, 'https://example.org/'), local), { id, relay: local });
    assert.throws(() => readRoute(makeRoute(id, local), free));
    assert.throws(() => readRoute(makeRoute(id, 'https://example.org/'), free));
    assert.throws(() => readRoute(makeRoute(id, home), 'http://example.org/'));
    assert.throws(() => makeRoute(id, 'http://example.org/'));
    assert.throws(() => makeRoute(id, 'https://user@example.org/'));
    assert.throws(() => readRoute(makeRoute('bad', home), free));
    assert.throws(() => readRoute({ ...makeRoute(id, home), provider: 'memory' }, free));
    assert.throws(() => readRoute({ ...makeRoute(id, home), version: 2 }, free));
    assert.throws(() => readRoute({ ...makeRoute(id, home), data: 'a'.repeat(1025) }, free));
});

test('the free relays are used only when asked for by name', async () => {
    assert.equal(readRelaySetting('development'), 'development');
    assert.equal(readRelaySetting('https://relay.example.com'), 'https://relay.example.com/');
    for (const value of [undefined, '', 'relay.example.com', 'http://relay.example.com/', 'free']) assert.equal(readRelaySetting(value), undefined);
    const device = createIrohDeviceProvider({ relayUrl: () => undefined });
    await assert.rejects(device.connect(makeRoute(id, home), AbortSignal.timeout(1000)), { code: 'no_relay' });
    await assert.rejects(createIrohHostProvider({ secretKey: new Uint8Array(32) }).start());
});

test('cancelled connect and malformed host identity fail before loading either SDK', async () => {
    const device = createIrohDeviceProvider({ relayUrl: () => 'development' });
    await assert.rejects(device.connect(makeRoute(id, home), AbortSignal.abort()), { name: 'AbortError' });
    await assert.rejects(createIrohHostProvider({ secretKey: new Uint8Array(31) }).start(), {
        code: 'protocol_error',
    });
});

function fixture(t, send = async () => {}) {
    const frames = new AsyncQueue();
    const reader = frames[Symbol.asyncIterator]();
    let reads = 0;
    const pipe = messagePipe({
        send,
        async receive() {
            reads++;
            const frame = await reader.next();
            if (frame.done) throw new Error('lost');
            return frame.value;
        },
        close() {
            frames.end();
        },
    });
    t.after(() => frames.end());
    return { frames, pipe, reads: () => reads };
}

test('write backpressure preserves concurrent call order and copies the input before yielding', async (t) => {
    const gate = Promise.withResolvers();
    const sent = [];
    const { pipe, frames } = fixture(t, async (frame) => {
        sent.push(frame);
        await gate.promise;
    });
    const message = Uint8Array.of(1);
    const first = pipe.send(message);
    message.fill(2);
    const second = pipe.send(message);
    await setImmediate();
    assert.equal(sent.length, 1); // stream opener
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(
        sent.map((x) => Array.from(x)),
        [[2], [1, 1], [1, 2]],
    );
    await assert.rejects(pipe.send(new Uint8Array(65537)), { code: 'too_large' });
    frames.end();
    assert.equal(await pipe.closed, 'lost');
});

test('a slow consumer bounds the receive queue', async (t) => {
    const { pipe, frames, reads } = fixture(t);
    for (let i = 0; i < 500; i++) frames.push(Uint8Array.of(1, i));
    await setImmediate();
    assert.equal(reads(), 128);
    const reader = pipe.messages[Symbol.asyncIterator]();
    for (let i = 0; i < 500; i++) assert.deepEqual((await reader.next()).value, Uint8Array.of(i));
    frames.end();
    assert.equal(await pipe.closed, 'lost');
    assert.equal((await reader.next()).done, true);
});

test('unknown, malformed or oversized frames abort the pipe and never reach the app', async (t) => {
    for (const bad of [
        new Uint8Array(),
        Uint8Array.of(8),
        Uint8Array.of(4),
        Uint8Array.of(2, 0),
        new Uint8Array(65538).fill(1),
    ]) {
        const { pipe, frames } = fixture(t);
        frames.push(bad);
        assert.equal(await pipe.closed, 'lost');
        assert.equal((await pipe.messages[Symbol.asyncIterator]().next()).done, true);
        await assert.rejects(pipe.send(new Uint8Array()));
    }
});

test('a silent peer ends the pipe within 20 seconds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { pipe } = fixture(t);
    t.mock.timers.tick(20_000);
    assert.equal(await pipe.closed, 'lost');
});

test('simultaneous closes still drain accepted writes in both directions', async (t) => {
    const gate = Promise.withResolvers();
    const sent = [];
    const { pipe, frames } = fixture(t, async (frame) => {
        if (frame[0] === 1) await gate.promise;
        sent.push(Array.from(frame));
    });
    const first = pipe.send(Uint8Array.of(42));
    const second = pipe.send(Uint8Array.of(43));
    await setImmediate();
    pipe.close();
    frames.push(Uint8Array.of(3));
    await setImmediate();
    gate.resolve();
    await Promise.all([first, second]);
    await setImmediate();
    assert.deepEqual(sent, [[2], [1, 42], [1, 43], [3], [4]]);
    frames.push(Uint8Array.of(4));
    assert.equal(await pipe.closed, 'closed');
});
