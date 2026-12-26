/** What agents are called. Everything that shows an agent's name asks here. */
import type { AgentBinding, DetectedAgentCard } from './types';

const PRODUCTS: Record<string, string> = { hermes: 'Hermes', codex: 'Codex', openclaw: 'OpenClaw' };

export function harnessName(key: string): string | undefined {
    return Object.hasOwn(PRODUCTS, key) ? PRODUCTS[key] : undefined;
}

interface NamedAgent { agentKey: string; profileId: string; displayName: string }

/** `work` for a profile, `research` for one of OpenClaw's agents. Empty for the product's main agent. */
function ownPart(agent: NamedAgent): string {
    // An older computer may leave the profile out.
    const [profile, id] = ((agent.profileId as string | undefined) ?? 'default').split('/');
    return [profile === 'default' ? '' : profile, id].filter(Boolean).join(' · ');
}

/** Agents added before they had names of their own carry only the product's, so the profile tells them apart. */
export function agentName(agent: NamedAgent): string {
    const own = agent.displayName === PRODUCTS[agent.agentKey] && ownPart(agent);
    return own ? `${agent.displayName} · ${own}` : agent.displayName;
}

/** The same names for a list. Two that read the same also say which one they are. */
export function agentNames(agents: readonly NamedAgent[]): string[] {
    const names = agents.map(agentName);
    return names.map((name, index) => {
        if (names.indexOf(name) === names.lastIndexOf(name)) return name;
        const which = ownPart(agents[index]!) || PRODUCTS[agents[index]!.agentKey];
        return which ? `${name} · ${which}` : name;
    });
}

/**
 * What one product's detected agents are called, or will be once added. Its only agent keeps the
 * product's name. `bindings` has the ones already added, in the same places.
 */
export function cardNames(cards: readonly DetectedAgentCard[], bindings: readonly (AgentBinding | undefined)[] = []): string[] {
    const own = (card: DetectedAgentCard) =>
        cards.length > 1 && (card.agentName || (card.agentKey === 'openclaw' && card.profileId.split('/')[1]));
    return agentNames(cards.map((card, index) => ({
        ...card, displayName: bindings[index]?.displayName ?? (own(card) || card.displayName),
    })));
}
