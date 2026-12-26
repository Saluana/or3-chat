/**
 * @module server/utils/background-jobs/viewers
 *
 * Purpose:
 * Track live viewers and broadcast updates for background jobs.
 * This supports suppressing server notifications while a client is
 * actively attached to a job stream.
 *
 * Responsibilities:
 * - Track viewer counts per job ID.
 * - Maintain in-memory live job state for streaming updates.
 * - Provide listener registration and cleanup.
 *
 * Non-Goals:
 * - Cross-instance coordination or persistence.
 * - Authorization for viewers.
 *
 * Constraints:
 * - Process-local only. Multi-instance deployments need an external channel.
 */

import type { BackgroundJob, BackgroundJobProvider } from './types';
import { readRequestUsage, type RequestUsage } from '../../../shared/chat/compaction';

const jobViewers = new Map<string, number>();
const LIVE_JOB_RETENTION_MS = 30_000;

type LiveJobState = {
    producing?: boolean;
    content: string;
    reasoning: string;
    status: BackgroundJob['status'];
    chunksReceived: number;
    completedAt?: number;
    error?: string;
    tool_calls?: BackgroundJob['tool_calls'];
    workflow_state?: BackgroundJob['workflow_state'];
    usage?: RequestUsage;
    attempt?: number;
    cleanupTimer?: ReturnType<typeof setTimeout> | null;
    listeners: Set<(event: LiveJobEvent) => void>;
};

type LiveJobEvent =
    | {
          type: 'delta';
          content_delta: string;
          content_length: number;
          reasoning_delta?: string;
          reasoning_length?: number;
          chunksReceived: number;
          tool_calls?: BackgroundJob['tool_calls'];
          workflow_state?: BackgroundJob['workflow_state'];
          usage?: RequestUsage;
          attempt?: number;
      }
    | {
          type: 'status';
          status: BackgroundJob['status'];
          content: string;
          content_length: number;
          reasoning?: string;
          reasoning_length?: number;
          chunksReceived: number;
          completedAt?: number;
          error?: string;
          tool_calls?: BackgroundJob['tool_calls'];
          workflow_state?: BackgroundJob['workflow_state'];
          usage?: RequestUsage;
          attempt?: number;
          content_reset?: boolean;
      };

const jobStreams = new Map<string, LiveJobState>();
const JOB_RECONCILE_LIVE_MS = 1_000;
const JOB_RECONCILE_FALLBACK_MS = 300;
const JOB_VIEWER_READ_TIMEOUT_MS = 5_000;
const JOB_CHILD_READ_TIMEOUT_MS = 1_000;

type ReconcileViewer = {
    poll: (signal: AbortSignal) => Promise<BackgroundJob | null | undefined>;
    listener: (job: BackgroundJob | null, error?: Error) => void;
};

type JobReconciler = {
    viewers: Set<ReconcileViewer>;
    timer: ReturnType<typeof setTimeout> | null;
    active?: { source: ReconcileViewer; controller: AbortController };
};

// A timed-out adapter call can still be running. Keep it counted until its
// promise settles, including across disconnects and new HTTP requests.
const outstandingReads = new Map<string, number>();
async function boundedViewerRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal, child = false): Promise<T> {
    const count = outstandingReads.get(key) ?? 0;
    // A best-effort child label never takes the slot used to recover a viewer.
    if (count >= (child ? 1 : 2)) throw new Error('Job storage temporarily unavailable');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Job read timed out')),
        child ? JOB_CHILD_READ_TIMEOUT_MS : JOB_VIEWER_READ_TIMEOUT_MS);
    const cancel = () => controller.abort(signal?.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    outstandingReads.set(key, count + 1);
    let release!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
        release = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', release, { once: true });
        if (controller.signal.aborted) release();
    });
    const physical = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return read(controller.signal);
    }).finally(() => {
        const remaining = (outstandingReads.get(key) ?? 1) - 1;
        if (remaining) outstandingReads.set(key, remaining);
        else outstandingReads.delete(key);
    });
    try { return await Promise.race([physical, interrupted]); }
    finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        controller.signal.removeEventListener('abort', release);
    }
}

const snapshotReads = new Map<string, Promise<BackgroundJob | null>>();
export function readViewerSnapshot(provider: BackgroundJobProvider, jobId: string, userId: string,
    kind: 'job' | 'child' = 'job') {
    const key = JSON.stringify([provider.name, jobId, userId, kind]);
    const pending = snapshotReads.get(key);
    if (pending) return pending;
    const snapshot = boundedViewerRead(jobId, signal => provider.getJob(jobId, userId, signal), undefined, kind === 'child')
        .finally(() => snapshotReads.delete(key));
    snapshotReads.set(key, snapshot);
    return snapshot;
}

