/** The device's side of linking and of every connection after it. */
import {
    encodeLinkMessage, LINK_CONFIRM_MS, LINK_OFFER_MS, LinkError, linkErrorText, parseLinkFromHost, toBase64Url,
    type DeviceProvider, type LinkAttempt, type LinkedAccess, type LinkFromDevice, type LinkOffer, type LinkOutcome,
    type MessagePipe, type ProofRequest, type SavedLink, type SendProof,
} from '../contract/index.ts';
import { dialHost, dialLink } from './channel.ts';
import { commitTo, random, sixDigits } from './code.ts';
import { makeKeys, openReadingKey, publicSendingKey, signWith } from './device-keys.ts';
import { belongsTo, browserStore, type DeviceStore } from './device-store.ts';
import { connectBytes, proofBytes, statedGenerations } from './proof.ts';

export interface LinkedAccessOptions {
    provider: DeviceProvider;
    /** The remote workspace directory pins this installation's public key. */
    expectedHostKey?: string;
    /** A single-use directory grant for this connection, only sent over a pinned secure channel. */
    workspaceGrant?(): string | undefined;
    store?: DeviceStore;
    /** This page's own address. Passkeys made while linked only ever work here. */
    origin?: string;
    /** Who is signed in to OR3 here. Undefined while nobody knows, or where there are no accounts. */
    account?(): string | undefined;
    /** Milliseconds since 1970, for tests. */
    now?: () => number;
}

