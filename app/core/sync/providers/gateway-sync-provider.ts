import { workspaceFetch, isRemoteAccess, isRemoteWorkspacePaused } from '~/utils/remote-access';
import { EXPLORER_CAPABILITY } from '~~/shared/explorer/sync-contract';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { isHistoryProtocolBoundary } from '../history-incarnation';
import { WORKSPACE_ITEM_CAPABILITY } from "~~/shared/posts/workspace-item-capability";
import { normalizeError, type ErrorCode } from '~~/shared/errors';
import { prepareJsonBody } from '~/utils/compress-json';
/**
 * @module app/core/sync/providers/gateway-sync-provider
 *
 * Purpose:
 * Implements `SyncProvider` using SSR gateway endpoints. Provides real-time
 * sync via polling (not WebSockets) and proxies all operations through
 * `/api/sync/*` server routes.
 *
 * Behavior:
 * - `subscribe()`: Polls `/api/sync/pull` on an interval (default 2s)
 *   with random jitter to prevent thundering herd. Supports backpressure
 *   by awaiting async `onChanges` handlers before re-polling.
 * - `pull()`: Single request to `/api/sync/pull`
 * - `push()`: Sends batched ops to `/api/sync/push`
 * - `updateCursor()` / `gcTombstones()` / `gcChangeLog()`: Proxied via
 *   corresponding gateway endpoints
 *
 * Constraints:
 * - Polling-based (no true real-time push); latency = poll interval + jitter
 * - Auth is session-based (cookies); no client-side JWT needed
 * - Error messages are sanitized to a max of 200 chars for user-facing display
 * - Subscribe resolves immediately (does not await first poll) to avoid
 *   deadlocking resubscribe logic in SubscriptionManager
 *
 * @see shared/sync/types for SyncProvider interface
 * @see server/api/sync/ for the SSR endpoint implementations
 */
import type {
    SyncProvider,
    SyncScope,
    SyncChange,
    PullRequest,
    PullResponse,
    SnapshotRequest,
    SnapshotResponse,
    PushBatch,
    PushResult,
    SyncSubscribeOptions,
    SyncRequestOptions,
} from '~~/shared/sync/types';
import {
    HISTORY_INCARNATION_CAPABILITY,
    HistoryIncarnationSchema,
    UNAVAILABLE_RECORD_CAPABILITY,
    PullResponseSchema,
    PushResultSchema,
    SnapshotResponseSchema,
    getPullResponseContractError,
    getPushResultContractError,
    getSnapshotResponseContractError,
} from '~~/shared/sync/schemas';
import { getDeviceId } from '../hlc';
import { FILE_KIND_CAPABILITY } from '~~/shared/files/file-capability';

// Keep the existing wire order. Polls put record flags before history, direct requests after it.
const RECORD_CAPABILITIES = {
    unavailableRecordCapability: UNAVAILABLE_RECORD_CAPABILITY,
    workspaceItemCapability: WORKSPACE_ITEM_CAPABILITY,
    explorerCapability: EXPLORER_CAPABILITY,
    fileKindCapability: FILE_KIND_CAPABILITY,
} as const;
const DATA_CAPABILITIES = {
    historyIncarnationCapability: HISTORY_INCARNATION_CAPABILITY,
    ...RECORD_CAPABILITIES,
} as const;

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_PULL_LIMIT = 100;
const DEFAULT_MAX_RETRY_AFTER_MS = 5 * 60 * 1000;
const MAX_OUTAGE_BACKOFF_MS = 60_000;
// While the version channel is down the client polls every interval, so a
// brief channel failure should not cost a full minute of polling.
const CHANNEL_RECONNECT_MIN_MS = 5_000;
const CHANNEL_RECONNECT_MAX_MS = 60_000;

// This transport is also imported by server-side sync error handling. Keep
// browser activity access structural so the server type graph needs no DOM lib.
type ActivityEventTarget = {
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
};

type VersionChannel = {
    onopen: (() => void) | null;
    onmessage: ((event: { data: string }) => void) | null;
    onerror: (() => void) | null;
    close(): void;
};

/**
 * Purpose:
 * Configuration for the gateway (SSR-proxied) sync provider.
 *
 * Constraints:
 * - `baseUrl` should typically be same-origin for cookie auth
 * - Polling has inherent latency; keep `pollIntervalMs` conservative
 */