const jobReconcilers = new Map<string, JobReconciler>();

async function pollJobViewers(jobId: string, current: JobReconciler): Promise<void> {
    const source = current.viewers.values().next().value;
    if (!source || current.active) return;
    const controller = new AbortController();
    const isCurrent = () => current.active?.controller === controller;
    current.active = { source, controller };
    let job: BackgroundJob | null | undefined;
    let failure: Error | undefined;
    try {
        job = await boundedViewerRead(jobId, source.poll, controller.signal);
    } catch (error) {
        job = null;
        failure = error instanceof Error ? error : new Error(String(error));
    }

    // Each viewer reads under its own request scope. If that viewer left
    // during the read, let the next connected viewer supply the snapshot.
    let terminal = false;
    if (!controller.signal.aborted && current.viewers.has(source) && job !== undefined) {
        terminal = job !== null && job.status !== 'streaming';
        // A failed read belongs to its request scope. Only successful reads
        // can establish shared state for the other connected viewers.
        const recipients = failure || job === null ? [source] : [...current.viewers];
        for (const { listener } of recipients) {
            try {
                if (failure) listener(null, failure);
                else listener(job);
            } catch { /* isolate viewers */ }
        }
    }
    if (!isCurrent()) return;
    current.active = undefined;
    if (jobReconcilers.get(jobId) !== current) return;
    if (terminal || !current.viewers.size) {
        jobReconcilers.delete(jobId);
        return;
    }
    const delay = getJobLiveState(jobId)?.status === 'streaming'
        ? JOB_RECONCILE_LIVE_MS
        : JOB_RECONCILE_FALLBACK_MS;
    current.timer = setTimeout(pollJobViewers, delay, jobId, current);
    if (typeof current.timer.unref === 'function') current.timer.unref();
}

/** One adaptive provider poller per job, shared by every SSE viewer. */
export function registerJobReconciler(
    jobId: string,
    poll: ReconcileViewer['poll'],
    listener: (job: BackgroundJob | null, error?: Error) => void,
    snapshotDelivered = false,
): () => void {
    let reconciler = jobReconcilers.get(jobId);
    if (!reconciler) {
        reconciler = { viewers: new Set(), timer: null };
        jobReconcilers.set(jobId, reconciler);
    }
    const viewer = { poll, listener };
    reconciler.viewers.add(viewer);
    if (!reconciler.active && !reconciler.timer) {
        if (snapshotDelivered) {
            // Each attach already sent its authorized snapshot. Distribute the
            // first follow-up within the interval; subsequent polls keep phase.
            const interval = getJobLiveState(jobId)?.status === 'streaming' ? JOB_RECONCILE_LIVE_MS : JOB_RECONCILE_FALLBACK_MS;
            reconciler.timer = setTimeout(pollJobViewers, Math.random() * interval, jobId, reconciler);
            reconciler.timer.unref();
        } else void pollJobViewers(jobId, reconciler);
    }
    return () => {
        if (!reconciler.viewers.delete(viewer)) return;
        if (reconciler.active?.source === viewer) {
            reconciler.active.controller.abort();
            reconciler.active = undefined;
            if (reconciler.viewers.size) void pollJobViewers(jobId, reconciler);
        }
        if (reconciler.viewers.size === 0 && jobReconcilers.get(jobId) === reconciler) {
            if (reconciler.timer) clearTimeout(reconciler.timer);
            jobReconcilers.delete(jobId);
        }
    };
}

export function getJobReconcilerCount(): number {
    return jobReconcilers.size;
}

/** Test isolation for process-local viewer state. */
export function resetJobViewersForTests(): void {
    for (const reconciler of jobReconcilers.values()) {
        if (reconciler.timer) clearTimeout(reconciler.timer);
    }
    for (const state of jobStreams.values()) {
        if (state.cleanupTimer) clearTimeout(state.cleanupTimer);
    }
    jobReconcilers.clear();
    jobStreams.clear();
    jobViewers.clear();
}

/**
 * Purpose:
 * Register a viewer for a job and return a disposer.
 *
 * Behavior:
 * - Increments the viewer count for the job.
 * - The returned function decrements the count once.
 */
export function registerJobViewer(jobId: string): () => void {
    const nextCount = (jobViewers.get(jobId) ?? 0) + 1;
    jobViewers.set(jobId, nextCount);

    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        const current = jobViewers.get(jobId) ?? 0;
        const remaining = current - 1;
        if (remaining > 0) {
            jobViewers.set(jobId, remaining);
        } else {
            jobViewers.delete(jobId);
        }

    };
}

