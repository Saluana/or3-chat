/**
 * Server only. Link offers waiting to be picked up by the same person on another device.
 *
 * An offer is an ID, an opaque route and an end time. No names, keys or agent details, and it is never
 * logged or written to disk, so it cannot reach a database or a backup. It lives in this process's
 * memory: it is worth two minutes at most, and after a restart the person chooses Link your device
 * again. OR3 runs as one server process (the instance Agents switch is a local file for the same
 * reason). Running several would need a shared store here.
 */
import { z } from 'zod';

export const LINK_OFFER_MS = 2 * 60_000;
export const MAX_OPEN_OFFERS = 3;
const MAX_ROUTE_BYTES = 1024;
const MAX_ACCOUNTS = 1000;

const routeSchema = z.object({
    provider: z.string().regex(/^[a-z0-9-]{1,32}$/),
    version: z.literal(1),
    data: z.string().min(1).max(MAX_ROUTE_BYTES),
}).strict().refine(route => new TextEncoder().encode(JSON.stringify(route)).length <= MAX_ROUTE_BYTES);

/** Strict: an offer with anything else in it is refused, so nothing else can be stored. */
export const linkOfferSchema = z.object({
    // The 128 random bits of `isOfferId` in the agent-link contract.
    offerId: z.string().regex(/^[\w-]{22}$/),
    route: routeSchema,
    expiresAt: z.number().int().positive(),
}).strict();

export type LinkOffer = z.infer<typeof linkOfferSchema>;
export type AddOfferResult =
    | { status: 'ok'; expiresAt: number }
    | { status: 'expired' | 'conflict' | 'too-many' | 'busy' };

export function createLinkOfferStore(maxAccounts = MAX_ACCOUNTS) {
    const accounts = new Map<string, { offer: LinkOffer; generation: number }[]>();

    /** Drops what ended, and everything from before the last time Agents was switched off. */
    function open(account: string, generation: number, now: number) {
        const kept = (accounts.get(account) ?? [])
            .filter(entry => entry.generation === generation && entry.offer.expiresAt > now);
        if (kept.length) accounts.set(account, kept);
        else accounts.delete(account);
        return kept;
    }

    return {
        add(account: string, offer: LinkOffer, generation: number, now: number): AddOfferResult {
            if (offer.expiresAt <= now) return { status: 'expired' };
            const kept = open(account, generation, now);
            const same = kept.find(entry => entry.offer.offerId === offer.offerId);
            // Posting the same offer again (a reloaded page) changes nothing.
            if (same) {
                return same.offer.route.provider === offer.route.provider && same.offer.route.data === offer.route.data
                    ? { status: 'ok', expiresAt: same.offer.expiresAt }
                    : { status: 'conflict' };
            }
            // A computer has one offer at a time, so its new one replaces what it gave up on.
            const { provider, data } = offer.route;
            const others = kept.filter(entry => entry.offer.route.provider !== provider || entry.offer.route.data !== data);
            if (others.length >= MAX_OPEN_OFFERS) return { status: 'too-many' };
            if (!accounts.has(account) && accounts.size >= maxAccounts) {
                for (const key of accounts.keys()) open(key, generation, now);
                if (accounts.size >= maxAccounts) return { status: 'busy' };
            }
            const expiresAt = Math.min(offer.expiresAt, now + LINK_OFFER_MS);
            accounts.set(account, [...others, { offer: { ...offer, expiresAt }, generation }]);
            return { status: 'ok', expiresAt };
        },
        list(account: string, generation: number, now: number): LinkOffer[] {
            return open(account, generation, now).map(entry => entry.offer);
        },
        remove(account: string, offerId: string): void {
            const kept = (accounts.get(account) ?? []).filter(entry => entry.offer.offerId !== offerId);
            if (kept.length) accounts.set(account, kept);
            else accounts.delete(account);
        },
        clear(): void {
            accounts.clear();
        },
    };
}

export const linkOffers = createLinkOfferStore();
