/**
 * @module server/api/jobs/[id]/stream.get
 *
 * Purpose:
 * Provides a Server-Sent Events (SSE) stream for real-time background job updates.
 *
 * Responsibilities:
 * - Establishes persistent connection.
 * - Subscribes to live job updates (if active) or falls back to polling (if idle/persisted).
 * - Implements "smart polling" (adaptive intervals).
 * - Handles client disconnects.
 */
import { getChatJobExecution, type BackgroundJob } from '../../../utils/background-jobs/types';
import { readRequestUsage, type RequestUsage } from '../../../../shared/chat/compaction';
import { toolCallFingerprint } from '../../../../shared/chat/tool-ledger';
import { shouldResetBackgroundContent } from '../../../utils/background-jobs/recovery';
import { projectJobView, projectJobViewWithChildStatus, projectViewerToolCalls } from '../../../utils/background-jobs/job-view';
import { readViewerSnapshot } from '../../../utils/background-jobs/viewers';
import { requireJobWorkspaceAccess } from '../../../utils/background-jobs/access';
import { getJobProvider } from '../../../utils/background-jobs/store';
import { resolveSessionContext } from '../../../auth/session';
import { isSsrAuthEnabled } from '../../../utils/auth/is-ssr-auth-enabled';
import {
    getJobLiveState,
    registerJobReconciler,
    registerJobStream,
    registerJobViewer,
} from '../../../utils/background-jobs/viewers';

type StreamEventPayload = {
    event: 'snapshot' | 'delta' | 'status';
    status: {
        id: string;
        status: BackgroundJob['status'];
        threadId: string;
        messageId: string;
        model: string;
        chunksReceived: number;
        attempt?: number;
        startedAt: number;
        completedAt?: number;
        error?: string;
        content?: string;
        content_delta?: string;
        content_length?: number;
        content_reset?: boolean;
        reasoning_text?: string;
        reasoning_delta?: string;
        reasoning_length?: number;
        reasoning_reset?: boolean;
        tool_calls?: BackgroundJob['tool_calls'];
        workflow_state?: BackgroundJob['workflow_state'];
        usage?: RequestUsage;
    };
};

const KEEPALIVE_INTERVAL_MS = 15_000;
// Workflow execution state includes completed node outputs so a viewer can
// follow multi-agent runs. Keep enough headroom for several concurrent drafts
// before treating a client as too slow to keep up.
export const MAX_SSE_VIEWER_QUEUE_BYTES = 1024 * 1024;

export function hasSseQueueCapacity(
    availableBytes: number | null,
    eventBytes: number
): boolean {
    return availableBytes === null || availableBytes >= eventBytes;
}

export function workflowStateVersionOf(
    state: BackgroundJob['workflow_state']
): number {
    const version = state?.version;
    return typeof version === 'number' && Number.isFinite(version)
        ? version
        : -1;
}

export function hasWorkflowStateAdvanced(
    lastVersion: number,
    state: BackgroundJob['workflow_state']
): boolean {
    return workflowStateVersionOf(state) > lastVersion;
}

export function serializeJobStatus(
    job: BackgroundJob,
    overrides?: {
        content?: string;
        content_delta?: string;
        content_length?: number;
        includeContent?: boolean;
        reasoning_text?: string;
        reasoning_delta?: string;
        reasoning_length?: number;
        reasoning_reset?: boolean;
        tool_calls?: BackgroundJob['tool_calls'];
        workflow_state?: BackgroundJob['workflow_state'];
        content_reset?: boolean;
    }
): StreamEventPayload['status'] {
    const includeContent = overrides?.includeContent !== false;
    const contentOverride = overrides?.content;
    const view = projectJobView({
        ...job,
        tool_calls: overrides?.tool_calls ?? job.tool_calls,
        workflow_state: overrides?.workflow_state ?? job.workflow_state,
    });
    const status: StreamEventPayload['status'] = {
        ...view,
        content: undefined,
        reasoning_text: undefined,
        content_reset: overrides?.content_reset,
        content_delta: overrides?.content_delta,
        content_length:
            typeof overrides?.content_length === 'number'
                ? overrides.content_length
                : job.content.length,
        reasoning_delta: overrides?.reasoning_delta,
        reasoning_length:
            typeof overrides?.reasoning_length === 'number'
                ? overrides.reasoning_length
                : (job.reasoning).length,
        reasoning_reset: overrides?.reasoning_reset,
    };

    if (includeContent) {
        status.content =
            typeof contentOverride === 'string' ? contentOverride : job.content;
        status.reasoning_text =
            typeof overrides?.reasoning_text === 'string'
                ? overrides.reasoning_text
                : (job.reasoning);
    } else if (typeof contentOverride === 'string') {
        status.content = contentOverride;
    }

    return status;
}

/**
 * GET /api/jobs/:id/stream
 *
 * Purpose:
 * Real-time feed of background generation.
 *
 * Behavior:
 * 1. Sends initial 'snapshot' (full state or delta from `offset`).
 * 2. If 'streaming': Attaches listener to in-memory `JobStream`. Pushes 'delta' events.
 * 3. Falls back to DB polling if memory stream is gone but job is incomplete.
 * 4. Closing: Ends stream on completion or error.
 *
 * Security:
 * - Content-Type: text/event-stream
 * - No-Cache
 */