/**
 * Purpose:
 * Determine whether a job currently has active viewers.
 */
export function hasJobViewers(jobId: string): boolean {
    return (jobViewers.get(jobId) ?? 0) > 0;
}

/**
 * Purpose:
 * Get the current live state for a job, if present.
 *
 * Constraints:
 * - Returns `null` when no live state exists.
 */
export function getJobLiveState(jobId: string): LiveJobState | null {
    return jobStreams.get(jobId) ?? null;
}

/**
 * Purpose:
 * Register a listener for live job events.
 *
 * Behavior:
 * - Ensures live state exists for the job.
 * - Returns a disposer that removes the listener.
 */
export function registerJobStream(
    jobId: string,
    listener: (event: LiveJobEvent) => void
): () => void {
    const state = ensureJobLiveState(jobId);
    state.listeners.add(listener);
    updateLiveStateRetention(jobId, state);

    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        state.listeners.delete(listener);
        updateLiveStateRetention(jobId, state);
    };
}

/**
 * Purpose:
 * Ensure a live job state exists and cancel pending cleanup.
 */
export function initJobLiveState(
    jobId: string,
    options?: {
        contentBase?: string;
        reasoningBase?: string;
        attempt?: number;
        usage?: RequestUsage;
    }
): void {
    const state = ensureJobLiveState(jobId);
    if (isStaleAttempt(state, options?.attempt)) return;
    // A resumed attempt starts from the durable ledger; old live tool state
    // must not hide its newly settled delegation metadata.
    if (options?.attempt !== undefined && state.attempt !== undefined && options.attempt > state.attempt)
        state.tool_calls = undefined;
    state.producing = true;
    updateLiveUsage(state, options?.usage, options?.attempt);
    if (options?.attempt !== undefined) state.attempt = options.attempt;
    if (options?.contentBase !== undefined) {
        state.content = options.contentBase;
    }
    if (options?.reasoningBase !== undefined) {
        state.reasoning = options.reasoningBase;
    }
    updateLiveStateRetention(jobId, state);
}

/** Release this attempt's producer without changing the durable job status. */
export function pauseJobLiveState(jobId: string, attempt?: number): void {
    const state = jobStreams.get(jobId);
    if (!state || state.attempt !== attempt) return;
    state.producing = false;
    updateLiveStateRetention(jobId, state);
}

/**
 * Purpose:
 * Emit a streaming delta to all listeners and update live state.
 */
export function emitJobDelta(
    jobId: string,
    delta: string,
    meta: {
        contentLength: number;
        chunksReceived: number;
        reasoningLength?: number;
        tool_calls?: BackgroundJob['tool_calls'];
        workflow_state?: BackgroundJob['workflow_state'];
        usage?: RequestUsage;
        attempt?: number;
    }
): void {
    if (!delta) return;
    const state = ensureJobLiveState(jobId);
    if (isStaleAttempt(state, meta.attempt)) return;
    updateLiveUsage(state, meta.usage, meta.attempt);
    state.content += delta;
    state.chunksReceived = meta.chunksReceived;
    state.status = 'streaming';
    if (meta.tool_calls !== undefined) {
        state.tool_calls = meta.tool_calls;
    }
    if (meta.workflow_state !== undefined) {
        state.workflow_state = meta.workflow_state;
    }
    if (meta.attempt !== undefined) state.attempt = meta.attempt;
    const event: LiveJobEvent = {
        type: 'delta',
        content_delta: delta,
        content_length: meta.contentLength,
        reasoning_length: meta.reasoningLength ?? state.reasoning.length,
        chunksReceived: meta.chunksReceived,
        tool_calls: meta.tool_calls,
        workflow_state: meta.workflow_state,
        usage: state.usage,
        attempt: meta.attempt ?? state.attempt,
    };
    broadcastLiveJobEvent(state, event);
}

/**
 * Purpose:
 * Emit a reasoning-only delta. Reasoning must count as progress and be
 * broadcast even when no visible answer text exists.
 */
