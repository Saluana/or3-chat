/** The commitment and the six digits. See `contract/linking.ts` for why it goes in this order. */
import { toBase64Url } from '../contract/frames.ts';
import type { LinkFromDevice } from '../contract/linking.ts';

const encoder = new TextEncoder();
export const random = (bytes: number) => toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
/** Every part is a list item, so no two different inputs look the same. */
export async function hashOf(...parts: (string | number)[]) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts))));
}
type Hello = Extract<LinkFromDevice, { type: 'link.hello' }>;

/** Also tied to this one handshake, so a commitment can't be carried over from another. */
export const commitTo = async (handshake: Uint8Array, hostNonce: string) =>
    toBase64Url(await hashOf('or3-agent-link/1/commit', toBase64Url(handshake), hostNonce));

/** "482 913" */
export async function sixDigits(handshake: Uint8Array, hello: Hello, hostNonce: string, deviceNonce: string) {
    const { offerId, deviceName, sendingKey } = hello;
    const hash = await hashOf('or3-agent-link/1/code', toBase64Url(handshake), hostNonce, deviceNonce,
        offerId, deviceName, sendingKey.algorithm, sendingKey.spki);
    const digits = String(new DataView(hash.buffer).getBigUint64(0) % 1_000_000n).padStart(6, '0');
    return digits.slice(0, 3) + ' ' + digits.slice(3);
}
