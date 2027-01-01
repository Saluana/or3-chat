import { readAiCompletionNotice } from '~~/shared/ai/events';
import { invalidateFirstBindEligibility, readHistory } from '~/core/sync/history-incarnation';
import { presentError } from '~~/shared/errors';
import { readRequestUsage, type RequestUsage } from '~~/shared/chat/compaction';
/**
 * Atomic, workspace-bound persistence for background job projections.
 */
import { getDb, type Or3DB } from '~/db/client';
import { getWriteTxTableNames, nowSec } from '~/db/util';
import type { BackgroundJobStatus } from '~/utils/chat/openrouterStream';
import type { BackgroundJobTracker, StoredMessage } from './types';
import { updateMessageRecord } from './persistence';
import { isOlderAttempt, isReplacedReply } from '~/utils/chat/generation-lease';
import { getHookBridge } from '~/core/sync/hook-bridge';
import Dexie from 'dexie';

export const BACKGROUND_JOB_PERSIST_INTERVAL_MS = 500;

type ProjectionDisposition = 'eligible' | 'superseded' | 'stale-attempt' | 'canonical-finalized';

// Sync-marked projections bypass capture hooks. Check their immutable origin
// against the durable guard in the same transaction as the canonical write.
async function ownsInstalledHistory(db: Or3DB): Promise<boolean> {
    return db.syncHistoryAtOpen === undefined ||
        (await readHistory(db)).historyIncarnation === db.syncHistoryAtOpen;
}

function classifyProjection(
    existing: StoredMessage | undefined,
    tracker: BackgroundJobTracker,
    status: BackgroundJobStatus
): ProjectionDisposition {
    if (!existing) return 'superseded';
    const data = existing.data && typeof existing.data === 'object'
        ? existing.data as Record<string, unknown> : {};
    if (existing.deleted || isReplacedReply(data) ||
        (typeof data.background_job_id === 'string' && data.background_job_id !== tracker.jobId) ||
        (tracker.generationId && typeof data.generation_id === 'string' && data.generation_id !== tracker.generationId) ||
        (tracker.canonicalHistory && tracker.generationId && data.generation_id !== tracker.generationId))
        return 'superseded';
    if (isOlderAttempt(status.attempt, data.background_job_attempt)) return 'stale-attempt';
    if (tracker.canonicalHistory && existing.pending !== true) return 'canonical-finalized';
    return 'eligible';
}

function rejectedProjection(disposition: ProjectionDisposition) {
    if (disposition === 'stale-attempt') return { persisted: false, staleAttempt: true };
    if (disposition === 'canonical-finalized') return { persisted: false, canonicalFinalized: true };
    return { persisted: false, missing: true, superseded: true };
}

/** Recheck the originating canonical row before a browser tool can run. */
export async function readCanonicalToolProjection(
    tracker: BackgroundJobTracker,
    status: BackgroundJobStatus
): Promise<'eligible' | 'stale' | 'ended' | 'unavailable'> {
    if (!tracker.canonicalHistory) return 'eligible';
    try {
        const db = tracker.originDb ?? getDb();
        const row = await db.transaction('r', [db.messages, db.sync_state], async () =>
            await ownsInstalledHistory(db) ? await db.messages.get(tracker.messageId) as StoredMessage | undefined : undefined);
        if (row && (row.role !== 'assistant' || row.thread_id !== tracker.threadId))
            return 'ended';
        const disposition = classifyProjection(row, tracker, status);
        return disposition === 'eligible'
            ? 'eligible'
            : disposition === 'stale-attempt'
              ? 'stale'
              : 'ended';
    } catch {
        // A transient local read cannot authorize a side effect or prove an outcome.
        return 'unavailable';
    }
}

export function isBackgroundUsageReset(
    status: BackgroundJobStatus,
    previousAttempt: number | undefined
): boolean {
    return status.content_reset === true || status.reasoning_reset === true ||
        isOlderAttempt(previousAttempt, status.attempt);
}

type BackgroundMessagePatch = {
    pending?: boolean;
    error?: string | null;
    data?: Record<string, unknown>;
};

