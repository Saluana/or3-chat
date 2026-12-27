/** Layer 4 on the device: many requests and one stream of events over one pipe of frames. */
import {
    BodyAssembler, encodeFrame, encodeWithBody, MAX_OPEN_REQUESTS, MAX_RESPONSE_BYTES, parseFrameFromHost,
    type ApiEvent, type ByeReason, type ChallengeAnswer, type ChallengePurpose, type ChallengeRefusal,
    type FrameFromDevice, type FrameFromHost, type LockState, type MessagePipe, type RequestMethod, type Route, type SendProof,
} from '../contract/index.ts';
import { keepPulse } from './pulse.ts';

export type Welcome = Extract<FrameFromHost, { type: 'welcome' }>;
export type Challenge = Extract<FrameFromHost, { type: 'challenge' }>;
/** `lost` covers everything that ended without a word. */
export type SessionEnd = ByeReason | 'lost';

/** No answer arrived. For a send, that means nobody knows yet whether it counted. */
export class NoAnswer extends Error {
    readonly end: SessionEnd;
    constructor(end: SessionEnd) {
        super('No answer arrived.');
        this.name = 'NoAnswer';
        this.end = end;
    }
}
export interface DeviceHandlers {
    event?(item: ApiEvent): void;
    lock?(lock: LockState): void;
    sleeping?(): void;
    awake?(): void;
    route?(route: Route): void;
    ended?(end: SessionEnd): void;
}
export interface DeviceRequest {
    method: RequestMethod;
    path: string;
    body?: unknown;
    proof?: SendProof;
    /** From an answered `approve` challenge. */
    approval?: string;
}
interface Waiting { resolve(value: never): void; reject(error: Error): void }

