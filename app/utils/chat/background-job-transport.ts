import { canReusePollTools } from '~~/shared/chat/poll-tools';
import { getWorkspaceGeneration } from '~/db/client';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
/** Host job admission, status and browser-tool transport. */
import { shallowRef, watch } from 'vue';
import { useRuntimeConfig } from '#imports';
import { prepareJsonBody } from '~/utils/compress-json';
import { prepareCloudAttachmentReferences } from './cloud-attachments';
import { hasCloudAccess } from '~/core/cloud/access';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { readRequestUsage, type RequestUsage } from '~~/shared/chat/compaction';
import { captureContextEnvelope, type ContextRequestPolicy } from '~~/shared/chat/context-budget';
import { normalizeError, presentError, parseRetryAfter } from '~~/shared/errors';
import type { ToolDefinition, ToolChoice } from './types';
import type { WorkflowMessageData } from './workflow-types';
import type { StreamedFieldMode } from '~~/shared/openrouter/parseOpenRouterSSE';
import type { OpenRouterReasoningConfig } from '~~/shared/openrouter/reasoning';
import { abortableDelay, DEFAULT_BACKGROUND_START_TIMEOUT_MS, fetchWithResponseDeadline,
    OpenRouterTimeoutError, readResponseJsonWithIdleDeadline } from '~~/shared/openrouter/deadlines';
import { getDeviceId } from '~/core/sync/hlc';
import { isServerRouteAvailable, isMissingServerRoute, setServerRouteAvailable, assertDispatchOwner } from './server-route';
import { buildOpenRouterRequestBody, prepareOpenRouterRequest, type ORMessage, type OpenRouterRequestBody } from './openrouter-request';
import { toolsWithToolRouting, type ToolRoutingAdmission } from '~~/shared/chat/tool-routing';
import { openAiKeyHeaders } from '~/core/auth/useOpenAiKey';
import { getOfflineWorkspace, useOfflineWorkspace, type OfflineWorkspace } from '~/composables/auth/offline-workspace';
import { getCachedSessionPayload } from '~/composables/auth/useSessionContext';
import { SESSION_CHECK_TIMEOUT_MS } from '~/utils/boot-session';

/** Wait for browser connectivity without starting a request deadline. */
async function waitForOnline(signal?: AbortSignal): Promise<void> {
    if (typeof window === 'undefined' || navigator.onLine !== false) return;
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            window.removeEventListener('online', onOnline);
            signal?.removeEventListener('abort', onAbort);
        };
        const onOnline = () => { cleanup(); resolve(); };
        const onAbort = () => { cleanup(); reject(new DOMException('Admission cancelled', 'AbortError')); };
        window.addEventListener('online', onOnline);
        signal?.addEventListener('abort', onAbort);
        if (signal?.aborted) onAbort();
        else if (navigator.onLine) onOnline();
    });
}

// Being online does not authorize Cloud transport yet. Let the workspace
// plugin finish its existing revalidation; don't replace it with a second check.
async function waitForRevalidatedWorkspace(original: OfflineWorkspace, signal?: AbortSignal): Promise<void> {
    const offline = useOfflineWorkspace();
    if (offline.value && offline.value !== original) throw new Error('Workspace access changed. Refresh and try again.');
    if (offline.value) await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            stop();
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => { cleanup(); reject(new DOMException('Admission cancelled', 'AbortError')); };
        const stop = watch(offline, current => {
            if (current === original) return;
            cleanup();
            if (current) reject(new Error('Workspace access changed. Refresh and try again.'));
            else resolve();
        }, { flush: 'sync' });
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error('Could not recheck workspace access. Reconnect and try again.'));
        }, SESSION_CHECK_TIMEOUT_MS);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
    });
    const payload = getCachedSessionPayload();
    const checked = payload?.session;
    if (payload?.appAccessAllowed !== true || !checked?.authenticated || checked.user?.id !== original.userId ||
        checked.workspace?.id !== original.workspaceId || checked.role !== original.role ||
        (checked.expiresAt && Date.parse(checked.expiresAt) <= Date.now())) {
        throw new Error('Workspace access changed. Refresh and try again.');
    }
}

function parseRetryAfterSeconds(value: string): number {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
    // Retry-After may also be an HTTP-date string; for our budget we treat
    // unparseable values as a small default.
    return 1;
}

export type BackgroundPollFailureKind =
    | 'transport'
    | 'rate_limit'
    | 'server'
    | 'not_found'
    | 'auth'
    | 'protocol';

export class BackgroundJobPollError extends Error {
    constructor(
        message: string,
        readonly kind: BackgroundPollFailureKind,
        readonly retryable: boolean,
        readonly statusCode?: number,
        readonly retryAfterMs?: number
    ) {
        super(message);
        this.name = 'BackgroundJobPollError';
    }
}

/**
 * Cache key for background streaming availability
 */
const BACKGROUND_STREAMING_CACHE_KEY = 'or3:background-streaming-available';

/**
 * Session-scoped override set when the server explicitly rejects background
 * execution. It beats explicit client config so a mismatched deployment does
 * not cause repeated admissions on every send. Reactive so computed gates
 * such as useAi's observe the refusal.
 */
const backgroundStreamingCapabilityDisabled = shallowRef(false);

