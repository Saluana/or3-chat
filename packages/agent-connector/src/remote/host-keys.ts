import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadNoise, newStaticKey, type StaticKey } from '../../../agent-link/src/secure/noise.ts';
import type { JournalStore } from '../storage/index.ts';

const wasm = new URL('../../../agent-link/iroh-web/dist/noise_bg.wasm', import.meta.url);

/** This computer's own key for the secure channel. Linked devices remember its public half. */
export async function channelKey(store: JournalStore): Promise<StaticKey> {
    await loadNoise(() => readFile(wasm));
    const fresh = await newStaticKey();
    const kept = Buffer.from(store.hostKey('noise', () =>
        Buffer.concat([fresh.privateKey, fresh.publicKey]).toString('base64url')), 'base64url');
    fresh.privateKey.fill(0);
    if (kept.length !== 64) throw Error('private_record_unavailable');
    return { privateKey: new Uint8Array(kept.subarray(0, 32)), publicKey: new Uint8Array(kept.subarray(32)) };
}
/** Only an address on the network. It proves nothing and opens nothing. */
export const networkKey = (store: JournalStore) =>
    new Uint8Array(Buffer.from(store.hostKey('iroh', () => randomBytes(32).toString('base64url')), 'base64url'));
