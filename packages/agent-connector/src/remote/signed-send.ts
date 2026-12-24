/** Did this device sign exactly this request, just now, for the first time? */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { RequestMethod, SendingKey, SendProof } from '../../../agent-link/src/contract/index.ts';
import { PROOF_WINDOW_MS, proofBytes, statedGenerations } from '../../../agent-link/src/secure/proof.ts';
import type { JournalStore, LinkedDeviceRecord } from '../storage/index.ts';

/** Undefined for anything but a well-formed key of the kind it says it is. */
export function readSendingKey({ algorithm, spki }: SendingKey): KeyObject | undefined {
    try {
        const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' });
        const fits = algorithm === 'ed25519' ? key.asymmetricKeyType === 'ed25519'
            : key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
        return fits ? key : undefined;
    } catch {
        return undefined;
    }
}

export async function isSigned(
    store: JournalStore, hostKey: string, device: LinkedDeviceRecord,
    request: { method: RequestMethod; path: string; body: unknown }, proof: SendProof | undefined,
): Promise<boolean> {
    if (!proof || proof.deviceGeneration !== device.generation) return false;
    // The numbers it signed have to be the ones the request itself is judged by.
    const stated = statedGenerations(request.body);
    if (proof.hostGeneration !== stated.hostGeneration || proof.bindingGeneration !== stated.bindingGeneration) return false;
    if (Math.abs(store.now() - proof.timestamp) > PROOF_WINDOW_MS) return false;
    const key = readSendingKey(device.sendingKey);
    if (!key) return false;
    const bytes = await proofBytes({ hostKey, deviceId: device.deviceId, ...request }, proof);
    const signature = Buffer.from(proof.signature, 'base64url');
    const valid = device.sendingKey.algorithm === 'ed25519'
        ? verify(null, bytes, key, signature) : verify('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }, signature);
    if (!valid) return false;
    try {
        store.useNonce(device.deviceId, proof.nonce, proof.timestamp + PROOF_WINDOW_MS);
        return true;
    } catch {
        return false;
    }
}
