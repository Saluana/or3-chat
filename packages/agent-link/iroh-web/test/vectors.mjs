// Compare against snow's copy of the published Cacophony vectors. No test-only
// random source or fixed ephemeral key is linked into either production module.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import init, { Channel } from '../dist/noise.js';

const { vectors } = JSON.parse(await readFile(process.argv[2], 'utf8'));
const bytes = (hex) => Buffer.from(hex, 'hex');
await init({ module_or_path: await readFile(new URL('../dist/noise_bg.wasm', import.meta.url)) });
for (const handshake of ['XX', 'IK']) {
    for (const hash of ['SHA256', 'BLAKE2s']) {
        const pattern = `Noise_${handshake}_25519_ChaChaPoly_${hash}`;
        const vector = vectors.find((item) => item.protocol_name === pattern);
        assert.ok(vector);
        const responder = new Channel(
            pattern,
            false,
            bytes(vector.resp_static),
            null,
            bytes(vector.resp_prologue),
        );
        try {
            // Only the first read is deterministic before snow creates a fresh
            // responder ephemeral. In IK this also authenticates the initiator.
            const first = vector.messages[0];
            assert.ok(bytes(first.payload).equals(responder.read(bytes(first.ciphertext))));
            assert.equal(responder.peer_key()?.length, handshake === 'IK' ? 32 : undefined);
            console.log(pattern, 'first message passed');
        } finally {
            responder.free();
        }
    }
}
