/**
 * What linking needs, fetched only when it is used. The connection library is large, and an ordinary
 * OR3 page never opens it. Reading or forgetting the saved link needs only this browser's own storage.
 */
import type { LinkAttempt, LinkOutcome, LinkedAccess } from '../../../../packages/agent-link/src/contract';
import { browserStore, type DeviceStore } from '../../../../packages/agent-link/src/secure/device-store';
import type { LinkedSupportOptions } from '../../../../packages/agent-link/src/secure/support';
import type { LinkedSupport } from '../linkedTransport';

export type LazySupportOptions = Pick<LinkedSupportOptions, 'relayUrl' | 'beforeConnect' | 'readOffers'>;

export function lazyLinkedSupport(
    options: LazySupportOptions,
    load = () => import('../../../../packages/agent-link/src/secure/support'),
    store: Pick<DeviceStore, 'get' | 'delete'> = browserStore(),
): LinkedSupport {
    let real: Promise<LinkedSupport> | undefined;
    const support = () => real ??= load().then(module => module.createLinkedSupport(options)).catch((error: unknown) => {
        // A download that failed can be tried again.
        real = undefined;
        throw error;
    });
    const access: LinkedAccess = {
        saved: async () => (await store.get('link'))?.link,
        link(offer, name): LinkAttempt {
            let cancelled = false;
            let attempt: LinkAttempt | undefined;
            const started = support().then(({ access: inner }) => {
                if (cancelled) throw new Error('Cancelled.');
                return attempt = inner.link(offer, name);
            });
            const code = started.then(item => item.code);
            code.catch(() => {});
            const outcome = started.then(item => item.outcome, (): LinkOutcome =>
                ({ allowed: false, reason: cancelled ? 'cancelled' : 'offer_unavailable' })).then(result => {
                // Stop advertising a used offer to other browsers. If the site is down it expires on its own.
                if (result.allowed) void $fetch('/api/agents/link-offers/' + encodeURIComponent(offer.offerId), {
                    method: 'DELETE', headers: { 'x-or3-agents-intent': 'link' }, retry: 0,
                }).catch(() => {});
                return result;
            });
            return {
                code,
                outcome,
                cancel() {
                    cancelled = true;
                    attempt?.cancel();
                },
            };
        },
        open: async (link, signal) => (await support()).access.open(link, signal),
        prove: async request => (await support()).access.prove(request),
        saveRoute: async route => (await support()).access.saveRoute(route),
        forget: () => store.delete('link'),
    };
    return {
        access,
        offers: async () => (await support()).offers(),
        passkey: async (purpose, challenge) => (await support()).passkey(purpose, challenge),
    };
}
