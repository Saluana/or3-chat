import { renderSVG } from 'uqr';

/** The QR is a public page address. Never encode an offer, account, route or token. */
export function agentPairPage(origin: string) {
    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.origin !== origin ||
            /^(?:localhost$|127\.|\[::1\]$)/.test(url.hostname)) return;
        const target = url.origin + '/agents/pair';
        return {
            address: url.host + '/agents/pair',
            image: 'data:image/svg+xml,' + encodeURIComponent(renderSVG(target, { border: 4, ecc: 'M' })),
        };
    } catch {
        // The ordinary Agents menu remains available if the address can't be encoded.
        return;
    }
}