export class DeviceSession {
    /** The first thing the host says. Rejects if the connection ends before it. */
    readonly welcome: Promise<Welcome>;
    #pipe: MessagePipe;
    #handlers: DeviceHandlers;
    #waiting = new Map<number, Waiting>();
    #bodies = new BodyAssembler(MAX_RESPONSE_BYTES * 2);
    #statuses = new Map<number, number>();
    #next = 1;
    #end?: SessionEnd;
    #welcomed?: Waiting;
    #pulse: ReturnType<typeof keepPulse>;
    constructor(pipe: MessagePipe, handlers: DeviceHandlers = {}, silenceMs?: number) {
        this.#pipe = pipe;
        this.#handlers = handlers;
        this.welcome = new Promise((resolve, reject) => (this.#welcomed = { resolve, reject }));
        this.welcome.catch(() => {});
        this.#pulse = keepPulse(() => this.#send({ type: 'ping' }), () => this.#finish('lost'), silenceMs);
        void this.#read();
    }
    get end() {
        return this.#end;
    }
    #send(frame: FrameFromDevice) {
        this.#pipe.send(encodeFrame(frame)).catch(() => this.#finish('lost'));
    }
    async #read() {
        try {
            for await (const bytes of this.#pipe.messages) {
                if (this.#end) return;
                this.#pulse.heard();
                await this.#take(parseFrameFromHost(bytes));
            }
        } catch {
            return this.#finish('protocol_error');
        }
        this.#finish('lost');
    }
    async #take(frame: ReturnType<typeof parseFrameFromHost>) {
        if (this.#welcomed) {
            if (frame.type === 'bye') return this.#finish(frame.reason);
            if (frame.type !== 'welcome') throw new Error('Expected a welcome.');
            this.#welcomed.resolve(frame as never);
            this.#welcomed = undefined;
            return;
        }
        switch (frame.type) {
            case 'response':
                if (!frame.split) return this.#settle(frame.id, { status: frame.status, body: frame.body });
                this.#statuses.set(frame.id, frame.status);
                return this.#bodies.begin(frame.id, frame.split);
            case 'chunk': {
                const whole = await this.#bodies.add(frame);
                if (!whole) return;
                const status = this.#statuses.get(whole.id);
                this.#statuses.delete(whole.id);
                return this.#settle(whole.id, { status, body: whole.body });
            }
            case 'challenge':
                return this.#settle(frame.id, frame);
            case 'challenge.result':
                return this.#settle(frame.id, frame);
            case 'event':
            case 'reset':
            case 'deleted':
                return this.#handlers.event?.(frame);
            case 'lock':
                return this.#handlers.lock?.(frame.lock);
            case 'sleeping':
                return this.#handlers.sleeping?.();
            case 'awake':
                return this.#handlers.awake?.();
            case 'route':
                return this.#handlers.route?.(frame.route);
            case 'ping':
                return this.#send({ type: 'pong' });
            case 'pong':
                return;
            case 'bye':
                return this.#finish(frame.reason);
            default:
                throw new Error('Unexpected frame.');
        }
    }
    /** An answer nobody waits for any more is dropped. */
    #settle(id: number, value: unknown) {
        this.#waiting.get(id)?.resolve(value as never);
        this.#waiting.delete(id);
    }
    #finish(end: SessionEnd) {
        if (this.#end) return;
        this.#end = end;
        this.#pulse.stop();
        this.#pipe.close();
        this.#welcomed?.reject(new NoAnswer(end));
        for (const { reject } of this.#waiting.values()) reject(new NoAnswer(end));
        this.#waiting.clear();
        this.#bodies.clear();
        this.#statuses.clear();
        this.#handlers.ended?.(end);
    }
    #open<T>(send: (id: number) => Promise<void>, signal?: AbortSignal): Promise<T> {
        if (this.#end) return Promise.reject(new NoAnswer(this.#end));
        if (this.#waiting.size >= MAX_OPEN_REQUESTS) return Promise.reject(new Error('Too many requests at once.'));
        if (signal?.aborted) return Promise.reject(signal.reason);
        const id = this.#next++;
        return new Promise<T>((resolve, reject) => {
            const abandon = () => {
                if (!this.#waiting.delete(id)) return;
                this.#send({ type: 'abandon', id });
                reject(signal!.reason);
            };
            const done = <A>(then: (value: A) => void) => (value: A) => {
                signal?.removeEventListener('abort', abandon);
                then(value);
            };
            signal?.addEventListener('abort', abandon, { once: true });
            this.#waiting.set(id, { resolve: done(resolve), reject: done(reject) });
            send(id).catch((error: Error) => {
                if (this.#waiting.delete(id)) done(reject)(this.#end ? new NoAnswer(this.#end) : error);
            });
        });
    }
    /** Rejects with `NoAnswer` when the connection ends first. A refusal is an ordinary answer with its status. */
    request({ method, path, body, proof, approval }: DeviceRequest, signal?: AbortSignal) {
        return this.#open<{ status: number; body: unknown }>(async (id) => {
            for (const bytes of await encodeWithBody({
                type: 'request', id, method, path,
                ...(body === undefined ? {} : { body }), ...(proof && { proof }), ...(approval && { approval }),
            })) {
                // Given up, or already refused: the rest of a large body isn't needed.
                if (!this.#waiting.has(id)) return;
                await this.#pipe.send(bytes);
            }
        }, signal);
    }
    subscribe(after?: number) {
        this.#send({ type: 'subscribe', ...(after === undefined ? {} : { after }) });
    }
    async ask(purpose: ChallengePurpose): Promise<Challenge> {
        const answer = await this.#open<Challenge | Extract<FrameFromHost, { type: 'challenge.result' }>>(
            async (id) => this.#send({ type: 'challenge.ask', id, ...purpose }));
        if (answer.type === 'challenge') return answer;
        throw Object.assign(new Error('Refused.'), { code: answer.ok ? 'protocol_error' : answer.reason });
    }
    answer(challengeId: string, answer: ChallengeAnswer) {
        return this.#open<{ ok: true; approval?: string } | { ok: false; reason: ChallengeRefusal }>(
            async (id) => this.#send({ type: 'challenge.answer', id, challengeId, answer }));
    }
    close() {
        this.#finish('lost');
    }
}
