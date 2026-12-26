/** Server only. What every signed-in Agents route checks first. */
import { createError, setResponseHeader, type H3Event } from 'h3';
import { requireWorkspaceSession } from '../workspaces/_helpers';
import { resolveAdminDataDir } from '../../admin/auth/data-paths';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { getRateLimitProvider } from '../../utils/rate-limit/store';
import { requireSameOriginMutation } from '../../utils/security/mutation-guard';
import { createInstanceAgentsPolicyStore } from '../../../shared/agents/server/instance-policy-store';

/** The instance Agents switch. Unreadable reads as off. */
export async function readAgentsSwitch(): Promise<{ enabled: boolean; generation: number }> {
    try {
        const record = await createInstanceAgentsPolicyStore(resolveAdminDataDir()).read();
        return { enabled: record.experimentalAgentsEnabled, generation: record.policyGeneration };
    } catch {
        return { enabled: false, generation: 0 };
    }
}

/**
 * Same origin for writes, a signed-in person who `can()` use their workspace, and a per-account limit.
 * Everything here belongs to the account, never to the workspace.
 */
export async function requireAgentsAccount(event: H3Event, limit: { name: string; perMinute: number }) {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-agents-intent',
        intentValue: 'link',
        requireJson: event.method === 'POST',
    });
    const session = await requireWorkspaceSession(event);
    const account = session.user?.id;
    if (!account) throw createError({ statusCode: 401, statusMessage: 'Sign in to continue.' });
    enforceRateLimit(
        event,
        await getRateLimitProvider().checkAndRecord(`agents:${limit.name}:${account}`, {
            windowMs: 60_000,
            maxRequests: limit.perMinute,
        }),
        'Too many tries. Wait a minute and try again.',
    );
    return { account, ...await readAgentsSwitch() };
}
