import { emitWorkspaceAction } from '~/core/hooks/workspace-actions';
import { shallowReactive } from 'vue';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { CONNECTOR_APPROVAL_WAIT_MS, connectorApproval, connectorApprovalSchema, connectorDeclinedResult, connectorExpiredResult,
    type ConnectorApproval, type ConnectorRequestCard } from '~~/shared/chat/cloud-connectors';

type Decision = 'once' | 'always' | 'decline';
type Review = ConnectorRequestCard & {
    threadId: string;
    decision?: Decision;
    choose(decision: Decision): void;
};

export const showConnectorApproval = Symbol('showConnectorApproval');
export const onConnectorWriteDispatched = Symbol('onConnectorWriteDispatched');
export const afterConnectorExecution = Symbol('afterConnectorExecution');
export type ConnectorReviewContext = ToolExecutionContext & {
    [showConnectorApproval]?: (preview: string) => Promise<void>;
    [onConnectorWriteDispatched]?: () => void;
    /** Refresh host registrations only after the registry has checked the completed result. */
    [afterConnectorExecution]?: (refresh: () => Promise<void>) => void;
};

const reviews = shallowReactive(new Map<string, Review>());

export function activeConnectorReview(target: ConnectorApproval, card: ConnectorRequestCard) {
    const review = reviews.get(target.requestId);
    return review?.threadId === target.threadId && review.messageId === card.messageId && review.callId === card.callId
        ? review : undefined;
}

/** Only the originating foreground execution can wait on and consume a decision. */
export async function withConnectorReview(context: ConnectorReviewContext, preview: string, signal: AbortSignal,
    run: (decision: Exclude<Decision, 'decline'>) => Promise<string>, cancel?: () => Promise<unknown>) {
    const publish = context[showConnectorApproval];
    const { threadId, messageId, callId } = context;
    if (!publish || !threadId || !messageId) return connectorExpiredResult();
    const target = connectorApprovalSchema.parse(JSON.parse(preview));
    const wait = AbortSignal.any([signal, AbortSignal.timeout(CONNECTOR_APPROVAL_WAIT_MS)]);
    const { promise, resolve } = Promise.withResolvers<Decision | undefined>();
    const expire = () => resolve(undefined);
    const review = shallowReactive<Review>({ threadId, messageId, callId, choose(decision) {
        if (review.decision || wait.aborted || (decision === 'always' && target.alwaysAsk)) return;
        review.decision = decision;
        resolve(decision);
    } });
    wait.addEventListener('abort', expire, { once: true });
    reviews.set(target.requestId, review);
    const notify = (state: Decision | 'waiting' | 'expired' | 'cancelled') => emitWorkspaceAction([
        'ai.tool.approval:action:changed', { workspaceId: context.workspaceId ?? 'local', threadId, messageId,
            callId, tool: target.toolName, approvalId: target.requestId, state },
    ]);
    let waiting = false;
    let returned = false;
    try {
        signal.throwIfAborted();
        await publish(preview);
        waiting = true;
        notify('waiting');
        const decision = await promise;
        waiting = false;
        notify(signal.aborted ? 'cancelled' : decision ?? 'expired');
        signal.throwIfAborted();
        if (!decision) return connectorExpiredResult();
        if (decision === 'decline') return connectorDeclinedResult();
        // A reopened reply must assume dispatch was possible after this write.
        await publish(connectorApproval({ ...target, approved: true }));
        signal.throwIfAborted();
        const result = await run(decision);
        returned = true;
        return result;
    } finally {
        if (waiting) notify('cancelled');
        wait.removeEventListener('abort', expire);
        reviews.delete(target.requestId);
        if (!returned || signal.aborted) void cancel?.().catch(() => undefined);
    }
}
