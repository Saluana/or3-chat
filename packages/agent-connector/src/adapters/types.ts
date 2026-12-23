/**
 * Adapter and catalog contract shapes for OR3 Agent Chat v1.
 *
 * Self-contained on purpose: `src/contracts/**` is built separately and can be
 * unified with these later.
 */

export type AgentProtocol = 'acp' | 'channel';

export interface AgentCapabilities {
    streaming: boolean;
    files: boolean;
    attachments: { supported: boolean; maxBytes?: number; allowedMimeTypes?: string[] };
    cancellation: boolean;
    approvals: boolean;
    questions: boolean;
    sessionResume: boolean;
    modelSelection: boolean;
    editableSettings: boolean;
    scheduling: boolean;
    proactiveMessages: boolean;
    localDashboardUrl?: string;
}

export interface WorkingDirectoryPolicy {
    path: string;
    isDefaultSafeDir: boolean;
    hostConfirmed: boolean;
    confirmedAt?: number;
    accessScopeLabel: string;
}

export type ApprovalDecision = 'allow_once' | 'deny' | 'answer';

export interface PermissionChoice {
    optionId: string;
    label: string;
    /** Option kind exactly as the agent declared it (`allow_once`, `reject_once`, ...). */
    kind: string;
    /** False for choices OR3 shows but never submits (standing grants). */
    selectable: boolean;
}

export type TurnState =
    | 'accepted'
    | 'running'
    | 'cancel_requested'
    | 'cancelled'
    | 'completed'
    | 'failed'
    | 'uncertain';

export type ConnectionStatus = 'connected' | 'disconnected' | 'needs_auth' | 'error';

interface AdapterEventBase {
    /** Stable per logical event. Consumers deduplicate on this. */
    eventId: string;
    threadId: string;
    requestId: string;
    occurredAt: number;
}

export interface MessageDeltaEvent extends AdapterEventBase {
    type: 'message.delta';
    messageId: string;
    delta: string;
}

export interface MessageCompleteEvent extends AdapterEventBase {
    type: 'message.complete';
    messageId: string;
    text: string;
    finalOnly: boolean;
    media?: MediaFile[];
    stopReason?: string;
}

/**
 * Streamed text of a turn that was cancelled, failed or lost before it finished.
 * Deliberately not a `message.complete`: it must never be stored as a whole answer.
 */
export interface MessageIncompleteEvent extends AdapterEventBase {
    type: 'message.incomplete';
    messageId: string;
    text: string;
    incomplete: true;
}

export interface ProgressUpdateEvent extends AdapterEventBase {
    type: 'progress.update';
    label: string;
    active: boolean;
}

export interface ToolActivityEvent extends AdapterEventBase {
    type: 'tool.activity';
    toolCallId: string;
    title: string;
    toolKind?: string;
    subagent?: import('../contracts/index.ts').AgentSubagent;
    parentToolCallId?: string;
    status: 'pending' | 'running' | 'completed' | 'failed';
}

export interface ApprovalRequestEvent extends AdapterEventBase {
    type: 'approval.request';
    kind: 'approval';
    approvalId: string;
    action: string;
    target: string;
    hostName: string;
    expiresAt: number;
    options: PermissionChoice[];
    canAllowOnce: boolean;
    canDeny: boolean;
}

export interface ApprovalResolvedEvent extends AdapterEventBase {
    type: 'approval.resolved';
    approvalId: string;
    outcome: ApprovalDecision | 'expired' | 'cancelled';
    selectedOptionId?: string;
}

export interface QuestionPromptEvent extends AdapterEventBase {
    type: 'question.prompt';
    kind: 'question';
    /** Pass to `resolvePermission` with decision `answer`. */
    approvalId: string;
    prompt: string;
    hostName: string;
    expiresAt: number;
    options: PermissionChoice[];
}

export interface TurnStateEvent extends AdapterEventBase {
    type: 'turn.state';
    state: TurnState;
    detail?: string;
}

export interface ConnectionStatusEvent extends AdapterEventBase {
    type: 'connection.status';
    status: ConnectionStatus;
    detail?: string;
    recoveryAction?: { label: string; instructions: string };
}

export interface AdapterErrorEvent extends AdapterEventBase {
    type: 'error';
    code: string;
    message: string;
    retryable: boolean;
}