export default defineEventHandler(async (event) => {
    const jobId = getRouterParam(event, 'id');

    if (!jobId) {

        setResponseStatus(event, 400);
        return { error: 'Missing job ID' };
    }

    // Resolve user ID for authorization
    let userId: string | null = null;
    let session: Awaited<ReturnType<typeof resolveSessionContext>> | null = null;
    if (isSsrAuthEnabled(event)) {
        session = await resolveSessionContext(event);
        if (session.authenticated && session.user?.id) {
            userId = session.user.id;
        }
    }

    if (!userId) {

        setResponseStatus(event, 401);
        return { error: 'Authentication required' };
    }

    const provider = await getJobProvider();
    const canonicalJob = await readViewerSnapshot(provider, jobId, userId);

    if (!canonicalJob) {

        setResponseStatus(event, 404);
        return { error: 'Job not found or unauthorized' };
    }

    await requireJobWorkspaceAccess(event, session, canonicalJob.execution?.workspaceId, 'workspace.read');

    const view = projectJobView(canonicalJob, getJobLiveState(jobId));
    const initialJob: BackgroundJob = {
        ...canonicalJob, ...view, attempts: view.attempt, reasoning: view.reasoning_text,
        tool_calls: structuredClone(view.tool_calls),
        workflow_state: structuredClone(view.workflow_state),
    };

    const query = getQuery(event);
    const stateDeltas = query.stateDeltas === '1';
    const offsetParam = typeof query.offset === 'string' ? query.offset : null;
    const offset = offsetParam ? Number(offsetParam) : null;
    const attemptParam =
        typeof query.attempt === 'string' ? Number(query.attempt) : null;
    const attemptChanged = shouldResetBackgroundContent(
        attemptParam,
        initialJob.attempts ?? 0,
        offset
    );
    const initialOffset =
        !attemptChanged &&
        typeof offset === 'number' && Number.isFinite(offset) && offset >= 0
            ? Math.min(offset, initialJob.content.length)
            : 0;

    setHeader(event, 'Content-Type', 'text/event-stream');
    setHeader(event, 'Cache-Control', 'no-cache, no-transform');
    setHeader(event, 'Connection', 'keep-alive');

    const encoder = new TextEncoder();

    let cancelActiveStream: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            let closed = false;
            let lastContentLength = initialOffset;
            let lastReasoningLength = attemptChanged
                ? 0
                : (initialJob.reasoning).length;
            let lastStatus: BackgroundJob['status'] = initialJob.status;
            // Only cache immutable viewer snapshots, never mutable producer objects.
            const serialized = new WeakMap<object, string>();
            const stateJson = (value: object | undefined): string | undefined => {
                if (value === undefined) return undefined;
                let json = serialized.get(value);
                if (json === undefined) {
                    json = JSON.stringify(value);
                    serialized.set(value, json);
                }
                return json;
            };
            let lastToolCalls = stateJson(initialJob.tool_calls);
            let lastMeasuredUsage = readRequestUsage(initialJob.usage);
            let lastUsage = stateJson(lastMeasuredUsage);
            let lastWorkflowVersion = workflowStateVersionOf(
                initialJob.workflow_state
            );
            // The initial snapshot has already established this attempt, even
            // when the reconnecting client supplied an older one.
            let lastAttempt = initialJob.attempts ?? 0;
            const disposeViewer = registerJobViewer(jobId);

            let disposeLive: (() => void) | null = null;
            let disposeReconciler: (() => void) | null = null;
            let keepAlive: ReturnType<typeof setInterval> | null = null;
            const isClosed = () => closed;
            let clearPendingUpdates = () => {};
            let terminalPending = false;
            let suppressTerminalWrite = false;
            let suppressedTerminal: StreamEventPayload['status'] | null = null;
            let suppressedTerminalBytes = 0;

            const transport: { res?: Partial<typeof event.node.res> } = event.node;
            const res = transport.res;
            const onClientClose = () => {
                if (!res?.writableFinished) closeStream();
            };
            const closeStream = () => {
                if (isClosed()) return;
                closed = true;
                res?.off?.('close', onClientClose);
                clearPendingUpdates();

                try {
                    controller.close();
                } catch {
                    /* intentionally empty */
                }
                if (disposeLive) {
                    disposeLive();
                    disposeLive = null;
                }
                if (disposeReconciler) {
                    disposeReconciler();
                    disposeReconciler = null;
                }
                if (keepAlive) {
                    clearInterval(keepAlive);
                    keepAlive = null;
                }
                disposeViewer();
            };
            cancelActiveStream = () => closeStream();

            res?.once?.('close', onClientClose);
            if (res?.destroyed) onClientClose();
            if (isClosed()) return;

            let sentToolState: string | undefined;
            let sentWorkflowState: string | undefined;
            let sentAttempt: number | undefined;
            const write = (payload: StreamEventPayload, usage = payload.status.usage) => {
                if (isClosed()) return;
                if (suppressedTerminal && (
                    payload.status.attempt !== suppressedTerminal.attempt ||
                    payload.status.content_reset
                )) {
                    suppressedTerminal = null;
                    suppressedTerminalBytes = 0;
                }
                if (payload.status.status !== 'streaming' && suppressedTerminal) {
                    payload.status = mergeTerminalProgress(suppressedTerminal, payload.status);
                }
                if (suppressTerminalWrite && payload.status.status !== 'streaming') {
                    // Clients settle on their first terminal frame. Preserve
                    // all authorized progress while the newer queued terminal
                    // receives its own access check and supplies final usage.
                    suppressedTerminal = payload.status;
                    suppressedTerminalBytes = encoder.encode(JSON.stringify(payload.status)).byteLength;
                    if (!hasSseQueueCapacity(MAX_SSE_VIEWER_QUEUE_BYTES - pendingBytes, suppressedTerminalBytes)) {
                        closeStream();
                        return;
                    }
                    lastMeasuredUsage = usage;
                    lastUsage = stateJson(lastMeasuredUsage);
                    return;
                }
                suppressedTerminal = null;
                suppressedTerminalBytes = 0;

                // JSON.stringify can return undefined for absent state at runtime.
                const toolState = stateJson(payload.status.tool_calls);
                const workflowState = stateJson(payload.status.workflow_state);
                const compact = stateDeltas && payload.event === 'delta' &&
                    payload.status.attempt === sentAttempt && !payload.status.content_reset;
                const status: Record<string, unknown> = { ...payload.status };
                if (compact) {
                    if (toolState === sentToolState) delete status.tool_calls;
                    else if (toolState === undefined) status.tool_calls = null;
                    if (workflowState === sentWorkflowState) delete status.workflow_state;
                    else if (workflowState === undefined) status.workflow_state = null;
                }
                const encoded = encoder.encode(`data: ${JSON.stringify({ ...payload, status, ...(stateDeltas ? { stateDeltas: 1 } : {}) })}\n\n`);
                const available = controller.desiredSize;
                if (!hasSseQueueCapacity(available, encoded.byteLength)) {

                    closeStream();
                    return;
                }
                controller.enqueue(encoded);
                sentToolState = toolState;
                sentWorkflowState = workflowState;
                sentAttempt = payload.status.attempt;
                lastMeasuredUsage = usage;
                lastUsage = stateJson(lastMeasuredUsage);
            };

            // Send initial snapshot
            const isStreaming = () => initialJob.status === 'streaming';
            if (initialOffset === 0 || !isStreaming()) {
                write({
                    event: 'snapshot',
                    status: serializeJobStatus(initialJob, {
                        content: initialJob.content,
                        content_length: initialJob.content.length,
                        content_reset: attemptChanged || undefined,
                        reasoning_text: initialJob.reasoning,
                        reasoning_length: (initialJob.reasoning).length,
                        reasoning_reset: attemptChanged || undefined,
                    }),
                });
            } else {
                const initialDelta = initialJob.content.slice(initialOffset);
                write({
                    event: 'snapshot',
                    status: serializeJobStatus(initialJob, {
                        content_delta: initialDelta,
                        includeContent: false,
                        content_length: initialJob.content.length,
                        reasoning_text: initialJob.reasoning,
                        reasoning_length: (initialJob.reasoning).length,
                    }),
                });
            }
            if (isClosed()) return;
            lastContentLength = initialJob.content.length;
            lastReasoningLength = (initialJob.reasoning).length;
            // The authorized snapshot already contains the terminal answer.
            if (!isStreaming()) {
                closeStream();
                return;
            }

            const onLiveEvent: Parameters<typeof registerJobStream>[1] = (
                liveEvent
            ) => {
                if (
                    isClosed() ||
                    (liveEvent.attempt !== undefined &&
                        liveEvent.attempt < lastAttempt)
                )
                    return;
                const advancedFromInitial = liveEvent.attempt !== undefined &&
                    liveEvent.attempt > (initialJob.attempts ?? 0);
                const sameAttempt = liveEvent.attempt === undefined || liveEvent.attempt === lastAttempt;
                if (terminalPending && sameAttempt &&
                    (liveEvent.type === 'delta' || liveEvent.status === 'streaming')) return;
                if (!sameAttempt) terminalPending = false;
                const liveUsage = liveEvent.usage;
                const retainedUsage = sameAttempt &&
                    !(liveEvent.type === 'status' && liveEvent.content_reset)
                    ? lastMeasuredUsage
                    : undefined;
                liveEvent = {
                    ...liveEvent,
                    usage: liveUsage &&
                        (!retainedUsage || liveUsage.iteration >= retainedUsage.iteration)
                        ? liveUsage
                        : retainedUsage,
                };

                if (liveEvent.type === 'delta') {
                    const reasoningDelta =
                        typeof liveEvent.reasoning_delta === 'string'
                            ? liveEvent.reasoning_delta
                            : '';
                    const reasoningLength =
                        typeof liveEvent.reasoning_length === 'number'
                            ? liveEvent.reasoning_length
                            : lastReasoningLength;
                    const hasContentDelta =
                        liveEvent.content_delta.length > 0 &&
                        liveEvent.content_length > lastContentLength;
                    const hasReasoningDelta =
                        reasoningDelta.length > 0 &&
                        reasoningLength > lastReasoningLength;
                    const toolCalls = stateJson(
                        liveEvent.tool_calls ?? (advancedFromInitial ? undefined : initialJob.tool_calls)
                    );
                    const hasStateChange =
                        toolCalls !== lastToolCalls ||
                        stateJson(liveEvent.usage) !== lastUsage ||
                        hasWorkflowStateAdvanced(
                            lastWorkflowVersion,
                            liveEvent.workflow_state
                        );
                    if (
                        !hasContentDelta &&
                        !hasReasoningDelta &&
                        !hasStateChange
                    )
                        return;
                    lastToolCalls = toolCalls;
                    const previousContentLength = lastContentLength;
                    const previousReasoningLength = lastReasoningLength;
                    if (liveEvent.attempt !== undefined)
                        lastAttempt = liveEvent.attempt;
                    if (hasContentDelta)
                        lastContentLength = liveEvent.content_length;
                    if (hasReasoningDelta) {
                        lastReasoningLength = reasoningLength;
                    }
                    lastStatus = 'streaming';
                    lastWorkflowVersion = Math.max(
                        lastWorkflowVersion,
                        workflowStateVersionOf(liveEvent.workflow_state)
                    );
                    write({
                        event: 'delta',
                        status: serializeJobStatus(
                            {
                                ...initialJob,
                                status: 'streaming',
                                chunksReceived: liveEvent.chunksReceived,
                                attempts:
                                    liveEvent.attempt ??
                                    initialJob.attempts,
                                tool_calls:
                                    liveEvent.tool_calls ??
                                    (advancedFromInitial ? undefined : initialJob.tool_calls),
                                workflow_state:
                                    liveEvent.workflow_state ??
                                    (advancedFromInitial ? undefined : initialJob.workflow_state),
                                usage: liveEvent.usage,
                            },
                            {
                                includeContent: false,
                                content_delta: hasContentDelta
                                    ? liveEvent.content_delta.slice(
                                          -Math.min(
                                              liveEvent.content_delta
                                                  .length,
                                              liveEvent.content_length -
                                                  previousContentLength
                                          )
                                      )
                                    : undefined,
                                content_length: lastContentLength,
                                reasoning_delta: hasReasoningDelta
                                    ? reasoningDelta.slice(
                                          -Math.min(
                                              reasoningDelta.length,
                                              reasoningLength -
                                                  previousReasoningLength
                                          )
                                      )
                                    : undefined,
                                reasoning_length: lastReasoningLength,
                                tool_calls: liveEvent.tool_calls,
                                workflow_state: liveEvent.workflow_state,
                            }
                        ),
                    }, liveEvent.usage);
                    return;
                }
                lastToolCalls = stateJson(
                    liveEvent.tool_calls ?? (advancedFromInitial ? undefined : initialJob.tool_calls)
                );
                lastStatus = liveEvent.status;
                lastContentLength = liveEvent.content_length;
                lastReasoningLength =
                    liveEvent.reasoning_length ??
                    (liveEvent.reasoning ?? '').length;
                lastWorkflowVersion =
                    liveEvent.content_reset ||
                    liveEvent.attempt !== lastAttempt
                        ? workflowStateVersionOf(liveEvent.workflow_state)
                        : Math.max(
                              lastWorkflowVersion,
                              workflowStateVersionOf(
                                  liveEvent.workflow_state
                              )
                          );
                if (typeof liveEvent.attempt === 'number') {
                    lastAttempt = liveEvent.attempt;
                }
                write({
                    event: 'status',
                    status: serializeJobStatus(
                        {
                            ...initialJob,
                            status: liveEvent.status,
                            chunksReceived: liveEvent.chunksReceived,
                            completedAt: liveEvent.completedAt,
                            error: liveEvent.error,
                            content: liveEvent.content,
                            attempts:
                                liveEvent.attempt ?? initialJob.attempts,
                            tool_calls:
                                liveEvent.tool_calls ??
                                (advancedFromInitial ? undefined : initialJob.tool_calls),
                            workflow_state:
                                liveEvent.workflow_state ??
                                (advancedFromInitial ? undefined : initialJob.workflow_state),
                            usage: liveEvent.usage,
                        },
                        {
                            includeContent: true,
                            content: liveEvent.content,
                            content_length: liveEvent.content_length,
                            reasoning_text:
                                liveEvent.reasoning ?? (advancedFromInitial ? '' : initialJob.reasoning),
                            reasoning_length:
                                liveEvent.reasoning_length ??
                                (
                                    liveEvent.reasoning ??
                                    (advancedFromInitial ? '' : initialJob.reasoning)
                                ).length,
                            tool_calls: liveEvent.tool_calls,
                            workflow_state: liveEvent.workflow_state,
                            content_reset: liveEvent.content_reset,
                            reasoning_reset:
                                liveEvent.content_reset === true
                                    ? true
                                    : undefined,
                        }
                    ),
                }, liveEvent.usage);
                if (liveEvent.status !== 'streaming') {
                    terminalPending = true;
                }
            };

            const onReconciledJob: Parameters<
                typeof registerJobReconciler
            >[2] = (job, pollError) => {
                if (isClosed()) return;
                if (pollError) {
                    // A failed provider lookup is a transport/reconciliation
                    // problem, not an authoritative generation failure.
                    // Close the SSE viewer so the client falls back to
                    // polling and retries; never fabricate a terminal
                    // `error` job status here.

                    closeStream();
                    return;
                }
                if (!job) {
                    // Same rule: a missing snapshot may be a transient
                    // provider/read failure. Let the client polling path
                    // decide with bounded retries and reconciliation.

                    closeStream();
                    return;
                }

                if ((job.attempts ?? 0) < lastAttempt) return;
                const attemptChanged = (job.attempts ?? 0) !== lastAttempt;
                // A terminal live update can beat the durable provider write.
                // Draining queued terminal metadata must not reopen that attempt
                // with an older streaming reconciliation snapshot.
                if (terminalPending && !attemptChanged && job.status === 'streaming') return;
                if (attemptChanged) terminalPending = false;
                const canonicalUsage = readRequestUsage(job.usage);
                if (!attemptChanged && lastMeasuredUsage &&
                    (!canonicalUsage || canonicalUsage.iteration < lastMeasuredUsage.iteration)) {
                    job = { ...job, usage: lastMeasuredUsage };
                }
                const hasNewContent =
                    job.content.length > lastContentLength;
                const jobReasoning = job.reasoning;
                const hasNewReasoning =
                    jobReasoning.length > lastReasoningLength;
                const statusChanged = job.status !== lastStatus;
                const usageChanged = JSON.stringify(readRequestUsage(job.usage)) !== lastUsage;
                const toolCallsChanged = stateJson(job.tool_calls) !== lastToolCalls;
                const workflowStateAdvanced = hasWorkflowStateAdvanced(
                    lastWorkflowVersion,
                    job.workflow_state
                );

                if (job.status !== 'streaming') {
                    // Always publish the canonical terminal snapshot, even when
                    // persisted progress overtakes queued live deltas.
                    write({
                        event: 'status',
                        status: serializeJobStatus(job, {
                            content_reset: attemptChanged || undefined,
                            reasoning_reset: attemptChanged || undefined,
                        }),
                    });
                    lastStatus = job.status;
                    lastAttempt = job.attempts ?? 0;
                    terminalPending = true;
                    return;
                }
                if (attemptChanged) {
                    // A recovered OpenRouter iteration starts from its
                    // durable checkpoint. Replace the client projection in
                    // full even if the regenerated text is already longer
                    // than the pre-restart partial response.
                    lastContentLength = job.content.length;
                    lastReasoningLength = jobReasoning.length;
                    write({
                        event: 'status',
                        status: serializeJobStatus(job, {
                            content: job.content,
                            includeContent: true,
                            content_length: job.content.length,
                            content_reset: true,
                            reasoning_text: jobReasoning,
                            reasoning_length: jobReasoning.length,
                            reasoning_reset: true,
                        }),
                    });
                } else if (!hasNewContent && !hasNewReasoning && !workflowStateAdvanced &&
                    (job.content.length < lastContentLength || jobReasoning.length < lastReasoningLength)) {
                    // This poll predates an already delivered delta on the same attempt.
                    return;
                } else if (hasNewContent) {
                    const delta = job.content.slice(lastContentLength);
                    const reasoningDelta = hasNewReasoning
                        ? jobReasoning.slice(lastReasoningLength)
                        : undefined;
                    lastContentLength = job.content.length;
                    if (hasNewReasoning) {
                        lastReasoningLength = jobReasoning.length;
                    }
                    write({
                        event: 'delta',
                        status: serializeJobStatus(job, {
                            includeContent: false,
                            content_delta: delta,
                            content_length: job.content.length,
                            reasoning_delta: reasoningDelta,
                            reasoning_length: jobReasoning.length,
                        }),
                    });
                } else if (hasNewReasoning) {
                    const reasoningDelta =
                        jobReasoning.slice(lastReasoningLength);
                    lastReasoningLength = jobReasoning.length;
                    write({
                        event: 'delta',
                        status: serializeJobStatus(job, {
                            includeContent: false,
                            content_length: job.content.length,
                            reasoning_delta: reasoningDelta,
                            reasoning_length: jobReasoning.length,
                        }),
                    });
                } else if (statusChanged) {
                    // Status change without new content
                    write({
                        event: 'status',
                        status: serializeJobStatus(job, {
                            includeContent: false,
                            content_length: job.content.length,
                            reasoning_text: jobReasoning,
                            reasoning_length: jobReasoning.length,
                        }),
                    });
                } else if (workflowStateAdvanced || usageChanged || toolCallsChanged) {
                    // Node lifecycle and reasoning updates may advance while
                    // final workflow content is still empty. Project those
                    // state-only changes instead of waiting for text.
                    write({
                        event: 'status',
                        status: serializeJobStatus(job, {
                            includeContent: false,
                            content_length: job.content.length,
                        }),
                    });
                }

                lastWorkflowVersion = attemptChanged
                    ? workflowStateVersionOf(job.workflow_state)
                    : Math.max(lastWorkflowVersion, workflowStateVersionOf(job.workflow_state));
                if (attemptChanged || hasNewContent || hasNewReasoning || statusChanged || workflowStateAdvanced || toolCallsChanged || usageChanged) {
                    lastToolCalls = stateJson(job.tool_calls);
                }

                lastStatus = job.status;
                lastAttempt = job.attempts ?? 0;
            };
            // Freeze each batch before its fresh check. Later arrivals stay pending.
            // Coalescing adjacent deltas bounds event overhead without losing fences.
            let pending: QueuedUpdate[] = [];
            let activeBatch: QueuedUpdate[] = [];
            let pendingBytes = 0;
            let activeBytes = 0;
            let draining = false;
            clearPendingUpdates = () => {
                pending.length = 0;
                activeBatch.length = 0;
                pendingBytes = activeBytes = 0;
                suppressedTerminal = null;
                suppressedTerminalBytes = 0;
            };
            const drainUpdates = async () => {
                try {
                    while (!isClosed() && pending.length > 0) {
                        activeBatch = pending;
                        activeBytes = pendingBytes;
                        pending = [];
                        pendingBytes = 0;
                        await requireJobWorkspaceAccess(
                            event,
                            session,
                            initialJob.execution?.workspaceId,
                            'workspace.read'
                        );
                        if (isClosed()) return;
                        for (const [index, update] of activeBatch.entries()) {
                            if (isClosed()) break;
                            const terminal = terminalState(update);
                            if (terminal !== null) {
                                const followsTerminal = (candidate: StreamUpdate) => {
                                    const next = terminalState(candidate);
                                    return next !== null && next.attempt >= terminal.attempt;
                                };
                                suppressTerminalWrite = activeBatch.some(
                                    (candidate, candidateIndex) => candidateIndex > index && followsTerminal(candidate)
                                ) || pending.some(followsTerminal);
                            }
                            if (update.kind === 'live')
                                onLiveEvent(update.live);
                            else onReconciledJob(update.job);
                            suppressTerminalWrite = false;
                        }
                        activeBatch = [];
                        activeBytes = 0;
                    }
                    // Later terminal snapshots may carry the final usage after
                    // identical text. Authorize every queued batch before closing.
                    if (terminalPending && !isClosed()) closeStream();
                } catch {
                    closeStream();
                } finally {
                    draining = false;
                }
            };
            const enqueueUpdate = (update: StreamUpdate) => {
                if (isClosed()) return;
                if (terminalState(update) !== null && (
                    pending.some((queued) =>
                        sameTerminalSnapshot(queued, update)
                    ) ||
                    activeBatch.some((queued) =>
                        sameTerminalSnapshot(queued, update)
                    )
                ))
                    return;
                const tail = pending.at(-1);
                const next = queuedUpdate(update, encoder, stateJson);
                if (tail?.kind === 'live' && next.kind === 'live') {
                    if (
                        tail.live.type === 'delta' &&
                        next.live.type === 'delta' &&
                        canCoalesceDeltas(tail.live, next.live) &&
                        tail.metadata === next.metadata
                    ) {
                        pendingBytes -= tail.bytes;
                        next.live = {
                            ...next.live,
                            content_delta:
                                tail.live.content_delta +
                                next.live.content_delta,
                            reasoning_delta:
                                (tail.live.reasoning_delta ?? '') +
                                (next.live.reasoning_delta ?? ''),
                        };
                        next.deltaBytes += tail.deltaBytes;
                        next.bytes += tail.deltaBytes;
                        pending.pop();
                    } else if (
                        next.live.type === 'status' &&
                        next.live.status !== 'streaming' &&
                        tail.live.type === 'delta' &&
                        next.live.attempt === tail.live.attempt &&
                        next.live.content_length >=
                            tail.live.content_length &&
                        (next.live.reasoning_length ?? 0) >=
                            (tail.live.reasoning_length ?? 0)
                    ) {
                        // The terminal supplies full text/reasoning. Retain an adjacent
                        // metadata transition, but reclaim its superseded text bytes.
                        pendingBytes -= tail.bytes;
                        pending.pop();
                        if (next.metadata !== tail.metadata) {
                            const stateOnly = {
                                ...tail,
                                live: { ...tail.live, content_delta: '', reasoning_delta: '' },
                                bytes: tail.bytes - tail.deltaBytes,
                                deltaBytes: 0,
                            };
                            pending.push(stateOnly);
                            pendingBytes += stateOnly.bytes;
                        }
                    }
                }
                if (
                    !hasSseQueueCapacity(
                        MAX_SSE_VIEWER_QUEUE_BYTES -
                            activeBytes -
                            pendingBytes -
                            suppressedTerminalBytes,
                        next.bytes
                    )
                ) {
                    closeStream();
                    return;
                }
                pending.push(next);
                pendingBytes += next.bytes;
                if (!draining) {
                    draining = true;
                    void Promise.resolve().then(drainUpdates);
                }
            };

            if (isStreaming()) {
                disposeLive = registerJobStream(jobId, (liveEvent) => {
                    const liveState = getJobLiveState(jobId);
                    const frozen = structuredClone({
                        ...liveEvent,
                        attempt:
                            liveEvent.attempt ??
                            liveState?.attempt ??
                            initialJob.attempts ??
                            0,
                        tool_calls:
                            projectViewerToolCalls(liveEvent.tool_calls ?? liveState?.tool_calls),
                        workflow_state:
                            liveEvent.workflow_state ??
                            liveState?.workflow_state,
                        usage: readRequestUsage(liveEvent.usage ?? liveState?.usage),
                        ...(liveEvent.type === 'status'
                            ? {
                                  reasoning:
                                      liveEvent.reasoning ??
                                      liveState?.reasoning ??
                                      initialJob.reasoning,
                              }
                            : {}),
                    });
                    enqueueUpdate({ kind: 'live', live: frozen });
                });
                const liveState = getJobLiveState(jobId);
                if (
                    liveState &&
                    (liveState.content.length > lastContentLength ||
                        liveState.reasoning.length > lastReasoningLength ||
                        liveState.status !== lastStatus ||
                        (readRequestUsage(liveState.usage) !== undefined &&
                            JSON.stringify(readRequestUsage(liveState.usage)) !== lastUsage) ||
                        hasWorkflowStateAdvanced(
                            lastWorkflowVersion,
                            liveState.workflow_state
                        ))
                ) {
                    enqueueUpdate({
                        kind: 'live',
                        live: structuredClone({
                            type: 'status',
                            status: liveState.status,
                            content: liveState.content,
                            content_length: liveState.content.length,
                            reasoning: liveState.reasoning,
                            reasoning_length: liveState.reasoning.length,
                            chunksReceived: liveState.chunksReceived,
                            completedAt: liveState.completedAt,
                            error: liveState.error,
                            attempt:
                                liveState.attempt ??
                                initialJob.attempts ??
                                0,
                            tool_calls: projectViewerToolCalls(liveState.tool_calls),
                            workflow_state: liveState.workflow_state,
                            usage: readRequestUsage(liveState.usage),
                        }),
                    });
                }
            }

            if (isClosed()) return;
            keepAlive = setInterval(() => {
                if (isClosed()) return;
                const ping = encoder.encode('event: heartbeat\ndata: {}\n\n');
                const available = controller.desiredSize;
                if (!hasSseQueueCapacity(available, ping.byteLength)) {
                    closeStream(
                    );
                    return;
                }
                controller.enqueue(ping);
            }, KEEPALIVE_INTERVAL_MS);

            let observedControlRevision: number | undefined;
            let cachedParkedJob: BackgroundJob | undefined;
            let cachedActivityKey: string | undefined;
            let cachedActivity: BackgroundJob['tool_calls'];
            let refreshChildStatusAt = 0;
            disposeReconciler = registerJobReconciler(
                jobId,
                async signal => {
                    const live = getJobLiveState(jobId);
                    const control = provider.getJobControl ? await provider.getJobControl(jobId, userId, signal) : undefined;
                    signal.throwIfAborted();
                    let reuseParkedJob = false;
                    if (control?.status === 'streaming' && control.workspaceId === initialJob.execution?.workspaceId) {
                        if (live?.producing && live.status === 'streaming' &&
                            control.attempts === (live.attempt ?? initialJob.attempts ?? 0)) return undefined;
                        if (control.revision !== undefined && control.revision === observedControlRevision) {
                            if (!cachedParkedJob) return undefined;
                            if (control.attempts !== (cachedParkedJob.attempts ?? 0)) {
                                cachedParkedJob = undefined;
                            } else if (Date.now() < refreshChildStatusAt) return undefined;
                            else reuseParkedJob = true;
                        }
                    }
                    const job = reuseParkedJob ? cachedParkedJob! : await provider.getJob(jobId, userId, signal);
                    signal.throwIfAborted();
                    // A stale terminal must not stop the shared reconciler,
                    // including while a newer live event awaits authorization.
                    const liveAttempt = getJobLiveState(jobId)?.attempt ?? 0;
                    if (job && (job.attempts ?? 0) < Math.max(lastAttempt, liveAttempt)) return undefined;
                    // Only remember accepted revisions. An older attempt must
                    // not prevent a later read from catching up with live output.
                    observedControlRevision = control?.revision;
                    // The listener closes a changed workspace before delivery;
                    // don't inspect its child jobs under the old viewer scope.
                    if (job && job.execution?.workspaceId !== initialJob.execution?.workspaceId) return job;
                    const baseView = job && projectJobView(job);
                    const hasLiveDelegation = baseView?.tool_calls?.some(call => call.delegation?.version === 2);
                    if (!job || !hasLiveDelegation) {
                        cachedParkedJob = undefined;
                        cachedActivityKey = undefined;
                        cachedActivity = undefined;
                        return job;
                    }
                    cachedParkedJob = job;
                    const key = JSON.stringify([job.generationId, job.attempts,
                        getChatJobExecution(job)?.delegationWait?.revision, baseView!.tool_calls]);
                    if (key !== cachedActivityKey) {
                        cachedActivityKey = key;
                        cachedActivity = undefined;
                        refreshChildStatusAt = 0;
                    }
                    if (Date.now() >= refreshChildStatusAt) {
                        const nextRefreshAt = Date.now() + 1_000;
                        refreshChildStatusAt = nextRefreshAt;
                        // Optional per-child labels must not delay a parent
                        // snapshot or block the next shared parent poll.
                        void projectJobViewWithChildStatus(provider, job, userId).then(view => {
                            if (cachedActivityKey === key && refreshChildStatusAt === nextRefreshAt)
                                cachedActivity = view.tool_calls;
                        }).catch(() => {});
                    }
                    return cachedActivity ? { ...job, _delegationViewerToolCalls: cachedActivity } : job;
                },
                (job, pollError) => {
                    if (pollError || !job) {
                        onReconciledJob(job, pollError);
                        return;
                    }
                    if (
                        job.execution?.workspaceId !==
                        initialJob.execution?.workspaceId
                    ) {
                        closeStream();
                        return;
                    }
                    // Derive delegation labels before discarding private recovery
                    // data. Never clone execution history into a viewer queue.
                    const { execution: _execution, leaseOwner: _owner, leaseExpiresAt: _expires,
                        _delegationViewerToolCalls: cachedCalls, ...snapshot } = job as BackgroundJob & {
                            _delegationViewerToolCalls?: BackgroundJob['tool_calls'];
                        };
                    snapshot.tool_calls = cachedCalls ?? projectJobView(job).tool_calls;
                    enqueueUpdate({ kind: 'snapshot', job: structuredClone(snapshot) });
                },
                true,
            );
        },
        cancel() {
            cancelActiveStream?.();
        },
    }, {
        highWaterMark: MAX_SSE_VIEWER_QUEUE_BYTES,
        size: (chunk?: Uint8Array) => chunk?.byteLength ?? 0,
    });

    return sendStream(event, stream);
});

