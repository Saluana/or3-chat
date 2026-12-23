import type {
    AgentBinding,
    AgentModelCatalog,
    AgentThread,
    ApprovalRequest,
    DispatchResult,
    TurnRecord,
} from '../contracts/index.ts';
import type { DetectedAgentCard } from '../catalog/index.ts';
import type { AdapterAttachment, MediaFile } from '../adapters/types.ts';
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
    /** Called only after a connection or reconnection commits to the journal. */
    bindingConnected?(binding: AgentBinding): void;
    sendTurn(context: TurnContext): MaybePromise<DispatchResult>;
    generatedImage?(binding: AgentBinding, thread: AgentThread, callId: string): MediaFile | undefined;
    forkThread?(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void): Promise<AgentThread>;
    sessionModels?(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void, modelId?: string, effortId?: string, permissionId?: string): Promise<AgentModelCatalog>;
    detectCatalog(): MaybePromise<DetectedAgentCard[]>;
    pauseBinding(bindingId: string): MaybePromise<void>;
    resumeBinding(bindingId: string): MaybePromise<AgentBinding['capabilities'] | void>;
    reconnectBinding(bindingId: string): MaybePromise<AgentBinding['capabilities'] | void>;
    disconnectBinding(bindingId: string): MaybePromise<void>;
    cancelApproval(approvalId: string, reason: 'expired' | 'cancelled'): MaybePromise<void>;
    check?(context: TurnContext): MaybePromise<void>;
    cancel?(context: TurnContext): MaybePromise<boolean>;
    resolve?(context: TurnContext, decision: ApprovalRequest): MaybePromise<boolean>;
    start?(): MaybePromise<void>;
    close?(): MaybePromise<void>;
}
