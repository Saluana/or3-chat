/** The host's side of linking one device. The order of these messages is explained in `contract/linking.ts`. */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
    encodeLinkMessage, LINK_CONFIRM_MS, LINK_OFFER_MS, parseLinkFromDevice, toBase64Url,
    type LinkFromDevice, type LinkFromHost, type LinkOffer, type LinkRefusal, type LinkStatus, type MessagePipe, type Route,
} from '../../../agent-link/src/contract/index.ts';
import type { Visitor } from '../../../agent-link/src/secure/channel.ts';
import { commitTo, random, sixDigits } from '../../../agent-link/src/secure/code.ts';
import type { HostPrompts } from '../server/host-prompts.ts';
import type { JournalStore } from '../storage/index.ts';
import { askOnHost } from './host-question.ts';
import type { MacQuestions } from './mac-questions.ts';
import { readSendingKey } from './signed-send.ts';

/** How long the device may take for each step that no person is part of. */
const STEP_MS = 10_000;
type Ending = Extract<LinkStatus, { phase: 'ended' }>['reason'];

/** Someone who neither answers nor listens can't keep a connection waiting. */
export async function inTime<T>(work: Promise<T>, ms = STEP_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(Error('too_slow')), ms)));
    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** The device at the other end while it is being linked. */
