/**
 * The offer the Mac app puts after the `#` when it opens `/agents/link`. Browsers never send that part
 * to the server. It waits in sessionStorage, this tab only, while the person signs in.
 */
export const LINK_OFFER_HASH = '#offer=';
const KEY = 'or3:agents-link-offer';

/** `sent` remembers a posted offer without keeping it, so a reload doesn't post it again. */
export type StoredLinkOffer =
    | { sent: false; expiresAt: number; offer: { offerId: unknown; route: unknown; expiresAt: number } }
    | { sent: true; expiresAt: number };

function decode(hash: string): StoredLinkOffer | null {
    const text = hash.slice(LINK_OFFER_HASH.length);
    if (text.length > 4096 || !/^[\w-]+$/.test(text)) return null;
    try {
        const bytes = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
        const value = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
        // The agent-link contract calls the end time `endsAt`; the server calls it `expiresAt`.
        const expiresAt = value?.expiresAt ?? value?.endsAt;
        if (!value || typeof expiresAt !== 'number') return null;
        const { offerId, route } = value;
        // The server checks the rest, and only these three are ever sent to it.
        return { sent: false, expiresAt, offer: { offerId, route, expiresAt } };
    } catch {
        return null;
    }
}

/** A new offer replaces whatever was waiting. A broken one clears it. */
export function keepLinkOffer(hash: string): void {
    try {
        const stored = decode(hash);
        if (stored) sessionStorage.setItem(KEY, JSON.stringify(stored));
        else sessionStorage.removeItem(KEY);
    } catch { /* No storage: the page asks to start again. */ }
}

export function readLinkOffer(now = Date.now()): StoredLinkOffer | 'ended' | 'expired' | null {
    try {
        const text = sessionStorage.getItem(KEY);
        if (!text) return null;
        const stored = JSON.parse(text) as StoredLinkOffer;
        if (stored.expiresAt > now) return stored;
        sessionStorage.removeItem(KEY);
        return stored.sent ? 'ended' : 'expired';
    } catch {
        return null;
    }
}

export function markLinkOfferSent(expiresAt: number): void {
    try {
        sessionStorage.setItem(KEY, JSON.stringify({ sent: true, expiresAt } satisfies StoredLinkOffer));
    } catch { /* Nothing to remember it in. */ }
}
