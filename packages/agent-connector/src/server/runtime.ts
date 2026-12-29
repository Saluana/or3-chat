import type {
    AgentBinding,
    AgentModelCatalog,
    AgentThread,
    AgentAnswers,
    ApprovalRequest,
    DispatchResult,
    TurnRecord,
} from '../contracts/index.ts';
import type { DetectedAgentCard } from '../catalog/index.ts';
import type { AdapterAttachment, MediaFile, SteerOutcome, WorkingDirectoryPolicy } from '../adapters/types.ts';
import type { JournalStore } from '../storage/index.ts';

export type ConnectionRequest = Pick<
    AgentBinding,
    | 'agentKey'
    | 'profileId'
    | 'hostName'
    | 'ownerId'
    | 'workspaceId'
    | 'id'
    | 'hostGeneration'
    | 'bindingGeneration'
>;
export interface TurnContext {
    binding: AgentBinding;
    thread: AgentThread;
    turn: TurnRecord;
    attachments?: AdapterAttachment[];
    store: JournalStore;
    /** Recheck after awaits, immediately before crossing the adapter boundary. */
    requireCurrent(): void;
}
export type { DispatchResult, NotDispatchedResult } from '../contracts/index.ts';
type MaybePromise<T> = T | Promise<T>;
/** Only trusted host code can supply an adapter. Acceptance is distinct from completion. */
export interface AdapterRuntime {
    connect(input: ConnectionRequest): MaybePromise<AgentBinding>;
    /** An agent stopped by itself. The API sets this, and brings the agent back. */
    onLost?: (bindingId: string) => void;
    /** Called only after a connection or reconnection commits to the journal. */
    bindingConnected?(binding: AgentBinding): void;
    sendTurn(context: TurnContext): MaybePromise<DispatchResult>;
    generatedImage?(binding: AgentBinding, thread: AgentThread, callId: string): MediaFile | undefined;
    forkThread?(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void): Promise<AgentThread>;
    sessionModels?(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void, modelId?: string, effortId?: string, permissionId?: string): Promise<AgentModelCatalog>;
    /** Shows a folder dialog on this computer. Undefined means the owner cancelled it. */
    chooseFolder?(startIn: string, signal: AbortSignal): Promise<WorkingDirectoryPolicy | undefined>;
    /** Puts a message into the running turn. Throws when the agent refused it. */
    steer?(context: TurnContext, message: { text: string }): Promise<SteerOutcome>;
    /** Best effort: the agent may not store titles. */
    renameSession?(binding: AgentBinding, thread: AgentThread): Promise<void>;
    /** Stops the conversation's work before it is deleted, and optionally deletes the agent's copy. */
    removeThread?(binding: AgentBinding, thread: AgentThread, deleteAgentCopy: boolean): Promise<void>;
    signIn?(agentKey: string, profileId: string, signal: AbortSignal): Promise<void>;
    /** Only the desktop runtime may open a binding's app on the host. */
    canOpenApp?(binding: AgentBinding, linked: boolean): boolean;
    openApp?(binding: AgentBinding, signal: AbortSignal, requireCurrent: () => void, linked: boolean): Promise<void>;
    detectCatalog(mode?: 'state' | 'rescan'): MaybePromise<DetectedAgentCard[]>;
    pauseBinding(bindingId: string): MaybePromise<void>;
    resumeBinding(bindingId: string): MaybePromise<AgentBinding['capabilities'] | void>;
    reconnectBinding(bindingId: string): MaybePromise<AgentBinding['capabilities'] | void>;
    disconnectBinding(bindingId: string): MaybePromise<void>;
    cancelApproval(approvalId: string, reason: 'expired' | 'cancelled'): MaybePromise<void>;
    check?(context: TurnContext): MaybePromise<void>;
    cancel?(context: TurnContext): MaybePromise<boolean>;
    resolve?(context: TurnContext, decision: ApprovalRequest, answers?: AgentAnswers): MaybePromise<boolean>;
    start?(): MaybePromise<void>;
    close?(): MaybePromise<void>;
}
