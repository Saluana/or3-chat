/** Wire contracts contain data only. No Node imports or host authority in clients. */
export type { DetectedAgentCard } from '../catalog/detector.ts';

export const safeErrors = {
    not_sent: 'Not sent before connector stopped — safe to retry',
    agent_offline: 'The agent is offline. Reconnect and try again.',
    agent_paused: 'Resume this agent before sending.',
    needs_auth: 'Sign in to the agent on this computer.',
    unsupported_attachment: 'This agent cannot receive this attachment.',
    text_command_blocked: 'That command can’t be used from OR3 Chat. Use it on the computer running your agent.',
    approval_expired: 'This request has expired.',
    stale_authority: 'Access changed. Refresh before continuing.',
    remote_access_disabled:
        'Remote device pairing is disabled in the Phase 1 local preview until independent remote transport review is complete.',
    session_required: 'Link this browser to the local connector again.',
    session_resume_failed: 'The agent could not resume this conversation. Start a new chat.',
    working_dir_unconfirmed: 'Confirm the working folder on this computer.',
    duplicate_binding: 'This agent profile is already connected.',
    user_opt_in_required: 'Enable Agent Chat on this computer first.',
    host_paused: 'Resume the connector on this computer.',
    agent_error: 'The agent could not complete this request.',
    queue_full: 'Too many messages are waiting. Send or remove some first.',
    result_unconfirmed: 'Your last message may not have arrived. Check that first.',
    agent_still_running: 'The agent has not stopped yet. Try again in a moment.',
    invalid_answer: 'Check your answers and try again.',
    folder_dialog_unavailable:
        'This computer cannot show a folder picker. Use or3-agent-connector folder instead.',
    folder_refused: 'Choose a project folder, not your home folder, the whole disk or OR3’s own data.',
    sign_in_unavailable: 'This agent cannot sign in from OR3. Sign in with its own command.',
    sign_in_failed: 'Sign-in did not finish. Try again.',
} as const;
export type SafeErrorCode = keyof typeof safeErrors;
export const isSafeErrorCode = (value: unknown): value is SafeErrorCode =>
    typeof value === 'string' && Object.hasOwn(safeErrors, value);

export interface NotDispatchedResult {
    dispatched: false;
    code: SafeErrorCode;
    message: string;
}
export type DispatchResult =
    | NotDispatchedResult
    | {
          dispatched: true;
          accepted: boolean;
          completed?: boolean;
          uncertain?: boolean;
          code?: SafeErrorCode;
      };

export interface ChannelInboundEvent {
    eventId: string;
    conversationId: string;
    senderBindingId: string;
    sessionKey: string;
    timestamp: number;
    content: { type: 'text'; text: string };
    media?: { name: string; mimeType: string; dataBase64: string }[];
    replyToRequestId?: string;
    turnOutcome?: 'completed_no_reply' | 'outcome_unknown';
}

export const SCHEMA_VERSION = 1;
const statuses = ['connected', 'connecting', 'paused', 'offline', 'needs_auth', 'disconnected', 'error'] as const;
const states = [
    'stored',
    'dispatched',
    'agent_accepted',
    'completed',
    'uncertain',
    'acknowledged',
    'cancelled',
    'failed',
] as const;
const decisions = ['pending', 'allowed_once', 'denied', 'answered', 'expired', 'cancelled'] as const;
export type AgentProtocol = 'acp' | 'channel';
export type AgentConnectionStatus = (typeof statuses)[number];
export type TurnState = (typeof states)[number];

