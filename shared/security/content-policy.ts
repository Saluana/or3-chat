import { trustedWorkspaceSite } from '../remote-access/trusted-plugins';

/**
 * What an OR3 page may load and connect to. The OR3 server sends this for its own pages, because it
 * knows the one relay linked devices use. Caddy (`packages/or3-cloud/assets/Caddyfile`) has the same
 * text without a relay, as its default for everything else. A test keeps the two the same.
 *
 * 'wasm-unsafe-eval' lets the browser run the WebAssembly that carries linked devices' encrypted
 * connection. It does not allow eval. OpenRouter is there because the browser trades its sign-in codes itself.
 */
export function appContentPolicy(connect: readonly string[] = [], remoteOrigin?: string) {
    // Two addresses for each relay, exact and without wildcards, whatever was typed anywhere.
    const allowed = connect.filter(origin => /^(?:https?|wss?):\/\/[a-z0-9.[\]:-]+$/.test(origin));
    // Workspace requests travel over the verified pipe. Block legacy clients, even same-origin
    // calls, from sending chat data to ordinary Cloud APIs or directly to model providers.
    let sources = ["'self'", 'https://openrouter.ai', ...allowed];
    if (remoteOrigin !== undefined) {
        if (!/^https:\/\/[a-z0-9][a-z0-9-]{1,30}[a-z0-9]\.[a-z0-9.-]+$/.test(remoteOrigin)) throw new Error('Invalid workspace origin');
        const guest = remoteOrigin.replace(/^https:/, 'wss:') + '/remote-access/guest';
        sources = [remoteOrigin + '/_nuxt/', remoteOrigin + '/api/remote-access/', guest, 'blob:', 'data:',
            // iroh probes the active relay over HTTPS before opening its WebSocket.
            ...allowed.filter(url => url.startsWith('wss://')).flatMap(url => [url, 'https://' + url.slice(6) + '/ping'])];
    }
    return "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; " +
        `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${trustedWorkspaceSite(remoteOrigin) ? ' blob:' : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
        `font-src 'self' data:; connect-src ${sources.join(' ')}; media-src 'self' blob:; ` +
        "worker-src 'self' blob:; frame-src 'self'; upgrade-insecure-requests";
}
/** Caddy sets this on what it passes on. Without it OR3 leaves the policy to whoever runs the web server. */
export const SEND_POLICY_HEADER = 'x-or3-send-content-policy';
