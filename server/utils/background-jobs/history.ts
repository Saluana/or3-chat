import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import type { BackgroundJob, BackgroundJobProvider } from "./types";
import { getChatJobExecution } from './types';
import { getSyncGatewayAdapter } from "../../sync/gateway/registry";
import type { AdmitChatGenerationResult, CanonicalGenerationSnapshot } from "~~/shared/chat/background-history";
import { readRequestUsage } from '~~/shared/chat/compaction';
import { normalizeHistoryProviderFailure, BackgroundHistoryUnsupportedError } from '../../sync/gateway/history-errors';
import { checkDelegationAccess } from './delegation-access';
import { logBackgroundEvent } from './logging';

function historyAdapterFor(job: BackgroundJob) {
  if (!job.syncProviderId) return null;
  return getSyncGatewayAdapter(job.syncProviderId);
}

export function assertBackgroundHistoryProvider(providerId: string): void {
  const adapter = getSyncGatewayAdapter(providerId);
  if (
    !adapter ||
    adapter.capabilities?.backgroundGenerationHistory !== "v1" ||
    !adapter.admitChatGeneration ||
    !adapter.finalizeChatGeneration
  ) {
    throw new BackgroundHistoryUnsupportedError(providerId);
  }
}

function assertHistoryContract(job: BackgroundJob) {
  const adapter = historyAdapterFor(job);
  if (
    !adapter ||
    adapter.capabilities?.backgroundGenerationHistory !== "v1" ||
    !adapter.admitChatGeneration ||
    !adapter.finalizeChatGeneration
  ) {
    throw new BackgroundHistoryUnsupportedError(job.syncProviderId);
  }
  return adapter as typeof adapter & {
    admitChatGeneration: NonNullable<typeof adapter.admitChatGeneration>;
    finalizeChatGeneration: NonNullable<typeof adapter.finalizeChatGeneration>;
  };
}

async function callHistoryAdapter<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw normalizeHistoryProviderFailure(error);
  }
}

function terminalSnapshot(
  job: BackgroundJob,
  checkedRevision?: string,
  checkedThreadUnavailable = false,
): CanonicalGenerationSnapshot | null {
  if (job.status === "streaming" || typeof job.completedAt !== "number")
    return null;
  const execution = getChatJobExecution(job);
  return {
    status: job.status,
    content: job.content,
    reasoning: job.reasoning,
    toolCalls: job.tool_calls,
    usage: readRequestUsage(job.usage),
    error: job.error,
    completedAt: job.completedAt,
    ...(execution?.delegationWait && execution.delegationTerminalProjection?.version === 1
      ? { expectedWorkspaceRevision: execution.delegationTerminalProjection.workspaceRevision }
      : checkedRevision !== undefined ? { expectedWorkspaceRevision: checkedRevision } : {}),
    ...(checkedThreadUnavailable || execution?.delegationWait && execution.delegationTerminalProjection?.parentThreadUnavailable === true
      ? { onlyIfThreadUnavailable: true as const } : {}),
  };
}

