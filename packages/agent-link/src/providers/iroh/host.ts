import { setTimeout as sleep } from 'node:timers/promises';
import { AsyncQueue } from '../../queue.ts';
import type { Connection, Endpoint as IrohEndpoint, Incoming, WatchHandle } from '@number0/iroh';
import { LinkError } from '../../contract/errors.ts';
import type { HostProvider, MessagePipe, Route, RunningHost } from '../../contract/provider.ts';
import { MAX_WIRE_BYTES, messagePipe } from './pipe.ts';
import { DEVELOPMENT_RELAYS, makeRoute, relayAddress } from './route.ts';

const ALPN = new TextEncoder().encode('or3/agent-link/1');
const MAX_CONNECTIONS = 64;
const REACH_MS = 20_000;
/** Our own relay lets this computer in once OR3 knows its ID. Somebody is waiting for the first ten minutes. */
const KNOCK_MS = 2_000;
const LATER_MS = 30_000;
const SOON_MS = 10 * 60_000;

export interface IrohHostOptions {
    /** A workspace host announces readiness only after its own relay admits it. */
    workspace?: boolean;
    /** Dedicated 32-byte iroh identity, loaded from the connector's protected store. */
    secretKey: Uint8Array;
    /** Our own relay's address, or `development` for iroh's public ones. */
    relayUrl: string;
    onRouteChange?: (route: Route) => void;
}

async function bounded<T>(work: Promise<T>, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new LinkError('host_unreachable')), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** True once the relay lets this computer in, false when it says no. */
async function admitted(endpoint: IrohEndpoint, signal: AbortSignal) {
    // Not `online()`: on an endpoint that is closed first, it stays pending and keeps the process open.
    const until = performance.now() + REACH_MS;
    while (!signal.aborted && performance.now() < until) {
        const relays = endpoint.homeRelayStatus();
        if (relays.some((relay) => relay.isConnected)) return true;
        if (relays.some((relay) => relay.authDeniedReason !== undefined)) return false;
        await sleep(50);
    }
    throw new LinkError('host_unreachable');
}

async function acceptPipe(connection: Connection) {
    connection.setMaxConcurrentUniStreams(0n);
    connection.setMaxConcurrentBiStreams(1n);
    const { send, recv } = await bounded(connection.acceptBi(), 10_000);
    return messagePipe({
        async send(frame) {
            const bytes = new Uint8Array(4 + frame.length);
            new DataView(bytes.buffer).setUint32(0, frame.length);
            bytes.set(frame, 4);
            await send.writeAll(bytes);
        },
        async receive() {
            const head = await recv.readExact(4);
            const size = new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
            if (size < 1 || size > MAX_WIRE_BYTES) throw new LinkError('protocol_error');
            return recv.readExact(size);
        },
        close() {
            connection.close(0n, new Uint8Array());
        },
    });
}

export function createIrohHostProvider(options: IrohHostOptions): HostProvider {
    return {
        id: options.workspace ? 'workspace-iroh' : 'iroh',
        async start(): Promise<RunningHost> {
            if (options.secretKey.byteLength !== 32) throw new LinkError('protocol_error');
            if (options.workspace && options.relayUrl === DEVELOPMENT_RELAYS) throw new LinkError('no_relay');
            const { Endpoint, RelayMode } = await import('@number0/iroh');
            const ownRelay = options.relayUrl === DEVELOPMENT_RELAYS ? undefined : relayAddress(options.relayUrl);
            // A real copy: `slice` on a Buffer would share the caller's memory, which it wipes.
            const secretKey = new Uint8Array(options.secretKey);
            function bind() {
                const builder = Endpoint.builder();
                // Minimal installs TLS only. The N0 preset also publishes addresses.
                builder.applyMinimal();
                builder.secretKey(secretKey);
                builder.alpns([ALPN]);
                builder.relayMode(
                    ownRelay === undefined ? RelayMode.defaultMode() : RelayMode.customFromUrls([ownRelay]),
                );
                return builder.bind();
            }
            let endpoint = await bind();
            let watch: WatchHandle | undefined;
            const gone = new AbortController();
            const inbox = new AsyncQueue<MessagePipe>(MAX_CONNECTIONS);
            const active = new Set<MessagePipe>();
            let pending = 0;
            let stopping: Promise<void> | undefined;
            let route: Route | undefined;
            const isStopping = () => stopping !== undefined;
            const id = endpoint.id().toString();

            function updateRoute() {
                if (isStopping()) return;
                const relay = endpoint.addr().relayUrl();
                if (!relay) return;
                const next = makeRoute(id, relay);
                if (route?.data === next.data) return;
                const changed = !!route;
                route = next;
                if (changed) options.onRouteChange?.(route);
            }

            async function accept(incoming: Incoming) {
                let connection: Connection | undefined;
                pending++;
                try {
                    connection = await (await incoming.accept()).connect();
                    if (isStopping()) return connection.close(0n, new Uint8Array());
                    const pipe = await acceptPipe(connection);
                    if (isStopping()) return pipe.close();
                    active.add(pipe);
                    void pipe.closed.then(() => active.delete(pipe));
                    inbox.push(pipe);
                } catch {
                    // Failed handshakes and peers that never open a stream are isolated.
                    connection?.close(1n, new Uint8Array());
                } finally {
                    pending--;
                }
            }

            async function listen() {
                while (!isStopping() && !inbox.ended) {
                    await inbox.room();
                    if (isStopping()) break;
                    const incoming = await endpoint.acceptNext();
                    if (!incoming) break;
                    if (isStopping() || pending + active.size >= MAX_CONNECTIONS) {
                        await incoming.refuse().catch(() => {});
                    } else {
                        void accept(incoming);
                    }
                }
            }

            /**
             * A computer must show its address before its first link, and OR3 only learns the ID from
             * that. iroh waits longer after each no, so ask with a new endpoint: same key, same ID.
             */
            async function knock() {
                const start = performance.now();
                for (;;) {
                    await endpoint.close().catch(() => {});
                    const wait = performance.now() - start < SOON_MS ? KNOCK_MS : LATER_MS;
                    await sleep(wait, undefined, { signal: gone.signal });
                    try {
                        endpoint = await bind();
                        if (await admitted(endpoint, gone.signal)) return;
                    } catch {
                        // The relay may be away for a moment.
                    }
                }
            }

            async function serve() {
                secretKey.fill(0);
                updateRoute();
                if (!route) throw new LinkError('host_unreachable');
                watch = endpoint.watchAddr(updateRoute);
                await listen();
            }

            let waiting: Promise<void> | undefined;
            function stop() {
                return (stopping ??= (async () => {
                    gone.abort();
                    inbox.end(true);
                    for (const pipe of active) pipe.close();
                    try {
                        await waiting?.catch(() => {});
                        await watch?.stop();
                        await Promise.all(Array.from(active, (pipe) => pipe.closed));
                    } finally {
                        secretKey.fill(0);
                        await endpoint.close();
                    }
                })());
            }

            try {
                if (await admitted(endpoint, gone.signal)) updateRoute();
                else if (ownRelay !== undefined && !options.workspace) {
                    route = makeRoute(id, ownRelay);
                    waiting = knock();
                }
                if (!route) throw new LinkError('host_unreachable');
                void Promise.resolve(waiting)
                    .then(serve)
                    .then(stop, stop)
                    .catch(() => {});
                return {
                    get route() {
                        return route!;
                    },
                    pipes: inbox,
                    stop,
                };
            } catch (error) {
                await stop();
                throw error;
            }
        },
    };
}