export function emitJobReasoningDelta(
    jobId: string,
    delta: string,
    meta: {
        reasoningLength: number;
        chunksReceived: number;
        attempt?: number;
    }
): void {
    if (!delta) return;
    const state = ensureJobLiveState(jobId);
    if (isStaleAttempt(state, meta.attempt)) return;
    updateLiveUsage(state, undefined, meta.attempt);
    state.reasoning += delta;
    state.chunksReceived = meta.chunksReceived;
    state.status = 'streaming';
    if (meta.attempt !== undefined) state.attempt = meta.attempt;
    const event: LiveJobEvent = {
        type: 'delta',
        content_delta: '',
        content_length: state.content.length,
        reasoning_delta: delta,
        reasoning_length: meta.reasoningLength,
        chunksReceived: meta.chunksReceived,
        usage: state.usage,
        attempt: meta.attempt ?? state.attempt,
    };
    broadcastLiveJobEvent(state, event);
}

/**
 * Purpose:
 * Emit a status update and schedule cleanup for completed jobs.
 */
export function emitJobStatus(
    jobId: string,
    status: BackgroundJob['status'],
    meta: {
        content: string;
        contentLength: number;
        reasoning?: string;
        reasoningLength?: number;
        chunksReceived: number;
        completedAt?: number;
        error?: string;
        tool_calls?: BackgroundJob['tool_calls'];
        workflow_state?: BackgroundJob['workflow_state'];
        usage?: RequestUsage;
        attempt?: number;
        content_reset?: boolean;
    }
): void {
    const state = ensureJobLiveState(jobId);
    if (isStaleAttempt(state, meta.attempt)) return;
    updateLiveUsage(state, meta.usage, meta.attempt, meta.content_reset);
    state.content = meta.content;
    if (meta.reasoning !== undefined) {
        state.reasoning = meta.reasoning;
    }
    state.status = status;
    if (status !== 'streaming') state.producing = false;
    state.chunksReceived = meta.chunksReceived;
    state.completedAt = meta.completedAt;
    state.error = meta.error;
    state.tool_calls = meta.tool_calls;
    state.workflow_state = meta.workflow_state;
    if (meta.attempt !== undefined) state.attempt = meta.attempt;
    const event: LiveJobEvent = {
        type: 'status',
        status,
        content: meta.content,
        content_length: meta.contentLength,
        reasoning: meta.reasoning ?? state.reasoning,
        reasoning_length: meta.reasoningLength ?? state.reasoning.length,
        chunksReceived: meta.chunksReceived,
        completedAt: meta.completedAt,
        error: meta.error,
        tool_calls: meta.tool_calls,
        workflow_state: meta.workflow_state,
        usage: state.usage,
        attempt: meta.attempt ?? state.attempt,
        content_reset: meta.content_reset,
    };

    broadcastLiveJobEvent(state, event);
    updateLiveStateRetention(jobId, state);
}

function broadcastLiveJobEvent(state: LiveJobState, event: LiveJobEvent): void {
    for (const listener of [...state.listeners]) {
        try { listener(event); }
        catch { /* A viewer failure cannot fail generation or another viewer. */ }
    }
}

function isStaleAttempt(state: LiveJobState, attempt?: number): boolean {
    return attempt !== undefined && state.attempt !== undefined && attempt < state.attempt;
}

function updateLiveUsage(
    state: LiveJobState,
    usage: unknown,
    attempt?: number,
    reset = false
): void {
    const attemptChanged = attempt !== undefined && attempt !== state.attempt;
    // An unmeasured iteration preserves the last measurement, but an execution
    // reset may retain only usage explicitly restored from its checkpoint.
    const measured = readRequestUsage(usage);
    const previous = reset || attemptChanged ? undefined : state.usage;
    state.usage = measured && (!previous || measured.iteration >= previous.iteration)
        ? measured
        : previous;
}

function ensureJobLiveState(jobId: string): LiveJobState {
    let state = jobStreams.get(jobId);
    if (!state) {
        state = {
            content: '',
            reasoning: '',
            status: 'streaming',
            chunksReceived: 0,
            listeners: new Set(),
            cleanupTimer: null,
        };
        jobStreams.set(jobId, state);

    }
    return state;
}

function updateLiveStateRetention(jobId: string, state: LiveJobState): void {
    if (jobStreams.get(jobId) !== state) return;
    // A remote or parked job can stay streaming long after this process's
    // last viewer leaves. Its durable checkpoint owns recovery.
    if (state.producing || (state.status === 'streaming' && state.listeners.size > 0)) {
        if (state.cleanupTimer) clearTimeout(state.cleanupTimer);
        state.cleanupTimer = null;
        return;
    }
    if (state.cleanupTimer) return;
    state.cleanupTimer = setTimeout(() => {
        jobStreams.delete(jobId);
    }, LIVE_JOB_RETENTION_MS);

    if (typeof state.cleanupTimer.unref === 'function') {
        state.cleanupTimer.unref();
    }
}
