import { isIP } from 'node:net';
import type { Hooks } from 'crossws';
import type { NitroApp } from 'nitropack';
import { normalizeProxyTrustConfig, type ProxyTrustConfigInput } from '../utils/net/request-identity';
import { MAX_MESSAGE_BYTES } from '../../packages/agent-link/src/contract/limits';
import { SharedGateway } from './gateway';
import type { RemoteDirectory } from './directory';

let gateway: SharedGateway | undefined;
export const sharedReady = (slug: string) => gateway?.available(slug, Date.now()) === true;

/**
 * Nitro's Node adapter takes its hooks and payload limit from h3App.websocket at startup.
 * Install the upgrade gate before routing so unmatched URLs cannot upgrade on a staging build.
 */
export function installGateway(app: NitroApp, directory: RemoteDirectory, proxySettings?: ProxyTrustConfigInput) {
    const active = new SharedGateway(directory);
    const trust = normalizeProxyTrustConfig(proxySettings);
    const hooks: Partial<Hooks> = {
        upgrade(request) {
            const url = new URL(request.url);
            const target = active.target(url, request.headers.get('origin'));
            if (!target || request.headers.get('host') !== url.host ||
                (!trust.trustProxy && request.headers.has('x-forwarded-proto')) ||
                (trust.trustProxy && (request.headers.get('x-forwarded-host') !== url.host ||
                    request.headers.get('x-forwarded-proto') !== 'https'))) {
                throw new Response(null, { status: 403 });
            }
        },
        open(peer) {
            const { headers, url } = peer.request;
            const target = active.target(new URL(url), headers.get('origin'));
            const source = trust.trustProxy ?
                headers.get(trust.forwardedForHeader ?? 'x-forwarded-for')?.split(',')[0]?.trim() : peer.remoteAddress;
            active.open(peer, target, source && isIP(source) ? source : '', Date.now());
        },
        message(peer, message) { active.message(peer, message.uint8Array(), Date.now()); },
        close(peer) { active.close(peer); },
        error(peer) { active.close(peer); },
    };
    Object.assign(app.h3App.websocket, {
        hooks,
        serverOptions: { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false },
    });
    gateway = active;
    const timer = setInterval(() => active.expire(Date.now()), 1000);
    const pulse = setInterval(() => active.pulse(), 15_000);
    pulse.unref();
    timer.unref();
    app.hooks.hook('close', () => {
        clearInterval(timer);
        clearInterval(pulse);
        active.stop();
        gateway = undefined;
    });
}