/**
 * `BackgroundJobStatus`
 *
 * Purpose:
 * Represents background streaming job status from the server.
 */
export interface BackgroundJobStatus {
    id: string;
    status: 'streaming' | 'complete' | 'error' | 'aborted';
    threadId: string;
    messageId: string;
    model: string;
    chunksReceived: number;
    /** Durable execution attempt; increments after a worker takeover. */
    attempt?: number;
    /** Last measured provider request; prompt occupancy is never accumulated. */
    usage?: RequestUsage;
    startedAt: number;
    completedAt?: number;
    error?: string;
    content?: string;
    content_delta?: string;
    content_length?: number;
    /** Full reasoning snapshot when the server provides one. */
    reasoning_text?: string;
    reasoning_delta?: string;
    reasoning_length?: number;
    reasoning_reset?: boolean;
    /** Full content replaces a pre-recovery partial response. */
    content_reset?: boolean;
    /**
     * Client-side only. The server job may still be healthy; tracking was
     * interrupted by a connection/protocol/auth problem. Callers must not
     * treat this as an authoritative generation failure.
     */
    trackingInterrupted?: boolean;
    /**
     * Client-side only reason for `trackingInterrupted`. `missing` means the
     * job was confirmed gone and the row was durably projected as interrupted;
     * `auth` and `protocol` leave the row pending for reattachment retry.
     */
    trackingInterruptedKind?: 'missing' | 'auth' | 'protocol';
    tool_calls?: Array<{
        id?: string;
        name: string;
        status: 'loading' | 'complete' | 'error' | 'pending' | 'skipped';
        args?: string;
        result?: string;
        error?: string;
        runtime?: 'client' | 'server' | 'hybrid';
        waitingOtherDevice?: boolean;
        startedAt?: number;
        /** Server metadata is validated against the call before display. */
        delegation?: import('~~/shared/chat/delegation-checkpoint').DelegationDisplayActivity;
        /** Length of the assistant text when this call's results arrived. */
        text_offset?: number;
        tool_round?: number;
        tool_round_position?: number;
    }>;
    workflow_state?: WorkflowMessageData;
}

/**
 * `BackgroundStreamResult`
 *
 * Purpose:
 * Return type for starting a background streaming job.
 */
export type BackgroundStreamResult = { status: 'settled'; historyVersion: 1 } | {
    jobId: string;
    status: 'streaming';
    /** Present for canonical chat admission; workflow jobs use another contract. */
    historyVersion?: 1;
}

/**
 * `BackgroundJobStreamEvent`
 *
 * Purpose:
 * SSE payload shape for background job updates.
 */
export type BackgroundJobStreamEvent = {
    event: 'snapshot' | 'delta' | 'status';
    status: BackgroundJobStatus;
    stateDeltas?: 1;
};

function isJobStatus(value: unknown): value is BackgroundJobStatus['status'] {
    return value === 'streaming' || value === 'complete' || value === 'error' || value === 'aborted';
}

function normalizeBackgroundJobUsage(status: BackgroundJobStatus): BackgroundJobStatus {
    const { usage: candidate, ...rest } = status;
    const usage = readRequestUsage(candidate);
    return { ...rest, ...(usage ? { usage } : {}) };
}

/** The original admission may still commit; retain its identity instead of inviting a new send. */
export class BackgroundAdmissionUncertainError extends Error {
    readonly backgroundAdmissionUncertain = true;
    readonly backgroundAdmissionRetryable = false;
    constructor(readonly admissionId: string, readonly workspaceId: string, cause?: unknown) {
        super('The server may still be running this response. Wait for it to reconnect before sending again.', { cause });
        this.name = 'BackgroundAdmissionUncertainError';
    }
}

type BackgroundAdmissionError = Error & {
    backgroundAdmissionRetryable?: boolean;
    backgroundCapabilityDisabled?: boolean;
    backgroundAdmissionUncertain?: boolean;
};

function makeBackgroundAdmissionError(
    message: string,
    options: { retryable: boolean; capabilityDisabled?: boolean }
): BackgroundAdmissionError {
    const error = new Error(message) as BackgroundAdmissionError;
    error.name = 'BackgroundAdmissionError';
    error.backgroundAdmissionRetryable = options.retryable;
    error.backgroundCapabilityDisabled = options.capabilityDisabled === true;
    return error;
}

async function readErrorPayload(
    response: Response,
    signal?: AbortSignal,
    timeoutMs?: number
): Promise<{ error?: string; code?: string }> {
    // Error details are optional. A stalled body must not hide the HTTP
    // status or keep a cancelled job waiting after headers have arrived.
    const data = await readResponseJsonWithIdleDeadline<unknown>(response, { signal, timeoutMs }).catch(() => null);
    signal?.throwIfAborted();
    if (data && typeof data === 'object') {
        const error = (data as { error?: unknown }).error;
        if (error && typeof error === 'object') {
            const metadata = normalizeError({ data, status: response.status });
            return { ...metadata, error: presentError(metadata).message };
        }
        const code = (data as { code?: unknown }).code;
        return {
            error: typeof error === 'string' ? error : undefined,
            code: typeof code === 'string' ? code : undefined,
        };
    }
    return {};
}

