import type { SendingKey } from '../contract/linking.ts';
import { toBase64Url } from '../contract/frames.ts';
import type { DeviceKeys, DeviceStore } from './device-store.ts';
import { newStaticKey, type StaticKey } from './noise.ts';

const algorithms = {
    ed25519: { make: { name: 'Ed25519' }, sign: { name: 'Ed25519' } },
    p256: { make: { name: 'ECDSA', namedCurve: 'P-256' }, sign: { name: 'ECDSA', hash: 'SHA-256' } },
} as const;
const sealing = (iv: Uint8Array) =>
    ({ name: 'AES-GCM', iv: iv as Uint8Array<ArrayBuffer>, additionalData: new TextEncoder().encode('or3-agent-link/1/reading-key') });

async function sealedReadingKey(): Promise<Pick<DeviceKeys, 'seal' | 'reading'>> {
    const seal = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const { privateKey, publicKey } = await newStaticKey();
    try {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = await crypto.subtle.encrypt(sealing(iv), seal, privateKey as Uint8Array<ArrayBuffer>);
        return { seal, reading: { iv, sealed, publicKey } };
    } finally {
        privateKey.fill(0);
    }
}

/** Ed25519 where the browser can make, keep and use such a key. P-256 everywhere else. */
export async function makeKeys(store: DeviceStore): Promise<DeviceKeys> {
    const sealed = await sealedReadingKey();
    for (const algorithm of ['ed25519', 'p256'] as const) {
        try {
            const pair = await crypto.subtle.generateKey(algorithms[algorithm].make, false, ['sign', 'verify']) as CryptoKeyPair;
            await store.put('linking', { ...sealed, sending: { algorithm, pair } });
            const kept = await store.get('linking');
            // Some browsers make a key they can't store.
            const signature = await signWith(kept!, new Uint8Array([1]));
            if (signature.length === 64) return kept!;
        } catch (error) {
            if (algorithm === 'p256') throw error;
        }
    }
    throw new Error('This browser can’t keep a key safely.');
}
/** Wipe `privateKey` as soon as the handshake is over. */
export async function openReadingKey({ seal, reading }: DeviceKeys): Promise<StaticKey> {
    const privateKey = new Uint8Array(await crypto.subtle.decrypt(sealing(reading.iv), seal, reading.sealed));
    return { privateKey, publicKey: reading.publicKey };
}
export async function publicSendingKey({ sending }: DeviceKeys): Promise<SendingKey> {
    const spki = await crypto.subtle.exportKey('spki', sending.pair.publicKey);
    return { algorithm: sending.algorithm, spki: toBase64Url(new Uint8Array(spki)) };
}
export async function signWith({ sending }: DeviceKeys, bytes: Uint8Array) {
    const signature = await crypto.subtle.sign(algorithms[sending.algorithm].sign, sending.pair.privateKey, bytes as Uint8Array<ArrayBuffer>);
    return new Uint8Array(signature);
}