/**
 * Apply browser-only metadata after canonical admission without advancing the
 * row revision or creating an outbox operation. The server owns the next clock.
 */
export async function projectCanonicalBackgroundMessage(
    db: Or3DB,
    messageId: string,
    update: BackgroundMessagePatch | ((current: StoredMessage) => BackgroundMessagePatch | undefined),
    expected?: { generationId?: string; jobId?: string; admissionId?: string; current?: (row: StoredMessage) => boolean }
): Promise<boolean> {
    return await db.transaction(
        'rw',
        getWriteTxTableNames(db, 'messages'),
        async () => {
            const tx = Dexie.currentTransaction as typeof Dexie.currentTransaction | undefined;
            if (!tx)
                throw new Error('Missing background projection transaction');
            if (!await ownsInstalledHistory(db)) return false;
            getHookBridge(db).markSyncTransaction(tx);
            const existing = (await db.messages.get(messageId)) as
                | StoredMessage
                | undefined;
            if (!existing || (expected?.current && !expected.current(existing))) return false;
            const data =
                existing.data && typeof existing.data === 'object'
                    ? (existing.data as Record<string, unknown>)
                    : {};
            if (
                expected &&
                ((expected.admissionId && (existing.deleted || !existing.pending ||
                    data.background_admission_id !== expected.admissionId ||
                    data.generation_id !== expected.generationId ||
                    isReplacedReply(data))) ||
                    (expected.generationId &&
                    typeof data.generation_id === 'string' &&
                    data.generation_id !== expected.generationId) ||
                    (expected.jobId &&
                        typeof data.background_job_id === 'string' &&
                        data.background_job_id !== expected.jobId))
            )
                return false;
            const patch = typeof update === 'function' ? update(existing) : update;
            if (!patch) return false;
            await invalidateFirstBindEligibility(db);
            await db.messages.put({
                ...existing,
                ...('pending' in patch ? { pending: patch.pending } : {}),
                ...('error' in patch ? { error: patch.error } : {}),
                data: { ...data, ...(patch.data ?? {}) },
            });
            return true;
        }
    );
}

function isClientRuntime(): boolean {
    const override = (globalThis as { __OR3_TEST_CLIENT?: boolean })
        .__OR3_TEST_CLIENT;
    if (typeof override === 'boolean') return override;
    return Boolean(import.meta.client);
}

function workflowVersionOf(value: unknown): number {
    if (!value || typeof value !== 'object') return -1;
    const version = (value as { version?: unknown }).version;
    return typeof version === 'number' && Number.isFinite(version)
        ? version
        : -1;
}

export function normalizeTerminalWorkflowState(
    state: BackgroundJobStatus['workflow_state'],
    status: BackgroundJobStatus['status'],
    error: string | undefined
): BackgroundJobStatus['workflow_state'] {
    if (
        !state ||
        typeof state !== 'object' ||
        status === 'streaming' ||
        (state.executionState !== 'running' && state.executionState !== 'idle')
    ) {
        return state;
    }

    const completed = status === 'complete';
    const terminalAt = Date.now();
    const failedNodeId = completed
        ? null
        : (state.failedNodeId ??
          state.currentNodeId ??
          state.lastActiveNodeId ??
          null);
    return {
        ...state,
        nodeStates: Object.fromEntries(
            Object.entries(state.nodeStates).map(([nodeId, node]) => [
                nodeId,
                node.status === 'active' && !node.finishedAt
                    ? {
                          ...node,
                          finishedAt: terminalAt,
                          toolCalls: node.toolCalls?.map((toolCall) =>
                              toolCall.status === 'active' &&
                              !toolCall.finishedAt
                                  ? { ...toolCall, finishedAt: terminalAt }
                                  : toolCall
                          ),
                      }
                    : node,
            ])
        ),
        branches: state.branches
            ? Object.fromEntries(
                  Object.entries(state.branches).map(([branchId, branch]) => [
                      branchId,
                      branch.status === 'active'
                          ? {
                                ...branch,
                                toolCalls: branch.toolCalls?.map((toolCall) =>
                                    toolCall.status === 'active' &&
                                    !toolCall.finishedAt
                                        ? {
                                              ...toolCall,
                                              finishedAt: terminalAt,
                                          }
                                        : toolCall
                                ),
                            }
                          : branch,
                  ])
              )
            : state.branches,
        executionState: completed
            ? 'completed'
            : status === 'aborted'
              ? 'stopped'
              : 'error',
        currentNodeId: null,
        failedNodeId,
        result: {
            ...state.result,
            success: completed,
            duration: state.result?.duration ?? 0,
            error: completed
                ? undefined
                : (error ??
                  state.result?.error ??
                  (status === 'aborted'
                      ? 'Workflow stopped by user'
                      : 'Background workflow failed')),
        },
        version: (state.version ?? 0) + 1,
    };
}

