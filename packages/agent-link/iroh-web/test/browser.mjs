// Run directly with Node 24. The mounted files come from this checkout only.
// No app server, browser profile, real keys or external services are needed.
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { chromium, firefox, webkit } from 'playwright';
import { createIrohHostProvider } from '../../src/providers/iroh/host.ts';
import { runHostChecks, serveProviderChecks } from '../../test-kit/provider-checks.ts';
import init, { Channel, new_key } from '../dist/noise.js';

// A relay that asks before it lets anyone in, like OR3's own. See gated-relay.toml.
const gated = process.env.IROH_GATE === '1';
const relayUrl =
    process.env.IROH_PUBLIC === '1'
        ? 'development'
        : (process.env.IROH_RELAY_URL ?? 'http://127.0.0.1:' + (gated ? 24692 : 24687) + '/');
const runs = Number(process.env.IROH_RUNS ?? 1);
assert.ok(Number.isSafeInteger(runs) && runs >= 1);
assert.ok(runs === 1 || new URL(relayUrl).hostname === '127.0.0.1');
const port = process.env.IROH_PUBLIC === '1' ? 24688 : 24686;
const origin = 'http://127.0.0.1:' + port;
const files = [
    'src/providers/iroh/device.ts',
    'src/providers/iroh/pipe.ts',
    'src/providers/iroh/route.ts',
    'src/queue.ts',
    'test-kit/provider-checks.ts',
    ...(await readdir(new URL('../../src/contract/', import.meta.url)))
        .filter((file) => file.endsWith('.ts'))
        .map((file) => 'src/contract/' + file),
    'iroh-web/dist/iroh.js',
    'iroh-web/dist/iroh_bg.wasm',
    'iroh-web/dist/noise.js',
    'iroh-web/dist/noise_bg.wasm',
];
const assets = new Map();
for (const file of files) {
    const raw = await readFile(new URL('../../' + file, import.meta.url));
    assets.set(origin + '/' + file, {
        contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
        body: file.endsWith('.ts') ? stripTypeScriptTypes(raw.toString()) : raw,
    });
}

async function noise(page, kind) {
    await init({ module_or_path: assets.get(origin + '/iroh-web/dist/noise_bg.wasm').body });
    const pattern = 'Noise_' + kind + '_25519_ChaChaPoly_SHA256';
    const key = new_key(pattern);
    const server = new Channel(pattern, false, key.subarray(0, 32), null, []);
    const peer = kind === 'IK' ? Array.from(key.subarray(32)) : null;
    key.fill(0);
    const client = await page.evaluateHandle(
        async ({ pattern, peer }) => {
            const wasm = await import('/iroh-web/dist/noise.js');
            await wasm.default();
            const key = wasm.new_key(pattern);
            const ch = new wasm.Channel(pattern, true, key.subarray(0, 32), peer, []);
            key.fill(0);
            return ch;
        },
        { pattern, peer },
    );
    try {
        server.read(await client.evaluate((ch) => Array.from(ch.write([]))));
        const reply = await client.evaluate(
            (ch, { message, kind }) => {
                ch.read(message);
                const last = kind === 'XX' ? Array.from(ch.write([])) : null;
                const hash = Array.from(ch.handshake_hash());
                ch.finish();
                return { last, hash, message: Array.from(ch.write([1, 2, 3])) };
            },
            { message: Array.from(server.write([])), kind },
        );
        if (reply.last) server.read(reply.last);
        assert.deepEqual(Array.from(server.handshake_hash()), reply.hash);
        server.finish();
        assert.deepEqual(Array.from(server.read(reply.message)), [1, 2, 3]);
    } finally {
        server.free();
        await client.evaluate((ch) => ch.free());
        await client.dispose();
    }
}

async function smoke(page, provider) {
    const host = await provider.start();
    try {
        const open = host.pipes[Symbol.asyncIterator]().next();
        const device = await page.evaluateHandle(async (route) => {
            const pipe = await window.device.connect(route, new AbortController().signal);
            const iterator = pipe.messages[Symbol.asyncIterator]();
            await pipe.send(new Uint8Array(65536).fill(77));
            return { pipe, iterator };
        }, host.route);
        const pipe = (await open).value;
        const next = pipe.messages[Symbol.asyncIterator]();
        assert.deepEqual((await next.next()).value, new Uint8Array(65536).fill(77));
        await pipe.send(Uint8Array.of(1));
        pipe.close();
        assert.deepEqual(
            await device.evaluate(async ({ pipe, iterator }) => {
                const value = await iterator.next();
                return [Array.from(value.value), (await iterator.next()).done, await pipe.closed];
            }),
            [[1], true, 'closed'],
        );
        assert.equal(await pipe.closed, 'closed');
        await device.dispose();
    } finally {
        await host.stop();
    }
}

