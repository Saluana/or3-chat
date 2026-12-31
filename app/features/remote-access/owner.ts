import {
    encodeFrame, LinkError, linkErrorText, parseFrameFromHost, toBase64Url,
    type ChallengeAnswer, type LockState, type MessagePipe, type PasskeyJson,
} from '~~/packages/agent-link/src/contract';
import { createIrohDeviceProvider } from '~~/packages/agent-link/src/providers/iroh/device';
import { createLinkedAccess } from '~~/packages/agent-link/src/secure/linked-access';
import { browserStore } from '~~/packages/agent-link/src/secure/device-store';
import { nameThisDevice } from '~~/packages/agent-link/src/secure/passkey';
import type { RemoteDevice } from '~~/shared/remote-access/hosted';
import { directory } from './directory';

const store = browserStore('or3-workspace-link');
export const forgetOwner = () => store.delete('link');

export type Unlock = {
    lock: Extract<LockState, { state: 'setup' | 'locked' }>;
    options?: PasskeyJson;
    error?: string;
};
type OwnerUi = {
    code(value: string): void;
    unlock(request: Unlock): Promise<ChallengeAnswer>;
};

// The Mac accepts one live workspace per device. Two tabs must not take turns evicting each other.
async function claimTab(signal: AbortSignal) {
    if (!('locks' in navigator)) return;
    await new Promise<void>((resolve, reject) => {
        void navigator.locks.request('or3:remote-owner', { ifAvailable: true }, async lock => {
            signal.throwIfAborted();
            if (!lock) throw new LinkError('too_many_connections');
            resolve();
            await new Promise<void>(release => signal.addEventListener('abort', () => release(), { once: true }));
        }).catch(reject);
    });
}

export async function openOwner(info: RemoteDevice, ui: OwnerUi, signal: AbortSignal) {
    if (!info.account || !info.revision || !info.hostKey) throw new LinkError('removed');
    // expiresAt belongs to the Mac's route lease. A delayed reply needs a
    // fresh directory lookup, even when the device is still paired.
    if (!Number.isFinite(info.expiresAt) || info.expiresAt <= Date.now()) throw new LinkError('host_unreachable');
    await claimTab(signal);
    const account = JSON.stringify([location.origin, info.account, info.revision]);
    let grant: string | undefined;
    const provider = createIrohDeviceProvider({
        workspace: true, relayUrl: () => info.relayUrl,
        async beforeConnect({ device }, limit) {
            grant = undefined;
            const admission = await directory<{ grant: string }>('device/admit', { id: device }, limit);
            if (!admission.grant) throw new LinkError('removed');
            grant = admission.grant;
            return true;
        },
    });
    const access = createLinkedAccess({
        provider, store, expectedHostKey: info.hostKey, account: () => account,
        workspaceGrant: () => grant,
    });
    const stored = await store.get('link');
    let link = stored?.link;
    if (stored && (stored.account !== account || toBase64Url(stored.hostKey) !== info.hostKey))
        throw new LinkError('removed');
    signal.throwIfAborted();
    if (!link) {
        if (!info.offer) throw new LinkError('offer_unavailable');
        const attempt = access.link(info.offer, nameThisDevice());
        signal.addEventListener('abort', attempt.cancel, { once: true });
        void attempt.code.then(ui.code, () => {});
        const result = await attempt.outcome;
        signal.removeEventListener('abort', attempt.cancel);
        if (!result.allowed) throw new LinkError(result.reason === 'cancelled' ? 'offer_expired' : result.reason);
        link = result.link;
    }
    signal.throwIfAborted();
    const pipe = await access.open({ ...link, route: info.route }, signal);
    const close = () => pipe.close();
    signal.addEventListener('abort', close, { once: true });
    try {
        signal.throwIfAborted();
        return await unlock(pipe, link.deviceId, ui);
    } catch (error) {
        close();
        throw error;
    }
}

/** Fetch the challenge before the tap so that WebAuthn keeps user activation. */
async function unlock(pipe: MessagePipe, deviceId: string, ui: OwnerUi): Promise<MessagePipe> {
    const reader = pipe.messages[Symbol.asyncIterator]();
    const next = async () => {
        const result = await reader.next();
        if (result.done) throw new LinkError('host_unreachable');
        const frame = parseFrameFromHost(result.value);
        if (frame.type === 'bye') throw new LinkError(frame.reason === 'removed' ? 'removed' : 'remote_off');
        return frame;
    };
    const welcome = await next();
    if (welcome.type !== 'welcome' || welcome.deviceId !== deviceId) throw new LinkError('removed');
    let lock = welcome.lock;
    let id = 0;
    let error: string | undefined;
    while (lock.state !== 'unlocked') {
        if (lock.state === 'blocked') throw new LinkError('blocked');
        const purpose = lock.state === 'setup' ? 'setup' : 'unlock';
        await pipe.send(encodeFrame({ type: 'challenge.ask', id: ++id, purpose }));
        const frame = await next();
        if (frame.type !== 'challenge' || frame.id !== id) throw new LinkError('challenge_expired');
        const answer = await Promise.race([
            ui.unlock({ lock, options: frame.options, error }),
            pipe.closed.then(() => { throw new LinkError('host_unreachable'); }),
        ]);
        await pipe.send(encodeFrame({ type: 'challenge.answer', id: ++id, challengeId: frame.challengeId, answer }));
        const result = await next();
        if (result.type !== 'challenge.result' || result.id !== id) throw new LinkError('protocol_error');
        error = result.ok ? undefined : linkErrorText(result.reason);
        const update = await next();
        if (update.type !== 'lock') throw new LinkError('protocol_error');
        lock = update.lock;
    }
    return {
        closed: pipe.closed, send: bytes => pipe.send(bytes), close: () => pipe.close(),
        messages: { [Symbol.asyncIterator]: () => reader },
    };
}