// Compare JSON fields directly, including same-length result corrections.
// Snapshot only after a successful write so in-place updates remain detectable.
function sameSnapshot(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) &&
        sameSnapshot((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function durableTools(calls: BackgroundJobStatus['tool_calls']) {
    return Array.isArray(calls)
        ? calls.map((toolCall) => {
              const { delegation, ...rest } = toolCall;
              return { ...rest,
                  ...(delegation?.version === 1 ? { delegation } : {}),
                  status: toolCall.status === 'skipped' ? ('error' as const) : toolCall.status };
          })
        : undefined;
}

/** A paused viewer can reattach. Only a confirmed missing job ends the local generation. */
export async function persistBackgroundTrackingInterruption(
    tracker: BackgroundJobTracker,
    options: { interrupt: boolean; message?: string; tools?: BackgroundJobStatus['tool_calls'] }
): Promise<void> {
    if (!isClientRuntime()) return;
    const db = tracker.originDb ?? getDb();
    // Reattachment can advance the shared tracker while a legacy hook awaits.
    // Keep this interruption bound to the attempt that actually stopped.
    const checkpoint = { ...tracker };
    const build = (row: StoredMessage) => interruptionPatch(row, checkpoint, options);
    if (tracker.canonicalHistory) {
        // The current row can advance between a preliminary read and the
        // final write. Derive the checkpoint inside the projection transaction.
        await projectCanonicalBackgroundMessage(db, tracker.messageId, build);
        return;
    }
    // Legacy writes prepare plugin filters outside the transaction. Keep
    // ownership of the unsaved checkpoint while a peer advances the same
    // pending row. Back off after the immediate retries, then recheck both
    // before preparation and under the write lock on every subsequent pass.
    for (let attempt = 0; ; attempt++) {
        if (attempt >= 3) {
            const delay = Math.min(1000, 50 * 2 ** Math.min(attempt - 3, 5));
            await new Promise<void>(resolve => setTimeout(resolve, delay));
        }
        const existing = await db.messages.get(tracker.messageId) as StoredMessage | undefined;
        if (!existing) return;
        const patch = build(existing);
        if (!patch) return;
        const state = { changed: false };
        await updateMessageRecord(db, tracker.messageId, patch, existing, latest => {
            const row = latest as StoredMessage | undefined;
            if (!row || !build(row)) return false;
            state.changed = row.data?.background_job_attempt !== existing.data?.background_job_attempt ||
                row.data?.content !== existing.data?.content || row.data?.reasoning_text !== existing.data?.reasoning_text ||
                !sameSnapshot(row.data?.tool_calls, existing.data?.tool_calls);
            return !state.changed;
        });
        if (!state.changed) return;
    }
}

function interruptionPatch(
    existing: StoredMessage,
    tracker: BackgroundJobTracker,
    options: Parameters<typeof persistBackgroundTrackingInterruption>[1]
) {
    const data = existing.data;
    if (!existing.pending || existing.deleted || !data || data.background_job_id !== tracker.jobId ||
        isReplacedReply(data) || (tracker.generationId && data.generation_id !== tracker.generationId) ||
        isOlderAttempt(tracker.lastAttempt ?? 0, data.background_job_attempt)) return;
    const error = options.interrupt ? 'stream_interrupted' : options.message;
    const tools = durableTools(options.tools);
    const storedContent = data.content ?? (typeof existing.content === 'string' ? existing.content : '');
    const storedReasoning = data.reasoning_text ?? existing.reasoning_text ?? '';
    const replacesAttempt = isOlderAttempt(data.background_job_attempt, tracker.lastAttempt);
    const storedTools = Array.isArray(data.tool_calls) ? data.tool_calls : [];
    const newerTools = tools && tools.length >= storedTools.length && storedTools.every((old, i) => {
        const next = tools[i];
        return next && next.id === old.id && next.name === old.name &&
            (old.status !== 'complete' && old.status !== 'error' ||
                (next.status === old.status && (old.result == null || next.result === old.result)));
    });
    return {
        pending: !options.interrupt,
        error,
        data: {
            ...(options.interrupt ? { background_job_status: 'error' as const, generation_state: 'interrupted' } : {}),
            background_job_error: error,
            error,
            // If the reset never reached storage, this may be the last copy
            // of the new attempt. Within one attempt, only extend a prefix.
            ...(replacesAttempt ? {
                background_job_attempt: tracker.lastAttempt,
                usage: tracker.lastUsage,
                tool_calls: tools ?? [],
            } : newerTools ? { tool_calls: tools } : {}),
            ...(replacesAttempt || (tracker.lastContent.length > storedContent.length && tracker.lastContent.startsWith(storedContent))
                ? { content: tracker.lastContent } : {}),
            ...(replacesAttempt || (tracker.lastReasoning.length > storedReasoning.length && tracker.lastReasoning.startsWith(storedReasoning))
                ? { reasoning_text: tracker.lastReasoning } : {}),
        },
    };
}

export async function persistBackgroundJobUpdate(
    tracker: BackgroundJobTracker,
    status: BackgroundJobStatus,
    content: string,
    replaceContent = false,
    reasoning?: string,
    replaceReasoning = false,
    { previousAttempt }: { previousAttempt?: number } = { previousAttempt: tracker.lastAttempt }
): Promise<{
    persisted: boolean;
    /** The target row no longer exists (deleted/superseded). */
    missing?: boolean;
    /** The row was deleted or transferred to another generation/job. */
    superseded?: boolean;
    /** Another tab already projected a newer server execution attempt. */
    staleAttempt?: boolean;
    /** The matching canonical message has already been finalized. */
    canonicalFinalized?: boolean;
    usage?: RequestUsage;
    workflowState?: BackgroundJobStatus['workflow_state'];
}> {
    if (!isClientRuntime()) {
        return { persisted: true, workflowState: status.workflow_state };
    }

    const now = Date.now();
    const usage = readRequestUsage(status.usage);
    const usageFingerprint = usage ? JSON.stringify(usage) : undefined;
    const usageChanged = usageFingerprint !== undefined &&
        usageFingerprint !== tracker.lastPersistedUsageFingerprint;
    if (isBackgroundUsageReset(status, previousAttempt)) {
        // A fresh same-attempt reset supersedes an earlier failed transition.
        tracker.pendingCatchUpAttempt = isOlderAttempt(previousAttempt, status.attempt)
            ? status.attempt : undefined;
        tracker.usageResetPending = true;
    }
    const resetUsage = tracker.usageResetPending === true;
    const statusChanged = status.status !== tracker.status;
    const attemptChanged =
        typeof status.attempt === 'number' &&
        status.attempt !== previousAttempt;
    const contentChanged =
        replaceContent || content.length > tracker.lastPersistedLength;
    const reasoningChanged =
        reasoning !== undefined &&
        (replaceReasoning ||
            reasoning.length > (tracker.lastPersistedReasoningLength));
    // Live child activity is a viewer snapshot, not a durable outcome. Keeping
    // it in the local row would resurrect stale waiting/saving labels on reload.
    const persistedToolCalls = durableTools(status.tool_calls);
    const toolStateChanged = !sameSnapshot(persistedToolCalls ?? [], tracker.persistedTools ?? []);
    const workflowChanged = !sameSnapshot(status.workflow_state ?? null, tracker.persistedWorkflow ?? null);
    const shouldPersistContent =
        contentChanged &&
        (replaceContent ||
            now - tracker.lastPersistAt >= BACKGROUND_JOB_PERSIST_INTERVAL_MS ||
            status.status !== 'streaming');
    const shouldPersistReasoning =
        reasoningChanged &&
        (replaceReasoning ||
            now - tracker.lastPersistAt >= BACKGROUND_JOB_PERSIST_INTERVAL_MS ||
            status.status !== 'streaming');

    if (
        !statusChanged &&
        !attemptChanged &&
        !shouldPersistContent &&
        !shouldPersistReasoning &&
        !toolStateChanged &&
        !workflowChanged &&
        !usageChanged &&
        !resetUsage
    ) {
        if (tracker.canonicalHistory && (tracker.lastProjectionCheckAt === undefined ||
            now - tracker.lastProjectionCheckAt >= BACKGROUND_JOB_PERSIST_INTERVAL_MS)) {
            tracker.lastProjectionCheckAt = now;
            const db = tracker.originDb ?? getDb();
            if (!await ownsInstalledHistory(db)) return rejectedProjection('superseded');
            const existing = await db.messages.get(tracker.messageId) as StoredMessage | undefined;
            const disposition = classifyProjection(existing, tracker, status);
            if (disposition !== 'eligible') return rejectedProjection(disposition);
        }
        return { persisted: true, workflowState: status.workflow_state };
    }

    const nextError =
        status.status === 'error'
            ? presentError(status.error, { code: 'ERR_STREAM_FAILURE' }).message
            : status.status === 'aborted'
              ? 'Background response aborted'
              : status.status === 'complete' ? readAiCompletionNotice(status.error) ?? null : null;
    // One canonical projection for every terminal state: message state,
    // generation state, and background job status must never disagree.
    const nextGenerationState =
        status.status === 'streaming'
            ? 'streaming'
            : status.status === 'complete'
              ? 'complete'
              : status.status === 'aborted'
                ? 'aborted'
                : 'failed';
    const currentDb = tracker.originDb ?? getDb();
    const disposition: { value: ProjectionDisposition } = { value: 'eligible' };
    const persistedResult = await currentDb.transaction(
        'rw',
        getWriteTxTableNames(currentDb, 'messages'),
        async (): Promise<{
            record: StoredMessage;
            workflowState?: BackgroundJobStatus['workflow_state'];
            workflowVersion: number;
            usageCleared: boolean;
            usage?: RequestUsage;
        } | null> => {
            if (!await ownsInstalledHistory(currentDb)) {
                disposition.value = 'superseded';
                return null;
            }
            if (tracker.canonicalHistory) {
                const tx = Dexie.currentTransaction as typeof Dexie.currentTransaction | undefined;
                if (!tx)
                    throw new Error(
                        'Missing background projection transaction'
                    );
                getHookBridge(currentDb).markSyncTransaction(tx);
            }
            const existing = (await currentDb.messages.get(
                tracker.messageId
            )) as StoredMessage | undefined;
            disposition.value = classifyProjection(existing, tracker, status);
            if (disposition.value !== 'eligible' || !existing) return null;

            const baseData =
                existing.data && typeof existing.data === 'object'
                    ? (existing.data as Record<string, unknown>)
                    : {};
            // A poll from attempt 1 receives reset flags on its first frame
            // of attempt 2, even when a peer has already saved attempt 2.
            const catchingUp = tracker.pendingCatchUpAttempt !== undefined &&
                tracker.pendingCatchUpAttempt === status.attempt && baseData.background_job_attempt === status.attempt;
            const resetsStoredUsage = !catchingUp && (resetUsage || isBackgroundUsageReset(
                status,
                typeof baseData.background_job_attempt === 'number'
                    ? baseData.background_job_attempt : undefined
            ));
            const previousUsage = readRequestUsage(baseData.usage);
            const acceptedUsage = !resetsStoredUsage && previousUsage &&
                (!usage || usage.iteration < previousUsage.iteration)
                ? previousUsage : usage;
            const usageCleared = resetsStoredUsage && !acceptedUsage;
            const preservedData = { ...baseData };
            if (usageCleared) delete preservedData.usage;
            // A failed reset write can leave storage an attempt behind the
            // live tracker. Empty output on the new attempt is authoritative.
            const replacesStoredAttempt = isOlderAttempt(baseData.background_job_attempt, status.attempt);
            if (!persistedToolCalls && replacesStoredAttempt)
                delete preservedData.tool_calls;
            // A second tab may already have saved more of this attempt. A
            // delayed streaming prefix must not truncate its recovery copy.
            const sameStream = status.status === 'streaming' && !resetsStoredUsage &&
                baseData.background_job_id === tracker.jobId &&
                typeof status.attempt === 'number' && baseData.background_job_attempt === status.attempt;
            const checkpoint = (stored: unknown, incoming: string, replace: boolean) =>
                sameStream && (catchingUp || !replace) && typeof stored === 'string' &&
                stored.length > incoming.length && stored.startsWith(incoming) ? stored : incoming;
            const incomingWorkflowState =
                status.workflow_state &&
                typeof status.workflow_state === 'object'
                    ? status.workflow_state
                    : undefined;
            const storedWorkflowState =
                baseData.type === 'workflow-execution'
                    ? (baseData as unknown as BackgroundJobStatus['workflow_state'])
                    : undefined;
            const workflowState = normalizeTerminalWorkflowState(
                incomingWorkflowState ?? storedWorkflowState,
                status.status,
                status.error
            );
            const workflowVersion = workflowVersionOf(workflowState);
            const includeWorkflowState =
                workflowState !== undefined &&
                workflowVersion >= tracker.lastWorkflowVersion;
            const updated: StoredMessage = {
                ...existing,
                pending: status.status === 'streaming',
                error: nextError,
                data: {
                    ...preservedData,
                    ...(includeWorkflowState ? workflowState : {}),
                    content:
                        replacesStoredAttempt || replaceContent || content.length > 0
                            ? checkpoint(baseData.content, content, replaceContent)
                            : ((baseData.content as string | undefined) ?? ''),
                    ...(replacesStoredAttempt || (reasoning !== undefined &&
                        (replaceReasoning || reasoning.length > 0))
                        ? { reasoning_text: checkpoint(baseData.reasoning_text, reasoning ?? '', replaceReasoning) }
                        : {}),
                    background_job_id: tracker.jobId,
                    background_job_status: status.status,
                    generation_state: nextGenerationState,
                    ...(typeof status.attempt === 'number'
                        ? { background_job_attempt: status.attempt }
                        : {}),
                    background_job_error: status.error ?? null,
                    error: nextError ?? null,
                    ...(persistedToolCalls
                        ? { tool_calls: persistedToolCalls }
                        : {}),
                    ...(acceptedUsage ? { usage: acceptedUsage } : {}),
                },
                updated_at: nowSec(),
            };

            await invalidateFirstBindEligibility(currentDb);
            await currentDb.messages.put(updated);
            return {
                record: updated,
                workflowState: includeWorkflowState
                    ? workflowState
                    : incomingWorkflowState,
                workflowVersion: includeWorkflowState
                    ? workflowVersion
                    : tracker.lastWorkflowVersion,
                usageCleared,
                usage: acceptedUsage,
            };
        }
    );
    if (!persistedResult) return rejectedProjection(disposition.value);

    tracker.status = status.status;
    tracker.lastPersistAt = now;
    tracker.lastProjectionCheckAt = now;
    tracker.lastPersistedLength = content.length;
    if (reasoning !== undefined) {
        tracker.lastPersistedReasoningLength = reasoning.length;
    }
    if (toolStateChanged) tracker.persistedTools = structuredClone(persistedToolCalls);
    if (persistedResult.usage || persistedResult.usageCleared) {
        tracker.lastPersistedUsageFingerprint = persistedResult.usage
            ? JSON.stringify(persistedResult.usage) : undefined;
    }
    tracker.usageResetPending = false;
    tracker.pendingCatchUpAttempt = undefined;
    if (workflowChanged) tracker.persistedWorkflow = structuredClone(persistedResult.workflowState);
    if (persistedResult.workflowVersion >= tracker.lastWorkflowVersion) {
        tracker.lastWorkflowVersion = persistedResult.workflowVersion;
    }
    return {
        persisted: true,
        workflowState: persistedResult.workflowState,
        usage: persistedResult.usage,
    };
}
