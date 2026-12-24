/** What the sending key signs. Both ends build these bytes themselves from the request in front of them. */
import { hashRequest, toBase64Url, type RequestMethod, type SendProof } from '../contract/frames.ts';

/** How far a signature's time may be from the host's clock. The device signs in the host's own time. */
export const PROOF_WINDOW_MS = 2 * 60_000;
/** Stands in for a generation the request itself doesn't mention. The host accepts it only there. */
export const NOT_STATED = 0;

export interface SignedRequest {
    /** The host's channel key, so a signature for one computer means nothing to another. */
    hostKey: string;
    deviceId: string;
    method: RequestMethod;
    path: string;
    body: unknown;
}
/** The generations a request's body names, as the host will look for them. */
export function statedGenerations(body: unknown) {
    const { hostGeneration, bindingGeneration } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const stated = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : NOT_STATED;
    return { hostGeneration: stated(hostGeneration), bindingGeneration: stated(bindingGeneration) };
}
/** Signed once for every connection. The hash covers both keys and is new each time. */
export const connectBytes = (hash: Uint8Array) =>
    new TextEncoder().encode(JSON.stringify(['or3-agent-link/1/connect', toBase64Url(hash)]));
export async function proofBytes({ hostKey, deviceId, method, path, body }: SignedRequest, proof: Omit<SendProof, 'signature'>) {
    return new TextEncoder().encode(JSON.stringify([
        'or3-agent-link/1/send', hostKey, deviceId, proof.hostGeneration, proof.bindingGeneration, proof.deviceGeneration,
        proof.nonce, proof.timestamp, await hashRequest(method, path, body),
    ]));
}