/** Deliver one job's admission or terminal snapshot to canonical sync history. */
export async function reconcileBackgroundJobHistory(
  provider: BackgroundJobProvider,
  job: BackgroundJob,
): Promise<"ready" | "committed" | "superseded" | "settled" | "blocked" | "unchanged"> {
  const execution = getChatJobExecution(job);
  const admission = execution?.history;
  if (!admission) return "unchanged";
  if (!job.syncProviderId?.trim()) {
    if (
      job.historyPhase === "admission_pending" ||
      job.historyPhase === "finalization_pending" ||
      (job.historyPhase === "ready" && job.status !== "streaming")
    ) {
      logBackgroundEvent("warn", "background.history.missing-sync-provider", {
        jobId: job.id,
        historyPhase: job.historyPhase,
        status: job.status,
      });
      await provider.setHistoryPhase?.(job.id, "blocked", {
        from: ["admission_pending", "finalization_pending", "ready"],
      });
      return "blocked";
    }
    return "unchanged";
  }
  // Repair legacy providers that raced cancellation with admission.
  if (job.historyPhase === 'ready' && job.status !== 'streaming') {
    if (!await provider.setHistoryPhase?.(job.id, 'finalization_pending', { from: ['ready'] })) return 'unchanged';
    const current = await provider.getJob(job.id, job.userId);
    return current?.historyPhase === 'finalization_pending'
      ? reconcileBackgroundJobHistory(provider, current) : 'unchanged';
  }
  // A stopped parent still needs its child links and outcomes inserted into
  // its terminal snapshot. Finalizing first would make the history receipt
  // immutable and strand the evidence hold indefinitely.
  const terminalWait = job.status !== 'streaming' && execution.delegationWait !== undefined;
  const projection = execution.delegationTerminalProjection;
  const parentThreadUnavailable: unknown = projection?.parentThreadUnavailable;
  const projectionReady = projection?.version === 1 && typeof projection.workspaceRevision === 'string' &&
    projection.workspaceRevision.length <= 16 && /^(0|[1-9][0-9]*)$/.test(projection.workspaceRevision) &&
    (parentThreadUnavailable === undefined || parentThreadUnavailable === true);
  if (terminalWait && !projectionReady && job.historyPhase !== 'admission_pending') return 'unchanged';
  let checkedRevision: string | undefined;
  let checkedThreadUnavailable = false;
  if (execution.delegationRecoveryPolicy === 'v1' && ['admission_pending', 'finalization_pending'].includes(job.historyPhase ?? '')) {
    if (await checkDelegationAccess(job, false) !== 'allowed') return 'unchanged';
    if (job.historyPhase === 'finalization_pending') {
      const reader = historyAdapterFor(job);
      if (reader?.capabilities?.delegationTerminalHistory !== 'v1' || !reader.readChatHistory) return 'unchanged';
      const readRevision = async () => {
        const result = await reader.readChatHistory!({ userId: job.userId, workspaceId: admission.workspaceId },
          { kind: 'messages', message_ids: [] }, AbortSignal.timeout(10_000));
        return result.status === 'ok' && typeof result.revision === 'string' &&
          result.revision.length <= 16 && /^(0|[1-9][0-9]*)$/.test(result.revision) ? result.revision : undefined;
      };
      const before = await readRevision();
      if (!before) return 'unchanged';
      const access = await checkDelegationAccess(job, true, terminalWait && projection?.parentThreadUnavailable === true);
      if (access !== 'allowed') {
        // A deleted child cannot receive history, but its authorized terminal
        // receipt must still settle. Fence this path against thread restoration;
        // a live project-bound thread or unavailable authority still defers.
        if (terminalWait || job.status === 'streaming' || access !== 'denied' ||
          await checkDelegationAccess(job, true, true) !== 'allowed') return 'unchanged';
        checkedThreadUnavailable = true;
      }
      const after = await readRevision();
      if (after !== before || await checkDelegationAccess(job, false) !== 'allowed') return 'unchanged';
      checkedRevision = after;
    }
  }
  const actor = { userId: job.userId, workspaceId: admission.workspaceId };

  try {
    const adapter = assertHistoryContract(job);
    if (terminalWait && projectionReady && adapter.capabilities?.delegationTerminalHistory !== 'v1') return 'unchanged';
    if (job.historyPhase === "admission_pending") {
      const result = await callHistoryAdapter<AdmitChatGenerationResult | null | undefined>(
        () => adapter.admitChatGeneration(actor, admission)
      );
      // Older sync adapters cannot tell a replay after cleanup from an admission
      // retried before dispatch. Leave the row recoverable when the adapter upgrades.
      if (result?.replayed && !adapter.hasSettledChatGeneration && !result.settled) return 'unchanged';
      if (result?.settled) {
        // The admission_pending row cannot be claimed. An interrupted cleanup
        // retries this branch without writing the existing canonical message.
        if (job.status === 'streaming') await provider.abortJob(job.id, job.userId);
        await provider.setHistoryPhase?.(job.id, 'superseded', { from: ['admission_pending'] });
        return 'settled';
      }
      let current: BackgroundJob | null;
      if (provider.completeAdmissionHistoryPhase) {
        current = await provider.completeAdmissionHistoryPhase(job.id, job.userId);
      } else {
        current = await provider.getJob(job.id, job.userId);
        if (!current) return 'unchanged';
        await provider.setHistoryPhase?.(job.id, current.status === 'streaming' ? 'ready' : 'finalization_pending',
          { from: ['admission_pending'] });
        current = await provider.getJob(job.id, job.userId);
      }
      if (!current || current.historyPhase === 'admission_pending') return 'unchanged';
      if (current.historyPhase === 'ready' && current.status === 'streaming') return 'ready';
      if (current.historyPhase === 'committed' || current.historyPhase === 'superseded') return current.historyPhase;
      const currentExecution = getChatJobExecution(current);
      const currentTerminalWait = current.status !== 'streaming' && currentExecution?.delegationWait !== undefined;
      const currentProjection = currentExecution?.delegationTerminalProjection;
      const currentParentUnavailable: unknown = currentProjection?.parentThreadUnavailable;
      const currentProjectionReady = currentProjection?.version === 1 && typeof currentProjection.workspaceRevision === 'string' &&
        currentProjection.workspaceRevision.length <= 16 && /^(0|[1-9][0-9]*)$/.test(currentProjection.workspaceRevision) &&
        (currentParentUnavailable === undefined || currentParentUnavailable === true);
      if (current.historyPhase === 'finalization_pending' && (
        (currentTerminalWait && !currentProjectionReady) ||
        currentExecution?.delegationRecoveryPolicy === 'v1'
      )) {
        return 'ready';
      }
      // Re-enter with the persisted terminal snapshot for ordinary generations.
      return reconcileBackgroundJobHistory(provider, current);
    }

    if (job.historyPhase === "finalization_pending") {
      const snapshot = terminalSnapshot(job, checkedRevision, checkedThreadUnavailable);
      if (!snapshot) return "unchanged";
      const result = await callHistoryAdapter(() => adapter.finalizeChatGeneration(actor, {
        admission,
        snapshot,
      }));
      const phase = result.status === "committed" ? "committed" : "superseded";
      await provider.setHistoryPhase?.(job.id, phase, {
        from: ["finalization_pending"],
      });
      return phase;
    }
    return "unchanged";
  } catch (error) {
    if (error instanceof BackgroundHistoryUnsupportedError ||
        (error instanceof Error && 'historyFailure' in error && error.historyFailure === 'blocked')) {
      await provider.setHistoryPhase?.(job.id, "blocked", {
        from: ["admission_pending", "finalization_pending"],
      });
      return "blocked";
    }
    throw error;
  }
}