async function readErrorMessage(
    response: Response,
    fallback: string,
    signal?: AbortSignal
): Promise<string> {
    const payload = await readErrorPayload(response, signal);
    return payload.error ?? fallback;
}

/**
 * `isBackgroundStreamingEnabled`
 *
 * Purpose:
 * Returns true when background streaming is available for this client.
 */
export function isBackgroundStreamingEnabled(
    configuredEnabled?: boolean
): boolean {
    if (backgroundStreamingCapabilityDisabled.value || !hasCloudAccess('background')) return false;
    const configEnabled =
        configuredEnabled ??
        (
            useRuntimeConfig() as {
                public?: { backgroundStreaming?: { enabled?: boolean } };
            }
        ).public?.backgroundStreaming?.enabled;
    // Explicit config wins over stale local caches. A stale "server route
    // unavailable" entry must not veto a Cloud instance that explicitly
    // enables background streaming.
    if (configEnabled === false) return false;
    if (configEnabled === true) return true;

    if (!isServerRouteAvailable()) return false;

    // Check cached result
    if (typeof localStorage !== 'undefined') {
        const cached = localStorage.getItem(BACKGROUND_STREAMING_CACHE_KEY);
        if (cached === 'true') return true;
        if (cached === 'false') return false;
    }

    // Default: assume not available until first successful background request
    return false;
}

/**
 * Mark background streaming as available
 */
function setBackgroundStreamingAvailable(available: boolean): void {
    try {
        if (typeof localStorage !== 'undefined')
            localStorage.setItem(BACKGROUND_STREAMING_CACHE_KEY, String(available));
    } catch { /* The optional cache must not change the server's admission decision. */ }
}

/**
 * `startBackgroundStream`
 *
 * Purpose:
 * Starts a background streaming job and returns its job ID.
 */