const known = new Set();
async function gate(page) {
    await assert.rejects(
        page.evaluate(
            async ({ relayUrl, route }) => {
                const { createIrohDeviceProvider } = await import('/src/providers/iroh/device.ts');
                window.asked = [];
                window.away = false;
                window.device = createIrohDeviceProvider({
                    relayUrl: () => relayUrl,
                    async beforeConnect(ids) {
                        window.asked.push(ids);
                        if (window.away) throw Error('OR3 is away');
                        await window.register(ids);
                    },
                });
                await createIrohDeviceProvider({ relayUrl: () => relayUrl }).connect(route, AbortSignal.timeout(3_000));
            },
            { relayUrl, route: { provider: 'iroh', version: 1, data: JSON.stringify({ id: 'd2'.repeat(32), relay: relayUrl }) } },
        ),
    );
    // Nobody has told OR3 about this computer, yet it can already show its address.
    const began = performance.now();
    const host = await createIrohHostProvider({ secretKey: randomBytes(32), relayUrl }).start();
    const shown = performance.now() - began;
    try {
        const id = JSON.parse(host.route.data).id;
        assert.ok(!known.has(id));
        // Long enough that iroh itself would only look again after a long pause.
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        const waiting = host.pipes[Symbol.asyncIterator]();
        const open = () =>
            page.evaluateHandle(async (route) => {
                const start = performance.now();
                const pipe = await window.device.connect(route, AbortSignal.timeout(30_000));
                return { pipe, ms: performance.now() - start };
            }, host.route);
        const close = async (handle) => {
            await handle.evaluate(({ pipe }) => (pipe.close(), pipe.closed));
            await page.waitForTimeout(500);
        };
        const first = await open();
        const ms = await first.evaluate(({ ms }) => ms);
        assert.ok(known.has(id));
        assert.ok((await waiting.next()).value);
        await close(first);
        // The same page comes back under the same name, without asking OR3.
        const again = await open();
        assert.equal(await page.evaluate(() => window.asked.length), 1);
        // Two connections at once never share a name.
        const second = await open();
        const asked = await page.evaluate(() => window.asked);
        assert.equal(asked.length, 2);
        assert.notEqual(asked[0].device, asked[1].device);
        assert.ok(asked.every((ids) => ids.host === id));
        await close(second);
        await close(again);
        // After a failed attempt it asks again. OR3 being away doesn't stop a page the relay knows.
        await page.evaluate(async () => {
            window.away = true;
            const nobody = { provider: 'iroh', version: 1, data: JSON.stringify({ id: 'd2'.repeat(32), relay: window.relayUrl }) };
            await window.device.connect(nobody, AbortSignal.timeout(1_000)).catch(() => {});
        });
        const third = await open();
        await close(third);
        console.log(JSON.stringify({ shownMs: Math.round(shown), firstLinkMs: Math.round(ms) }));
    } finally {
        const stopping = performance.now();
        await host.stop();
        assert.ok(performance.now() - stopping < 5_000);
    }
    const never = await createIrohHostProvider({ secretKey: randomBytes(32), relayUrl }).start();
    const stopping = performance.now();
    await never.stop();
    assert.ok(performance.now() - stopping < 3_000);
}

// The host checks live in Node. Only bridge calls to the actual in-page device.
function browserDevice(page) {
    return {
        id: 'iroh',
        async connect(route) {
            const handle = await page.evaluateHandle(async (route) => {
                const pipe = await window.device.connect(route, AbortSignal.timeout(30_000));
                return { pipe, reader: pipe.messages[Symbol.asyncIterator]() };
            }, route);
            const closed = handle.evaluate(({ pipe }) => pipe.closed);
            return {
                send: (bytes) =>
                    handle.evaluate(({ pipe }, data) => pipe.send(Uint8Array.from(data)), Array.from(bytes)),
                closed,
                close: () => {
                    void handle.evaluate(({ pipe }) => pipe.close());
                },
                messages: {
                    async *[Symbol.asyncIterator]() {
                        for (;;) {
                            const value = await handle.evaluate(async ({ reader }) => {
                                const result = await reader.next();
                                return result.done ? null : Array.from(result.value);
                            });
                            if (!value) return;
                            yield Uint8Array.from(value);
                        }
                    },
                },
            };
        },
    };
}

