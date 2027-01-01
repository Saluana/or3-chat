import { REMOTE_API, REMOTE_INTENT, remoteLabel, workspaceSite, type ApprovalRequest } from '~~/shared/remote-access/hosted';
import { toBase64Url } from '~~/packages/agent-link/src/contract/frames';
import { sha256Bytes } from '~~/shared/runtime-crypto';

export class DirectoryError extends Error {
    constructor(readonly status: number) { super('Remote access request failed'); }
}

/** This origin only. Never follow a redirect with an invitation, code or verifier. */
export async function directory<T>(path: string, body?: object, signal?: AbortSignal, accountId?: string): Promise<T> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(REMOTE_API + '/' + path, {
        headers: {
            ...REMOTE_INTENT,
            ...(body && { 'content-type': 'application/json' }),
            ...(accountId && { 'x-or3-account-id': accountId }),
        },
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new DirectoryError(response.status);
    return response.status === 204 ? undefined as T : response.json();
}

const key = 'or3:remote:device-verifier';
export async function authorizeOwner(cloudOrigin: string, signal: AbortSignal) {
    if (!remoteLabel(location.hostname, cloudOrigin) && !remoteLabel(location.hostname, workspaceSite(cloudOrigin))) throw new DirectoryError(400);
    const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const verifierHash = toBase64Url(await sha256Bytes(verifier));
    const pending = await directory<ApprovalRequest>('device/start', { verifierHash }, signal);
    const url = new URL(pending.authorizeUrl);
    if (url.origin !== cloudOrigin || url.pathname !== '/remote-access/authorize'
        || url.hash !== '#device=' + pending.requestId || url.username || url.password) throw new DirectoryError(400);
    signal.throwIfAborted();
    sessionStorage.setItem(key, JSON.stringify({ id: pending.requestId, verifier }));
    location.replace(url.href);
}

export async function finishOwner(requestId: string, approval: string | null, signal: AbortSignal) {
    const saved = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    const pending = saved ? JSON.parse(saved) as { id?: unknown; verifier?: unknown } | null : null;
    if (!approval || !pending || pending.id !== requestId || typeof pending.verifier !== 'string') throw new DirectoryError(400);
    const result = await directory<{pending: boolean}>('device/exchange', { requestId, approval, verifier: pending.verifier }, signal);
    if (result.pending) throw new DirectoryError(403);
}

/** Remove one-time links before mounting the page or loading other modules. */
export function takeFragment() {
    const params = new URLSearchParams(location.hash.slice(1));
    const device = params.get('device');
    const invite = params.get('invite');
    if (device !== null || invite !== null) history.replaceState(history.state, '', location.pathname);
    return { device, invite, approval: params.get('approval') };
}