export interface GatewaySyncProviderConfig {
    id?: string;
    gzipRequests?: boolean;
    fairLimits?: boolean;
    baseUrl?: string;
    pollIntervalMs?: number;
    pullLimit?: number;
    maxRetryAfterMs?: number;
}

class GatewaySyncRequestError extends Error {
    data?: { code?: string; historyIncarnation?: string; requiresSnapshot?: boolean };
    statusMessage?: string;
    readonly source = 'sync' as const;
    code: ErrorCode | 'OR3_SYNC_OLDER_SERVER' | 'OR3_SYNC_HISTORY_UNSUPPORTED';
    retryable: boolean;
    status: number;
    path: string;
    retryAfterMs?: number;

    constructor(path: string, status: number, message: string, retryAfterMs?: number) {
        super(`[gateway-sync] ${path} failed (${status}): ${message}`);
        this.name = 'GatewaySyncRequestError';
        const metadata = normalizeError({ status, retryAfterMs }, { source: 'sync' });
        this.code = metadata.code;
        this.retryable = metadata.retryable;
        this.status = status;
        this.path = path;
        this.retryAfterMs = retryAfterMs;
    }
}

function notifyInvalidSyncSession(error: GatewaySyncRequestError): void {
    if (error.status !== 401 && error.status !== 403) return;
    const eventTarget = globalThis as {
        dispatchEvent?: (event: unknown) => boolean;
    };
    if (typeof eventTarget.dispatchEvent !== 'function') return;
    eventTarget.dispatchEvent(
        new CustomEvent('or3:sync-session-invalid', {
            detail: {
                status: error.status,
                path: error.path,
            },
        })
    );
}

export function isAbortLikeError(error: unknown): boolean {
    if (error instanceof DOMException) return error.name === 'AbortError';
    return error instanceof Error && error.name === 'AbortError';
}

function parseRetryAfterHeader(value: string | null): number | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;

    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.ceil(seconds * 1000);
    }

    const asDateMs = Date.parse(trimmed);
    if (!Number.isFinite(asDateMs)) return undefined;
    const delta = asDateMs - Date.now();
    if (delta <= 0) return undefined;
    return delta;
}

const REDACTED_ERROR_VALUE = '[REDACTED]';

function extractJsonErrorText(value: unknown): string | null {
    if (typeof value !== 'object' || value === null) return null;
    const object = value as Record<string, unknown>;
    if (typeof object.message === 'string') return object.message;
    if (typeof object.error === 'string') return object.error;
    if (typeof object.error === 'object' && object.error !== null) {
        return extractJsonErrorText(object.error);
    }
    return object.error === undefined ? null : String(object.error);
}

