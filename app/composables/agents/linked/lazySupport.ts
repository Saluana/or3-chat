/**
 * What linking needs, fetched only when it is used. The connection library is large, and an ordinary
 * OR3 page never opens it. Reading or forgetting the saved link needs only this browser's own storage.
 */
import {
    LINK_OFFER_MS, toBase64Url, type LinkAttempt, type LinkOutcome, type LinkedAccess,
} from '../../../../packages/agent-link/src/contract';
import { createThisMacProvider, THIS_MAC_ROUTE, type ThisMac } from '../../../../packages/agent-link/src/providers/this-mac/device';
import { browserStore, type DeviceStore } from '../../../../packages/agent-link/src/secure/device-store';
import type { LinkedSupportOptions } from '../../../../packages/agent-link/src/secure/support';
import type { LinkedSupport } from '../linkedTransport';

export interface LazySupportOptions extends Pick<LinkedSupportOptions, 'relayUrl' | 'beforeConnect' | 'readOffers'> {
    /** In the Mac app's window: the app carries everything to the agents on this same computer. */
    thisMac?: ThisMac;
    /** Who is signed in here. A link belongs to the account that made it. Undefined while nobody knows. */
    account?(): string | undefined;
}

const ACCOUNT_KEY = 'or3:agents:linked-account';
function linkedAccount(next?: string) {
    try {
        if (next !== undefined) localStorage.setItem(ACCOUNT_KEY, next);
        return localStorage.getItem(ACCOUNT_KEY) ?? undefined;
    } catch {
        return undefined;
    }
}

export function lazyLinkedSupport(
    { thisMac, account = () => undefined, ...options }: LazySupportOptions,
    load = () => import('../../../../packages/agent-link/src/secure/support'),
    store: Pick<DeviceStore, 'get' | 'delete'> = browserStore(),
): LinkedSupport {
    let real: Promise<LinkedSupport> | undefined;
    const support = () => real ??= load().then(module => module.createLinkedSupport({
        ...options, ...(thisMac && { provider: createThisMacProvider(thisMac) }),
    })).catch((error: unknown) => {
        // A download that failed can be tried again.
        real = undefined;
        throw error;
    });
    const access: LinkedAccess = {
        async saved() {
            const link = (await store.get('link'))?.link;
            const now = account();
            if (!link || !now) return link;
            // Someone else signed in here. What the computer allowed was not for them.
            if ((linkedAccount() ?? linkedAccount(now) ?? now) === now) return link;
            await store.delete('link');
            return undefined;
        },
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
                const now = account();
                if (result.allowed && now) linkedAccount(now);
                // Stop advertising a used offer to other browsers. If the site is down it expires on its own.
                if (result.allowed && !thisMac) void $fetch('/api/agents/link-offers/' + encodeURIComponent(offer.offerId), {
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
        // The app connects both ends itself, so there is nothing to look for.
        offers: thisMac ? async () => [{
            offerId: toBase64Url(crypto.getRandomValues(new Uint8Array(16))), route: THIS_MAC_ROUTE, endsAt: Date.now() + LINK_OFFER_MS,
        }] : async () => (await support()).offers(),
        needsRelay: !thisMac,
        thisMac,
        passkey: async (purpose, challenge) => (await support()).passkey(purpose, challenge),
    };
}
