/**
 * Watches for a computer that is waiting to be linked, so the person hears about it even before they
 * have turned Agents on. One small request to OR3 and no connection to anything.
 */
import { isLinkOffer, type LinkOffer } from '../../../packages/agent-link/src/contract';

/** The least time between two requests from all of this browser's tabs. OR3 allows 60 a minute. */
const GAP_MS = 3_000;
/** An offer often comes right after the page is opened, so it looks again soon, then less and less. */
const FIRST_MS = GAP_MS;
/** How long it keeps looking after the page is opened or comes back. An offer lasts as long. */
const WINDOW_MS = 2 * 60_000;
const CHECKED_KEY = 'or3:agents:link-offer-checked';
/** Offers the person has already closed or followed, so none is announced twice. */
const SEEN_KEY = 'or3:agents:link-offers-seen';

export interface LinkReadyOptions {
    /** Whether to ask at all right now. */
    may(): Promise<boolean>;
    /** The answer of `GET /api/agents/link-offers`. */
    read(): Promise<unknown>;
    show(offerId: string): void;
    hide(): void;
}

function seen(): string[] {
    try {
        const list: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

/** How long until this browser may ask again. Zero also claims the turn. */
function takeTurn(): number {
    try {
        const now = Date.now();
        const wait = (Number(localStorage.getItem(CHECKED_KEY)) || 0) + GAP_MS - now;
        if (wait > 0 && wait <= GAP_MS) return wait;
        localStorage.setItem(CHECKED_KEY, String(now));
    } catch { /* Each tab then keeps to its own timer. */ }
    return 0;
}

function newest(answer: unknown): LinkOffer | undefined {
    const offers = (answer as { offers?: unknown } | null)?.offers;
    const closed = seen();
    return (Array.isArray(offers) ? offers : [])
        // The server says `expiresAt` where the link says `endsAt`.
        .map((item: Record<string, unknown> | null) => ({ offerId: item?.offerId, route: item?.route, endsAt: item?.expiresAt }))
        .filter((offer): offer is LinkOffer => isLinkOffer(offer) && !closed.includes(offer.offerId))
        .sort((a, b) => b.endsAt - a.endsAt)[0];
}

export function createLinkReady({ may, read, show, hide }: LinkReadyOptions) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ending: ReturnType<typeof setTimeout> | undefined;
    let until = 0;
    let next = FIRST_MS;
    let shown: string | undefined;
    let running = false;
    /** Goes up when whoever is signed in changes, so a late answer is dropped. */
    let generation = 0;

    function close() {
        clearTimeout(ending);
        if (shown === undefined) return;
        shown = undefined;
        hide();
    }
    function later(ms: number) {
        clearTimeout(timer);
        timer = setTimeout(() => void check(), ms);
    }
    async function check() {
        clearTimeout(timer);
        if (running || document.visibilityState !== 'visible') return;
        running = true;
        const mine = generation;
        try {
            if (!await may()) {
                if (mine === generation) close();
                return;
            }
            const wait = takeTurn();
            if (wait) return later(wait);
            const answer = await read().catch(() => null);
            if (mine !== generation) return later(0);
            if (answer) {
                const offers = (answer as { offers?: { offerId?: unknown }[] }).offers;
                if (shown !== undefined && !offers?.some(offer => offer.offerId === shown)) close();
                const offer = shown === undefined ? newest(answer) : undefined;
                if (offer) {
                    shown = offer.offerId;
                    // A device's clock may be wrong, so never longer than an offer can last.
                    const left = offer.endsAt - Date.now();
                    ending = setTimeout(close, left > 0 && left < WINDOW_MS ? left : WINDOW_MS);
                    show(offer.offerId);
                }
            }
            if (Date.now() + next <= until) later(next);
            // Keep the first few checks responsive while the user switches devices.
            if (until - Date.now() < WINDOW_MS - 15_000) next = Math.min(12_000, next * 1.5);
        } finally {
            running = false;
        }
    }

    return {
        /** The page was opened or came back. */
        wake() {
            until = Date.now() + WINDOW_MS;
            next = FIRST_MS;
            void check();
        },
        /** The page is hidden. */
        rest() {
            clearTimeout(timer);
        },
        /** The person closed the message or followed it, in this tab. */
        done() {
            if (shown === undefined) return;
            try {
                localStorage.setItem(SEEN_KEY, JSON.stringify([...seen(), shown].slice(-10)));
            } catch { /* It may then be said once more. */ }
            close();
        },
        /** Another tab may have closed it. */
        sync() {
            if (shown !== undefined && seen().includes(shown)) close();
        },
        /** Someone else signed in, or nobody is. */
        reset() {
            generation++;
            clearTimeout(timer);
            close();
        },
    };
}