type LiveEvent = Parameters<typeof registerJobStream>[1] extends (
    event: infer E
) => void
    ? E
    : never;
type StreamUpdate =
    | { kind: 'live'; live: LiveEvent }
    | { kind: 'snapshot'; job: BackgroundJob };
type QueuedUpdate = StreamUpdate & {
    bytes: number;
    deltaBytes: number;
    metadata: string;
};

/** Preserve accepted progress when a later same-attempt terminal lags its live text. */
function mergeTerminalProgress(
    previous: StreamEventPayload['status'],
    next: StreamEventPayload['status']
): StreamEventPayload['status'] {
    const hasLongerContent = (previous.content?.length ?? 0) > (next.content?.length ?? 0);
    const hasLongerReasoning = (previous.reasoning_text?.length ?? 0) > (next.reasoning_text?.length ?? 0);
    return {
        ...next,
        ...(hasLongerContent ? {
            content: previous.content,
            content_length: previous.content_length,
        } : {}),
        ...(hasLongerReasoning ? {
            reasoning_text: previous.reasoning_text,
            reasoning_length: previous.reasoning_length,
        } : {}),
        chunksReceived: Math.max(previous.chunksReceived, next.chunksReceived),
        tool_calls: mergeTerminalToolProgress(previous.tool_calls, next.tool_calls),
        workflow_state: workflowStateVersionOf(previous.workflow_state) > workflowStateVersionOf(next.workflow_state)
            ? previous.workflow_state
            : next.workflow_state ?? previous.workflow_state,
        content_reset: next.content_reset || previous.content_reset,
        reasoning_reset: next.reasoning_reset || previous.reasoning_reset,
    };
}

