import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import init, { Channel, new_key } from '../dist/noise.js';

await init({ module_or_path: await readFile(new URL('../dist/noise_bg.wasm', import.meta.url)) });

const text = new TextEncoder().encode('test bytes');
const empty = new Uint8Array();

function pair(t, kind, hash = 'SHA256') {
    const pattern = `Noise_${kind}_25519_ChaChaPoly_${hash}`;
    const a = new_key(pattern);
    const b = new_key(pattern);
    assert.equal(a.length, 64);
    assert.ok(!a.every((byte, i) => byte === b[i]));
    const left = new Channel(pattern, true, a.subarray(0, 32), kind === 'IK' ? b.subarray(32) : null, text);
    const right = new Channel(pattern, false, b.subarray(0, 32), null, text);
    a.fill(0, 0, 32);
    b.fill(0, 0, 32);
    t.after(() => {
        left.free();
        right.free();
    });
    return { left, right, a, b };
}

function ready(t, kind, hash) {
    const { left, right, a, b } = pair(t, kind, hash);
    assert.deepEqual(right.read(left.write(empty)), empty);
    assert.deepEqual(left.read(right.write(text)), text);
    if (kind === 'XX') assert.deepEqual(right.read(left.write(text)), text);
    assert.deepEqual(left.handshake_hash(), right.handshake_hash());
    assert.deepEqual(left.peer_key(), b.subarray(32));
    assert.deepEqual(right.peer_key(), a.subarray(32));
    left.finish();
    right.finish();
    assert.deepEqual(left.peer_key(), b.subarray(32));
    return { left, right };
}

for (const kind of ['XX', 'IK']) {
    for (const hash of ['SHA256', 'BLAKE2s']) {
        test(`${kind} ${hash} agrees on the hash, keys and transport in both directions`, (t) => {
            const { left, right } = ready(t, kind, hash);
            const large = new Uint8Array(65519).fill(42);
            assert.deepEqual(right.read(left.write(large)), large);
            assert.deepEqual(left.read(right.write(text)), text);
        });
    }
    test(`${kind} cannot recover from a failed handshake read`, (t) => {
        const { left, right } = pair(t, kind);
        assert.throws(() => right.read(empty));
        assert.throws(() => right.read(left.write(empty)), /channel_closed/);
        assert.throws(() => right.write(empty), /channel_closed/);
    });
}

for (const fault of ['tamper', 'skip', 'replay', 'truncate', 'oversize']) {
    test(`${fault} permanently closes both directions`, (t) => {
        const { left, right } = ready(t, 'IK');
        const good = left.write(text);
        let bad = good.slice();
        if (fault === 'tamper') bad[0] ^= 1;
        if (fault === 'skip') bad = left.write(text);
        if (fault === 'replay') right.read(good);
        if (fault === 'truncate') bad = empty;
        if (fault === 'oversize') bad = new Uint8Array(65536);
        assert.throws(() => right.read(bad));
        assert.throws(() => right.read(good), /channel_closed/);
        assert.throws(() => right.write(text), /channel_closed/);
        assert.equal(right.peer_key(), undefined);
    });
}
