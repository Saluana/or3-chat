/**
 * One pipe between the workspace window and the connector on the same Mac. The Mac app's shell passes
 * each frame on, in order, and tells both ends when it closes. Both ends run this same code.
 *
 * A frame is one byte of kind, then its content. There is no heartbeat: the shell knows when a window or
 * the connector is gone, and a hidden window may sleep for as long as it likes.
 */
import { LinkError } from '../../contract/errors.ts';
import { MAX_MESSAGE_BYTES } from '../../contract/limits.ts';
import type { MessagePipe, PipeEnd } from '../../contract/provider.ts';
import { AsyncQueue } from '../../queue.ts';

const DATA = 1;
/** The other end has read this many more messages. */
const READ = 2;
export const MAX_LOCAL_FRAME_BYTES = MAX_MESSAGE_BYTES + 1;
/** Messages on their way that nobody has read yet: at most 2 MB for each direction. */
const WINDOW = 32;

export interface LocalWire {
    send(frame: Uint8Array): void | Promise<void>;
    /** After every frame already sent. */
    close(): void;
}
export interface LocalPipe {
    pipe: MessagePipe;
    receive(frame: Uint8Array): void;
    /** The other end closed it, or the shell lost one of them. */
    end(reason: PipeEnd): void;
}

export function localPipe(wire: LocalWire, origin?: string): LocalPipe {
    const inbox = new AsyncQueue<Uint8Array>();
    let settle!: (reason: PipeEnd) => void;
    const closed = new Promise<PipeEnd>((resolve) => (settle = resolve));
    let over = false;
    let closing = false;
    let credit = WINDOW;
    let waiting: (() => void)[] = [];
    let unread = 0;
    let line: Promise<void> = Promise.resolve();
    const isOver = () => over;

    function finish(reason: PipeEnd) {
        if (over) return;
        over = true;
        // What arrived before a proper close is still read.
        inbox.end(reason === 'lost');
        settle(reason);
        for (const wake of waiting.splice(0)) wake();
    }
    function broken() {
        if (over) return;
        finish('lost');
        wire.close();
    }
    async function* read() {
        for await (const message of inbox) {
            if (!over && ++unread >= WINDOW / 4) {
                const count = unread;
                unread = 0;
                void Promise.resolve(wire.send(Uint8Array.of(READ, count))).catch(broken);
            }
            yield message;
        }
    }
    return {
        receive(frame) {
            if (over) return;
            if (frame[0] === READ && frame.length === 2 && frame[1]! > 0 && credit + frame[1]! <= WINDOW) {
                credit += frame[1]!;
                waiting.shift()?.();
            } else if (frame[0] === DATA && frame.length <= MAX_LOCAL_FRAME_BYTES && inbox.size < WINDOW) inbox.push(frame.slice(1));
            else broken();
        },
        end: finish,
        pipe: {
            closed,
            messages: { [Symbol.asyncIterator]: read },
            ...(origin !== undefined && { origin }),
            send(message) {
                if (over || closing) return Promise.reject(new LinkError('host_unreachable'));
                if (message.byteLength > MAX_MESSAGE_BYTES) return Promise.reject(new LinkError('too_large'));
                const frame = new Uint8Array(message.byteLength + 1);
                frame[0] = DATA;
                frame.set(message, 1);
                const sent = line.then(async () => {
                    while (!credit && !over) await new Promise<void>((resolve) => waiting.push(resolve));
                    if (isOver()) throw new LinkError('host_unreachable');
                    credit--;
                    try {
                        await wire.send(frame);
                    } catch {
                        broken();
                        throw new LinkError('host_unreachable');
                    }
                });
                line = sent.catch(() => {});
                return sent;
            },
            close() {
                if (over || closing) return;
                closing = true;
                // Accepted messages still go first, unless the other end has stopped reading.
                const late = setTimeout(() => finishing(), 2_000);
                const finishing = () => {
                    clearTimeout(late);
                    if (over) return;
                    finish('closed');
                    wire.close();
                };
                void line.then(finishing);
            },
        },
    };
}
