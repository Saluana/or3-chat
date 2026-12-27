// The web app's own linked connection, without its screens.
import { setLinkedSupport, useLinkedConnection } from '../../../../app/composables/agents/linkedTransport';
import { canUsePasskey, createLinkedSupport, nameThisDevice } from '../../../agent-link/src/secure';

const relayUrl = new URLSearchParams(location.search).get('relay');
let offers = [];
setLinkedSupport(createLinkedSupport({ relayUrl: async () => relayUrl, readOffers: async () => ({ offers }) }));
const linked = useLinkedConnection();
const events = [];
const result = (work) => work.then((value) => ({ value }), (error) => ({ status: error.status, code: error.code }));
let attempt;
window.linked = {
    name: nameThisDevice(), canUsePasskey,
    state: () => JSON.parse(JSON.stringify(linked.state)),
    saved: () => linked.saved(),
    async start(offer) {
        offers = [{ offerId: offer.offerId, route: offer.route, expiresAt: offer.endsAt }];
        attempt = linked.link((await linked.offers())[0], nameThisDevice());
        return attempt.code;
    },
    outcome: () => attempt.outcome,
    setUp: (pin) => linked.setUp(pin), unlock: (pin) => linked.unlock(pin),
    ask: (method, path, body) => result(linked.transport.request(method, path, body)),
    /** Connects again with the next question. */
    disconnect: () => linked.transport.clear(false),
    listen: () => {
        linked.transport.subscribe({ event: (event) => events.push(event), reset() {}, restored() {}, lost() {}, session() {} });
    },
    events: () => events.map(({ type }) => type),
    async keys() {
        const db = await new Promise((resolve, reject) => {
            const open = indexedDB.open('or3-linked-device');
            open.onsuccess = () => resolve(open.result);
            open.onerror = () => reject(open.error);
        });
        const read = db.transaction('link').objectStore('link').get('link');
        await new Promise((resolve) => (read.onsuccess = resolve));
        db.close();
        const { keys } = read.result;
        const copied = await Promise.all([
            crypto.subtle.exportKey('raw', keys.seal), crypto.subtle.exportKey('pkcs8', keys.sending.pair.privateKey),
        ].map((work) => work.then(() => true, () => false)));
        return { algorithm: keys.sending.algorithm, copied };
    },
};
document.title = 'ready';
