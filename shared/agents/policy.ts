/**
 * Who may use Experimental Agents. Pure, so the server, the hosted app and tests
 * agree. None of these switches ever authorizes a computer: the connector on the
 * owner's computer decides that on its own.
 */
export interface AgentAccessInputs {
    instanceEnabled: boolean;
    userEnabled: boolean;
    /** The connector's own locally enforced remote switch. */
    hostRemoteEnabled: boolean;
    /** Static builds have no server, so there is no instance switch or relay. */
    isStaticBuild: boolean;
}

export type AgentAccessBlocker =
    | 'user_off'
    | 'instance_off'
    | 'host_remote_off'
    | 'static_build';

export interface ExperimentalAgentsAccess {
    /** The hosted feature (sidebar entry, launcher) is available in this app. */
    featureEnabled: boolean;
    /** Other devices or a relay may reach the host. Needs all three switches. */
    relayAllowed: boolean;
    /** The local OR3 app may connect without a hosted instance. */
    localPreviewAllowed: boolean;
    blockers: AgentAccessBlocker[];
}

export function evaluateExperimentalAgentsAccess(
    input: AgentAccessInputs
): ExperimentalAgentsAccess {
    const userEnabled = input.userEnabled === true;
    const instanceEnabled = !input.isStaticBuild && input.instanceEnabled === true;
    const hostRemoteEnabled = input.hostRemoteEnabled === true;
    const blockers: AgentAccessBlocker[] = [];
    if (!userEnabled) blockers.push('user_off');
    if (input.isStaticBuild) blockers.push('static_build');
    else if (!instanceEnabled) blockers.push('instance_off');
    if (!hostRemoteEnabled) blockers.push('host_remote_off');
    return {
        featureEnabled: userEnabled && (input.isStaticBuild || instanceEnabled),
        relayAllowed: userEnabled && instanceEnabled && hostRemoteEnabled,
        localPreviewAllowed: userEnabled,
        blockers,
    };
}

export interface AgentAccessChange {
    access: ExperimentalAgentsAccess;
    /** Bumped by every switch-off. Work captured under an older value is dead. */
    authorizationGeneration: number;
    /** 'all': close everything now. 'relay': only remote sessions close. */
    disconnect: 'all' | 'relay' | null;
}

/**
 * Tracks switch changes. Turning a switch back on never restores the old
 * generation, so queued work cannot replay after re-enabling.
 */
export function createAgentAccessTracker(initialGeneration = 0) {
    let previous: AgentAccessInputs | null = null;
    let generation = initialGeneration;
    return {
        update(next: AgentAccessInputs): AgentAccessChange {
            let disconnect: AgentAccessChange['disconnect'] = null;
            if (previous) {
                const turnedOff = (key: 'instanceEnabled' | 'userEnabled' | 'hostRemoteEnabled') =>
                    previous![key] && !next[key];
                if (turnedOff('userEnabled') || turnedOff('instanceEnabled')) disconnect = 'all';
                else if (turnedOff('hostRemoteEnabled')) disconnect = 'relay';
                if (disconnect) generation++;
            }
            previous = { ...next };
            return {
                access: evaluateExperimentalAgentsAccess(next),
                authorizationGeneration: generation,
                disconnect,
            };
        },
        get generation() {
            return generation;
        },
    };
}

/** Plain guidance only. A server page must never supply install commands. */
export const CONNECTOR_INSTALL_HINT =
    'Start the OR3 Agent Connector on your computer, then select Agents in OR3 Chat.';
