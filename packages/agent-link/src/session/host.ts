/** Layer 4 on the computer running the agents: one linked device's connection. */
import {
    BodyAssembler, encodeFrame, encodeWithBody, linkErrorText, MAX_BODY_BYTES, MAX_FRAME_BYTES, MAX_OPEN_REQUESTS, parseFrameFromDevice,
    ProtocolError,
    type ApiEvent, type ByeReason, type ChallengeAnswer, type ChallengePurpose, type ChallengeRefusal, type FrameFromDevice,
    type FrameFromHost, type LockState, type MessagePipe, type PasskeyJson, type RequestMethod, type Route, type SendProof,
} from '../contract/index.ts';
import { keepPulse } from './pulse.ts';

export interface HostRequest {
    method: RequestMethod;
    path: string;
    body?: unknown;
    proof?: SendProof;
    approval?: string;
    signal: AbortSignal;
}
export interface HostHandlers {
    /** Never rejects. */
    request(request: HostRequest): Promise<{ status: number; body: unknown }>;
    /** Returns a function that stops it. A promise from `send` means wait before the next one. */
    subscribe(after: number | undefined, send: (item: ApiEvent) => Promise<void>): () => void;
    challenge(purpose: ChallengePurpose): Promise<{ challengeId: string; expiresInMs: number; options?: PasskeyJson } | ChallengeRefusal>;
    /** `signal` ends when the device is gone. */
    answer(challengeId: string, answer: ChallengeAnswer, signal: AbortSignal): Promise<{ approval?: string } | ChallengeRefusal>;
    ended?(): void;
}