class LinkLine {
    readonly pipe: MessagePipe;
    readonly hash: Uint8Array;
    #reader: AsyncIterator<Uint8Array>;
    constructor(pipe: MessagePipe, hash: Uint8Array, reader?: AsyncIterator<Uint8Array>) {
        this.pipe = pipe;
        this.hash = hash;
        this.#reader = reader ?? pipe.messages[Symbol.asyncIterator]();
    }
    send = (message: LinkFromHost) => inTime(this.pipe.send(encodeLinkMessage(message)));
    refuse = async (reason: LinkRefusal) => {
        await this.send({ type: 'link.result', allowed: false, reason }).catch(() => {});
        this.pipe.close();
    };
    next = async () => {
        const message = await inTime(this.#reader.next());
        if (message.done) throw Error('link_ended');
        return parseLinkFromDevice(message.value);
    };
    // A closed tab or an explicit cancel ends pairing. A lost connection may resume.
    interrupted = async () => {
        const message = await this.#reader.next();
        return message.done && await this.pipe.closed === 'lost';
    };
    /** It said something out of turn, or it is gone. */
    left = () => this.#reader.next().then(() => {}, () => {});
}
type Hello = Extract<LinkFromDevice, { type: 'link.hello' }>;
/** Both ends show their hidden numbers, which gives the six digits. */
async function compareNumbers({ hash, send, next }: LinkLine, hello: Hello, hostName: string) {
    const nonce = random(32);
    await send({ type: 'link.commit', commitment: await commitTo(hash, nonce) });
    const reply = await next();
    if (reply.type !== 'link.nonce') throw Error('link_ended');
    await send({ type: 'link.reveal', nonce, hostName });
    return sixDigits(hash, hello, nonce, reply.nonce);
}
export const connectedAgents = (store: JournalStore, ownerId: string) =>
    store.listBindings(ownerId).filter(({ status }) => status !== 'disconnected').map(({ id }) => id);

/**
 * The workspace window of the Mac app asks to use the agents on this same computer. The shell connects
 * both ends and says which address the page has, so there is no offer and no code to compare.
 */
export async function linkSite(
    { pipe, hash, peerKey, origin }: Extract<Visitor, { purpose: 'link' }>, site: string | undefined,
    { store, ownerId, mac, linked }: { store: JournalStore; ownerId: string; mac: MacQuestions; linked(): void },
) {
    const line = new LinkLine(pipe, hash);
    const stop = new AbortController();
    try {
        const hello = await line.next();
        if (hello.type !== 'link.hello' || origin !== site || !readSendingKey(hello.sendingKey)) return await line.refuse('link_refused');
        await compareNumbers(line, hello, store.getHostState().hostName);
        void line.left().then(() => stop.abort());
        const { host } = new URL(origin);
        const allowed = await mac.ask({
            kind: 'allow_site', title: `Let ${host} use the agents on this Mac?`,
            message: 'Its pages could then read your agent chats, and send messages while unlocked. Only allow a server you trust.',
            confirm: 'Allow', cancel: 'Don’t allow', origin,
        }, stop.signal);
        if (!allowed) return await line.refuse('link_refused');
        if (store.getHostState().paused) return await line.refuse('remote_off');
        // Someone may sign in to their server without ever opening the app's own agent screen. This is their yes.
        store.setToggles({ instanceEnabled: true, userEnabled: true });
        // Whoever used this server here before, perhaps with another account, is replaced.
        for (const device of store.linkedDevices())
            if (device.method?.kind === 'mac' && device.origin === origin) store.removeLinkedDevice(device.deviceId);
        const deviceId = randomUUID();
        store.addLinkedDevice({
            deviceId, name: `OR3 on this Mac · ${host}`.slice(0, 80), readingKey: toBase64Url(peerKey), sendingKey: hello.sendingKey, origin,
            agentIds: connectedAgents(store, ownerId), allAgents: true, approvals: true, lockReading: false, linkedAt: store.now(), generation: 1, wrongPins: 0,
            method: { kind: 'mac' },
        });
        try {
            await line.send({ type: 'link.result', allowed: true, deviceId });
        } catch {
            store.removeLinkedDevice(deviceId);
            return;
        } finally {
            linked();
        }
        pipe.close();
    } catch {
        await line.refuse('link_refused');
    }
}

interface Open {
    offer: LinkOffer;
    used: boolean;
    stop: AbortController;
    timer: NodeJS.Timeout;
    resume?: (line: LinkLine, peer: Uint8Array, origin: string, handshake: string) => boolean;
}
export interface LinkingOptions {
    store: JournalStore;
    prompts: HostPrompts;
    ownerId: string;
    /** The OR3 server the Mac app uses now. */
    server(): string | undefined;
    changed(): void;
    /** Nobody can show a dialog, so the question waits in the terminal. */
    waiting?(): void;
}
export class Linking {
    #options: LinkingOptions;
    #status: LinkStatus = { phase: 'off' };
    /** The offer and everything that came of it. Only one at a time. */
    #current?: Open;
    // The reply can be queued just as Safari suspends. Re-deliver only its existing
    // device ID, never an approval or a new grant, to the same authenticated tab.
    #receipt?: { offerId: string; handshake: string; deviceId: string; endsAt: number };
    constructor(options: LinkingOptions) {
        this.#options = options;
    }
    get status() {
        return this.#status;
    }
    /** An offer is open, or someone is being asked about a device. */
    get active() {
        return this.#current !== undefined;
    }
    offer(route: Route): LinkStatus {
        this.end('cancelled');
        const offer = { offerId: random(16), route, endsAt: this.#options.store.now() + LINK_OFFER_MS };
        const timer = setTimeout(() => this.end('offer_expired'), LINK_OFFER_MS);
        timer.unref();
        this.#current = { offer, used: false, stop: new AbortController(), timer };
        return this.set({ phase: 'waiting', offer });
    }
    /** Ends whatever is open. Nothing that was waiting for it can still be allowed. */
    end(reason: Ending) {
        this.#receipt = undefined;
        const current = this.#current;
        if (!current) return;
        this.#current = undefined;
        clearTimeout(current.timer);
        current.stop.abort(reason);
        this.set({ phase: 'ended', reason });
    }
    private set(status: LinkStatus) {
        this.#status = status;
        this.#options.changed();
        return status;
    }

    async receive({ pipe, hash, peerKey, origin }: Extract<Visitor, { purpose: 'link' }>, reader?: AsyncIterator<Uint8Array>) {
        const { store, prompts, ownerId, waiting } = this.#options;
        const line = new LinkLine(pipe, hash, reader);
        const { refuse, next } = line;
        let mine: Open | undefined;
        try {
            const hello = await next();
            const current = this.#current;
            if (hello.type === 'link.resume') {
                const receipt = this.#receipt;
                if (receipt && receipt.offerId === hello.offerId && receipt.handshake === hello.handshake &&
                    receipt.endsAt > store.now()) {
                    const device = store.linkedDevice(receipt.deviceId);
                    if (device?.origin === origin && device.readingKey === toBase64Url(peerKey)) {
                        await line.send({ type: 'link.result', allowed: true, deviceId: device.deviceId });
                        pipe.close();
                        return;
                    }
                }
                if (current?.offer.offerId !== hello.offerId ||
                    !current.resume?.(line, peerKey, origin, hello.handshake)) await refuse('offer_unavailable');
                return;
            }
            if (hello.type !== 'link.hello' || !current || current.used ||
                !timingSafeEqual(Buffer.from(current.offer.offerId), Buffer.from(hello.offerId))) return await refuse('offer_unavailable');
            // One device, one try. Whoever comes next needs a new offer, even if this one fails.
            current.used = true;
            mine = current;
            const { offer, stop } = current;
            /** Asked again after every wait. */
            const stopped = () => stop.signal.aborted;
            if (offer.endsAt <= store.now()) {
                this.end('offer_expired');
                return await refuse('offer_expired');
            }
            if (!readSendingKey(hello.sendingKey)) throw Error('unusable_key');

            const code = await compareNumbers(line, hello, store.getHostState().hostName);
            if (stopped()) return await refuse(stop.signal.reason === 'offer_expired' ? 'offer_expired' : 'link_refused');
            if (offer.endsAt <= store.now()) {
                this.end('offer_expired');
                return await refuse('offer_expired');
            }
            const endsAt = store.now() + LINK_CONFIRM_MS;
            clearTimeout(current.timer);
            current.timer = setTimeout(() => this.end('offer_expired'), LINK_CONFIRM_MS);
            current.timer.unref();
            let active: LinkLine | undefined;
            let wake: (() => void) | undefined;
            const attach = (nextLine: LinkLine) => {
                const old = active;
                active = nextLine;
                old?.pipe.close();
                wake?.();
                void nextLine.interrupted().then(lost => {
                    if (active !== nextLine || this.#current !== current) return;
                    if (lost) active = undefined;
                    else this.end('cancelled');
                });
            };
            // A resume never renegotiates the code, device name or sending key.
            current.resume = (replacement, peer, site, handshake) => {
                if (site !== origin || !timingSafeEqual(peerKey, peer) ||
                    handshake !== toBase64Url(hash) || endsAt <= store.now()) return false;
                attach(replacement);
                return true;
            };
            attach(line);
            this.set({ phase: 'code', offerId: offer.offerId, deviceName: hello.deviceName, code, endsAt });

            const allowed = await askOnHost({ prompts, store, waiting }, {
                kind: 'allow_device', title: `Let “${hello.deviceName}” chat with your agents?`,
                message: `${code}\n\nOnly allow it if your device shows the same numbers and you use OR3 at ${new URL(origin).host}.`, confirm: 'Allow', cancel: 'Cancel',
                expiresAt: endsAt, code,
            }, stop.signal);
            // Hold the decision in memory only. Don't grant a device while it is away.
            while (allowed && !active && !stopped() && endsAt > store.now()) {
                await new Promise<void>(resolve => {
                    wake = () => {
                        stop.signal.removeEventListener('abort', wake!);
                        wake = undefined;
                        resolve();
                    };
                    stop.signal.addEventListener('abort', wake, { once: true });
                });
            }
            const target = active ?? line;
            if (stopped() || !allowed || endsAt <= store.now()) {
                if (!stopped()) this.end(endsAt <= store.now() ? 'offer_expired' : 'link_refused');
                return await target.refuse(stop.signal.reason === 'offer_expired' ? 'offer_expired' : 'link_refused');
            }
            const host = store.getHostState();
            if (host.paused || !host.userEnabled) {
                this.end('remote_off');
                return await target.refuse('remote_off');
            }

            // Without a linked device this alone opens nothing.
            store.setToggles({ hostRemoteEnabled: true, instanceEnabled: true });
            const deviceId = randomUUID();
            const server = this.#options.server();
            store.addLinkedDevice({
                ...(server && { server }),
                deviceId, name: hello.deviceName, readingKey: toBase64Url(peerKey), sendingKey: hello.sendingKey, origin,
                agentIds: connectedAgents(store, ownerId),
                approvals: false, lockReading: false, linkedAt: store.now(), generation: 1, wrongPins: 0,
            });
            clearTimeout(current.timer);
            this.#current = undefined;
            this.#receipt = { offerId: offer.offerId, handshake: toBase64Url(hash), deviceId, endsAt };
            try {
                await target.send({ type: 'link.result', allowed: true, deviceId });
            } catch {
                // It never heard the yes, so it can't use it either.
                this.#receipt = undefined;
                store.removeLinkedDevice(deviceId);
                this.set({ phase: 'ended', reason: 'cancelled' });
                return;
            }
            this.set({ phase: 'done', deviceId, deviceName: hello.deviceName });
            target.pipe.close();
        } catch {
            if (mine && this.#current === mine) this.end('cancelled');
            await refuse('link_refused');
        }
    }
}
