/**
 * Layer 2. Turns a provider's pipe into a pipe only the two ends can read or write.
 *
 * The first message starts with two plain bytes, the version and the purpose, so the host knows which
 * handshake to run. Both are also in the prologue, so changing either makes the handshake fail.
 */
import type { Channel } from '../../iroh-web/dist/noise.js';
import {
    hasShape, isCount, LinkError, MAX_FRAME_BYTES, PROTOCOL_VERSION, ProtocolError,
    type MessagePipe, type PipeEnd, type ProviderId,
} from '../contract/index.ts';
import { isLinkOrigin } from './origin.ts';
import { newChannel, type Purpose, type StaticKey } from './noise.ts';

export const HANDSHAKE_MS = 15_000;
const purposes: Record<Purpose, number> = { link: 1, connect: 2 };
/** The largest handshake message: XX's third, with an address in it. */
const MAX_HANDSHAKE_BYTES = 1024;
const nothing = new Uint8Array();
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One failed read, a skipped number or a changed byte ends it for good. */
export class SecurePipe implements MessagePipe {
    readonly messages: AsyncIterable<Uint8Array>;
    readonly closed: Promise<PipeEnd>;
    #pipe: MessagePipe;
    #channel: Channel;
    #broken = false;
    #break!: (end: PipeEnd) => void;
    constructor(pipe: MessagePipe, reader: AsyncIterator<Uint8Array>, channel: Channel) {
        this.#pipe = pipe;
        this.#channel = channel;
        this.closed = Promise.race([pipe.closed, new Promise<PipeEnd>((resolve) => (this.#break = resolve))]);
        this.messages = { [Symbol.asyncIterator]: () => this.#read(reader) };
    }
    async *#read(reader: AsyncIterator<Uint8Array>) {
        try {
            for (;;) {
                const next = await reader.next();
                if (next.done) return;
                let plain: Uint8Array;
                try {
                    plain = this.#channel.read(next.value);
                } catch {
                    this.#broken = true;
                    this.#break('lost');
                    this.#pipe.close();
                    return;
                }
                yield plain;
            }
        } finally {
            // Whoever stopped reading may still have a last word to send.
            void this.#pipe.closed.then(() => {
                this.#broken = true;
                this.#channel.free();
            });
        }
    }
    async send(message: Uint8Array) {
        if (this.#broken) throw new LinkError('host_unreachable');
        if (message.length > MAX_FRAME_BYTES) throw new LinkError('too_large');
        try {
            // Sealed and queued in one step, so numbers always leave in order.
            await this.#pipe.send(this.#channel.write(message));
        } catch (error) {
            // The number is used up, so nothing after this could be read.
            this.#pipe.close();
            throw error;
        }
    }
    close() {
        this.#pipe.close();
    }
}

/** Closes the pipe when the handshake takes too long, fails, or is given up. */
async function within<T>(pipe: MessagePipe, ms: number, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    let give!: (error: unknown) => void;
    const stopped = new Promise<never>((_resolve, reject) => (give = reject));
    const timer = setTimeout(() => give(new LinkError('host_unreachable')), ms);
    const abort = () => give(signal!.reason);
    signal?.addEventListener('abort', abort, { once: true });
    try {
        signal?.throwIfAborted();
        return await Promise.race([work(), stopped]);
    } catch (error) {
        pipe.close();
        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}
async function take(reader: AsyncIterator<Uint8Array>) {
    const next = await reader.next();
    if (next.done) throw new LinkError('host_unreachable');
    if (next.value.length > MAX_HANDSHAKE_BYTES) throw new ProtocolError();
    return next.value;
}
const pack = (value: object) => encoder.encode(JSON.stringify(value));
function unpack(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(decoder.decode(bytes));
    } catch {
        throw new ProtocolError();
    }
}
const requireEmpty = (bytes: Uint8Array) => {
    if (bytes.length) throw new ProtocolError();
};
/** Frees the channel unless it was handed over. */
async function using<T>(channel: Channel, work: () => Promise<T>) {
    try {
        return await work();
    } catch (error) {
        channel.free();
        throw error;
    }
}

interface Dial { provider: ProviderId; key: StaticKey; signal?: AbortSignal; timeoutMs?: number }

/** The device's side of XX. `origin` is where this page lives, which fixes where its passkeys work. */
export function dialLink(pipe: MessagePipe, { provider, key, signal, timeoutMs = HANDSHAKE_MS, origin }: Dial & { origin: string }) {
    return within(pipe, timeoutMs, signal, async () => {
        const channel = await newChannel('link', provider, true, key.privateKey);
        return using(channel, async () => {
            const reader = pipe.messages[Symbol.asyncIterator]();
            await pipe.send(opening('link', channel.write(nothing)));
            requireEmpty(channel.read(await take(reader)));
            const last = channel.write(pack({ origin }));
            // Covers every byte of the handshake, both keys and the address.
            const hash = channel.handshake_hash();
            const hostKey = channel.peer_key()!;
            channel.finish();
            await pipe.send(last);
            return { pipe: new SecurePipe(pipe, reader, channel), hash, hostKey };
        });
    });
}

/**
 * The device's side of IK. Fails unless the other end holds the private half of `hostKey`. `sign` proves
 * with the device's sending key that this is the browser that was linked, because a script in the page
 * could copy the reading key's bytes and that one can't be copied.
 */
export function dialHost(pipe: MessagePipe, { provider, key, signal, timeoutMs = HANDSHAKE_MS, hostKey, sign }:
    Dial & { hostKey: Uint8Array; sign(hash: Uint8Array): Promise<Uint8Array> }) {
    return within(pipe, timeoutMs, signal, async () => {
        const channel = await newChannel('connect', provider, true, key.privateKey, hostKey);
        return using(channel, async () => {
            const reader = pipe.messages[Symbol.asyncIterator]();
            await pipe.send(opening('connect', channel.write(nothing)));
            const clock = unpack(channel.read(await take(reader)));
            if (!hasShape(clock, { now: isCount })) throw new ProtocolError();
            const hash = channel.handshake_hash();
            channel.finish();
            // Someone replaying an old first message can't get this far, so the host waits for it.
            await pipe.send(channel.write(await sign(hash)));
            return { pipe: new SecurePipe(pipe, reader, channel), hostNow: clock.now as number };
        });
    });
}

function opening(purpose: Purpose, message: Uint8Array) {
    const bytes = new Uint8Array(2 + message.length);
    bytes[0] = PROTOCOL_VERSION;
    bytes[1] = purposes[purpose];
    bytes.set(message, 2);
    return bytes;
}

export type Visitor =
    | { purpose: 'link'; pipe: SecurePipe; peerKey: Uint8Array; hash: Uint8Array; origin: string }
    /** The key is proven, not yet known to be allowed. `signature` is over `hash` and still has to be checked. */
    | { purpose: 'connect'; pipe: SecurePipe; peerKey: Uint8Array; hash: Uint8Array; signature: Uint8Array };

/** The host's side of both. */
export function answer(pipe: MessagePipe, options: { provider: ProviderId; key: StaticKey; now: () => number; timeoutMs?: number }): Promise<Visitor> {
    const { provider, key, now, timeoutMs = HANDSHAKE_MS } = options;
    return within(pipe, timeoutMs, undefined, async () => {
        const reader = pipe.messages[Symbol.asyncIterator]();
        const first = await take(reader);
        const purpose = first[1] === purposes.link ? 'link' : first[1] === purposes.connect ? 'connect' : undefined;
        if (first[0] !== PROTOCOL_VERSION || !purpose) throw new ProtocolError();
        const channel = await newChannel(purpose, provider, false, key.privateKey);
        return using(channel, async (): Promise<Visitor> => {
            requireEmpty(channel.read(first.subarray(2)));
            if (purpose === 'connect') {
                const peerKey = channel.peer_key()!;
                const reply = channel.write(pack({ now: now() }));
                const hash = channel.handshake_hash();
                channel.finish();
                await pipe.send(reply);
                const signature = channel.read(await take(reader));
                return { purpose, pipe: new SecurePipe(pipe, reader, channel), peerKey, hash, signature };
            }
            await pipe.send(channel.write(nothing));
            const claim = unpack(channel.read(await take(reader)));
            if (!hasShape(claim, { origin: isLinkOrigin })) throw new ProtocolError();
            const hash = channel.handshake_hash();
            const peerKey = channel.peer_key()!;
            channel.finish();
            return { purpose, pipe: new SecurePipe(pipe, reader, channel), peerKey, hash, origin: claim.origin as string };
        });
    });
}
