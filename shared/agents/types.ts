/**
 * Frontend-safe views of the connector wire contracts.
 *
 * Wire shapes come from `@or3/agent-connector/contracts` (type-only, so nothing
 * from the host reaches a bundle). Host key material is removed from the views;
 * UI-only fields are optional so older connectors keep working.
 */
import type {
    AgentBinding as HostAgentBinding,
    AgentEvent,
    AgentAnswer,
    AgentAnswers,
    AgentCapabilities,
    AgentConnectionStatus,
    AgentQuestionField,
    AgentThread,
    ApprovalRequest,
    DeviceScope,
    PairingInvitation as HostPairingInvitation,
    SafeErrorCode,
    TrustedDevice as HostTrustedDevice,
    TurnState,
    WorkingDirectoryPolicy,
} from '../../packages/agent-connector/src/contracts';

export type {
    AgentAnswer,
    AgentAnswers,
    AgentCapabilities,
    AgentConnectionStatus,
    AgentQuestionField,
    AgentThread,
    ApprovalRequest,
    DeviceScope,
    TurnState,
    WorkingDirectoryPolicy,
};

export type AgentBinding = HostAgentBinding & {
    supportsNewSession?: boolean;
};

export type ApprovalOption = ApprovalRequest['options'][number];

export interface AgentMessage {
    id: string;
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    createdAt: number;
    requestId?: string;
    /** True while the agent is still writing this reply. */
    streaming?: boolean;
    /** The reply stopped early and is only part of the answer. */
    incomplete?: boolean;
    attachmentNames?: string[];
    media?: import('../../packages/agent-connector/src/contracts').AgentMedia[];
}

export type AgentActivity = Pick<Extract<AgentEvent, { type: 'tool.activity' }>,
    'seq' | 'toolCallId' | 'toolName' | 'status' | 'summary' | 'subagent' | 'parentToolCallId'>;

export interface AgentTurn {
    requestId: string;
    threadId: string;
    state: TurnState;
    reason?: string;
    code?: SafeErrorCode;
}

/** One fixed, connector-reviewed way out of a missing prerequisite. */
export interface AgentRecoveryAction {
    kind: 'install' | 'sign_in' | 'enable_plugin' | 'update';
    label: string;
    instructions: string;
    /** Shown to the owner to run themselves. Nothing executes it for them. */
    displayCommand?: string;
    /** Present when the connector may start the agent's own browser sign-in. */
    methodId?: string;
    requiresConfirmation: boolean;
}

/** A local agent (one profile) the connector found and can connect. */
export interface DetectedAgentCard {
    agentKey: string;
    profileId: string;
    profileLabel: string;
    displayName: string;
    hostName: string;
    status: 'ready' | 'missing_prerequisite';
    prerequisiteHint?: string;
    recoveryAction?: AgentRecoveryAction;
    /** How to sign in again, whatever the status is now. */
    signIn?: AgentRecoveryAction;
    workingDirectory: WorkingDirectoryPolicy;
    billingAccountSummary: string;
    dataDestinationSummary: string;
    effectiveAccessSummary: string;
    connectButtonLabel?: string;
    connectedBindingId?: string;
    /** What the owner calls this one agent. Absent when it has only the product's name. */
    agentName?: string;
    /** Its own picture: a small `data:image/png|jpeg|webp;base64,` address and nothing else. */
    avatar?: string;
    /** Absent when the connector couldn't read it. */
    installedVersion?: string;
    /** Plain-English compatibility caution. It doesn't block connecting. */
    versionWarning?: string;
}

export const detectedCardId = (card: Pick<DetectedAgentCard, 'agentKey' | 'profileId'>) =>
    `${card.agentKey}:${card.profileId}`;

export type TrustedDevice = Omit<HostTrustedDevice, 'publicKeyPem' | 'keyFingerprint'> & {
    /** A remote removal the host has not confirmed yet. */
    removalPending?: boolean;
};

export type PairingInvitation = Omit<
    HostPairingInvitation,
    'hostPublicKeyPem' | 'hostKeyFingerprint' | 'pendingPeer'
> & {
    /** `data:image/...` only. Anything else is ignored. */
    qrDataUrl?: string;
    pendingPeer?: { deviceName: string; proofVerified: boolean };
};

export interface AgentHostState {
    hostName: string;
    paused: boolean;
    userEnabled: boolean;
    instanceEnabled: boolean;
    hostRemoteEnabled: boolean;
    hostGeneration: number;
    /** False until a reviewed remote path ships. */
    remoteAccessAvailable: boolean;
}

export type NeedsYouKind =
    | 'approval'
    | 'question'
    | 'needs_auth'
    | 'uncertain_turn'
    | 'unread_briefing';

export interface NeedsYouItem {
    id: string;
    kind: NeedsYouKind;
    bindingId: string;
    threadId?: string;
    agentName: string;
    hostName: string;
    title: string;
    subtitle: string;
    createdAt: number;
    approvalId?: string;
    requestId?: string;
}

export interface ExperimentalAgentsPolicy {
    instanceEnabled: boolean;
    policyGeneration: number;
    connectorInstallHint: string;
    /** The relay other devices reach a computer through. Without it, linking is hidden. */
    relayUrl?: string;
}

/** The relay as the admin page shows it. `fingerprint` tells two setups apart and is no secret. */
export interface SavedRelayView { url: string; contact: string; fingerprint: string }
export interface AgentRelayView {
    source: 'settings' | 'admin' | 'none';
    /** In use. */
    url?: string;
    active?: SavedRelayView;
    /** Being set up, or turned off. */
    draft?: SavedRelayView;
}

/** Written while the agent was busy. The connector keeps and sends it, so it outlives this tab. */
export interface AgentQueuedMessage {
    /** Also its idempotency key and later its message id, so it can't be delivered twice. */
    id: string;
    text: string;
    fileNames: string[];
    /**
     * `waiting` is sent when the reply ends. `held` waits for the owner.
     * `sending` is on its way, and `unsure` may already have reached the agent.
     */
    state: 'sending' | 'waiting' | 'held' | 'unsure';
}

export interface AgentDraft {
    text: string;
    attachments: unknown[];
    largeTexts: unknown[];
}

export type AgentTurnBannerState =
    | { kind: 'reconnecting' | 'relink' }
    | { kind: 'offline'; lastContactAt?: number; reconnectable?: boolean }
    /** A hosted page: local conversations are unavailable. */
    | { kind: 'private' }
    | { kind: 'paused'; hostPaused?: boolean }
    /** With a command, the owner runs it. Without one, OR3 can start the sign-in. */
    | { kind: 'sign_in'; command?: string; signingIn?: boolean }
    | { kind: 'uncertain'; requestId: string; checking?: boolean }
    | { kind: 'send_failed'; message: string }
    | { kind: 'unsupported_attachment'; message: string }
    | { kind: 'disconnected' };
