import { AsyncQueue } from '../../queue.ts';
import { LinkError } from '../../contract/errors.ts';
import { MAX_MESSAGE_BYTES } from '../../contract/limits.ts';
import type { MessagePipe, PipeEnd } from '../../contract/provider.ts';

export const MAX_WIRE_BYTES = MAX_MESSAGE_BYTES + 1;
const DATA = 1;
const HEARTBEAT = 2;
const END = 3;
const ACK = 4;
const DEAD_MS = 20_000;
const MAX_PENDING = 128;
const MAX_SEND_BYTES = 8 * 1024 * 1024;

interface Wire {
    send(frame: Uint8Array): Promise<void>;
    receive(): Promise<Uint8Array>;
    close(): void;
}

export function messagePipe(wire: Wire): MessagePipe {
    const inbox = new AsyncQueue<Uint8Array>(MAX_PENDING);
    let resolve!: (reason: PipeEnd) => void;
    const closed = new Promise<PipeEnd>((done) => {
        resolve = done;
    });
    let closing = false;
    let ended = false;
    let responding = false;
    const isEnded = () => ended;
    let silence: ReturnType<typeof setTimeout>;
    let pending = 0;
    let pendingBytes = 0;
    let writes = Promise.resolve();
    let deadline: ReturnType<typeof setTimeout> | undefined;

    function end(reason: PipeEnd) {
        if (ended) return;
        ended = true;
        clearTimeout(silence);
        clearInterval(heartbeat);
        clearTimeout(deadline);
        inbox.end();
        resolve(reason);
        wire.close();
    }

    // One writer also keeps concurrent calls ordered on the native binding.
    function write(frame: Uint8Array) {
        pending++;
        pendingBytes += frame.length;
        const sent = writes
            .then(() => {
                if (ended) throw new LinkError('host_unreachable');
                return wire.send(frame);
            })
            .finally(() => {
                pending--;
                pendingBytes -= frame.length;
            });
        writes = sent.catch(() => end('lost'));
        return sent;
    }

    // Send immediately so the host can accept the new stream before the first
    // application message. A heartbeat also catches a suspended browser.
    function watch() {
        clearTimeout(silence);
        silence = setTimeout(() => end('lost'), DEAD_MS);
    }
    const heartbeat = setInterval(() => {
        if (!closing && !responding && !pending) void write(Uint8Array.of(HEARTBEAT));
    }, 5_000);
    watch();
    void write(Uint8Array.of(HEARTBEAT));

    function close() {
        if (closing || responding || ended) return;
        closing = true;
        deadline = setTimeout(() => end('lost'), 5_000);
        void write(Uint8Array.of(END));
    }

    async function read() {
        while (!isEnded()) {
            await inbox.room();
            if (isEnded()) return;
            const frame = await wire.receive();
            if (isEnded()) return;
            watch();
            if (frame.length === 1 && frame[0] === ACK && closing) return end('closed');
            if (responding || !frame.length || frame.length > MAX_WIRE_BYTES) return end('lost');
            if (frame[0] === DATA) {
                inbox.push(frame.subarray(1));
                continue;
            }
            if (frame.length !== 1) return end('lost');
            if (frame[0] === HEARTBEAT) continue;
            if (frame[0] !== END) return end('lost');
            responding = true;
            // QUIC connection.close discards unacknowledged stream bytes. Let the
            // initiator close after reading our ACK, with a bound if it disappears.
            // If both ends close, each ACK still follows all queued data.
            await write(Uint8Array.of(ACK));
            if (!closing) {
                deadline = setTimeout(() => end('closed'), 5_000);
                inbox.end();
                resolve('closed');
            }
        }
    }
    void read().catch(() => end(responding ? 'closed' : 'lost'));

    return {
        closed,
        close,
        messages: inbox,
        async send(message) {
            if (closing || responding || ended) throw new LinkError('host_unreachable');
            if (message.byteLength > MAX_MESSAGE_BYTES) throw new LinkError('too_large');
            // Bound callers that ignore send's backpressure, including empty frames.
            if (pending >= 1024 || pendingBytes + message.byteLength + 1 > MAX_SEND_BYTES) {
                throw new LinkError('too_large');
            }
            const frame = new Uint8Array(message.byteLength + 1);
            frame[0] = DATA;
            frame.set(message, 1);
            await write(frame);
        },
    };
}
