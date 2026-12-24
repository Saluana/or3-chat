/** Which relay linked devices meet on. The server's own settings win over what an admin saved. */
import { timingSafeEqual } from 'node:crypto';
import type { H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { DEVELOPMENT_RELAYS, readRelaySetting } from '../../packages/agent-link/src/providers/iroh/route';
import { createRelaySettingStore, relayFingerprint, type SavedRelay } from '../../shared/agents/server/relay-setting-store';
import { resolveAdminDataDir } from '../admin/auth/data-paths';

export const relaySettings = () => createRelaySettingStore(resolveAdminDataDir());

export interface AgentRelay {
    /** `settings`: environment values, which the admin page can't change. */
    source: 'settings' | 'admin' | 'none';
    /** What browsers and Macs use. `development` means iroh's free relays, for made-up data only. */
    url?: string;
    draft?: SavedRelay;
    active?: SavedRelay;
}
function fromSettings(event: H3Event) {
    const config = useRuntimeConfig(event) as { agentRelayToken?: unknown; public?: { agentRelayUrl?: string } };
    // Nitro reads an all-digit env value as a number.
    const secret = String(config.agentRelayToken ?? '');
    return { url: readRelaySetting(config.public?.agentRelayUrl), secret: secret.length >= 32 ? secret : undefined };
}
export async function readAgentRelay(event: H3Event): Promise<AgentRelay> {
    const { url } = fromSettings(event);
    if (url) return { source: 'settings', url };
    const { active, draft } = await relaySettings().read().catch(() => ({ active: undefined, draft: undefined }));
    return { source: active || draft ? 'admin' : 'none', url: active?.url, active, draft };
}
/** The exact addresses a page may connect to for a relay, for the content policy. */
export function relayOrigins(url: string | undefined): string[] {
    if (!url || url === DEVELOPMENT_RELAYS) return [];
    const { protocol, host } = new URL(url);
    return protocol === 'https:' ? [`https://${host}`, `wss://${host}`] : [`http://${host}`, `ws://${host}`];
}

export interface KnownRelay {
    fingerprint: string;
    /** In use. One being set up, or turned off, may only answer a check. */
    active: boolean;
}
async function knownRelays(event: H3Event): Promise<KnownRelay[]> {
    const { url, secret } = fromSettings(event);
    if (url) return secret ? [{ fingerprint: relayFingerprint(secret), active: true }] : [];
    const { active, draft } = await relaySettings().read();
    return [
        ...(active ? [{ fingerprint: active.fingerprint, active: true }] : []),
        ...(draft ? [{ fingerprint: draft.fingerprint, active: false }] : []),
    ];
}
/** Is this our relay asking, and which setup of it? `unknown` when no relay is set up here at all. */
export async function isRelay(event: H3Event, authorization: string | undefined): Promise<KnownRelay | 'no' | 'unknown'> {
    const known = await knownRelays(event);
    if (!known.length) return 'unknown';
    const asked = Buffer.from(relayFingerprint(/^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? ''), 'hex');
    return known.find(({ fingerprint }) => timingSafeEqual(asked, Buffer.from(fingerprint, 'hex'))) ?? 'no';
}

/**
 * The admin's check. Their browser connects to the relay under a made-up ID, and the relay then asks us
 * about it. Seeing that question proves the address, certificate, relay and way back at once.
 */
const CHECK_MS = 2 * 60_000;
const MAX_CHECKS = 20;
const checks = new Map<string, { until: number; heard?: { fingerprint: string } | 'wrong_secret' }>();
export function startRelayCheck(id: string, now = Date.now()) {
    for (const [key, { until }] of checks) if (until <= now) checks.delete(key);
    if (checks.size >= MAX_CHECKS) checks.delete(checks.keys().next().value!);
    checks.set(id, { until: now + CHECK_MS });
}
/** Another setup, or none: what a relay said before no longer counts. */
export const endRelayChecks = () => checks.clear();
/** True when this ID belongs to a check that is running. */
export function hearRelay(id: string | undefined, heard: { fingerprint: string } | 'wrong_secret', now = Date.now()): boolean {
    const check = id === undefined ? undefined : checks.get(id);
    if (!check || check.until <= now) return false;
    // A wrong secret can't undo what the right one already said.
    if (typeof check.heard !== 'object') check.heard = heard;
    return true;
}
export function relayCheck(id: string, now = Date.now()) {
    const check = checks.get(id);
    return check && check.until > now ? check.heard ?? 'nothing' : 'ended';
}