/** Only advertise capabilities actually negotiated with the destination. */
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
    /** The agent can take a message into the reply it is already writing. */
    steering?: boolean;
    /** The agent can delete its own copy of a conversation. */
    sessionDelete?: boolean;
}
export interface WorkingDirectoryPolicy {
    path: string;
    isDefaultSafeDir: boolean;
    hostConfirmed: boolean;
    confirmedAt?: number;
    accessScopeLabel: string;
}
export interface AgentBinding {
    id: string;
    schemaVersion: typeof SCHEMA_VERSION;
    ownerId: string;
    workspaceId: string;
    hostName: string;
    agentKey: 'hermes' | 'codex' | 'openclaw' | 'simulated' | string;
    displayName: string;
    avatar?: string;
    profileId: string;
    protocol: AgentProtocol;
    status: AgentConnectionStatus;
    capabilities: AgentCapabilities;
    workingDirectory: WorkingDirectoryPolicy;
    effectiveAccessSummary: string;
    billingAccountSummary: string;
    dataDestinationSummary: string;
    hostGeneration: number;
    bindingGeneration: number;
    createdAt: number;
    lastContactAt?: number;
    pausedAt?: number;
    /** The folder the owner last picked for this agent. New conversations start with it. */
    lastFolder?: WorkingDirectoryPolicy;
}
export interface AgentUsage {
    used: number;
    size: number;
}
export interface AgentPlanStep {
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
}
export interface AgentCommand {
    name: string;
    description: string;
    hint?: string;
}
export interface AgentSubagent {
    id: string;
    name: string;
    parentId?: string;
}
export interface AgentSessionInfo {
    title?: string;
    usage?: AgentUsage;
    commands?: AgentCommand[];
    permissionId?: string;
    workingDirectory?: WorkingDirectoryPolicy;
}
export interface AgentModelCatalog {
    commands?: AgentCommand[];
    permission?: { current: string; options: { id: string; label: string; description?: string }[] };
    canFork?: boolean;
    models: { id: string; label: string; group?: string }[];
    currentModelId?: string;
    effort?: { current?: string; options: { id: string; label: string }[] };
}
/** A thread has at most one destination. Its transcript outlives disconnection. */
export interface AgentThread {
    usage?: AgentUsage;
    infoSeq?: number;
    id: string;
    bindingId: string;
    ownerId: string;
    workspaceId: string;
    remoteSessionId?: string;
    channelConversationId?: string;
    title: string;
    unreadCount: number;
    muted: boolean;
    resumeSupported: boolean;
    createdAt: number;
    updatedAt: number;
    archived: boolean;
    previousThreadId?: string;
    /** User-reviewed context awaiting first acceptance by the agent. */
    summaryText?: string;
    errorCode?: 'session_resume_failed';
    /** The owner named this conversation, so the agent's own titles are ignored. */
    titleLocked?: boolean;
    /** Confirmed on the host. Fixed once the agent's session starts. Absent means the binding's folder. */
    workingDirectory?: WorkingDirectoryPolicy;
}
/** The agent's thinking for one request. */
export interface AgentReasoning {
    requestId: string;
    text: string;
}
export interface AgentQuestionField {
    id: string;
    label: string;
    description?: string;
    type: 'text' | 'number' | 'integer' | 'boolean' | 'select' | 'multiselect';
    required: boolean;
    format?: 'email' | 'uri' | 'date' | 'date-time';
    pattern?: string;
    /** Characters, a number, or choices, depending on `type`. */
    min?: number;
    max?: number;
    options?: { value: string; label: string; description?: string }[];
    default?: AgentAnswer;
    /** The question this field adds words to. Filling it in also answers that question. */
    noteFor?: string;
}
export type AgentAnswer = string | number | boolean | string[];
export type AgentAnswers = Record<string, AgentAnswer>;
export interface TurnRecord {
    plan?: AgentPlanStep[];
    requestId: string;
    threadId: string;
    bindingId: string;
    ownerId: string;
    idempotencyKey: string;
    hostGeneration: number;
    bindingGeneration: number;
    userText: string;
    state: TurnState;
    lastConfirmedSeq: number;
    errorCode?: SafeErrorCode;
    replyToRequestId?: string;
    acknowledgedAt?: number;
    errorMessage?: string;
    createdAt: number;
    updatedAt: number;
}
export interface ApprovalRequest {
    approvalId: string;
    requestId: string;
    threadId: string;
    bindingId: string;
    hostGeneration: number;
    bindingGeneration: number;
    kind: 'approval' | 'question';
    action: string;
    target: string;
    hostName: string;
    summary: string;
    /** On a question, `deny` means decline to answer. */
    options: Array<{ id: string; label: string; kind: 'allow_once' | 'deny' | 'answer' }>;
    /** Fields to fill in before choosing the `answer` option. */
    form?: AgentQuestionField[];
    /** The agent carries on without waiting. The answer is sent as a message, now or after the reply ends. */
    detached?: true;
    expiresAt: number;
    status: (typeof decisions)[number];
    selectedOptionId?: string;
    resolvedByDeviceId?: string;
    resolvedAt?: number;
    createdAt: number;
}
export interface AgentMedia {
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
}
export interface EventBase {
    eventId: string;
    seq: number;
    threadId: string;
    bindingId: string;
    requestId?: string;
    timestamp: number;
}
/** Persist emitted events before publishing. Only typed prompts can ask for authorization. */
export type AgentEvent = EventBase &
    (
        | { type: 'message.delta'; role: 'assistant'; delta: string }
        | { type: 'reasoning.delta'; delta: string }
        | {
              type: 'message.complete';
              messageId: string;
              role: 'user' | 'assistant' | 'system';
              content: string;
              attachmentNames?: string[];
              media?: AgentMedia[];
              finalOnly?: boolean;
              incomplete?: boolean;
              replyToRequestId?: string;
          }
        | ({ type: 'session.info' } & AgentSessionInfo)
        | { type: 'plan.update'; entries: AgentPlanStep[] }
        | { type: 'progress.update'; statusText: string; active: boolean }
        | {
              type: 'tool.activity';
              toolCallId: string;
              subagent?: AgentSubagent;
              parentToolCallId?: string;
              toolName: string;
              status: 'running' | 'completed' | 'denied' | 'failed';
              summary: string;
          }
        | { type: 'approval.request'; approval: ApprovalRequest }
        | {
              type: 'approval.resolved';
              approvalId: string;
              status: ApprovalRequest['status'];
              resolvedByDeviceId?: string;
              resolvedAt: number;
          }
        | { type: 'question.prompt'; question: ApprovalRequest & { kind: 'question' } }
        | { type: 'turn.state'; requestId: string; state: TurnState; reason?: string; errorMessage?: string }
        | {
              type: 'connection.status';
              status: AgentConnectionStatus;
              lastContactAt?: number;
              recoveryAction?: string;
          }
        | { type: 'error'; code: SafeErrorCode; message: string; recoveryAction?: string }
    );
