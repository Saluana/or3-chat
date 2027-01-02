/**
 * Layer 1. A provider carries sealed messages between two addresses and knows nothing else.
 * It is never trusted: everything it carries is encrypted and numbered by the layer above.
 */
import { hasShape, isOneOf, isText, ProtocolError, type Check } from './check.ts';
import { MAX_ROUTE_BYTES } from './limits.ts';

/** Workspace identifiers separate the secure channel from agent sessions.
 * They are never accepted as serialized transport routes. */
export type ProviderId = 'iroh' | 'this-mac' | 'memory' | 'workspace-iroh' | 'workspace-wss';
export type PipeEnd = 'closed' | 'lost' | 'refused';

/** A two-way, ordered pipe of whole messages. It promises delivery order, never trust. */
export interface MessagePipe {
    /** Resolves when there is room for more. Rejects once the pipe has ended, or above MAX_MESSAGE_BYTES. */
    send(message: Uint8Array): Promise<void>;
    /** Read it once. It finishes, without throwing, when the pipe ends. */
    readonly messages: AsyncIterable<Uint8Array>;
    /**
     * Never rejects. `closed`: one end closed it on purpose. `lost`: the connection dropped,
     * so the last messages may not have arrived. `refused`: the other end would not take it.
     */
    readonly closed: Promise<PipeEnd>;
    /** The web address of the page at the other end, when the Mac app itself vouches for it. */
    readonly origin?: string;
    /** Safe to call twice. Messages already accepted by `send` still go out first. */
    close(): void;
}

export interface DeviceProvider {
    readonly id: ProviderId;
    /** Rejects when it can't connect, or when `signal` ends it. */
    connect(route: Route, signal: AbortSignal): Promise<MessagePipe>;
}

export interface RunningHost {
    readonly route: Route;
    readonly pipes: AsyncIterable<MessagePipe>;
    /** Ends every open pipe too. */
    stop(): Promise<void>;
}
export interface HostProvider {
    readonly id: ProviderId;
    /** The same computer keeps the same address across restarts. */
    start(): Promise<RunningHost>;
}

/** Where to find a computer. Opaque to everything above the provider. At most 1 KB. */
export interface Route {
    provider: ProviderId;
    version: 1;
    data: string;
}

export const isProviderId: Check<ProviderId> = isOneOf('iroh', 'this-mac', 'memory');

export function isRoute(value: unknown): value is Route {
    return hasShape(value, {
        provider: isProviderId,
        version: (version): version is 1 => version === 1,
        data: isText(MAX_ROUTE_BYTES),
    }) && new TextEncoder().encode(JSON.stringify(value)).length <= MAX_ROUTE_BYTES;
}
/** Reads a route that came from a server, a saved record or the other end. */
export function parseRoute(value: unknown): Route {
    if (!isRoute(value)) throw new ProtocolError('That address isn’t valid.');
    return { provider: value.provider, version: 1, data: value.data };
}
