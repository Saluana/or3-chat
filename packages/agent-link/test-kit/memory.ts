/** A provider that never leaves this process. It behaves perfectly until told not to. */
import {
    MAX_MESSAGE_BYTES, type DeviceProvider, type HostProvider, type MessagePipe, type PipeEnd, type Route,
} from '../src/contract/index.ts';
import { AsyncQueue } from '../src/queue.ts';

export type Direction = 'to host' | 'to device';
type Fault = 'corrupt' | 'repeat' | 'reorder' | 'drop';

class MemoryPipe implements MessagePipe {
    readonly messages: AsyncIterable<Uint8Array>;
    readonly closed: Promise<PipeEnd>;
    readonly inbox = new AsyncQueue<Uint8Array>(16);
    other!: MemoryPipe;
    #end?: PipeEnd;
    #settle!: (end: PipeEnd) => void;
    #deliver: (message: Uint8Array) => Promise<void>;
    constructor(deliver: (message: Uint8Array) => Promise<void>) {
        this.messages = this.inbox;
        this.#deliver = deliver;
        this.closed = new Promise((resolve) => (this.#settle = resolve));
    }
    get open() {
        return !this.#end;
    }
    async send(message: Uint8Array) {
        if (this.#end) throw new Error('This pipe has ended.');
        if (message.length > MAX_MESSAGE_BYTES) throw new Error('That message is too large.');
        await this.#deliver(message.slice());
        const end = this.#end as PipeEnd | undefined;
        if (end && end !== 'closed') throw new Error('This pipe has ended.');
    }
    close() {
        this.finish('closed');
        this.other.finish('closed');
    }
    finish(end: PipeEnd) {
        if (this.#end) return;
        this.#end = end;
        this.inbox.end(end === 'lost');
        this.#settle(end);
    }
}

export class MemoryNetwork {
    #hosts = new Map<string, AsyncQueue<MessagePipe>>();
    #open = new Set<MemoryPipe>();
    #delay = 0;
    #offline = false;
    #refuse = false;
    #next: Record<Fault, number> = { corrupt: 0, repeat: 0, reorder: 0, drop: 0 };
    #heldBack?: { target: MemoryPipe; message: Uint8Array };
    #direction?: Direction;

    // Faults. A provider must never do most of these, which is the point: the layer above has to notice.
    /** Every open connection drops at once. New ones still work. */
    cut() {
        for (const pipe of [...this.#open]) pipe.finish('lost');
        this.#open.clear();
        this.#heldBack = undefined;
    }
    /** Drops everything and refuses new connections until called with false. */
    offline(offline = true) {
        this.#offline = offline;
        if (offline) this.cut();
    }
    /** The host's address answers but turns everyone away. */
    refuse(refuse = true) {
        this.#refuse = refuse;
    }
    /** Every message takes this long. */
    delay(ms: number) {
        this.#delay = ms;
    }
    /** Changes one byte in each of the next messages. */
    corrupt(count = 1, direction?: Direction) {
        this.#fault('corrupt', count, direction);
    }
    /** Delivers each of the next messages twice. */
    repeat(count = 1, direction?: Direction) {
        this.#fault('repeat', count, direction);
    }
    /** Swaps the next message with the one after it. */
    reorder(count = 1, direction?: Direction) {
        this.#fault('reorder', count, direction);
    }
    /** Loses each of the next messages without a word. */
    drop(count = 1, direction?: Direction) {
        this.#fault('drop', count, direction);
    }
    #fault(kind: Fault, count: number, direction?: Direction) {
        this.#next[kind] = count;
        this.#direction = direction;
    }
    #take(kind: Fault, direction: Direction) {
        if (!this.#next[kind] || (this.#direction && this.#direction !== direction)) return false;
        this.#next[kind]--;
        return true;
    }

    #pipe(direction: Direction): MemoryPipe {
        let line = Promise.resolve();
        const pipe: MemoryPipe = new MemoryPipe((message) => {
            line = line.then(async () => {
                if (this.#delay) await new Promise((resolve) => setTimeout(resolve, this.#delay));
                const target = pipe.other;
                if (this.#take('drop', direction)) return;
                if (this.#take('corrupt', direction)) {
                    const at = message.length >> 1;
                    message[at] = message[at]! ^ 0xff;
                }
                if (this.#take('reorder', direction)) {
                    this.#heldBack = { target, message };
                    return;
                }
                target.inbox.push(message);
                if (this.#take('repeat', direction)) target.inbox.push(message.slice());
                if (this.#heldBack?.target === target) {
                    target.inbox.push(this.#heldBack.message);
                    this.#heldBack = undefined;
                }
                await target.inbox.room();
            });
            return line;
        });
        void pipe.closed.then(() => this.#open.delete(pipe));
        this.#open.add(pipe);
        return pipe;
    }

    host(name = 'office'): HostProvider {
        return {
            id: 'memory',
            start: async () => {
                if (this.#hosts.has(name)) throw new Error('This host is already running.');
                const pipes = new AsyncQueue<MessagePipe>();
                const mine = new Set<MessagePipe>();
                this.#hosts.set(name, pipes);
                const arriving = new AsyncQueue<MessagePipe>();
                void (async () => {
                    for await (const pipe of pipes) {
                        mine.add(pipe);
                        void pipe.closed.then(() => mine.delete(pipe));
                        arriving.push(pipe);
                    }
                })();
                return {
                    route: { provider: 'memory', version: 1, data: name },
                    pipes: arriving,
                    stop: async () => {
                        if (this.#hosts.get(name) === pipes) this.#hosts.delete(name);
                        pipes.end(true);
                        arriving.end(true);
                        for (const pipe of mine) pipe.close();
                    },
                };
            },
        };
    }

    readonly device: DeviceProvider = {
        id: 'memory',
        connect: async (route: Route, signal: AbortSignal) => {
            signal.throwIfAborted();
            await new Promise((resolve) => setTimeout(resolve, this.#delay));
            signal.throwIfAborted();
            const host = this.#hosts.get(route.data);
            if (route.provider !== 'memory' || this.#offline || !host) throw new Error('Nobody is there.');
            const near = this.#pipe('to host');
            const far = this.#pipe('to device');
            near.other = far;
            far.other = near;
            if (this.#refuse) {
                near.finish('refused');
                far.finish('refused');
            } else host.push(far);
            return near;
        },
    };
}