export interface DeviceScope {
    chat: boolean;
    approve: boolean;
    admin: boolean;
}
export interface TrustedDevice {
    deviceId: string;
    name: string;
    publicKeyPem: string;
    keyFingerprint: string;
    scope: DeviceScope;
    agentIds: string[];
    enrolledAt: number;
    lastUsedAt?: number;
    revokedAt?: number;
    deviceGeneration: number;
    enrolledHostGeneration: number;
    enrolledRemoteGeneration?: number;
}
export interface PairingInvitation {
    invitationId: string;
    hostId: string;
    hostName: string;
    hostPublicKeyPem: string;
    hostKeyFingerprint: string;
    /** Empty until possession of the peer key has been verified. */
    verificationCode: string;
    scope: DeviceScope;
    agentIds: string[];
    expiresAt: number;
    consumed: boolean;
    pendingPeer?: { deviceName: string; publicKeyPem: string; keyFingerprint: string; proofVerified: boolean };
}
export interface ExperimentalToggleState {
    instanceEnabled: boolean;
    userEnabled: boolean;
    hostRemoteEnabled: boolean;
    hostGeneration: number;
}
export interface NeedsYouItem {
    id: string;
    kind: 'approval' | 'question' | 'needs_auth' | 'unread_briefing' | 'uncertain_turn';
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

type Check = (v: unknown) => boolean;
export function isRecord(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
const string: Check = (v) => typeof v === 'string';
export const isIdentifier = (v: unknown): v is string =>
    typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\x00-\x1f\x7f]/.test(v);
const id = isIdentifier;
const number: Check = (v) => Number.isSafeInteger(v) && Number(v) >= 0;
const bool: Check = (v) => typeof v === 'boolean';
const optional =
    (check: Check): Check =>
    (v) =>
        v === undefined || check(v);
const oneOf =
    (...values: readonly unknown[]): Check =>
    (v) =>
        values.includes(v);
const array =
    (check: Check): Check =>
    (v) =>
        Array.isArray(v) && v.every(check);
function shape<T>(fields: Record<keyof T, Check>) {
    return (v: unknown): v is T =>
        isRecord(v) && Object.entries<Check>(fields).every(([key, check]) => check(v[key]));
}
const isAgentMedia = shape<AgentMedia>({ id, name: string, mimeType: string, sizeBytes: number });
export const isAgentProtocol = (v: unknown): v is AgentProtocol => v === 'acp' || v === 'channel';
export const isAgentConnectionStatus = (v: unknown): v is AgentConnectionStatus => oneOf(...statuses)(v);
export const isTurnState = (v: unknown): v is TurnState => oneOf(...states)(v);
export const isDeviceScope = shape<DeviceScope>({ chat: bool, approve: bool, admin: bool });
export const isWorkingDirectoryPolicy = shape<WorkingDirectoryPolicy>({
    path: string,
    isDefaultSafeDir: bool,
    hostConfirmed: bool,
    confirmedAt: optional(number),
    accessScopeLabel: string,
});
export const isAgentCapabilities = shape<AgentCapabilities>({
    streaming: bool,
    files: bool,
    attachments: shape({ supported: bool, maxBytes: optional(number), allowedMimeTypes: optional(array(string)) }),
    cancellation: bool,
    approvals: bool,
    questions: bool,
    sessionResume: bool,
    modelSelection: bool,
    editableSettings: bool,
    scheduling: bool,
    proactiveMessages: bool,
    localDashboardUrl: optional((v) => {
        if (typeof v !== 'string' || !URL.canParse(v)) return false;
        const url = new URL(v);
        return (
            ['http:', 'https:'].includes(url.protocol) &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
            !url.username &&
            !url.password
        );
    }),
    steering: optional(bool),
    sessionDelete: optional(bool),
});
export const isAgentBinding = shape<AgentBinding>({
    id,
    schemaVersion: oneOf(SCHEMA_VERSION),
    ownerId: id,
    workspaceId: id,
    hostName: id,
    agentKey: id,
    displayName: id,
    avatar: optional(string),
    profileId: id,
    protocol: isAgentProtocol,
    status: isAgentConnectionStatus,
    capabilities: isAgentCapabilities,
    workingDirectory: isWorkingDirectoryPolicy,
    effectiveAccessSummary: string,
    billingAccountSummary: string,
    dataDestinationSummary: string,
    hostGeneration: number,
    bindingGeneration: number,
    createdAt: number,
    lastContactAt: optional(number),
    pausedAt: optional(number),
    lastFolder: optional(isWorkingDirectoryPolicy),
});
export const isAgentUsage = (v: unknown): v is AgentUsage =>
    isRecord(v) && number(v.used) && number(v.size) && Number(v.size) > 0;
const isCommand = shape<AgentCommand>({ name: id, description: string, hint: optional(string) });
const isSubagent = shape<AgentSubagent>({ id, name: string, parentId: optional(id) });
const isPlan = array(shape<AgentPlanStep>({ content: string, status: oneOf('pending','in_progress','completed') }));
const threadShape = shape<AgentThread>({
    usage: optional(isAgentUsage),
    infoSeq: optional(number),
    id,
    bindingId: id,
    ownerId: id,
    workspaceId: id,
    remoteSessionId: optional(id),
    channelConversationId: optional(id),
    title: string,
    unreadCount: number,
    muted: bool,
    resumeSupported: bool,
    createdAt: number,
    updatedAt: number,
    archived: bool,
    previousThreadId: optional(id),
    summaryText: optional(string),
    errorCode: optional(oneOf('session_resume_failed')),
    titleLocked: optional(bool),
    workingDirectory: optional(isWorkingDirectoryPolicy),
});
export const isAgentThread = (v: unknown): v is AgentThread =>
    threadShape(v) && !(v.remoteSessionId && v.channelConversationId);
export const isTurnRecord = shape<TurnRecord>({
    requestId: id,
    threadId: id,
    bindingId: id,
    ownerId: id,
    idempotencyKey: id,
    hostGeneration: number,
    bindingGeneration: number,
    userText: string,
    state: isTurnState,
    lastConfirmedSeq: number,
    plan: optional(isPlan),
    errorCode: optional(isSafeErrorCode),
    replyToRequestId: optional(id),
    acknowledgedAt: optional(number),
    errorMessage: optional(string),
    createdAt: number,
    updatedAt: number,
});
export const isTrustedDevice = shape<TrustedDevice>({
    deviceId: id,
    name: id,
    publicKeyPem: string,
    keyFingerprint: id,
    scope: isDeviceScope,
    agentIds: array(id),
    enrolledAt: number,
    lastUsedAt: optional(number),
    revokedAt: optional(number),
    deviceGeneration: number,
    enrolledHostGeneration: number,
    enrolledRemoteGeneration: optional(number),
});
export const isPairingInvitation = shape<PairingInvitation>({
    invitationId: id,
    hostId: id,
    hostName: id,
    hostPublicKeyPem: string,
    hostKeyFingerprint: id,
    verificationCode: string,
    scope: isDeviceScope,
    agentIds: array(id),
    expiresAt: number,
    consumed: bool,
    pendingPeer: optional(
        shape({ deviceName: id, publicKeyPem: string, keyFingerprint: id, proofVerified: bool }),
    ),
});
export const isExperimentalToggleState = shape<ExperimentalToggleState>({
    instanceEnabled: bool,
    userEnabled: bool,
    hostRemoteEnabled: bool,
    hostGeneration: number,
});
export const isNeedsYouItem = shape<NeedsYouItem>({
    id,
    kind: oneOf('approval', 'question', 'needs_auth', 'unread_briefing', 'uncertain_turn'),
    bindingId: id,
    threadId: optional(id),
    agentName: id,
    hostName: id,
    title: string,
    subtitle: string,
    createdAt: number,
    approvalId: optional(id),
    requestId: optional(id),
});
const finite: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const questionFieldShape = shape<AgentQuestionField>({
    id,
    label: id,
    description: optional(string),
    type: oneOf('text', 'number', 'integer', 'boolean', 'select', 'multiselect'),
    required: bool,
    format: optional(oneOf('email', 'uri', 'date', 'date-time')),
    pattern: optional(string),
    min: optional(finite),
    max: optional(finite),
    options: optional(array(shape({ value: string, label: id, description: optional(string) }))),
    default: optional((v) => string(v) || finite(v) || bool(v) || array(string)(v)),
    noteFor: optional(id),
});
export const isAgentQuestionField = (v: unknown): v is AgentQuestionField =>
    questionFieldShape(v) && (v.type === 'select' || v.type === 'multiselect') === !!v.options?.length;

const formats: Record<NonNullable<AgentQuestionField['format']>, (value: string) => boolean> = {
    email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
    uri: (v) => /^[a-z][a-z\d+.-]*:/i.test(v) && URL.canParse(v),
    date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) &&
        new Date(v + 'T00:00:00Z').toISOString().startsWith(v),
    'date-time': (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(v) &&
        !Number.isNaN(Date.parse(v)),
};

const isEmptyAnswer = (value: unknown) =>
    value === undefined || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);