function redactErrorSecrets(text: string): string {
    return text
        .replace(
            /((?:["']?authorization["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Basic|Bearer)\s+[A-Za-z0-9._~+/-]+=*|[^\s,;}\]]+)/giu,
            `$1${REDACTED_ERROR_VALUE}`
        )
        .replace(
            /\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu,
            `Bearer ${REDACTED_ERROR_VALUE}`
        )
        .replace(
            /\bsk-(?:or-v1-)?[A-Za-z0-9_-]{8,}\b/giu,
            REDACTED_ERROR_VALUE
        )
        .replace(
            /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu,
            REDACTED_ERROR_VALUE
        )
        .replace(
            /((?:["']?(?:password|passphrase|token|api[_-]?key|secret|authorization|access[_-]?token|refresh[_-]?token)["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/giu,
            `$1${REDACTED_ERROR_VALUE}`
        );
}

/**
 * Truncate and sanitize error text for user-facing display.
 * Extracts useful JSON messages and removes stacks, source locations, and secrets.
 */
function sanitizeErrorText(text: string, maxLength: number = 200): string {
    let candidate = text;
    try {
        const parsed: unknown = JSON.parse(text);
        candidate = extractJsonErrorText(parsed) ?? text;
    } catch {
        // Not JSON, continue with text sanitization
    }

    // Remove stack traces (lines starting with "at " or containing file paths)
    const lines = candidate.split('\n').filter(line => {
        const trimmed = line.trim();
        return !trimmed.startsWith('at ') && !trimmed.match(/\.(ts|js|vue):\d+/);
    });

    const cleaned = redactErrorSecrets(lines.join(' ').trim());
    return cleaned.slice(0, maxLength);
}

async function requestJsonRaw<T>(
    path: string,
    body: unknown,
    baseUrl: string,
    options: {
        allowEmpty?: boolean;
        expectedUserId?: string;
        installation?: string;
        gzipRequests?: boolean;
        signal?: AbortSignal;
        schema?: {
            safeParse(
                input: unknown
            ):
                | { success: true; data: T }
                | { success: false; error: unknown };
        };
    } = {}
): Promise<T> {
    const payload = await prepareJsonBody(body, !isRemoteAccess() && options.gzipRequests === true && baseUrl === '' && path === '/api/sync/push', options.signal);
    const res = await workspaceFetch(`${baseUrl}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
            'Content-Type': 'application/json',
            'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
            ...(options.expectedUserId ? { 'x-or3-account-id': options.expectedUserId } : {}),
            ...(options.installation ? { 'x-or3-sync-installation': options.installation } : {}),
            ...(payload.compressed ? { 'Content-Encoding': 'gzip' } : {}),
        },
        body: payload.body,
        signal: options.signal,
    });

    if (!res.ok) {
        const retryAfterMs = parseRetryAfterHeader(res.headers.get('Retry-After'));
        if (res.status === 429) {
            // A stalled or interrupted error body must not consume an outbox attempt.
            void res.body?.cancel().catch(() => {});
            throw new GatewaySyncRequestError(path, res.status, 'Rate limited', retryAfterMs);
        }
        const text = await res.text().catch((error: unknown) => {
            // Preserve the upstream deferral even if the diagnostic body broke.
            if (!options.signal?.aborted && [502, 503, 504].includes(res.status)) return '';
            throw error;
        });
        const sanitized = sanitizeErrorText(text);
        const error = new GatewaySyncRequestError(
            path,
            res.status,
            sanitized,
            retryAfterMs
        );
        let statusMessage: unknown;
        try {
            const decoded = JSON.parse(text) as { statusMessage?: unknown; data?: GatewaySyncRequestError['data'] } | null;
            error.data = decoded?.data;
            statusMessage = decoded?.statusMessage;
            if (statusMessage === 'Workspace session changed') error.statusMessage = statusMessage;
        } catch { /* Opaque intermediary errors prove neither auth loss nor protocol incompatibility. */ }
        if (res.status === 403 && statusMessage === 'Forbidden: Missing mutation intent') {
            error.code = 'OR3_SYNC_OLDER_SERVER';
        } else if ((res.status === 401 || res.status === 403) && typeof statusMessage !== 'string') {
            // Preserve the session on an unrecognized proxy refusal and use the
            // existing bounded transport retry, without a durable protocol pause.
            error.code = 'ERR_NETWORK';
            error.retryable = true;
        }
        if (!isHistoryProtocolBoundary(error) && error.code !== 'ERR_NETWORK') notifyInvalidSyncSession(error);
        throw error;
    }

    const text = await res.text();
    if (!text || text.trim().length === 0) {
        if (options.allowEmpty) {
            return undefined as T;
        }
        throw Object.assign(new Error(`[gateway-sync] ${path} returned empty response`), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
    }

    let decoded: unknown;
    try {
        decoded = JSON.parse(text);
    } catch {
        throw Object.assign(new Error(`[gateway-sync] ${path} returned invalid JSON`), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
    }
    if (options.schema) {
        if (!decoded || typeof decoded !== 'object' || !('historyIncarnation' in decoded) ||
            !HistoryIncarnationSchema.safeParse(decoded.historyIncarnation).success) {
            throw Object.assign(new Error('Sync server requires history incarnation qualification'), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
        }
        const parsed = options.schema.safeParse(decoded);
        if (!parsed.success) {
            throw Object.assign(new Error(`[gateway-sync] ${path} returned invalid response`), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
        }
        return parsed.data;
    }
    return decoded as T;
}

function assertGatewayResponseContract(
    path: string,
    contractError: string | null
): void {
    if (contractError) {
        throw Object.assign(new Error(
            `[gateway-sync] ${path} returned invalid response: ${contractError}`
        ), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
    }
}

/**
 * Purpose:
 * Create a SyncProvider that proxies sync operations through SSR `/api/sync/*` endpoints.
 *
 * Behavior:
 * - Uses polling for `subscribe()` (awaits handlers for backpressure)
 * - Uses `pull()`/`push()` gateway endpoints for transport
 *
 * Constraints:
 * - Requires SSR routes; not available in static-only builds
 */
export function createGatewaySyncProvider(
    config: GatewaySyncProviderConfig = {}
): SyncProvider {
    const baseUrl = config.baseUrl ?? '';
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const pullLimit = config.pullLimit ?? DEFAULT_PULL_LIMIT;
    const maxRetryAfterMs = Math.max(
        pollIntervalMs,
        config.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS
    );
    // Every control request owns its lifetime, including response-body reads.
    const requests = new Set<AbortController>();
    const requestJson = async <T>(path: string, body: unknown, url: string,
        options: Parameters<typeof requestJsonRaw<T>>[3] = {}): Promise<T> => {
        const controller = new AbortController();
        requests.add(controller);
        let timedOut = false;
        let rejectAbort!: (error: Error) => void;
        const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
        const onAbort = () => rejectAbort(new DOMException(
            timedOut ? 'Sync request timed out' : 'Sync request cancelled',
            timedOut ? 'TimeoutError' : 'AbortError'
        ));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        const forwardAbort = () => controller.abort();
        options.signal?.addEventListener('abort', forwardAbort, { once: true });
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30_000);
        if (options.signal?.aborted) controller.abort();
        // Keep local cursor ownership out of the wire schema. Always
        // bind the request to the verified account in case the cookie changes
        // in another tab after the local outbox starts.
        let wireBody = body;
        let expectedUserId: string | undefined;
        let installation: string | undefined;
        const fair = config.fairLimits === true && url === '' &&
            (path === '/api/sync/pull' || path === '/api/sync/update-cursor');
        if (fair) {
            try { installation = getDeviceId(); } catch { /* Browser storage may be unavailable. */ }
        }
        if (body && typeof body === 'object' && 'scope' in body) {
            const { principalId, ...scope } = (body as { scope: SyncScope }).scope;
            expectedUserId = principalId;
            wireBody = { ...body, scope };
        }
        try {
            if (controller.signal.aborted) return await cancelled;
            return await Promise.race([requestJsonRaw<T>(path, wireBody, url,
                { ...options, expectedUserId, installation, gzipRequests: config.gzipRequests, signal: controller.signal }), cancelled]);
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', forwardAbort);
            controller.signal.removeEventListener('abort', onAbort);
            requests.delete(controller);
        }
    };
    const subscriptions = new Set<() => void>();
    const pullRetries = new Map<string, { failures: number; notBefore: number; status: number; transport?: boolean }>();
    const retryFor = (scope: SyncScope) => {
        const key = JSON.stringify([scope.workspaceId, scope.projectId ?? null, scope.principalId ?? null]);
        let state = pullRetries.get(key);
        if (!state) {
            if (pullRetries.size >= 50) pullRetries.delete(pullRetries.keys().next().value!);
            state = { failures: 0, notBefore: 0, status: 503 };
            pullRetries.set(key, state);
        }
        return state;
    };
    const requestPull = async (request: PullRequest, signal?: AbortSignal): Promise<PullResponse> => {
        const retry = retryFor(request.scope);
        // Ownership changes recreate subscriptions and probe history. Neither
        // may bypass a previous server deferral or transport outage cooldown.
        if (retry.notBefore > Date.now()) {
            const error = new GatewaySyncRequestError('/api/sync/pull', retry.status, 'Pull deferred', retry.notBefore - Date.now());
            if (retry.transport) { error.code = 'ERR_NETWORK'; error.retryable = true; }
            throw error;
        }
        try {
            const response = await requestJson<PullResponse>(
                '/api/sync/pull',
                { ...request, ...DATA_CAPABILITIES },
                baseUrl, { signal, schema: PullResponseSchema }
            );
            assertGatewayResponseContract('/api/sync/pull', getPullResponseContractError(request, response));
            return response;
        } catch (error) {
            if (error instanceof GatewaySyncRequestError && error.retryAfterMs !== undefined) {
                retry.notBefore = Date.now() + Math.min(Math.max(error.retryAfterMs, pollIntervalMs), maxRetryAfterMs);
                retry.status = error.status;
                retry.transport = error.code === 'ERR_NETWORK';
            }
            throw error;
        }
    };

    return {
        id: config.id ?? 'gateway',
        mode: 'gateway',
        capabilities: {
            historyIncarnation: 'v1', // Transport support only; each server response must prove support.
            snapshotBootstrap: 'snapshot-v1',
            historyRetention: 'snapshot-v1',
            subscriptionPages: 'v1',
            ...(config.fairLimits === true && baseUrl === '' ? { pacedCursorAcknowledgements: true as const } : {}),
        },

        async subscribe(
            scope: SyncScope,
            tables: string[],
            onChanges: (changes: SyncChange[]) => void | Promise<void>,
            options?: SyncSubscribeOptions
        ): Promise<() => void> {
            let active = true;
            let cursor = options?.cursor ?? 0;
            const historyIncarnation = options?.historyIncarnation ?? null;
            const limit = options?.limit ?? pullLimit;
            let timeout: ReturnType<typeof setTimeout> | null = null;
            let running = false;
            let pendingNudge = false;
            const retry = retryFor(scope);
            const pollAbortController = new AbortController();
            const activity = globalThis as {
                document?: ActivityEventTarget & { visibilityState: string };
                window?: ActivityEventTarget;
                navigator?: { onLine?: boolean };
            };
            let channel: VersionChannel | undefined;
            let channelLive = false;
            let lastSuccessfulPollAt = Date.now();
            let notifiedVersion: number | undefined;
            let reconnect: ReturnType<typeof setTimeout> | undefined;
            let reconnectDelay = CHANNEL_RECONNECT_MIN_MS;
            const closeChannel = () => {
                channelLive = false;
                channel?.close(); channel = undefined;
                if (reconnect) clearTimeout(reconnect);
                reconnect = undefined;
            };
            const connectChannel = () => {
                const EventSourceClass = (globalThis as { EventSource?: new (url: string, options: { withCredentials: boolean }) => VersionChannel }).EventSource;
                if (isRemoteAccess() || !EventSourceClass || channel || !active || !canPoll()) return;
                let current: VersionChannel;
                try {
                    current = new EventSourceClass(`${baseUrl}/api/sync/events?workspaceId=${encodeURIComponent(scope.workspaceId)}&historyIncarnationCapability=${HISTORY_INCARNATION_CAPABILITY}&historyIncarnation=${encodeURIComponent(historyIncarnation ?? '')}`, { withCredentials: true });
                } catch {
                    // The optional channel may be exposed but unavailable. Retain
                    // the polling subscription and its normal disposal handle.
                    schedule(pollIntervalMs);
                    return;
                }
                channel = current;
                current.onopen = () => {
                    if (channel !== current || !active) return;
                    channelLive = true;
                    reconnectDelay = CHANNEL_RECONNECT_MIN_MS;
                    // Rotating the auth session must not postpone recovery of
                    // a missed notification indefinitely.
                    const deadline = retry.notBefore || lastSuccessfulPollAt + Math.max(60_000, pollIntervalMs);
                    schedule(Math.max(0, deadline - Date.now()));
                };
                current.onmessage = event => {
                    if (channel !== current || !active || !canPoll()) return;
                    try {
                        const message: unknown = JSON.parse(event.data);
                        if (!message || typeof message !== 'object') return;
                        if (!('historyIncarnation' in message) || !HistoryIncarnationSchema.safeParse(message.historyIncarnation).success) {
                            const error = Object.assign(new Error('Invalid sync event history'), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
                            unsubscribe();
                            void Promise.resolve(options?.onError?.(error)).catch(failure => console.error('[gateway-sync] Failed to retain transport pause', failure));
                            return;
                        }
                        if (message.historyIncarnation !== historyIncarnation) { void run(); return; }
                        if ('refresh' in message && message.refresh === true) { closeChannel(); connectChannel(); return; }
                        const version: unknown = 'version' in message ? message.version : undefined;
                        if (!Number.isSafeInteger(version) || (version as number) < 0) return;
                        notifiedVersion = version as number;
                        if (notifiedVersion !== cursor) void run();
                    } catch { /* Invalid hints cannot move the durable cursor. */ }
                };
                current.onerror = () => {
                    if (channel !== current) return;
                    closeChannel();
                    schedule(pollIntervalMs);
                    reconnect = setTimeout(connectChannel, reconnectDelay);
                    reconnectDelay = Math.min(reconnectDelay * 2, CHANNEL_RECONNECT_MAX_MS);
                };
            };
            const canPoll = () =>
                activity.document?.visibilityState !== 'hidden' &&
                activity.navigator?.onLine !== false;

            const clearScheduledPoll = () => {
                if (timeout !== null) clearTimeout(timeout);
                timeout = null;
            };

            const schedule = (delay: number) => {
                clearScheduledPoll();
                if (active && canPoll()) timeout = setTimeout(run, delay);
            };

            const handleActivityChange = () => {
                clearScheduledPoll();
                if (!canPoll()) closeChannel();
                else connectChannel();
                // Keep the cursor and any in-flight apply. Resuming catches up
                // immediately, without a snapshot or a longer foreground interval.
                if (active && canPoll()) {
                    if (running) pendingNudge = true;
                    else void run();
                }
            };

            const poll = async () => {
                let hasMore = true;
                while (active && canPoll() && hasMore) {
                    const previousCursor = cursor;
                    const request: PullRequest = {
                        scope, historyIncarnation,
                        cursor,
                        limit,
                        tables,
                        ...RECORD_CAPABILITIES,
                    };
                    const response = await requestPull(request, pollAbortController.signal);

                    if (options?.onPage) {
                        await options.onPage(previousCursor, response);
                    } else if (response.requiresSnapshot) {
                        throw Object.assign(
                            new Error('Remote history no longer covers this cursor'),
                            { code: 'REQUIRES_SNAPSHOT' }
                        );
                    } else if (response.changes.length) {
                        // Allow async handlers (SubscriptionManager) to provide backpressure.
                        // This prevents overlapping apply cycles which can break cursor accounting.
                        await Promise.resolve(onChanges(response.changes));
                    }

                    if (response.nextCursor > cursor) {
                        cursor = response.nextCursor;
                    }

                    hasMore = response.hasMore;
                    if (hasMore && cursor <= previousCursor) {
                        console.error('[gateway-sync] Non-advancing cursor during poll loop', {
                            cursor: previousCursor,
                            nextCursor: response.nextCursor,
                        });
                        break;
                    }
                }
            };

            const needsAnotherPoll = () => pendingNudge || (notifiedVersion !== undefined && notifiedVersion !== cursor);
            const run = async () => {
                if (!active || running || !canPoll()) return;
                if (Date.now() < retry.notBefore) {
                    schedule(retry.notBefore - Date.now());
                    return;
                }
                // Browser online often precedes Mac verification. A local refusal
                // must not build a service backoff that blocks the gate's nudge.
                if (isRemoteWorkspacePaused()) {
                    schedule(pollIntervalMs);
                    return;
                }
                pendingNudge = false;
                running = true;
                try {
                    const hint = notifiedVersion;
                    await poll();
                    lastSuccessfulPollAt = Date.now();
                    if (notifiedVersion === hint) notifiedVersion = undefined;
                    retry.failures = 0;
                    retry.notBefore = 0;
                } catch (error) {
                    // A live receipt can abort in IndexedDB even while the
                    // transport is healthy. Only our own abort means stop.
                    if (pollAbortController.signal.aborted) return;
                    if (isHistoryProtocolBoundary(error)) {
                        console.error('[gateway-sync] Sync paused at an incompatible history boundary', error);
                        unsubscribe();
                        await options?.onError?.(error);
                    } else if (
                        error instanceof GatewaySyncRequestError &&
                        (error.status === 401 || error.status === 403) && !error.retryable
                    ) {
                        unsubscribe();
                        if (error.status === 401 && error.statusMessage === 'Workspace session changed') {
                            await options?.onError?.(error);
                        }
                    } else if (
                        error instanceof GatewaySyncRequestError &&
                        error.retryAfterMs !== undefined
                    ) {
                        retry.status = error.status;
                        retry.transport = error.code === 'ERR_NETWORK';
                        retry.notBefore = Date.now() + Math.min(
                            Math.max(error.retryAfterMs, pollIntervalMs),
                            maxRetryAfterMs
                        );
                    } else {
                        retry.status = error instanceof GatewaySyncRequestError ? error.status : 503;
                        retry.transport = error instanceof GatewaySyncRequestError && error.code === 'ERR_NETWORK';
                        retry.failures = Math.min(retry.failures + 1, 16);
                        retry.notBefore = Date.now() + Math.min(
                            pollIntervalMs * 2 ** (retry.failures - 1),
                            Math.max(pollIntervalMs, MAX_OUTAGE_BACKOFF_MS)
                        );
                        if (retry.failures === 1 && !isAbortLikeError(error)) console.warn('[gateway-sync] Retrying poll');
                    }
                } finally {
                    running = false;
                }
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- dispose() can run while the poll is awaited.
                if (!active) return;
                // Add random jitter (0-500ms) to prevent thundering herd
                const jitter = Math.floor(Math.random() * 500);
                schedule(
                    retry.notBefore > Date.now()
                        ? retry.notBefore - Date.now()
                        : needsAnotherPoll() ? 0
                        : channelLive ? Math.max(60_000, pollIntervalMs) : pollIntervalMs + jitter
                );
            };

            // Delay the first poll by the configured interval + jitter.
            // This avoids a wasted round-trip immediately after bootstrap when the cursor
            // is already up-to-date. Callers still get the unsubscribe handle synchronously.
            const initialJitter = Math.floor(Math.random() * 500);
            schedule(pollIntervalMs + initialJitter);
            activity.document?.addEventListener('visibilitychange', handleActivityChange);
            activity.window?.addEventListener('online', handleActivityChange);
            activity.window?.addEventListener('offline', handleActivityChange);

            const unsubscribe = () => {
                active = false;
                closeChannel();
                pollAbortController.abort();
                clearScheduledPoll();
                activity.document?.removeEventListener('visibilitychange', handleActivityChange);
                activity.window?.removeEventListener('online', handleActivityChange);
                activity.window?.removeEventListener('offline', handleActivityChange);
                subscriptions.delete(unsubscribe);
            };

            connectChannel();
            subscriptions.add(unsubscribe);

            return Object.assign(unsubscribe, {
                nudge() {
                    if (!active || !canPoll()) return;
                    if (running) { pendingNudge = true; return; }
                    clearScheduledPoll();
                    void run();
                },
            });
        },

        async pull(request: PullRequest, options?: SyncRequestOptions): Promise<PullResponse> {
            const response = await requestPull(request, options?.signal);
            const retry = retryFor(request.scope);
            retry.failures = 0;
            retry.notBefore = 0;
            return response;
        },

        async snapshot(request: SnapshotRequest, options?: SyncRequestOptions): Promise<SnapshotResponse> {
            const response = await requestJson<SnapshotResponse>(
                '/api/sync/snapshot',
                { ...request, ...DATA_CAPABILITIES },
                baseUrl,
                { signal: options?.signal, schema: SnapshotResponseSchema }
            );
            assertGatewayResponseContract(
                '/api/sync/snapshot',
                getSnapshotResponseContractError(request, response)
            );
            return response;
        },

        async push(batch: PushBatch, options?: SyncRequestOptions): Promise<PushResult> {
            const response = await requestJson<PushResult>(
                '/api/sync/push',
                { ...batch, storedRecordCapability: 'stored-record-v1', ...DATA_CAPABILITIES },
                baseUrl,
                { signal: options?.signal, schema: PushResultSchema }
            );
            assertGatewayResponseContract(
                '/api/sync/push',
                getPushResultContractError(batch, response)
            );
            return response;
        },

        async updateCursor(scope: SyncScope, deviceId: string, version: number, options?: SyncRequestOptions): Promise<void> {
            const response = await requestJson<{ ok: boolean; historyIncarnation: string }>(
                '/api/sync/update-cursor',
                { scope, deviceId, version, historyIncarnation: options?.historyIncarnation, historyIncarnationCapability: HISTORY_INCARNATION_CAPABILITY },
                baseUrl, { signal: options?.signal }
            );
            if (!response.ok || response.historyIncarnation !== options?.historyIncarnation ||
                !HistoryIncarnationSchema.safeParse(response.historyIncarnation).success) throw Object.assign(new Error('Invalid history cursor acknowledgement'), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
        },

        async gcTombstones(scope: SyncScope, retentionSeconds: number): Promise<void> {
            await requestJson(
                '/api/sync/gc-tombstones',
                { scope, retentionSeconds },
                baseUrl,
                { allowEmpty: true }
            );
        },

        async gcChangeLog(scope: SyncScope, retentionSeconds: number): Promise<void> {
            await requestJson(
                '/api/sync/gc-change-log',
                { scope, retentionSeconds },
                baseUrl,
                { allowEmpty: true }
            );
        },

        async dispose(): Promise<void> {
            requests.forEach(controller => controller.abort());
            subscriptions.forEach((cleanup) => cleanup());
            subscriptions.clear();
            pullRetries.clear();
        },
    };
}
