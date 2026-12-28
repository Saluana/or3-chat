/** The rows of the Add agent dialog and the Mac app's agents page. */
import type { AgentSessionState } from '~/composables/agents/useAgentSession';
import { agentName, cardNames } from '~~/shared/agents/names';
import { detectedCardId, type BirdPreference, type DetectedAgentCard } from '~~/shared/agents/types';
import { agentPresence } from './agent-presence';

export interface ConnectCard extends DetectedAgentCard {
    id: string;
    name: string;
    /** What someone called it, without what tells two of them apart. */
    givenName?: string;
    bird?: BirdPreference;
    presence?: { online: boolean; label: string };
}
export type ConnectRow =
    | { kind: 'card'; id: string; card: ConnectCard }
    /** Several agents of one product behind one button. With `more`, others of it are already connected. */
    | { kind: 'group'; id: string; product: string; more: boolean; cards: ConnectCard[] };

/** Missing for every profile alike, so one row and one button put it right. */
const productStep = (card: DetectedAgentCard) =>
    card.status !== 'ready' && (card.recoveryAction?.kind !== 'sign_in' || card.agentKey === 'openclaw');

/** One product's rows. `held` agents are being added and keep their place in the list until it is done. */
function productRows(state: AgentSessionState, detected: DetectedAgentCard[], held: ReadonlySet<string>): ConnectRow[] {
    const { agentKey, displayName: product } = detected[0]!;
    const bindings = detected.map(card => state.bindings.find(b => b.agentKey === card.agentKey && b.profileId === card.profileId));
    const names = cardNames(detected, bindings);
    const cards = detected.map((card, index): ConnectCard => {
        const id = detectedCardId(card);
        const binding = held.has(id) ? undefined : bindings[index];
        return {
            ...card, id, name: names[index]!, givenName: binding && agentName(binding), avatar: binding ? binding.avatar : card.avatar,
            bird: binding?.bird, connectedBindingId: binding?.id, presence: binding && agentPresence(state, binding),
        };
    });
    const alone = (list: ConnectCard[]) => list.map((card): ConnectRow => ({ kind: 'card', id: card.id, card }));
    const connected = cards.filter(card => card.connectedBindingId);
    // One that works in the owner's own folder asks about that first, on a row of its own.
    const choice = cards.filter(card => !card.connectedBindingId && card.workingDirectory.isDefaultSafeDir);
    const asking = cards.filter(card => !card.connectedBindingId && !choice.includes(card));
    const ready = choice.filter(card => card.status === 'ready').length;
    if (choice.length && (connected.length || ready > 1)) {
        const group: ConnectRow = { kind: 'group', id: agentKey, product, more: connected.length > 0, cards: choice };
        return [...alone(connected), group, ...alone(asking)];
    }
    if (cards.length > 1 && cards.every(productStep)) return alone([{ ...cards[0]!, name: product }]);
    return alone(cards);
}

/** Each product's rows stay together, in the order the products were found. */
export function connectRows(state: AgentSessionState, held: ReadonlySet<string>): { agentKey: string; rows: ConnectRow[] }[] {
    const products = new Map<string, DetectedAgentCard[]>();
    for (const card of state.detected) products.set(card.agentKey, [...products.get(card.agentKey) ?? [], card]);
    return [...products].map(([agentKey, detected]) => ({ agentKey, rows: productRows(state, detected, held) }));
}