/** Plain words for what is wrong with one answer, or undefined. Both ends of the wire use this. */
export function answerProblem(field: AgentQuestionField, value: unknown): string | undefined {
    if (isEmptyAnswer(value)) return field.required ? 'Answer this question.' : undefined;
    const { min, max, options } = field;
    switch (field.type) {
        case 'boolean':
            return typeof value === 'boolean' ? undefined : 'Choose yes or no.';
        case 'number':
        case 'integer':
            if (!finite(value)) return 'Enter a number.';
            if (field.type === 'integer' && !Number.isSafeInteger(value)) return 'Enter a whole number.';
            if (min !== undefined && Number(value) < min) return `Enter ${min} or more.`;
            if (max !== undefined && Number(value) > max) return `Enter ${max} or less.`;
            return undefined;
        case 'select':
            return options?.some((o) => o.value === value) ? undefined : 'Choose one of the options.';
        case 'multiselect':
            if (!Array.isArray(value) || new Set(value).size !== value.length ||
                !value.every((v) => options?.some((o) => o.value === v))) return 'Choose from the options.';
            if (min !== undefined && value.length < min) return `Choose at least ${min}.`;
            if (max !== undefined && value.length > max) return `Choose at most ${max}.`;
            return undefined;
        case 'text': {
            if (typeof value !== 'string') return 'Enter some text.';
            const length = Array.from(value).length;
            if (min !== undefined && length < min) return `Use at least ${min} characters.`;
            if (length > Math.min(max ?? 8_000, 8_000)) return `Use at most ${Math.min(max ?? 8_000, 8_000)} characters.`;
            if (!field.format || formats[field.format](value)) return undefined;
            return { email: 'Enter an email address.', uri: 'Enter a full link.', date: 'Enter a date like 2026-01-31.',
                'date-time': 'Enter a date and time like 2026-01-31T09:00:00Z.' }[field.format];
        }
    }
}