type ToolCallState = NonNullable<BackgroundJob['tool_calls']>[number];

function toolStateFingerprint(call: ToolCallState): string | undefined {
    const computed = call.args === undefined
        ? undefined
        : toolCallFingerprint(call.name, call.args);
    if (call.argument_fingerprint) {
        if (computed !== undefined && computed !== call.argument_fingerprint) return undefined;
        return call.argument_fingerprint;
    }
    return computed;
}

function toolStateProgress(call: ToolCallState): number {
    return call.status === 'pending' ? 0 : call.status === 'loading' ? 1 : 2;
}

/** Tool settlement is independent of answer length; never transfer results across identities. */
function mergeTerminalToolProgress(
    previous: BackgroundJob['tool_calls'],
    next: BackgroundJob['tool_calls']
): BackgroundJob['tool_calls'] {
    if (!next || !previous) return next ?? previous;
    const remaining = [...next];
    const merged: ToolCallState[] = [];
    for (const prior of previous) {
        const fingerprint = prior.id && prior.name ? toolStateFingerprint(prior) : undefined;
        if (!fingerprint) continue;
        const index = remaining.findIndex((call) => call.id === prior.id);
        if (index < 0) {
            // A throttled snapshot may not contain this already accepted call.
            merged.push(prior);
            continue;
        }
        const call = remaining.splice(index, 1)[0]!;
        const sameIdentity = prior.name === call.name && toolStateFingerprint(call) === fingerprint;
        merged.push(sameIdentity && toolStateProgress(prior) > toolStateProgress(call) ? prior : call);
    }
    // Retain first-seen order, then append genuinely new canonical calls.
    return [...merged, ...remaining];
}

