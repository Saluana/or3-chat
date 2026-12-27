/**
 * The one build of Noise both ends run. The suites are fixed here and never read from a message.
 * Nothing in this folder makes up its own cryptography.
 */
import type { Channel } from '../../iroh-web/dist/noise.js';
import { handshakePrologue } from '../contract/version.ts';
import type { ProviderId } from '../contract/provider.ts';

/** `link` while neither side knows the other. `connect` once the device knows the host's key. */
export type Purpose = 'link' | 'connect';
export const SUITES = {
    link: 'Noise_XX_25519_ChaChaPoly_SHA256',
    connect: 'Noise_IK_25519_ChaChaPoly_SHA256',
} as const satisfies Record<Purpose, string>;
export const KEY_BYTES = 32;

export interface StaticKey { privateKey: Uint8Array; publicKey: Uint8Array }

let loading: Promise<typeof import('../../iroh-web/dist/noise.js')> | undefined;
/** Node has to hand over the bytes of `noise_bg.wasm`. A browser fetches the file itself. */
export function loadNoise(readWasm?: () => Promise<Uint8Array>) {
    return loading ??= (async () => {
        const noise = await import('../../iroh-web/dist/noise.js');
        await noise.default(readWasm && { module_or_path: await readWasm() as Uint8Array<ArrayBuffer> });
        return noise;
    })().catch((error: unknown) => {
        loading = undefined;
        throw error;
    });
}

export async function newStaticKey(): Promise<StaticKey> {
    const { new_key } = await loadNoise();
    const both = new_key(SUITES.connect);
    const key = { privateKey: both.slice(0, KEY_BYTES), publicKey: both.slice(KEY_BYTES) };
    both.fill(0);
    return key;
}

export async function newChannel(
    purpose: Purpose, provider: ProviderId, first: boolean, privateKey: Uint8Array, peer?: Uint8Array,
): Promise<Channel> {
    const noise = await loadNoise();
    return new noise.Channel(SUITES[purpose], first, privateKey, peer ?? null, handshakePrologue(purpose, provider));
}
