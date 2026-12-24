/** Everything the web app hands to `setLinkedSupport`, ready made. */
import { isLinkOffer, type DeviceProvider, type LinkedAccess, type LinkOffer } from '../contract/index.ts';
import { createIrohDeviceProvider, type IrohDeviceOptions } from '../providers/iroh/device.ts';
import { createLinkedAccess, type LinkedAccessOptions } from './linked-access.ts';
import { askPasskey } from './passkey.ts';

/** Reads `GET /api/agents/link-offers`. The server says `expiresAt` where the link says `endsAt`. Anything odd is left out. */
export function readLinkOffers(answer: unknown): LinkOffer[] {
    const offers = (answer as { offers?: unknown } | null)?.offers;
    if (!Array.isArray(offers)) return [];
    return offers.map((item: Record<string, unknown> | null) => ({ offerId: item?.offerId, route: item?.route, endsAt: item?.expiresAt }))
        .filter((offer): offer is LinkOffer => isLinkOffer(offer));
}

export interface LinkedSupportOptions extends Omit<LinkedAccessOptions, 'provider'> {
    /** OR3's own relay. Without one, no other computer can be reached. See `IrohDeviceOptions`. */
    relayUrl?: IrohDeviceOptions['relayUrl'];
    /** With our own relay: tell OR3 both IDs. See `IrohDeviceOptions`. */
    beforeConnect?: IrohDeviceOptions['beforeConnect'];
    provider?: DeviceProvider;
    /** The answer of `GET /api/agents/link-offers`. */
    readOffers(): Promise<unknown>;
}
/** `setLinkedSupport(createLinkedSupport({ relayUrl: () => relay, readOffers: () => $fetch('/api/agents/link-offers') }))` */
export function createLinkedSupport({ relayUrl = () => undefined, beforeConnect, provider = createIrohDeviceProvider({ relayUrl, beforeConnect }), readOffers, ...rest }: LinkedSupportOptions) {
    const access: LinkedAccess = createLinkedAccess({ provider, ...rest });
    return { access, offers: async () => readLinkOffers(await readOffers()), passkey: askPasskey };
}
