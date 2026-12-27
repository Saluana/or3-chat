import type { H3Event } from 'h3';
import type { AgentRelayView, SavedRelayView } from '../../shared/agents/types';
import type { SavedRelay } from '../../shared/agents/server/relay-setting-store';
import { readAgentRelay } from './relay';

const show = (relay: SavedRelay | undefined): SavedRelayView | undefined =>
    relay && { url: relay.url, contact: relay.contact, fingerprint: relay.fingerprint };
export async function describeRelay(event: H3Event): Promise<AgentRelayView> {
    const { source, url, active, draft } = await readAgentRelay(event);
    return { source, ...(url && { url }), ...(active && { active: show(active) }), ...(draft && { draft: show(draft) }) };
}
