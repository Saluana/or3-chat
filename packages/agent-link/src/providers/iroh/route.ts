import { ProtocolError } from '../../contract/check.ts';
import { isRoute, type Route } from '../../contract/provider.ts';

/** Instead of an address: iroh's free public relays. Has to be asked for by name, with made-up messages only. */
export const DEVELOPMENT_RELAYS = 'development';
/** For a setting. Undefined for anything that isn't a relay's address. */
export function readRelaySetting(value: string | undefined): string | undefined {
    if (!value) return undefined;
    if (value === DEVELOPMENT_RELAYS) return value;
    try {
        return relayAddress(value);
    } catch {
        return undefined;
    }
}

// Never let an offer from a server turn into an arbitrary WebSocket request
// from the user's browser (including to their LAN).
const developmentRelays = ['use1-1', 'usw1-1', 'euc1-1', 'aps1-1'].map(
    (region) => `https://${region}.relay.n0.iroh.link/`,
);

export function relayAddress(value: string) {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (
        (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    )
        throw new ProtocolError();
    // iroh's default URLs end in a DNS root dot. WebKit rejects the TLS
    // certificate for that spelling. Use the ordinary hostname on the wire.
    if (url.hostname.endsWith('.')) url.hostname = url.hostname.slice(0, -1);
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.href;
}

export function makeRoute(id: string, relay: string): Route {
    const route = {
        provider: 'iroh',
        version: 1,
        data: JSON.stringify({ id, relay: relayAddress(relay) }),
    } as const;
    if (!isRoute(route)) throw new ProtocolError();
    return Object.freeze(route);
}

/**
 * With a relay of our own only the computer's ID counts. The device always goes to the relay its OR3
 * server names now, so moving that relay keeps every link, and an offer can't send a browser elsewhere.
 */
export function readRoute(route: Route, relayUrl: string) {
    if (!isRoute(route) || route.provider !== 'iroh') throw new ProtocolError();
    const data: unknown = JSON.parse(route.data);
    if (
        !data ||
        typeof data !== 'object' ||
        !('id' in data) ||
        !('relay' in data) ||
        typeof data.id !== 'string' ||
        !/^[0-9a-f]{64}$/.test(data.id) ||
        typeof data.relay !== 'string' ||
        makeRoute(data.id, data.relay).data !== route.data
    )
        throw new ProtocolError();
    if (relayUrl !== DEVELOPMENT_RELAYS) return { id: data.id, relay: relayAddress(relayUrl) };
    if (!developmentRelays.includes(data.relay)) throw new ProtocolError();
    return { id: data.id, relay: data.relay };
}