export async function startBackgroundStream(params: {
    expectedProjectId?: string | null;
    projectContext?: import('~/utils/projects/types').ProjectContextSnapshot | null;
    apiKey?: string | null;
    model: string;
    orMessages: ORMessage[];
    modalities: string[];
    threadId: string;
    messageId: string;
    /** Stable admission identity; generated once per user-initiated send. */
    admissionId?: string;
    history: import('~~/shared/chat/background-history').ChatGenerationAdmissionEnvelope;
    reasoning?: OpenRouterReasoningConfig;
    tools?: ToolDefinition[];
    toolChoice?: ToolChoice;
    toolRuntime?: Record<string, string>;
    toolRouting?: ToolRoutingAdmission;
    maxToolRounds?: number | null;
    contextPolicy?: ContextRequestPolicy;
    delegationDefaults?: import('~~/shared/chat/delegation-checkpoint').DelegationDefaults;
    durableDelegation?: boolean;
    mediaDefaults?: Awaited<ReturnType<typeof import('~/utils/or-media/models').captureMediaDefaults>>;
    streamedFieldMode?: StreamedFieldMode;
    signal?: AbortSignal;
    responseTimeoutMs?: number;
    idleTimeoutMs?: number;
}): Promise<BackgroundStreamResult> {
    const routed = params.toolRouting && params.tools
        ? await prepareOpenRouterRequest({ ...params, tools: toolsWithToolRouting(params.tools) }) : undefined;
    const admission = routed ? { ...routed, tools: buildOpenRouterRequestBody(params).tools } : await prepareOpenRouterRequest(params);
    const body: OpenRouterRequestBody & {
        _toolRouting?: ToolRoutingAdmission;
        _mediaDefaults?: typeof params.mediaDefaults;
        _maxToolRounds?: number;
        _background: true;
        _threadId: string;
        _messageId: string;
        _backgroundAdmissionId: string;
        _history: import('~~/shared/chat/background-history').ChatGenerationAdmissionEnvelope;
    } = {
        ...admission,
        ...(routed ? { _toolRouting: params.toolRouting } : {}),
        _background: true,
        _threadId: params.threadId,
        _messageId: params.messageId,
        // One admission ID per user-initiated send. Transport retries reuse
        // this body, while an explicit retry creates a fresh admission.
        _backgroundAdmissionId:
            params.admissionId && params.admissionId.length > 0
                ? params.admissionId
                : createRuntimeUuid(),
        _history: params.history,
        _clientDeviceId: getDeviceId(),
    };

    if (params.maxToolRounds != null) body._maxToolRounds = params.maxToolRounds;
    if (params.contextPolicy) body._context = captureContextEnvelope({ ...params.contextPolicy,
        requestedCompletionTokens: params.contextPolicy.requestedCompletionTokens });
    if (params.toolRuntime) {
        body._toolRuntime = params.toolRuntime;
    }
    if (params.delegationDefaults) body._delegationDefaults = params.delegationDefaults;
    if (params.durableDelegation) body._durableDelegation = 1;
    if (params.mediaDefaults) body._mediaDefaults = params.mediaDefaults;
    if (params.streamedFieldMode) {
        body._streamedFieldMode = params.streamedFieldMode;
    }

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
    };
    if (params.apiKey && useRuntimeConfig().public.ssrAuthEnabled !== true) {
        headers['x-or3-openrouter-key'] = params.apiKey;
    }
    Object.assign(headers, await openAiKeyHeaders(body.model));

    const runtimeConfig = useRuntimeConfig();
    const serverBody = runtimeConfig.public.ssrAuthEnabled === true
        ? await prepareCloudAttachmentReferences(body, params.signal, runtimeConfig.public.storage) : body;
    const payload = await prepareJsonBody(serverBody, runtimeConfig.public.gzipRequests === true, params.signal);
    if (payload.compressed) headers['Content-Encoding'] = 'gzip';
    let result: BackgroundStreamResult | null = null;
    let lastError: unknown;
    let hadAmbiguousAttempt = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const offline = runtimeConfig.public.ssrAuthEnabled === true ? getOfflineWorkspace() : null;
        await waitForOnline(params.signal);
        if (offline) await waitForRevalidatedWorkspace(offline, params.signal);
        await assertDispatchOwner(params);
        try {
            const resp = await fetchWithResponseDeadline('/api/openrouter/stream', {
                method: 'POST',
                headers,
                credentials: 'include',
                body: payload.body,
            }, {
                signal: params.signal,
                timeoutMs:
                    params.responseTimeoutMs ??
                    DEFAULT_BACKGROUND_START_TIMEOUT_MS,
            });

            if (!resp.ok) {
                const payload = await readErrorPayload(resp, params.signal, params.idleTimeoutMs);
                const message =
                    payload.error ?? `Background stream failed: ${resp.status}`;
                if (payload.code === 'background_capacity_exceeded' || payload.code === 'background_delegation_unsupported') {
                    throw makeBackgroundAdmissionError(message, { retryable: false });
                }
                if (
                    payload.code === 'background_streaming_disabled' ||
                    payload.code === 'background_history_unsupported' ||
                    payload.code === 'background_client_tool_unsupported'
                ) {
                    // Server explicitly rejected durable execution. Refresh the
                    // capability cache; do not retry and do not fall through to
                    // a different execution mode.
                    backgroundStreamingCapabilityDisabled.value = true;
                    setBackgroundStreamingAvailable(false);
                    setServerRouteAvailable(true);
                    throw makeBackgroundAdmissionError(message, {
                        retryable: false,
                        capabilityDisabled: true,
                    });
                }
                if (isMissingServerRoute(resp)) {
                    setServerRouteAvailable(false);
                    setBackgroundStreamingAvailable(false);
                }
                const metadata = normalizeError({ data: payload, status: resp.status,
                    retryAfterMs: parseRetryAfter(resp.headers.get('retry-after')) });
                const retryable = resp.status !== 429 && metadata.retryable === true;
                const error = makeBackgroundAdmissionError(presentError(metadata).message, { retryable });
                Object.assign(error, metadata);
                if (!retryable || attempt === 2) throw error;
                lastError = error;
                hadAmbiguousAttempt = true;
            } else {
                // Strict admission contract: `_background: true` must return a
                // JSON `{ jobId, status: 'streaming' }` body. An unexpected SSE
                // or malformed body means a mismatched deployment; reject it
                // instead of silently launching another execution mode.
                const contentType = resp.headers.get('content-type') ?? '';
                if (!contentType.includes('application/json')) {
                    throw Object.assign(makeBackgroundAdmissionError(
                        'Background admission returned a non-JSON response',
                        { retryable: false }
                    ), { backgroundAdmissionUncertain: true });
                }
                let decoded: unknown;
                try {
                    decoded = await readResponseJsonWithIdleDeadline<unknown>(
                        resp,
                        {
                            signal: params.signal,
                            timeoutMs: params.idleTimeoutMs,
                        }
                    );
                } catch (decodeError) {
                    if (params.signal?.aborted) throw decodeError;
                    throw Object.assign(makeBackgroundAdmissionError(
                        decodeError instanceof Error
                            ? decodeError.message
                            : 'Malformed background admission response',
                        { retryable: false }
                    ), { backgroundAdmissionUncertain: true });
                }
                const candidate =
                    decoded && typeof decoded === 'object'
                        ? (decoded as { jobId?: unknown; status?: unknown; historyVersion?: unknown })
                        : null;
                if (candidate?.status === 'settled' && candidate.historyVersion === 1) {
                    result = { status: 'settled', historyVersion: 1 };
                    break;
                }
                if (
                    !candidate ||
                    typeof candidate.jobId !== 'string' ||
                    candidate.jobId.length === 0 ||
                    candidate.status !== 'streaming' ||
                    candidate.historyVersion !== 1
                ) {
                    throw Object.assign(makeBackgroundAdmissionError(
                        'Malformed background admission response',
                        { retryable: false }
                    ), { backgroundAdmissionUncertain: true });
                }
                result = {
                    jobId: candidate.jobId,
                    status: 'streaming',
                    historyVersion: 1,
                };
                break;
            }
        } catch (error) {
            if (params.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
            const admissionError = error as BackgroundAdmissionError | null | undefined;
            if (admissionError?.backgroundAdmissionRetryable === false && !admissionError.backgroundAdmissionUncertain) {
                if (!hadAmbiguousAttempt) throw error;
                lastError = error;
                break;
            }
            lastError = error;
            hadAmbiguousAttempt = true;
            if (attempt === 2 || admissionError?.backgroundAdmissionUncertain) break;
        }
        await abortableDelay(150 * 2 ** attempt, params.signal);
    }
    if (!result) {
        try {
            await assertDispatchOwner(params);
            const recovered = await recoverBackgroundJob(
                body._backgroundAdmissionId, params.history.workspaceId, {
                    identity: { generationId: params.history.generationId, threadId: params.threadId, messageId: params.messageId },
                    signal: params.signal,
                    responseTimeoutMs: params.responseTimeoutMs,
                    idleTimeoutMs: params.idleTimeoutMs,
                });
            // Admission acknowledges identity, not current liveness. Terminal jobs
            // also attach so their authoritative result is not lost or resubmitted.
            if (recovered && recovered.threadId === params.threadId && recovered.messageId === params.messageId) {
                await assertDispatchOwner(params);
                if (params.signal?.aborted) throw new DOMException('Admission cancelled', 'AbortError');
                setBackgroundStreamingAvailable(true);
                if (recovered.status === 'settled') return { status: 'settled', historyVersion: 1 };
                return { jobId: recovered.jobId, status: 'streaming', historyVersion: 1 };
            }
        } catch (error) {
            if (params.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
            throw new BackgroundAdmissionUncertainError(body._backgroundAdmissionId, params.history.workspaceId, error);
        }
        throw new BackgroundAdmissionUncertainError(
            body._backgroundAdmissionId, params.history.workspaceId, lastError);
    }

    // Mark background streaming as available since it worked
    setBackgroundStreamingAvailable(true);

    return result;
}