export type AdapterEvent =
    | MessageDeltaEvent
    | MessageCompleteEvent
    | MessageIncompleteEvent
    | (AdapterEventBase & { type: 'plan.update'; entries: import('../contracts/index.ts').AgentPlanStep[] })
    | ProgressUpdateEvent
    | ToolActivityEvent
    | ApprovalRequestEvent
    | ApprovalResolvedEvent
    | QuestionPromptEvent
    | TurnStateEvent
    | ConnectionStatusEvent
    | AdapterErrorEvent;

export type MediaFile = AdapterAttachment & { dataBase64: string };

export interface AdapterAttachment {
    name: string;
    mimeType: string;
    sizeBytes: number;
    /** Required to actually dispatch an accepted attachment. */
    dataBase64?: string;
}

/** Deliberately carries no command, arguments or environment. */
export interface AdapterConnectConfig {
    hostName: string;
    workingDirectory: WorkingDirectoryPolicy;
    profileId?: string;
}

export interface OpenSessionParams {
    threadId: string;
    cwd: string;
    resumeSessionId?: string;
    /** User-reviewed summary. Only used when a fresh session is created. */
    summaryContext?: string;
}

export interface OpenSessionResult {
    remoteSessionId: string;
    resumed: boolean;
    resumeSupported: boolean;
    /**
     * Set when `resumeSessionId` could not be restored. No replacement session
     * was created and nothing can be sent to this one. Open again without
     * `resumeSessionId` (optionally with a user-reviewed summary) to start fresh.
     */
    errorCode?: 'session_resume_failed';
}

export interface SendTurnParams {
    threadId: string;
    remoteSessionId: string;
    requestId: string;
    text: string;
    attachments?: AdapterAttachment[];
    selectedModel?: string;
    onEvent: (event: AdapterEvent) => void;
}

/** Why nothing was sent. A subset of the connector's safe error codes. */
export type NotDispatchedCode =
    | 'not_sent'
    | 'agent_offline'
    | 'needs_auth'
    | 'unsupported_attachment'
    | 'session_resume_failed'
    | 'agent_error';

export interface SendTurnResult {
    accepted: boolean;
    completed: boolean;
    uncertain?: boolean;
    /** `false` means the agent never received the message, so sending again is safe. */
    dispatched?: boolean;
    code?: NotDispatchedCode;
    message?: string;
}

export function notDispatched(code: NotDispatchedCode, message: string): SendTurnResult {
    return { dispatched: false, accepted: false, completed: false, code, message };
}

export interface AgentAdapter {
    readonly id: string;
    readonly protocol: AgentProtocol;
    connect(config: AdapterConnectConfig): Promise<AgentCapabilities>;
    /**
     * Releases only connector-owned child processes. Never touches external
     * software, credentials or user files.
     */
    disconnect(): Promise<void>;
    openSession(params: OpenSessionParams): Promise<OpenSessionResult>;
    forkSession?(sourceId: string, threadId: string): Promise<string>;
    sessionModels?(sessionId: string, modelId?: string, effortId?: string, permissionId?: string): Promise<import('../contracts/index.ts').AgentModelCatalog>;
    /** A `requestId` that was already dispatched is never dispatched again. */
    sendTurn(params: SendTurnParams): Promise<SendTurnResult>;
    cancelTurn(params: {
        remoteSessionId: string;
        requestId: string;
    }): Promise<{ requested: boolean; confirmed: boolean }>;
    resolvePermission(params: {
        approvalId: string;
        decision: ApprovalDecision;
        selectedOptionId?: string;
    }): Promise<boolean>;
    reconcileTurn?(params: {
        remoteSessionId: string;
        requestId: string;
    }): Promise<'completed' | 'running' | 'uncertain' | 'not_found'>;
}

export type AdapterErrorCode =
    | 'unreviewed_agent'
    | 'unconfirmed_working_directory'
    | 'missing_executable'
    | 'not_connected'
    | 'needs_auth'
    | 'session_unknown'
    | 'busy'
    | 'duplicate_request'
    | 'unsupported_attachment'
    | 'unsupported_capability'
    | 'protocol_error'
    | 'timeout';

export class AgentAdapterError extends Error {
    readonly code: AdapterErrorCode;

    constructor(code: AdapterErrorCode, message: string) {
        super(message);
        this.name = 'AgentAdapterError';
        this.code = code;
    }
}