/** Retry a bounded page of history delivery without rerunning model execution. */
export async function reconcilePendingBackgroundHistory(
  provider: BackgroundJobProvider,
  limit: number,
): Promise<number> {
  if (!provider.getPendingHistoryJobs) return 0;
  const jobs = await provider.getPendingHistoryJobs(Math.max(1, limit));
  let settled = 0;
  const errors: unknown[] = [];
  for (const job of jobs) {
    try {
      const result = await reconcileBackgroundJobHistory(provider, job);
      if (result !== 'unchanged') {
        settled++;
        continue;
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      const current = await provider.getJob(job.id, job.userId);
      if (!current) continue;
      const phase = current.historyPhase;
      if (
        phase === 'committed' ||
        phase === 'superseded' ||
        phase === 'blocked' ||
        (phase === 'ready' && current.status === 'streaming')
      ) {
        continue;
      }
      const isDelegation = getChatJobExecution(current)?.delegationRecoveryPolicy === 'v1';
      if (isDelegation && current.generationId &&
          provider.deferDelegationHistory && (phase === 'admission_pending' || phase === 'finalization_pending')) {
        const deferred = await provider.deferDelegationHistory({ jobId: current.id, userId: current.userId,
          generationId: current.generationId, phase });
        if (!deferred) {
          const latest = await provider.getJob(job.id, job.userId);
          if (latest && latest.generationId && latest.historyPhase !== phase &&
              (latest.historyPhase === 'admission_pending' || latest.historyPhase === 'finalization_pending')) {
            await provider.deferDelegationHistory({ jobId: latest.id, userId: latest.userId,
              generationId: latest.generationId, phase: latest.historyPhase });
          }
        }
      } else {
        await provider.deferHistoryRetry?.(
          current.id,
          current.userId,
          isDelegation ? { minDelayMs: 30_000 } : undefined,
        );
      }
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Background history delivery failed');
  return settled;
}

/** Retain complete effect output before replacing it with its bounded reference. */
export async function retainBackgroundToolResult(job: BackgroundJob, result: string, callId: string): Promise<string> {
  const storage = await prepareToolResultStorage(result, { threadId: job.threadId, parentAssistantId: job.messageId, callId });
  if (!storage.rows.length) return result;
  const admission = getChatJobExecution(job)?.history;
  const adapter = historyAdapterFor(job);
  // Providers released before chunk retention keep the complete result inline, as before.
  if (!admission || !adapter?.retainChatToolResult) return result;
  await adapter.retainChatToolResult({ userId: job.userId, workspaceId: admission.workspaceId }, { admission, callId, reference: storage.result, rows: storage.rows });
  return storage.result;
}
