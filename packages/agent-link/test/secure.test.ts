import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLinkedAccess } from '../src/secure/linked-access.ts';
import type { MessagePipe } from '../src/contract/index.ts';
import { answer, dialHost, dialLink } from '../src/secure/channel.ts';
import { makeKeys, publicSendingKey, signWith } from '../src/secure/device-keys.ts';
import type { DeviceStore } from '../src/secure/device-store.ts';
import { isEasyPin, nameThisDevice, readLinkOffers } from '../src/secure/index.ts';
import { loadNoise, newStaticKey } from '../src/secure/noise.ts';
import { MemoryNetwork } from '../test-kit/index.ts';

await loadNoise(() => readFile(new URL('../iroh-web/dist/noise_bg.wasm', import.meta.url)));
async function line() {
    const network = new MemoryNetwork();
    const host = await network.host().start();
    const arriving = host.pipes[Symbol.asyncIterator]();
    const near = await network.device.connect(host.route, AbortSignal.timeout(1000));
    return { network, near, far: (await arriving.next()).value as MessagePipe };
}
const origin = 'https://or3.example';
const provider = 'memory' as const;

test('linking gives both ends the same handshake, each other’s keys and the page’s address', async () => {
    const [host, device] = await Promise.all([newStaticKey(), newStaticKey()]);
    const { near, far } = await line();
    const [mine, visitor] = await Promise.all([
        dialLink(near, { provider, key: device, origin }), answer(far, { provider, key: host, now: () => 5 }),
    ]);
    assert.ok(visitor.purpose === 'link');
    assert.deepEqual([visitor.hash, visitor.peerKey, visitor.origin], [mine.hash, device.publicKey, origin]);
    assert.deepEqual(mine.hostKey, host.publicKey);
    // A last word still goes out after one end stops reading.
    await mine.pipe.send(new Uint8Array([1]));
    for await (const bytes of visitor.pipe.messages) {
        assert.deepEqual([...bytes], [1]);
        break;
    }
    await visitor.pipe.send(new Uint8Array([2]));
    visitor.pipe.close();
    const heard = [];
    for await (const bytes of mine.pipe.messages) heard.push(...bytes);
    assert.deepEqual(heard, [2]);
});

test('a handshake with the wrong host, provider, address or no answer fails and closes', async () => {
    const [host, other, device] = await Promise.all([newStaticKey(), newStaticKey(), newStaticKey()]);
    const run = async (dial: (pipe: MessagePipe) => Promise<unknown>, by: 'memory' | 'iroh' = provider) => {
        const { near, far } = await line();
        const both = await Promise.allSettled([dial(near), answer(far, { provider: by, key: host, now: () => 5, timeoutMs: 100 })]);
        await Promise.all([near.closed, far.closed]);
        return both.map(({ status }) => status);
    };
    const timeoutMs = 100;
    const sign = async () => new Uint8Array(64);
    const bad = ['rejected', 'rejected'];
    assert.deepEqual(await run((pipe) => dialHost(pipe, { provider, key: device, hostKey: other.publicKey, sign, timeoutMs })), bad);
    assert.deepEqual(await run((pipe) => dialHost(pipe, { provider, key: device, hostKey: host.publicKey, sign, timeoutMs }), 'iroh'), bad);
    for (const strange of ['http://or3.example', 'https://or3.example/path', 'null'])
        assert.equal((await run((pipe) => dialLink(pipe, { provider, key: device, origin: strange, timeoutMs })))[1], 'rejected', strange);
    assert.deepEqual(await run(async (pipe) => { await new Promise((resolve) => setTimeout(resolve, 150)); await pipe.send(new Uint8Array([1])); }), bad);
});

test('a workspace link verifies the directory pin before sending the pairing hello', async () => {
    const { near, far } = await line();
    const records = new Map<string, unknown>();
    const store = {
        get: async (name: string) => records.get(name),
        put: async (name: string, value: unknown) => { records.set(name, value); },
        delete: async (name: string) => { records.delete(name); },
    } as DeviceStore;
    const access = createLinkedAccess({
        provider: { id: 'workspace-iroh', connect: async () => near }, origin, store,
        account: () => 'owner', expectedHostKey: 'wrong-key',
    });
    const attempt = access.link({
        offerId: 'A'.repeat(22), route: { provider: 'iroh', version: 1, data: 'test' }, endsAt: Date.now() + 1000,
    }, 'Phone');
    const other = await answer(far, { key: await newStaticKey(), provider: 'workspace-iroh', now: Date.now });
    assert.equal((await other.pipe.messages[Symbol.asyncIterator]().next()).done, true);
    assert.deepEqual(await attempt.outcome, { allowed: false, reason: 'code_mismatch' });
    assert.equal(await access.saved(), undefined);
});

test('a browser that can’t make or keep an Ed25519 key signs with P-256', async (t) => {
    const kept = new Map<string, any>();
    let forgetful = false;
    const store = {
        get: async (name: string) => kept.get(name),
        put: async (name: string, value: any) => {
            if (forgetful && value.sending.algorithm === 'ed25519') throw new DOMException('no', 'DataCloneError');
            kept.set(name, value);
        },
        delete: async (name: string) => void kept.delete(name),
    } as DeviceStore;
    assert.equal((await makeKeys(store)).sending.algorithm, 'ed25519');
    forgetful = true;
    assert.equal((await makeKeys(store)).sending.algorithm, 'p256');
    forgetful = false;
    const make = crypto.subtle.generateKey.bind(crypto.subtle);
    t.mock.method(crypto.subtle, 'generateKey', async (...args: Parameters<typeof make>) => {
        if ((args[0] as { name: string }).name === 'Ed25519') throw new DOMException('no', 'NotSupportedError');
        return make(...args);
    });
    const keys = await makeKeys(store);
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal((await publicSendingKey(keys)).algorithm, 'p256');
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.sending.pair.publicKey, (await signWith(keys, bytes)) as Uint8Array<ArrayBuffer>, bytes));
});

test('small helpers', () => {
    for (const pin of ['000000', '123456', '654321', '121212', '111222', '123123']) assert.equal(isEasyPin(pin), true, pin);
    for (const pin of ['802417', '918273']) assert.equal(isEasyPin(pin), false, pin);
    const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15';
    assert.equal(nameThisDevice({ userAgent: safari, maxTouchPoints: 5 }), 'Safari on iPad');
    assert.equal(nameThisDevice({ userAgent: safari }), 'Safari on Mac');
    assert.equal(nameThisDevice({ userAgent: '' }), 'A browser');
    const offer = { offerId: 'A'.repeat(22), route: { provider: 'memory', version: 1, data: 'x' }, expiresAt: 5 };
    assert.equal(readLinkOffers({ offers: [offer, null, { ...offer, offerId: 'short' }] })[0]?.endsAt, 5);
    assert.equal(readLinkOffers({ offers: [offer, null, { ...offer, offerId: 'short' }] }).length, 1);
    assert.deepEqual([readLinkOffers(null), readLinkOffers({ offers: {} })], [[], []]);
});
