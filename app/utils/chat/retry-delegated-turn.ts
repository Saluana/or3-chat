import { getKvRecordByName, setKvByName } from '~/db/kv';
import { resolveChatProject } from '~/db/project-workspace';
import { workspaceRevision } from '~~/shared/posts/workspace-revision';
import { delegationReceiptName, type DelegationReceipt } from './delegation-tool';
import { queueDelegatedChat } from './delegated-chat-runtime';
import type { WorkspaceOperationScope } from './workspace-access';

/** User-initiated retry of one saved child turn. Never replay the parent's tool call. */
export async function retryDelegatedTurn(scope: WorkspaceOperationScope, messageId: string, callId: string,
    index: number, receipt: DelegationReceipt) {
    scope.assertCurrent('write');
    const { db, signal } = scope;
    const childCall = callId + ':batch:' + index;
    const name = delegationReceiptName(messageId, childCall);
    const { threadId, retryMessageId, model } = receipt;
    const expected = 'delegated-' + await workspaceRevision({ messageId, callId: childCall });
    if (threadId !== expected || !retryMessageId || !model || receipt.outcome !== 'failed') throw new Error('Unavailable retry');
    const [parent, thread, target, saved] = await Promise.all([db.messages.get(messageId), db.threads.get(threadId),
        db.messages.get(retryMessageId), getKvRecordByName(name, db)]);
    if (!parent || parent.deleted || parent.role !== 'assistant' || !thread || thread.deleted ||
        !target || target.deleted || target.thread_id !== threadId || target.pending ||
        !saved.row || saved.row.deleted || saved.row.value !== JSON.stringify(receipt)) throw new Error('Chat changed');
    if (await resolveChatProject(db, parent.thread_id) !== await resolveChatProject(db, threadId))
        throw new Error('Project changed');
    const assertOrigin = () => scope.assertCurrent('write');
    assertOrigin();
    const result = await queueDelegatedChat({ threadId, parentThreadId: parent.thread_id, callId: childCall,
        workspaceId: scope.workspaceId, workspaceGeneration: scope.generation, assertOrigin, signal,
        retryMessageId, content: '', model, thinking: false });
    assertOrigin();
    if (result.status !== 'complete' && result.status !== 'failed') throw new Error('Could not retry');
    const now = Date.now();
    const updated: DelegationReceipt = { ...receipt, outcome: result.status, retriedAt: now, completedAt: now,
        retryMessageId: result.status === 'failed' ? result.assistantMessageId ?? result.userMessageId : undefined };
    await setKvByName(name, JSON.stringify(updated), db, { signal, ifClock: saved.revision,
        isValid: () => { try { assertOrigin(); return true; } catch { return false; } } });
}
