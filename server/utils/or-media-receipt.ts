import { createHmac, timingSafeEqual } from 'node:crypto';

import { encryptBackgroundCredential, decryptBackgroundCredential } from './background-jobs/crypto';

// The encrypted handle survives job cleanup, but only the same account,
// workspace, endpoint and billing credential can reopen it.
function recoveryKey(credential: string, user: string, workspace: string) {
    return createHmac('sha256', credential).update(JSON.stringify(['or3-video-recovery', user, workspace])).digest('hex');
}

export function sealVideo(credential: string, user: string, workspace: string, poll: string, model: string, expires: number) {
    return encryptBackgroundCredential(JSON.stringify({ poll, model, expires }), recoveryKey(credential, user, workspace));
}

export function openVideo(credential: string, user: string, workspace: string, token: string) {
    try {
        if (token.split('.').length !== 4) return;
        const record = JSON.parse(decryptBackgroundCredential(token, recoveryKey(credential, user, workspace))) as Record<string, unknown>;
        if (typeof record.poll === 'string' && record.poll && typeof record.model === 'string' && record.model &&
            typeof record.expires === 'number' && Number.isSafeInteger(record.expires)) {
            if (record.expires <= Date.now()) return 'expired' as const;
            return { poll: record.poll, model: record.model, expires: record.expires };
        }
    } catch { /* Invalid or revoked handle. */ }
}

// A user's access to the instance key does not confer access to every job on it.
export function videoProof(key: string, user: string, workspace: string, poll: string, expires: number, model?: string, appendHash?: string) {
    const identity = appendHash ? ['or3-scene-v1', user, workspace, poll, expires, model, appendHash]
        : model ? ['or3-video-v2', user, workspace, poll, expires, model] : ['or3-video-v1', user, workspace, poll, expires];
    return createHmac('sha256', key).update(JSON.stringify(identity)).digest('hex');
}

export function verifyVideoProof(key: string, user: string, workspace: string,
    receipt: { poll: string; expires: number; proof: string; model?: string; appendHash?: string }) {
    const expected = videoProof(key, user, workspace, receipt.poll, receipt.expires, receipt.model, receipt.appendHash);
    return receipt.expires > Date.now() && /^[a-f0-9]{64}$/.test(receipt.proof)
        && timingSafeEqual(Buffer.from(expected), Buffer.from(receipt.proof));
}
