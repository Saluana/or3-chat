import { AsyncQueue } from '../../queue.ts';
import type { Connection, Incoming } from '@number0/iroh';
import { LinkError } from '../../contract/errors.ts';
import type { HostProvider, MessagePipe, Route, RunningHost } from '../../contract/provider.ts';
import { MAX_WIRE_BYTES, messagePipe } from './pipe.ts';
import { makeRoute, relayAddress } from './route.ts';

const ALPN = new TextEncoder().encode('or3/agent-link/1');
const MAX_CONNECTIONS = 64;

export interface IrohHostOptions {
    /** Dedicated 32-byte iroh identity, loaded from the connector's protected store. */
    secretKey: Uint8Array;
    /** Omit only in development. */
    relayUrl?: string;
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
        id: 'iroh',
        async start(): Promise<RunningHost> {
            if (options.secretKey.byteLength !== 32) throw new LinkError('protocol_error');
            const { Endpoint, RelayMode } = await import('@number0/iroh');
            const builder = Endpoint.builder();
            // Minimal installs TLS only. The N0 preset also publishes addresses.
            builder.applyMinimal();
            builder.secretKey(options.secretKey);
            builder.alpns([ALPN]);
            builder.relayMode(
                options.relayUrl === undefined
                    ? RelayMode.defaultMode()
                    : RelayMode.customFromUrls([relayAddress(options.relayUrl)]),
            );
            const endpoint = await builder.bind();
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

            try {
                await bounded(endpoint.online(), 20_000);
                updateRoute();
                if (!route) throw new LinkError('host_unreachable');
                const watch = endpoint.watchAddr(updateRoute);
                function stop() {
                    return (stopping ??= (async () => {
                        inbox.end(true);
                        for (const pipe of active) pipe.close();
                        try {
                            await watch.stop();
                            await Promise.all(Array.from(active, (pipe) => pipe.closed));
                        } finally {
                            await endpoint.close();
                        }
                    })());
                }
                void listen()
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
                await endpoint.close();
                throw error;
            }
        },
    };
}