export class HostSession {
    #pipe: MessagePipe;
    #handlers: HostHandlers;
    #open = new Map<number, AbortController>();
    #bodies = new BodyAssembler(MAX_BODY_BYTES * 2);
    #split = new Map<number, Extract<FrameFromDevice, { type: 'request' }>>();
    #unsubscribe?: () => void;
    #ended = false;
    #gone = new AbortController();
    #heard = new Set<() => void>();
    #pulse: ReturnType<typeof keepPulse>;
    constructor(pipe: MessagePipe, welcome: Omit<Extract<FrameFromHost, { type: 'welcome' }>, 'type'>, handlers: HostHandlers, silenceMs?: number) {
        this.#pipe = pipe;
        this.#handlers = handlers;
        this.#pulse = keepPulse(() => void this.#send({ type: 'ping' }), () => this.#finish(), silenceMs);
        void this.#send({ type: 'welcome', ...welcome });
        void this.#read();
    }
    async #send(frame: FrameFromHost) {
        if (this.#ended) return;
        try {
            await this.#pipe.send(encodeFrame(frame));
        } catch {
            this.#finish();
        }
    }
    async #read() {
        try {
            for await (const bytes of this.#pipe.messages) {
                if (this.#ended) return;
                this.#pulse.heard();
                for (const heard of this.#heard) heard();
                await this.#take(parseFrameFromDevice(bytes));
            }
        } catch {
            return this.bye('protocol_error');
        }
        this.#finish();
    }
    async #take(frame: ReturnType<typeof parseFrameFromDevice>) {
        switch (frame.type) {
            case 'request':
                if (this.#open.has(frame.id) || this.#split.has(frame.id) ||
                    this.#open.size + this.#split.size >= MAX_OPEN_REQUESTS) throw new ProtocolError();
                if (!frame.split) return void this.#run(frame, frame.body);
                this.#bodies.begin(frame.id, frame.split);
                this.#split.set(frame.id, frame);
                return;
            case 'chunk': {
                // The rest of a body the device gave up on may still be on its way.
                const request = this.#split.get(frame.id);
                if (!request) return;
                const whole = await this.#bodies.add(frame);
                if (!whole) return;
                this.#split.delete(frame.id);
                return void this.#run(request, whole.body);
            }
            case 'abandon':
                this.#bodies.drop(frame.id);
                this.#split.delete(frame.id);
                this.#open.get(frame.id)?.abort();
                return;
            case 'subscribe':
                this.#unsubscribe?.();
                this.#unsubscribe = this.#handlers.subscribe(frame.after, (item) => this.#event(item));
                return;
            case 'challenge.ask': {
                const { id } = frame;
                const result = await this.#handlers.challenge(
                    frame.purpose === 'approve' ? { purpose: 'approve', request: frame.request } : { purpose: frame.purpose });
                return void this.#send(typeof result === 'string'
                    ? { type: 'challenge.result', id, ok: false, reason: result } : { type: 'challenge', id, ...result });
            }
            case 'challenge.answer': {
                const answered = this.#answer(frame);
                // A person may take a minute over a macOS prompt. Everything else carries on meanwhile.
                if (frame.answer.kind === 'mac' || (frame.answer.kind === 'pin' && frame.answer.replacePin))
                    return void answered.catch(() => this.#finish());
                return answered;
            }
            case 'ping':
                return void this.#send({ type: 'pong' });
            case 'pong':
                return;
        }
    }
    async #answer({ id, challengeId, answer }: Extract<FrameFromDevice, { type: 'challenge.answer' }>) {
        const result = await this.#handlers.answer(challengeId, answer, this.#gone.signal);
        void this.#send(typeof result === 'string'
            ? { type: 'challenge.result', id, ok: false, reason: result } : { type: 'challenge.result', id, ok: true, ...result });
    }
    async #run({ id, method, path, proof, approval }: Extract<FrameFromDevice, { type: 'request' }>, body: unknown) {
        const stop = new AbortController();
        this.#open.set(id, stop);
        try {
            const { status, body: answer } = await this.#handlers.request({ method, path, body, proof, approval, signal: stop.signal });
            let frames: Uint8Array[];
            try {
                frames = await encodeWithBody({ type: 'response', id, status, body: answer });
            } catch {
                const code = 'too_large';
                frames = [encodeFrame({ type: 'response', id, status: 413, body: { code, message: linkErrorText(code) } })];
            }
            for (const bytes of frames) {
                if (this.#ended) return;
                await this.#pipe.send(bytes);
            }
        } catch {
            this.#finish();
        } finally {
            this.#open.delete(id);
        }
    }
    async #event(item: ApiEvent) {
        // `ready` and host screens' news mean nothing to a device.
        if (item.type === 'ready' || item.type === 'changed') return;
        if (item.type === 'event') {
            // Rare: one very long message. The device reads it from the chat instead.
            const size = new TextEncoder().encode(JSON.stringify(item)).length + 1;
            if (size > MAX_FRAME_BYTES) return this.#send({ type: 'reset', seq: item.seq });
        }
        await this.#send(item);
    }
    lock(lock: LockState) {
        void this.#send({ type: 'lock', lock });
    }
    /** Asks the device to say something. False when nothing comes back in time, as from a page that was reloaded. */
    async answers(ms: number) {
        if (this.#ended) return false;
        let heard!: () => void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const answered = new Promise<true>((resolve) => (heard = () => resolve(true)));
        this.#heard.add(heard);
        void this.#send({ type: 'ping' });
        try {
            return await Promise.race([answered, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
        } finally {
            clearTimeout(timer);
            this.#heard.delete(heard);
        }
    }
    sleeping() {
        return this.#send({ type: 'sleeping' });
    }
    awake() {
        void this.#send({ type: 'awake' });
    }
    route(route: Route) {
        void this.#send({ type: 'route', route });
    }
    /** Without a word, because nobody is there to hear it. */
    end() {
        this.#finish();
    }
    /** Says why, then closes. Nothing else is read or answered from here on. */
    bye(reason: ByeReason) {
        if (this.#ended) return;
        const said = this.#pipe.send(encodeFrame({ type: 'bye', reason })).catch(() => {});
        this.#finish(false);
        const limit = setTimeout(() => this.#pipe.close(), 2000);
        void said.then(() => {
            clearTimeout(limit);
            this.#pipe.close();
        });
    }
    #finish(close = true) {
        if (this.#ended) return;
        this.#ended = true;
        this.#gone.abort();
        this.#pulse.stop();
        this.#unsubscribe?.();
        // A send already handed to the agent carries on. Only its asker is gone.
        for (const stop of this.#open.values()) stop.abort();
        if (close) this.#pipe.close();
        this.#handlers.ended?.();
    }
}