/**
 * Look up a committed canonical admission in its originating workspace.
 * A 404 means no row exists at lookup time; an earlier request may still commit.
 * Transport/auth/provider failures never prove absence.
 */
export async function recoverBackgroundJob(
    admissionId: string,
    workspaceId: string,
    options: { signal?: AbortSignal; responseTimeoutMs?: number; idleTimeoutMs?: number;
        identity?: { generationId: string; threadId: string; messageId: string } } = {}
): Promise<(({ jobId: string; status: BackgroundJobStatus['status'] } | { status: 'settled' }) &
    { threadId: string; messageId: string; historyVersion: 1 }) | null> {
    if (!admissionId || !workspaceId) return null;
    const signal = options.signal;
    const query = new URLSearchParams({ workspaceId, ...options.identity });
    const response = await fetchWithResponseDeadline(
        `/api/jobs/admission/${encodeURIComponent(admissionId)}?${query}`,
        { credentials: 'include', cache: 'no-store' },
        { signal, timeoutMs: options.responseTimeoutMs ?? 3_000 }
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Admission recovery failed: ${response.status}`);
    const result = await readResponseJsonWithIdleDeadline<{
        jobId?: unknown; status?: unknown; threadId?: unknown; messageId?: unknown; historyVersion?: unknown;
    } | null>(response, { signal, timeoutMs: options.idleTimeoutMs ?? 3_000 });
    if (result?.status === 'settled' && result.historyVersion === 1 && typeof result.threadId === 'string' && typeof result.messageId === 'string')
        return { status: 'settled', threadId: result.threadId, messageId: result.messageId, historyVersion: 1 };
    if (!result || typeof result.jobId !== 'string' || !result.jobId ||
        typeof result.threadId !== 'string' || typeof result.messageId !== 'string' ||
        result.historyVersion !== 1 ||
        !isJobStatus(result.status)) {
        throw new Error('Malformed admission recovery response');
    }
    return { jobId: result.jobId, status: result.status,
        threadId: result.threadId, messageId: result.messageId, historyVersion: 1 };
}

const TOOL_VALIDATOR = /^[a-f0-9]{64}$/;

// Owned by one sequential poll loop. Keep the wire snapshot isolated from
// subscriber edits and local pending-tool projections.
export interface PollToolState {
    disabled?: boolean;
    snapshot?: {
        jobId: string;
        attempt: number;
        validator: string;
        calls: NonNullable<BackgroundJobStatus['tool_calls']>;
    };
}

/**
 * `pollJobStatus`
 *
 * Purpose:
 * Polls the status of a background streaming job.
 */
export async function pollJobStatus(
    jobId: string,
    offset?: number,
    signal?: AbortSignal,
    attempt?: number,
    reasoningOffset?: number,
    tools?: PollToolState
): Promise<BackgroundJobStatus> {
    // Only tracked polls have a cancellation signal. One-off checks (including
    // Stop reconciliation) must not wait indefinitely for a browser event.
    while (signal && typeof window !== 'undefined' && navigator.onLine === false) {
        await waitForOnline(signal);
        signal.throwIfAborted();
    }
    const query = new URLSearchParams();
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) {
        query.set('offset', String(Math.floor(offset)));
    }
    if (typeof reasoningOffset === 'number' && Number.isFinite(reasoningOffset) && reasoningOffset >= 0) {
        query.set('reasoning_offset', String(Math.floor(reasoningOffset)));
    }
    if (
        typeof attempt === 'number' &&
        Number.isFinite(attempt) &&
        attempt >= 0
    ) {
        query.set('attempt', String(Math.floor(attempt)));
    }
    const previous = tools?.snapshot;
    const retained = previous && previous.jobId === jobId && previous.attempt === attempt &&
        TOOL_VALIDATOR.test(previous.validator) && previous.calls.length
        ? previous : undefined;
    // Tracked polls need the full terminal snapshot before settling. Older
    // servers ignore this hint and the tracker still refetches partial replies.
    if (tools && query.has('attempt')) query.set('ft', '1');
    if (tools && !tools.disabled) query.set('tv', retained?.validator ?? '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const url = `/api/jobs/${jobId}/status${suffix}`;
    let resp: Response;
    try {
        resp = await fetchWithResponseDeadline(url, { credentials: 'include' }, { signal });
    } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            throw error;
        }
        throw new BackgroundJobPollError(
            error instanceof Error ? error.message : 'Job status transport failed',
            'transport',
            true
        );
    }

    if (!resp.ok) {
        const message = await readErrorMessage(
            resp,
            `Job status failed: ${resp.status}`,
            signal
        );
        const retryAfter = resp.headers.get('retry-after');
        const retryAfterMs = retryAfter
            ? Math.min(30_000, Math.max(0, parseRetryAfterSeconds(retryAfter) * 1_000))
            : undefined;
        const kind: BackgroundPollFailureKind =
            resp.status === 429
                ? 'rate_limit'
                : resp.status >= 500
                    ? 'server'
                    : resp.status === 404
                        ? 'not_found'
                        : resp.status === 401 || resp.status === 403
                            ? 'auth'
                            : 'protocol';
        throw new BackgroundJobPollError(
            message,
            kind,
            kind !== 'protocol',
            resp.status,
            retryAfterMs
        );
    }

    let decoded: unknown;
    try {
        decoded = await readResponseJsonWithIdleDeadline<unknown>(resp, {
            signal,
        });
    } catch (error) {
        if (
            signal?.aborted ||
            (error instanceof Error && error.name === 'AbortError')
        ) {
            throw error;
        }
        // Body timeouts and malformed payloads are transport/provider problems,
        // not authoritative job states. Classify them so callers retry instead
        // of fabricating a terminal generation failure.
        if (error instanceof OpenRouterTimeoutError) {
            throw new BackgroundJobPollError(error.message, 'transport', true);
        }
        throw new BackgroundJobPollError(
            error instanceof Error
                ? error.message
                : 'Job status response decode failed',
            'protocol',
            false
        );
    }
    if (
        !decoded ||
        typeof decoded !== 'object' ||
        !isJobStatus((decoded as { status?: unknown }).status)
    ) {
        throw new BackgroundJobPollError(
            'Malformed job status response',
            'protocol',
            false
        );
    }
    const status = decoded as BackgroundJobStatus & { tool_validator?: unknown; tools_unchanged?: unknown };
    if (!tools || tools.disabled) {
        if (status.tools_unchanged !== undefined) {
            throw new BackgroundJobPollError('Unexpected tool delta', 'protocol', false);
        }
        return normalizeBackgroundJobUsage(status);
    }
    if (!previous && !('tool_validator' in status) && !('tools_unchanged' in status)) {
        return normalizeBackgroundJobUsage(status);
    }

    const { tool_validator, tools_unchanged, ...snapshot } = status;
    delete tools.snapshot;
    const eligible = snapshot.id === jobId && snapshot.status === 'streaming' &&
        !snapshot.content_reset && !snapshot.reasoning_reset && snapshot.attempt === attempt;
    if (tools_unchanged !== undefined) {
        if (!eligible || !retained || tools_unchanged !== retained.validator ||
            'tool_calls' in snapshot || tool_validator !== undefined) {
            // Fall back to legacy polls for this run. Never retry a bad delta indefinitely.
            tools.disabled = true;
            throw new BackgroundJobPollError('Invalid tool delta', 'protocol', true);
        }
        snapshot.tool_calls = retained.calls.map(call => ({ ...call }));
        tools.snapshot = retained;
    } else if (eligible && attempt !== undefined && typeof tool_validator === 'string' &&
        TOOL_VALIDATOR.test(tool_validator) && Array.isArray(snapshot.tool_calls) && canReusePollTools(snapshot.tool_calls)) {
        tools.snapshot = { jobId, attempt, validator: tool_validator, calls: snapshot.tool_calls.map(call => ({ ...call })) };
    }
    return normalizeBackgroundJobUsage(snapshot);
}

/**
 * `abortBackgroundJob`
 *
 * Purpose:
 * Requests abortion of a background streaming job.
 */
export type BackgroundAbortState = 'aborted' | 'not_found' | 'already_terminal' | 'abort_rejected' | 'abort_error' | 'cancel_requested';

export async function abortBackgroundJob(
    jobId: string,
    onOutcome?: (state: BackgroundAbortState) => void
): Promise<boolean> {
    const resp = await fetch(`/api/jobs/${jobId}/abort`, {
        credentials: 'include',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
        body: '{}',
    });

    const result = await resp.json().catch(() => null) as { aborted?: boolean; state?: BackgroundAbortState } | null;
    const state = result?.state ?? (resp.ok && result?.aborted === true ? 'aborted' : 'abort_error');
    onOutcome?.(state);
    return resp.ok && result?.aborted === true && state === 'aborted';
}

export type BackgroundClientToolClaim = {
    claimToken: string;
    claimDigest: string;
    claimExpiresAt: number;
    call: {
        id: string;
        name: string;
        arguments: string;
        argumentFingerprint: string;
        definition: ToolDefinition;
    };
    context: { workspaceId: string; threadId: string; messageId: string };
    parentModel?: { model: string; thinking: boolean; reasoningEffort?: string | null };
};

/** Fresh server check before a browser tool handler; never call in a storage transaction. */
export async function validateBackgroundClientToolClaim(params: {
    jobId: string; callId: string; claimToken: string; signal?: AbortSignal;
}): Promise<void> {
    const response = await fetchWithResponseDeadline(`/api/jobs/${encodeURIComponent(params.jobId)}/client-tool/validate`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-or3-tool-intent': 'validate' },
        body: JSON.stringify({ callId: params.callId, claimToken: params.claimToken }),
    }, { signal: params.signal, timeoutMs: 5000 });
    if (!response.ok) throw new Error('Tool approval expired or is no longer authorized.');
    const body = await readResponseJsonWithIdleDeadline<{ valid?: unknown } | null>(response, { signal: params.signal, timeoutMs: 5000 });
    if (body?.valid !== true) throw new Error('Tool approval could not be verified.');
}

export async function claimBackgroundClientTool(
    jobId: string,
    callId: string,
    onDeviceMismatch?: () => void
): Promise<BackgroundClientToolClaim | null> {
    const response = await fetch(`/api/jobs/${jobId}/client-tool/claim`, {
        method: 'POST',
        credentials: 'include',
        headers: {
            'Content-Type': 'application/json',
            'X-OR3-Tool-Intent': 'claim',
        },
        body: JSON.stringify({ callId, deviceId: getDeviceId() }),
    });
    if (response.status === 409) {
        const body = await response.json().catch(() => null) as {
            data?: { code?: string };
            code?: string;
            statusMessage?: string;
            message?: string;
        } | null;
        if (body?.data?.code === 'device_mismatch' || body?.code === 'device_mismatch' ||
            /another browser device/i.test(body?.statusMessage || body?.message || '')) {
            onDeviceMismatch?.();
        }
        return null;
    }
    if (!response.ok) throw new Error(`Client tool claim failed: ${response.status}`);
    return (await response.json()) as BackgroundClientToolClaim;
}

/** Defaults capture and durable delegation are independently versioned. */
type Capability = { durableMedia?: boolean; available: boolean; defaultsCapture: boolean; durableDelegation: boolean; serverModelSearch: boolean };
const unavailable: Capability = { available: false, defaultsCapture: false, durableDelegation: false, serverModelSearch: false };
let capabilityCache: { session: NonNullable<ReturnType<typeof getCachedSessionPayload>>['session'] | null; generation: number;
    expires: number; result: Promise<Capability> } | undefined;

export function clearBackgroundClientToolCapability() {
    capabilityCache = undefined;
}

async function fetchCapability(): Promise<Capability | undefined> {
    const response = await fetchWithResponseDeadline('/api/jobs/client-tool/capability',
        { credentials: 'include', cache: 'no-store' }, { timeoutMs: 3_000 });
    if (!response.ok) return;
    const body = await readResponseJsonWithIdleDeadline<{ available?: unknown; delegationDefaultsCaptureVersion?: unknown;
        durableMediaVersion?: unknown; durableDelegationVersion?: unknown; serverModelSearchVersion?: unknown } | null>(response, { timeoutMs: 3_000 });
    if (typeof body?.available !== 'boolean') return;
    return { available: body.available, ...(body.durableMediaVersion === 1 && { durableMedia: true }), defaultsCapture: body.delegationDefaultsCaptureVersion === 1,
        durableDelegation: body.durableDelegationVersion === 1, serverModelSearch: body.serverModelSearchVersion === 1 };
}

export async function getBackgroundClientToolCapability(signal?: AbortSignal, options: { force?: boolean; onNetwork?: () => void } = {}): Promise<Capability> {
    signal?.throwIfAborted();
    const session = getCachedSessionPayload()?.session ?? null;
    const generation = getWorkspaceGeneration();
    if (options.force || !capabilityCache || capabilityCache.session !== session || capabilityCache.generation !== generation ||
        Date.now() >= capabilityCache.expires) {
        const result = fetchCapability().catch(() => undefined).then(value => {
            if (capabilityCache?.result === result) {
                if (value) capabilityCache.expires = Date.now() + 300_000;
                else clearBackgroundClientToolCapability();
            }
            return value ?? unavailable;
        });
        capabilityCache = { session, generation, expires: Infinity, result };
    }
    if (capabilityCache.expires === Infinity) options.onNetwork?.();
    const { result } = capabilityCache;
    // A cancelled send must not cancel a probe shared with another pane.
    if (!signal) return { ...await result };
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
    });
    try { return { ...await Promise.race([result, cancelled]) }; }
    finally { signal.removeEventListener('abort', abort); }
}

export async function isBackgroundClientToolBridgeAvailable(): Promise<boolean> {
    return (await getBackgroundClientToolCapability()).available;
}

export async function submitBackgroundClientToolResult(params: {
    jobId: string;
    callId: string;
    claimToken: string;
    result?: string;
    error?: string;
}): Promise<void> {
    const response = await fetch(`/api/jobs/${params.jobId}/client-tool/result`, {
        method: 'POST',
        credentials: 'include',
        headers: {
            'Content-Type': 'application/json',
            'X-OR3-Tool-Intent': 'result',
        },
        body: JSON.stringify({
            callId: params.callId,
            claimToken: params.claimToken,
            result: params.result,
            error: params.error,
        }),
    });
    if (!response.ok) {
        throw new Error(`Client tool result failed: ${response.status}`);
    }
}

/**
 * `abortBackgroundAdmission`
 *
 * Purpose:
 * Cancels a background admission before its job ID is known, using the stable
 * admission ID. The server either aborts the committed job or records a
 * cancellation marker consumed when the admission commits.
 */
export async function abortBackgroundAdmission(
    admissionId: string,
    workspaceId: string | undefined
): Promise<{ aborted: boolean; pending: boolean; jobId?: string; state?: BackgroundAbortState }> {
    let resp: Response;
    try {
        resp = await fetch('/api/jobs/admission-abort', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            credentials: 'include',
            body: JSON.stringify({ admissionId, workspaceId }),
        });
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new BackgroundJobPollError(
            error instanceof Error
                ? error.message
                : 'Admission cancellation transport failed',
            'transport',
            true
        );
    }
    if (!resp.ok) {
        throw new BackgroundJobPollError(
            `Admission cancellation failed: ${resp.status}`,
            resp.status === 401 || resp.status === 403 ? 'auth' : 'transport',
            resp.status >= 500 || resp.status === 429
        );
    }
    const result = (await resp.json().catch(() => null)) as {
        aborted?: boolean;
        pending?: boolean;
        jobId?: string;
        state?: BackgroundAbortState;
    } | null;
    if (!result || typeof result !== 'object') {
        throw new BackgroundJobPollError(
            'Malformed admission cancellation response',
            'protocol',
            false
        );
    }
    return {
        aborted: result.aborted === true,
        pending: result.pending === true,
        state: result.state,
        jobId: typeof result.jobId === 'string' ? result.jobId : undefined,
    };
}

/**
 * `subscribeBackgroundJobStream`
 *
 * Purpose:
 * Subscribes to background job updates via SSE.
 */
export function subscribeBackgroundJobStream(params: {
    jobId: string;
    inactivityTimeoutMs?: number;
    offset?: number;
    attempt?: number;
    onStatus: (status: BackgroundJobStatus) => void;
    onError?: (error: Error) => void;
}): () => void {
    if (typeof EventSource === 'undefined') {
        throw new Error('EventSource unavailable');
    }
    const offset =
        typeof params.offset === 'number' && Number.isFinite(params.offset)
            ? Math.max(0, Math.floor(params.offset))
            : null;
    const query = new URLSearchParams();
    query.set('stateDeltas', '1');
    if (offset !== null) query.set('offset', String(offset));
    if (
        typeof params.attempt === 'number' &&
        Number.isFinite(params.attempt) &&
        params.attempt >= 0
    ) {
        query.set('attempt', String(Math.floor(params.attempt)));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const url = `/api/jobs/${params.jobId}/stream${suffix}`;

    const es = new EventSource(url);
    let closed = false;
    let watchdog: ReturnType<typeof setTimeout>;
    function close() {
        if (closed) return;
        closed = true;
        clearTimeout(watchdog);
        es.removeEventListener('heartbeat', resetWatchdog);
        es.close();
    }
    function fail(error: Error) {
        if (closed) return;
        close();
        params.onError?.(error);
    }
    function resetWatchdog() {
        if (closed) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => fail(new Error('Background SSE connection stalled')),
            params.inactivityTimeoutMs ?? 45_000);
    }
    es.addEventListener('heartbeat', resetWatchdog);
    resetWatchdog();
    let lastTools: BackgroundJobStatus['tool_calls'];
    let lastWorkflow: BackgroundJobStatus['workflow_state'];
    let lastAttempt: number | undefined;

    es.onmessage = (event) => {
        if (closed) return;
        resetWatchdog();
        try {
            const parsed = JSON.parse(event.data) as BackgroundJobStreamEvent;
            const raw = parsed.status as undefined | BackgroundJobStatus & { tool_calls?: BackgroundJobStatus['tool_calls'] | null; workflow_state?: BackgroundJobStatus['workflow_state'] | null };
            if (!raw || !isJobStatus(raw.status)) throw new Error('Malformed SSE job status');
            const compact = parsed.stateDeltas === 1 && parsed.event === 'delta' && raw.attempt === lastAttempt && !raw.content_reset;
            const toolCalls = compact && !('tool_calls' in raw) ? lastTools : raw.tool_calls ?? undefined;
            const workflowState = compact && !('workflow_state' in raw) ? lastWorkflow : raw.workflow_state ?? undefined;
            const status = normalizeBackgroundJobUsage({ ...raw, tool_calls: toolCalls, workflow_state: workflowState });
            lastTools = toolCalls;
            lastWorkflow = workflowState;
            lastAttempt = status.attempt;
            if (status.status !== 'streaming') close();
            params.onStatus(status);
        } catch (err) {
            fail(err instanceof Error ? err : new Error('Invalid SSE payload'));
        }
    };

    es.onerror = () => fail(new Error('Background SSE connection failed'));
    return close;
}
