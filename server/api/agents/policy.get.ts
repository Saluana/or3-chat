/**
 * Instance availability only: one boolean, a generation and plain guidance.
 * No identities, computers, agents or secrets. Unreadable state reads as off.
 *
 * This is an intentional public read with no `can()` check. It returns zero
 * user, workspace or private data, only whether this server has the experiment
 * switched on, which the launcher needs before anyone is signed in. Changing the
 * switch is super-admin only (server/api/admin/agents-policy.post.ts). Do not add
 * anything user- or workspace-specific here; that needs its own authorized route.
 */
import { defineEventHandler, setResponseHeader } from 'h3';
import { readAgentRelay } from '../../agents/relay';
import { resolveAdminDataDir } from '../../admin/auth/data-paths';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { createInstanceAgentsPolicyStore } from '../../../shared/agents/server/instance-policy-store';
import { CONNECTOR_INSTALL_HINT } from '../../../shared/agents/policy';
import type { ExperimentalAgentsPolicy } from '../../../shared/agents/types';

export default defineEventHandler(async (event): Promise<ExperimentalAgentsPolicy> => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const off = { instanceEnabled: false, policyGeneration: 0, connectorInstallHint: CONNECTOR_INSTALL_HINT };
    // Without SSR auth no administrator can turn this on.
    if (!isSsrAuthEnabled(event)) return off;
    try {
        const record = await createInstanceAgentsPolicyStore(resolveAdminDataDir()).read();
        const relay = record.experimentalAgentsEnabled ? (await readAgentRelay(event)).url : undefined;
        return {
            ...off, instanceEnabled: record.experimentalAgentsEnabled, policyGeneration: record.policyGeneration,
            ...(relay && { relayUrl: relay }),
        };
    } catch {
        return off;
    }
});