function queuedUpdate(
    update: StreamUpdate,
    encoder: TextEncoder,
    stateJson: (value: object | undefined) => string | undefined,
): QueuedUpdate {
    if (update.kind === 'snapshot') {
        const job = update.job;
        return {
            kind: 'snapshot', job,
            bytes: encoder.encode(JSON.stringify(job)).byteLength,
            deltaBytes: 0,
            metadata: '',
        };
    }
    const live = update.live;
    // Every live event has scalar fields. Each present state field therefore
    // adds exactly a comma, quoted key, colon and its pre-serialized value.
    const { tool_calls, workflow_state, usage, ...scalars } = live;
    const tools = stateJson(tool_calls);
    const workflow = stateJson(workflow_state);
    const measurement = stateJson(usage);
    const metadata =
        (tools === undefined ? '' : ',"tool_calls":' + tools) +
        (workflow === undefined ? '' : ',"workflow_state":' + workflow) +
        (measurement === undefined ? '' : ',"usage":' + measurement);
    const scalarJson = JSON.stringify(live.type === 'delta'
        ? { ...scalars, content_delta: '', reasoning_delta: '' }
        : scalars);
    const deltaBytes =
        live.type === 'delta'
            ? encoder.encode(JSON.stringify(live.content_delta)).byteLength -
              2 +
              encoder.encode(JSON.stringify(live.reasoning_delta ?? ''))
                  .byteLength -
              2
            : 0;
    return {
        ...update,
        metadata,
        deltaBytes,
        bytes: encoder.encode(scalarJson).byteLength + encoder.encode(metadata).byteLength + deltaBytes,
    };
}