async function contract(page, host) {
    return page.evaluate(async (route) => {
        const { runProviderChecks } = await import('/test-kit/provider-checks.ts');
        const { IrohPipe } = await import('/iroh-web/dist/iroh.js');
        const connect = IrohPipe.connect;
        const id = JSON.parse(route.data).id;
        let raw;
        // Terminate QUIC below the provider, without exchanging END and ACK.
        IrohPipe.connect = async (...args) => {
            const pipe = await connect(...args);
            if (args[1] === id) raw = pipe;
            return pipe;
        };
        try {
            return await runProviderChecks({
                device: window.device,
                route,
                cut: () => raw.close(),
            });
        } finally {
            IrohPipe.connect = connect;
        }
    }, host.route);
}

async function run(engine) {
    const browser = await engine.launch();
    const deadline = setTimeout(() => {
        console.error('test deadline');
        void browser.close();
    }, 120_000 * runs);
    try {
        const page = await browser.newPage();
        const loaded = [];
        page.on('request', (request) => loaded.push(request.url()));
        await page.goto(origin);
        await page.evaluate(async (relayUrl) => {
            const { createIrohDeviceProvider } = await import('/src/providers/iroh/device.ts');
            window.relayUrl = relayUrl;
            window.device = createIrohDeviceProvider({ relayUrl: () => relayUrl });
        }, relayUrl);
        assert(!loaded.some((url) => url.includes('/dist/')));
        await noise(page, 'XX');
        await noise(page, 'IK');
        assert(!loaded.some((url) => url.includes('/dist/iroh')));
        if (gated) {
            await page.exposeFunction('register', (ids) => void (known.add(ids.host), known.add(ids.device)));
            await gate(page);
            console.log(engine.name(), browser.version(), 'gate passed');
            return;
        }
        const secretKey = randomBytes(32);
        const create = () => createIrohHostProvider({ secretKey, relayUrl });
        if (process.env.IROH_PUBLIC === '1') {
            await smoke(page, create());
            console.log(engine.name(), browser.version(), 'public smoke passed');
            return;
        }
        const verify = (results, round) => {
            const failures = results.filter((result) => !result.ok || result.skipped);
            if (!round || failures.length) console.log(engine.name(), JSON.stringify(results));
            assert.deepEqual(failures, []);
        };
        // Keep one live host for 100 consecutive runs. Separately restart hosts
        // with stable keys. These may overlap the device checks on the same page.
        const host = await serveProviderChecks(create());
        const restart = async (lane) => {
            for (let round = lane; round < runs; round += 3) {
                const key = randomBytes(32);
                verify(
                    await runHostChecks(
                        () => createIrohHostProvider({ secretKey: key, relayUrl }),
                        browserDevice(page),
                    ),
                    round,
                );
            }
        };
        async function repeat() {
            for (let round = 0; round < runs; round++) {
                verify(await contract(page, host), round);
                if ((round + 1) % 10 === 0) console.log(engine.name(), round + 1, new Date().toISOString());
            }
        }
        try {
            await Promise.all([repeat(), restart(0), restart(1), restart(2)]);
        } finally {
            await host.stop();
        }
        console.log(engine.name(), browser.version(), 'passed', runs);
    } finally {
        clearTimeout(deadline);
        await browser.close();
    }
}

const server = createServer((request, response) => {
    if (request.url === '/')
        return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
    const file = assets.get(origin + request.url);
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': file.contentType }).end(file.body);
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const doorman = createServer((request, response) => {
    const allowed = known.has(request.headers['x-iroh-endpoint-id']);
    response.writeHead(allowed ? 200 : 403).end(allowed ? 'true' : '');
});
if (gated) await new Promise((resolve) => doorman.listen(24693, '127.0.0.1', resolve));
try {
    const engines = [chromium, webkit, firefox];
    const only = process.env.IROH_ENGINE;
    await Promise.all(engines.filter((engine) => !only || engine.name() === only).map(run));
} finally {
    server.close();
    doorman.close();
}