export function createLinkedAccess({ provider, expectedHostKey, workspaceGrant, store = browserStore(), origin = (globalThis as { location?: Location }).location?.origin as string, account = () => undefined, now = Date.now }: LinkedAccessOptions): LinkedAccess {
    /** How far this device's clock is behind the host's. The host says its time in every handshake. */
    let behind = 0;

    function trusted(hostKey: Uint8Array) {
        if (provider.id === 'workspace-iroh' && (!expectedHostKey || !account())) return false;
        return expectedHostKey === undefined || expectedHostKey === toBase64Url(hostKey);
    }

    async function authorize(pipe: MessagePipe) {
        if (provider.id !== 'workspace-iroh') return;
        const grant = workspaceGrant?.();
        if (!grant || !/^[\w-]{43}$/.test(grant)) {
            pipe.close();
            throw new LinkError('removed');
        }
        await pipe.send(new TextEncoder().encode(grant));
    }

    async function own(link: SavedLink) {
        const stored = await store.get('link');
        if (!stored || !trusted(stored.hostKey) || stored.link.deviceId !== link.deviceId || !belongsTo(stored, account())) throw new LinkError('removed');
        return stored;
    }

    async function attempt(offer: LinkOffer, name: string, signal: AbortSignal, showCode: (code: string) => void): Promise<LinkOutcome> {
        let pipe: MessagePipe | undefined;
        const asker = account();
        try {
            const keys = await makeKeys(store);
            const key = await openReadingKey(keys);
            let line;
            try {
                pipe = await provider.connect(offer.route, signal);
                line = await dialLink(pipe, { provider: provider.id, key, signal, origin });
            } finally {
                key.privateKey.fill(0);
            }
            pipe = line.pipe;
            if (!trusted(line.hostKey)) return { allowed: false, reason: 'code_mismatch' };
            await authorize(pipe);
            const send = (message: LinkFromDevice) => pipe!.send(encodeLinkMessage(message));
            let reader = pipe.messages[Symbol.asyncIterator]();
            const stopped = new Promise<never>((_resolve, reject) => {
                const stop = () => {
                    void send({ type: 'link.cancel' }).catch(() => {}).then(() => pipe!.close());
                    reject(signal.reason);
                };
                if (signal.aborted) stop();
                else signal.addEventListener('abort', stop, { once: true });
            });
            stopped.catch(() => {});
            const next = async () => {
                const message = await Promise.race([reader.next(), stopped]);
                if (message.done) throw new LinkError('offer_unavailable');
                return parseLinkFromHost(message.value);
            };

            const hello = { type: 'link.hello', offerId: offer.offerId, deviceName: name, sendingKey: await publicSendingKey(keys) } as const;
            await send(hello);
            const commit = await next();
            if (commit.type === 'link.result' && !commit.allowed) return { allowed: false, reason: commit.reason };
            if (commit.type !== 'link.commit') return { allowed: false, reason: 'code_mismatch' };
            const nonce = random(32);
            await send({ type: 'link.nonce', nonce });
            const reveal = await next();
            if (reveal.type === 'link.result' && !reveal.allowed) return { allowed: false, reason: reveal.reason };
            if (reveal.type !== 'link.reveal' || await commitTo(line.hash, reveal.nonce) !== commit.commitment)
                return { allowed: false, reason: 'code_mismatch' };
            showCode(await sixDigits(line.hash, hello, reveal.nonce, nonce));
            // Only a dropped transport is retryable. Keep the original keys and code in this tab.
            // A new channel must prove it reaches the same Mac before we send the resume request.
            let delay = 300;
            const waitForDecision = async () => {
                for (;;) {
                    const message = await Promise.race([reader.next(), stopped]);
                    if (!message.done) return parseLinkFromHost(message.value);
                    if (provider.id === 'this-mac' || await pipe!.closed !== 'lost') throw new LinkError('offer_unavailable');
                    while (!signal.aborted && account() === asker) {
                        await Promise.race([new Promise(resolve => setTimeout(resolve, delay)), stopped]);
                        delay = Math.min(3000, delay * 2);
                        const reading = await openReadingKey(keys);
                        let replacement;
                        try {
                            pipe = await provider.connect(offer.route, signal);
                            replacement = await dialLink(pipe, { provider: provider.id, key: reading, signal, origin });
                        } catch {
                            pipe?.close();
                            continue;
                        } finally {
                            reading.privateKey.fill(0);
                        }
                        pipe = replacement.pipe;
                        signal.throwIfAborted();
                        if (toBase64Url(replacement.hostKey) !== toBase64Url(line.hostKey) ||
                            account() !== asker) throw new LinkError('removed');
                        reader = pipe.messages[Symbol.asyncIterator]();
                        try {
                            await authorize(pipe);
                            await send({ type: 'link.resume', offerId: offer.offerId, handshake: toBase64Url(line.hash) });
                            break;
                        } catch {
                            pipe.close();
                        }
                    }
                    if (signal.aborted || account() !== asker) throw new LinkError('removed');
                }
            };
            const result = await waitForDecision();
            if (result.type !== 'link.result') return { allowed: false, reason: 'code_mismatch' };
            if (!result.allowed) return { allowed: false, reason: result.reason };
            const link: SavedLink = { deviceId: result.deviceId, hostName: reveal.hostName, route: offer.route, linkedAt: now() };
            // Someone else signed in meanwhile. The yes was not for them.
            const owner = asker ?? account();
            if (account() !== owner) return { allowed: false, reason: 'cancelled' };
            await store.put('link', { link, hostKey: line.hostKey, keys, ...(owner !== undefined && { account: owner }) });
            return { allowed: true, link };
        } catch {
            return { allowed: false, reason: signal.aborted ? 'cancelled' : 'offer_unavailable' };
        } finally {
            if (!signal.aborted) pipe?.close();
            await store.delete('linking').catch(() => {});
        }
    }

    return {
        saved: async () => (await store.get('link'))?.link,
        link(offer, name): LinkAttempt {
            const stop = new AbortController();
            let showCode!: (code: string) => void;
            let noCode!: (error: Error) => void;
            const code = new Promise<string>((resolve, reject) => {
                showCode = resolve;
                noCode = reject;
            });
            code.catch(() => {});
            // The host ends an offer by its own clock. This only covers a host that went quiet.
            let late = false;
            const expire = () => {
                late = true;
                stop.abort();
            };
            let limit = setTimeout(expire, LINK_OFFER_MS + 15_000);
            const outcome = attempt(offer, name, stop.signal, code => {
                clearTimeout(limit);
                limit = setTimeout(expire, LINK_CONFIRM_MS + 15_000);
                showCode(code);
            }).then((result): LinkOutcome => {
                clearTimeout(limit);
                noCode(new Error(linkErrorText('offer_unavailable')));
                return late && !result.allowed ? { allowed: false, reason: 'offer_expired' } : result;
            });
            return { code, outcome, cancel: () => stop.abort() };
        },
        async open(link, signal) {
            const stored = await own(link);
            const key = await openReadingKey(stored.keys);
            try {
                const pipe = await provider.connect(link.route, signal);
                const line = await dialHost(pipe, {
                    provider: provider.id, key, signal, hostKey: stored.hostKey, sign: (hash) => signWith(stored.keys, connectBytes(hash)),
                });
                behind = line.hostNow - now();
                await authorize(line.pipe);
                return line.pipe;
            } finally {
                key.privateKey.fill(0);
            }
        },
        async prove({ link, method, path, body, deviceGeneration }: ProofRequest): Promise<SendProof> {
            const stored = await own(link);
            const proof = {
                nonce: random(16), timestamp: Math.max(0, now() + behind), deviceGeneration, ...statedGenerations(body),
            };
            const bytes = await proofBytes({ hostKey: toBase64Url(stored.hostKey), deviceId: link.deviceId, method, path, body }, proof);
            return { ...proof, signature: toBase64Url(await signWith(stored.keys, bytes)) };
        },
        saveRoute: (route) => store.changeLink((link) => ({ ...link, route })),
        forget: () => store.delete('link'),
    };
}
