/**
 * The connector's end. Pipes come from the Mac app's shell over its private socket, and so does the
 * address of the page behind each one. A page can't open a pipe here itself or claim another address.
 */
import type { HostProvider, MessagePipe, PipeEnd } from '../../contract/provider.ts';
import { AsyncQueue } from '../../queue.ts';
import { THIS_MAC_ROUTE } from './device.ts';
import { localPipe, type LocalPipe, type LocalWire } from './pipe.ts';

const MAX_PIPES = 16;

export interface ThisMacHost extends HostProvider {
    /** False when it can't be taken. */
    open(id: number, origin: string, wire: LocalWire): boolean;
    /** The shell's handle for this exact pipe while it remains open. */
    idOf(pipe: MessagePipe): number | undefined;
    receive(id: number, frame: Uint8Array): void;
    end(id: number, reason: PipeEnd): void;
}
export function createThisMacHost(): ThisMacHost {
    const open = new Map<number, LocalPipe>();
    let inbox: AsyncQueue<MessagePipe> | undefined;
    return {
        id: 'this-mac',
        async start() {
            const mine = inbox = new AsyncQueue<MessagePipe>();
            return {
                route: THIS_MAC_ROUTE,
                pipes: mine,
                async stop() {
                    if (inbox === mine) inbox = undefined;
                    mine.end(true);
                    const pipes = [...open.values()];
                    for (const { pipe } of pipes) pipe.close();
                    await Promise.all(pipes.map(({ pipe }) => pipe.closed));
                },
            };
        },
        open(id, origin, wire) {
            if (!inbox || open.has(id) || open.size >= MAX_PIPES) return false;
            const local = localPipe(wire, origin);
            open.set(id, local);
            void local.pipe.closed.then(() => open.delete(id));
            inbox.push(local.pipe);
            return true;
        },
        idOf(pipe) {
            for (const [id, local] of open) if (local.pipe === pipe) return id;
        },
        receive: (id, frame) => open.get(id)?.receive(frame),
        end: (id, reason) => open.get(id)?.end(reason),
    };
}