const own = (input: Record<string, unknown>, key: string) => (Object.hasOwn(input, key) ? input[key] : undefined);

/** What is wrong with one answer in its form. Words of the owner's own can stand in for a choice. */
export function formProblem(form: AgentQuestionField[], input: Record<string, unknown>, field: AgentQuestionField) {
    const value = own(input, field.id);
    if (isEmptyAnswer(value) && form.some((f) => f.noteFor === field.id && !isEmptyAnswer(own(input, f.id))))
        return undefined;
    return answerProblem(field, value);
}

/** The answers to send, without empty optional ones. Undefined when anything is wrong or unknown. */
export function readAnswers(form: AgentQuestionField[], input: unknown): AgentAnswers | undefined {
    if (!isRecord(input) || Object.keys(input).some((key) => !form.some((field) => field.id === key))) return undefined;
    const answers: [string, AgentAnswer][] = [];
    for (const field of form) {
        const value = own(input, field.id);
        if (formProblem(form, input, field)) return undefined;
        if (!isEmptyAnswer(value))
            answers.push([field.id, value as AgentAnswer]);
    }
    return Object.fromEntries(answers);
}
const approvalShape = shape<ApprovalRequest>({
    approvalId: id,
    requestId: id,
    threadId: id,
    bindingId: id,
    hostGeneration: number,
    bindingGeneration: number,
    kind: oneOf('approval', 'question'),
    action: id,
    target: string,
    hostName: id,
    summary: string,
    options: array(shape({ id, label: id, kind: oneOf('allow_once', 'deny', 'answer') })),
    form: optional(array(isAgentQuestionField)),
    detached: optional((v) => v === true),
    expiresAt: number,
    status: oneOf(...decisions),
    selectedOptionId: optional(id),
    resolvedByDeviceId: optional(id),
    resolvedAt: optional(number),
    createdAt: number,
});
export function isApprovalRequest(v: unknown): v is ApprovalRequest {
    return (
        approvalShape(v) &&
        v.options.length > 0 &&
        new Set(v.options.map((o) => o.id)).size === v.options.length &&
        v.options.every((o) => o.kind === 'deny' || (o.kind === 'answer') === (v.kind === 'question')) &&
        (!v.form || (v.kind === 'question' && v.form.length > 0 && new Set(v.form.map((f) => f.id)).size === v.form.length)) &&
        (!v.detached || !!v.form) &&
        v.expiresAt > v.createdAt
    );
}
const base = shape<EventBase>({
    eventId: id,
    seq: number,
    threadId: id,
    bindingId: id,
    requestId: optional(id),
    timestamp: number,
});
export function isAgentEvent(v: unknown): v is AgentEvent {
    if (!isRecord(v) || !base(v)) return false;
    switch (v.type) {
        case 'message.delta':
            return v.role === 'assistant' && string(v.delta);
        case 'reasoning.delta':
            return id(v.requestId) && string(v.delta);
        case 'message.complete':
            return (
                id(v.messageId) &&
                oneOf('user', 'assistant', 'system')(v.role) &&
                string(v.content) &&
                optional(array(string))(v.attachmentNames) &&
                optional(array(isAgentMedia))(v.media) &&
                optional(bool)(v.incomplete) &&
                optional(id)(v.replyToRequestId) &&
                optional(bool)(v.finalOnly)
            );
        case 'session.info':
            return optional(string)(v.title) && optional(isAgentUsage)(v.usage) &&
                optional(array(isCommand))(v.commands) && optional(id)(v.permissionId) &&
                optional(isWorkingDirectoryPolicy)(v.workingDirectory) &&
                !!(v.title || v.usage || v.commands || v.permissionId || v.workingDirectory);
        case 'plan.update':
            return id(v.requestId) && isPlan(v.entries);
        case 'progress.update':
            return string(v.statusText) && bool(v.active);
        case 'tool.activity':
            return (
                id(v.toolCallId) &&
                optional(isSubagent)(v.subagent) &&
                optional(id)(v.parentToolCallId) &&
                id(v.toolName) &&
                oneOf('running', 'completed', 'denied', 'failed')(v.status) &&
                string(v.summary)
            );
        case 'approval.request':
        case 'question.prompt': {
            const a = v.type === 'approval.request' ? v.approval : v.question;
            return (
                isApprovalRequest(a) &&
                a.kind === (v.type === 'approval.request' ? 'approval' : 'question') &&
                a.bindingId === v.bindingId &&
                a.threadId === v.threadId &&
                (!v.requestId || a.requestId === v.requestId)
            );
        }
        case 'approval.resolved':
            return (
                id(v.approvalId) &&
                oneOf(...decisions)(v.status) &&
                v.status !== 'pending' &&
                optional(id)(v.resolvedByDeviceId) &&
                number(v.resolvedAt)
            );
        case 'turn.state':
            return id(v.requestId) && isTurnState(v.state) && optional(string)(v.reason) && optional(string)(v.errorMessage);
        case 'connection.status':
            return (
                isAgentConnectionStatus(v.status) &&
                optional(number)(v.lastContactAt) &&
                optional(string)(v.recoveryAction)
            );
        case 'error':
            return isSafeErrorCode(v.code) && string(v.message) && optional(string)(v.recoveryAction);
        default:
            return false;
    }
}