function canCoalesceDeltas(left: LiveEvent, right: LiveEvent): boolean {
    return (
        left.type === 'delta' &&
        right.type === 'delta' &&
        left.attempt === right.attempt &&
        left.content_length ===
            right.content_length - right.content_delta.length &&
        (left.reasoning_length ?? 0) ===
            (right.reasoning_length ?? 0) - (right.reasoning_delta?.length ?? 0)
    );
}

// Reconciliation and live delivery can report the same full terminal while a
// fresh lookup is pending. One frozen, authorized delivery covers that duplicate.
function sameTerminalSnapshot(
    left: StreamUpdate,
    right: StreamUpdate
): boolean {
    const a = terminalState(left);
    const b = terminalState(right);
    return (
        a !== null &&
        b !== null &&
        a.status === b.status &&
        a.attempt === b.attempt &&
        a.content === b.content &&
        a.reasoning === b.reasoning &&
        a.error === b.error &&
        JSON.stringify([a.tool_calls, a.workflow_state, a.usage]) ===
            JSON.stringify([b.tool_calls, b.workflow_state, b.usage])
    );
}

function terminalState(update: StreamUpdate) {
    if (update.kind === 'snapshot') {
        const job = update.job;
        return job.status === 'streaming'
            ? null
            : {
                  status: job.status,
                  attempt: job.attempts ?? 0,
                  content: job.content,
                  reasoning: job.reasoning,
                  error: job.error,
                  tool_calls: job.tool_calls,
                  workflow_state: job.workflow_state,
                  usage: readRequestUsage(job.usage),
              };
    }
    const live = update.live;
    return live.type !== 'status' || live.status === 'streaming'
        ? null
        : {
              status: live.status,
              attempt: live.attempt ?? 0,
              content: live.content,
              reasoning: live.reasoning ?? '',
              error: live.error,
              tool_calls: live.tool_calls,
              workflow_state: live.workflow_state,
              usage: readRequestUsage(live.usage),
          };
}
