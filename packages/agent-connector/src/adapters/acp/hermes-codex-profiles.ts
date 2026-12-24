/**
 * Reviewed Hermes and Codex launch profiles: which profile to use, which
 * inherited environment to keep, and which features can never be switched on.
 */

import os from 'node:os';
import path from 'node:path';

import { nodeFsProbe, safePathEntries } from '../../catalog/executables.ts';
import { assertProfileId, getReviewedAgent } from '../../catalog/reviewed-catalog.ts';
import type { ReviewedAgentKey, ReviewedLaunch } from '../../catalog/reviewed-catalog.ts';
import { AgentAdapterError } from '../types.ts';
import type { AgentCapabilities } from '../types.ts';

export type AcpAgentKey = Extract<ReviewedAgentKey, 'hermes' | 'codex'>;

export interface AcpLaunchPlan {
    command: string;
    args: string[];
    env: Record<string, string>;
}

/**
 * The only inherited variables a child receives. Everything else is dropped:
 * developer secrets, API keys that would move billing, loader variables
 * (`LD_*`, `DYLD_*`, `NODE_OPTIONS`), approval overrides and `OR3_*` values.
 */
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR']);
/** The agent's own sign-in opens a browser, which needs the desktop session on Linux. */
const SIGN_IN_ENV = new Set(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']);
const ALLOWED_ENV_PREFIXES = ['LC_', 'XDG_'];
/** Where each agent keeps its own configuration and sign-in. */
const AGENT_ENV: Record<AcpAgentKey, string> = { hermes: 'HERMES_HOME', codex: 'CODEX_HOME' };

export function isAcpAgentKey(value: string): value is AcpAgentKey {
    return value === 'hermes' || value === 'codex';
}

function reviewedLaunch(agentKey: AcpAgentKey): ReviewedLaunch {
    const launch = getReviewedAgent(agentKey).launch;
    if (!launch) throw new AgentAdapterError('unreviewed_agent', 'This agent has no reviewed launch command.');
    return launch;
}

/** Build the fixed launch for a reviewed agent. Only the profile name varies. */
export function buildAcpLaunch(
    agentKey: AcpAgentKey,
    options: {
        profileId?: string;
        env: Record<string, string | undefined>;
        pathValue: string;
        homeDir?: string;
        signIn?: boolean;
    },
): AcpLaunchPlan {
    const launch = reviewedLaunch(agentKey);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.env)) {
        const allowed =
            ALLOWED_ENV.has(name) ||
            (options.signIn && SIGN_IN_ENV.has(name)) ||
            name === AGENT_ENV[agentKey] ||
            ALLOWED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
        if (value !== undefined && allowed) env[name] = value;
    }
    env.PATH = safePathEntries(options.pathValue).join(path.delimiter);
    if (options.homeDir) env.HOME = options.homeDir;

    let args = [...launch.args];
    if (options.profileId !== undefined) {
        const profileId = assertProfileId(options.profileId);
        if (agentKey === 'hermes') {
            // Explicit even for `default`, so a sticky active profile cannot redirect it.
            args = ['-p', profileId, ...args];
        } else {
            const home = options.homeDir ?? env.HOME ?? os.homedir();
            const root = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(home, '.codex');
            const profileDir = profileId === 'default' ? root : path.join(home, `.codex-${profileId}`);
            if (profileId !== 'default' && !nodeFsProbe.isDirectory(profileDir)) {
                throw new AgentAdapterError('unreviewed_agent', 'That Codex profile does not exist on this computer.');
            }
            env.CODEX_HOME = profileDir;
        }
    }
    Object.assign(env, launch.env);
    return { command: launch.command, args, env };
}

/** Capability truth that no negotiation result may override. */
export function enforceAcpCapabilityTruth(capabilities: AgentCapabilities): AgentCapabilities {
    return {
        ...capabilities,
        // ACP sessions are request and response: no schedules, no unprompted messages.
        scheduling: false,
        proactiveMessages: false,
        editableSettings: false,
    };
}

/**
 * Whether a `session/load` that did not error actually restored the session.
 *
 * Hermes reports an unknown session as a successful empty result, so it needs
 * either a non-empty response or replayed history. For other agents the ACP
 * rule applies: success (including `null`) means loaded, and unknown is an error.
 */
export function wasSessionLoaded(agentKey: AcpAgentKey, result: unknown, replayedUpdates: number): boolean {
    if (agentKey !== 'hermes') return true;
    return replayedUpdates > 0 || (!!result && typeof result === 'object' && Object.keys(result).length > 0);
}

/**
 * Hermes always advertises its terminal setup method, and adds a provider method
 * only when it has usable credentials. Without one, `session/new` fails with a
 * generic internal error that really means "sign in".
 */
export function isProviderSetupMissing(agentKey: AcpAgentKey, authMethods: unknown): boolean {
    if (agentKey !== 'hermes' || !Array.isArray(authMethods) || !authMethods.length) return false;
    return authMethods.every((method) => (method as { id?: unknown } | null)?.id === 'hermes-setup');
}
