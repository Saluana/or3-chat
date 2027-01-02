import { retryLiveQuery } from '~/utils/db/live-query-retry';
import { readHistory, sameHistory, assertHistory, requestHistoryReset, changedHistoryFromError, isHistoryProtocolBoundary, pauseHistoryProtocol, protocolPauseId, releaseHistoryProtocol, type HistoryGuard, StaleHistoryError } from './history-incarnation';
import { assertIncomingIdentity } from '~~/shared/sync/incoming-records';
import { isStorageQuotaError } from './incoming-evidence';
/**
 * @module app/core/sync/subscription-manager
 *
 * Purpose:
 * Manages the real-time sync subscription lifecycle for a workspace.
 * Coordinates bootstrap pull, incremental subscription, change application,
 * and reconnection with exponential backoff.
 *
 * Responsibilities:
 * - Perform paginated bootstrap pull on cold start (cursor = 0)
 * - Perform full rescan when cursor is expired (stale > 24h)
 * - Subscribe to real-time changes from the sync provider
 * - Route incoming changes through the ConflictResolver
 * - Reconcile echoes against materialized revisions and tombstones
 * - Drain any backlog between subscription cursor and current server version
 * - Re-apply pending local ops after rescan to preserve unsynced work
 * - Handle subscription errors with reconnection (exponential backoff)
 * - Emit hooks for bootstrap, pull, subscription status, and errors
 *
 * Constraints:
 * - Singleton per workspace scope (via `createSubscriptionManager`)
 * - Retries outages indefinitely with capped backoff
 * - Change application is serialized (queued) to prevent cursor races
 * - Registers a `beforeunload` listener for clean shutdown
 * - Circuit breaker prevents bootstrap/rescan during provider outages
 *
 * @see core/sync/conflict-resolver for LWW change application
 * @see core/sync/cursor-manager for cursor persistence
 */
import { subscriptionManagerInstances, getScopeKey } from './subscription-registry';
import type { Or3DB } from '~/db/client';
import type {
    SyncProvider,
    SyncScope,
    SyncChange,
    PullResponse,
    PullRequest,
    SnapshotRequest,
    SnapshotResponse,
} from '~~/shared/sync/types';
import { ConflictResolver } from './conflict-resolver';
import { getCursorManager, getSyncStateId, type CursorManager } from './cursor-manager';
import { observeSyncAction } from './sync-observers';
import { useHooks } from '~/core/hooks/useHooks';
import { SYNCED_TABLES, getHookBridge } from './hook-bridge';
import { nativeConnection, readInterruption, resetDroppedConnection } from '~/utils/db/connection';
import { isAbortLikeError } from './providers/gateway-sync-provider';
import { getSyncCircuitBreaker } from '~~/shared/sync/circuit-breaker';
import { getPullResponseContractError, HistoryIncarnationSchema, PullResponseSchema } from '~~/shared/sync/schemas';
import { createPacedCursorAck, cursorAckRetryDelay } from './paced-cursor-ack';
import { SnapshotCancelledError, SnapshotStager, applyPendingOp, readSnapshotTail, clearSnapshotTail } from './snapshot-applier';
import { QUARANTINE_SUPPORT_TABLES, collectReplayableOps, pruneResolvedQuarantineBestEffort } from './sync-quarantine';

/** Default tables to sync */
const DEFAULT_TABLES = ['threads', 'messages', 'projects', 'posts', 'kv', 'file_meta', 'notifications'];

/** Bootstrap pull page size */
const BOOTSTRAP_PAGE_SIZE = 300;

/** Reconnect delays (exponential backoff) */
const RECONNECT_DELAYS = [1000, 2000, 5000, 10000, 30000];

/** Emit diagnostics at this retry count; capped retries continue afterward. */
const MAX_RECONNECT_ATTEMPTS = 20;
// Snapshot-v1 identities live for one hour. Retry only the current page,
// bounding both backoff and total retry lifetime without losing staged pages.
const SNAPSHOT_TTL_MS = 60 * 60 * 1000;

const MAX_SNAPSHOT_BACKOFF_MS = 30_000;
class SnapshotIdentityExpiredError extends Error {}
class SnapshotRecoveryPausedError extends Error {}

function snapshotStatus(error: unknown): number | undefined {
    const fault = error as { code?: string; status?: number; statusCode?: number; data?: { code?: string; statusCode?: number } } | null;
    if (fault?.data?.code === 'OR3_SYNC_SNAPSHOT_UNAVAILABLE' && fault.data.statusCode === 410) return 410;
    return fault?.status ?? fault?.statusCode;
}

/**
 * Purpose:
 * High-level subscription lifecycle state for UI and diagnostics.
 */
export type SubscriptionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

/**
 * Purpose:
 * Configuration for subscription bootstrap, polling, and reconnect behavior.
 */
export interface SubscriptionManagerConfig {
    tables?: string[];
    bootstrapPageSize?: number;
    reconnectDelays?: number[];
    /** Stable role/projection identity, not a process-local auth counter. */
    snapshotAuthorization?: string;
}

/**
 * Purpose:
 * Drive the pull + subscribe lifecycle for a workspace scope.
 *
 * Behavior:
 * - Performs bootstrap pull and incremental catch-up using a persisted cursor
 * - Applies remote changes through ConflictResolver in a serialized queue
 * - Applies echoed ops when the local revision is missing
 * - Handles reconnect with exponential backoff
 *
 * Constraints:
 * - Caller owns lifecycle; must call `stop()` when a workspace is disposed
 * - Designed to be singleton per scope via `createSubscriptionManager`
 */
export class SubscriptionManager {
    private db: Or3DB;
    private provider: SyncProvider;
    private scope: SyncScope;
    private config: Required<Omit<SubscriptionManagerConfig, 'snapshotAuthorization'>>;
    private snapshotBinding?: string;
    private circuitBreakerKey: string;

    private history?: HistoryGuard;
    private stopHistoryWatch?: () => void;
    private cursorManager: CursorManager;
    private conflictResolver: ConflictResolver;

    private unsubscribe: ((() => void) & { nudge?(): void }) | null = null;

    nudge(): void {
        this.unsubscribe?.nudge?.();
    }
    private status: SubscriptionStatus = 'disconnected';
    private reconnectAttempts = 0;
    private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    private initialSyncs = 0;
    private boundBeforeUnload: (() => void) | null = null;
    private lastSubscriptionCursor: number | null = null;
    private recoveringExpiredCursor = false;
    private changeQueue: Promise<void> = Promise.resolve();
    /** Invalidates every async continuation created by an older lifecycle. */
    private lifecycleGeneration = 0;
    private requestController = new AbortController();
    private probeGeneration: number | null = null;
    private pendingCursorAcknowledgement: { version: number; inFlight?: boolean; retryAt?: number } | null = null;
    private pacedAck?: ReturnType<typeof createPacedCursorAck>;
    /** Kept only for a recoverable local storage pause; explicit start retries it. */
    private pausedSnapshot: {
        stager: SnapshotStager;
        seenPageTokens: Set<string>;
        pageToken?: string;
        totalPulled: number;
        pendingPage?: SnapshotResponse;
        downloadComplete: boolean;
    } | null = null;

    constructor(
        db: Or3DB,
        provider: SyncProvider,
        scope: SyncScope,
        config: SubscriptionManagerConfig = {}
    ) {
        this.db = db;
        this.provider = provider;
        this.scope = scope;
        this.circuitBreakerKey = `${scope.workspaceId}:${provider.id}`;
        this.config = {
            tables: config.tables ?? DEFAULT_TABLES,
            bootstrapPageSize: config.bootstrapPageSize ?? BOOTSTRAP_PAGE_SIZE,
            reconnectDelays: config.reconnectDelays ?? RECONNECT_DELAYS,
        };
        if (scope.principalId && config.snapshotAuthorization && provider.capabilities?.historyIncarnation === 'v1') {
            this.snapshotBinding = JSON.stringify([provider.id, provider.mode, config.snapshotAuthorization,
                scope.workspaceId, scope.projectId ?? null, scope.principalId, this.config.tables, this.config.bootstrapPageSize, 'unavailable-v1']);
        }

        this.cursorManager = getCursorManager(db, this.scope);
        this.conflictResolver = new ConflictResolver(db, scope.principalId);

        // Defensive cleanup for browser close/navigation
        const win = this.getWindow();
        if (win) {
            this.boundBeforeUnload = () => {
                this.stop().catch(() => {});
            };
            (win as Window & typeof globalThis).addEventListener('beforeunload', this.boundBeforeUnload);
        }
    }

    /**
     * Start the subscription
     * - Performs bootstrap pull if cursor is 0
     * - Subscribes to real-time changes
     */
    async start(): Promise<void> {
        if (this.status === 'connected' || this.status === 'connecting') {
            return;
        }

        this.stopHistoryWatch?.();
        this.stopHistoryWatch = undefined;
        this.requestController.abort();
        this.requestController = new AbortController();
        if (this.pendingCursorAcknowledgement) this.pendingCursorAcknowledgement.inFlight = false;
        const generation = ++this.lifecycleGeneration;
        this.setStatus('connecting');

        const pauseKey = protocolPauseId(this.provider.id, this.scope);
        try {
            const paused = await this.db.sync_state.get(pauseKey);
            if (!this.isCurrentGeneration(generation)) return;
            if (this.provider.capabilities?.historyIncarnation === 'v1') {
                const history = await readHistory(this.db);
                if (!this.isCurrentGeneration(generation)) return;
                this.history = history;
                this.cursorManager.bindHistory(history);
                // Snapshot installation can reload the document before its ACK.
                // Reconstruct that obligation from committed, same-history coverage;
                // the terminal catch-up page sends it through the normal retry path.
                this.pendingCursorAcknowledgement = null;
                if (this.history.phase === 'ready') {
                    const state = await this.db.sync_state.get(getSyncStateId(this.scope));
                    if (!this.isCurrentGeneration(generation)) return;
                    if (state && state.historyIncarnation === this.history.historyIncarnation && state.cursor > 0) {
                        this.pendingCursorAcknowledgement = { version: state.cursor };
                    }
                }
                // Only the subscription owner starts this manager. A follower's
                // durable CAS wakes that owner without bypassing its Web Lock.
                const watch = retryLiveQuery(async () => ({ guard: await readHistory(this.db),
                    pause: await this.db.sync_state.get(protocolPauseId(this.provider.id, this.scope)) }), this.db,
                    () => this.isCurrentGeneration(generation), []).subscribe({ next: ({ guard, pause }) => {
                    if (!this.isCurrentGeneration(generation)) return;
                    // Rediscovery may release its captured pause, but a newer
                    // follower refusal fences even an in-flight connection.
                    if (pause?.protocolPause && (this.status === 'connected' || pause.pauseId !== paused?.pauseId)) {
                        this.lifecycleGeneration++;
                        this.requestController.abort();
                        this.unsubscribe?.(); this.unsubscribe = null;
                        this.clearReconnectTimeout(); this.setStatus('error');
                    } else if (this.status === 'connected' && this.history && !sameHistory(guard, this.history)) this.scheduleReconnect(generation);
                }, error: (error) => {
                    if (!this.isCurrentGeneration(generation)) return;
                    // Without this watch a follower's protocol pause goes unseen.
                    // Reconnecting re-binds it, with the usual capped backoff.
                    console.warn('[SubscriptionManager] History watch failed; reconnecting:', error);
                    // Fence in-flight startup before releasing its provider. Otherwise
                    // start() can mark a detached subscription connected and skip retry.
                    const retryGeneration = ++this.lifecycleGeneration;
                    this.requestController.abort();
                    this.stopHistoryWatch?.();
                    this.stopHistoryWatch = undefined;
                    this.scheduleReconnect(retryGeneration);
                } });
                this.stopHistoryWatch = () => watch.unsubscribe();
            }
            const circuitBreaker = getSyncCircuitBreaker(this.circuitBreakerKey);
            const probe = circuitBreaker.acquireProbe();
            if (!probe) {
                throw new Error(
                    'Circuit breaker is open; subscription cannot start'
                );
            }
            this.probeGeneration = generation;
            const signal = this.requestController.signal;
            const cancelProbe = () => probe.cancel();
            signal.addEventListener('abort', cancelProbe, { once: true });
            let probeSettled = false;
            try {
                const tail = this.scope.principalId && this.provider.snapshot ? await readSnapshotTail(this.db, this.scope) : undefined;
                const needsBootstrap = (this.history && this.history.phase !== 'ready') || await this.cursorManager.isBootstrapNeeded();
                if (!this.isCurrentGeneration(generation)) return;
                if (tail) {
                    if (this.history?.phase === 'ready' && tail.historyIncarnation === this.history.historyIncarnation &&
                        tail.snapshotBinding === this.snapshotBinding) {
                        await this.completeSnapshotTail(generation, tail.cursor, tail.downloadedRecords, Date.now(), tail.snapshotGeneration);
                    } else {
                        // A different provider, role or projection must do its
                        // own authorized recovery rather than trust this marker.
                        await this.rescan(generation);
                        await clearSnapshotTail(this.db, this.scope, tail, () => this.isCurrentGeneration(generation));
                    }
                } else if (needsBootstrap) {
                    await this.bootstrap(generation);
                } else {
                    const recovered = await this.catchUpOrCheckRetention(generation);
                    if (!recovered) {
                        const cursorExpired =
                            await this.cursorManager.isCursorPotentiallyExpired();
                        if (!this.isCurrentGeneration(generation)) return;
                        if (cursorExpired) {
                            await this.rescan(generation);
                        }
                    }
                }
                if (!this.isCurrentGeneration(generation)) return;

                await this.subscribe(generation);
                if (!this.isCurrentGeneration(generation)) return;

                this.reconnectAttempts = 0;
                await releaseHistoryProtocol(this.db, pauseKey, paused?.pauseId, this.history);
                if (!this.isCurrentGeneration(generation)) return;
                this.setStatus('connected');
                probe.success();
                probeSettled = true;
            } catch (error) {
                if (isStorageQuotaError(error) || error instanceof StaleHistoryError || error instanceof SnapshotIdentityExpiredError || isHistoryProtocolBoundary(error)) {
                    circuitBreaker.recordSuccess();
                    probeSettled = true;
                }
                throw error;
            } finally {
                signal.removeEventListener('abort', cancelProbe);
                if (this.probeGeneration === generation) this.probeGeneration = null;
                if (!probeSettled && this.isCurrentGeneration(generation)) {
                    probe.failure();
                } else if (!probeSettled) {
                    probe.cancel();
                }
            }
        } catch (error) {
            if (!this.isCurrentGeneration(generation) || this.requestController.signal.aborted) {
                return;
            }
            if (isHistoryProtocolBoundary(error)) await pauseHistoryProtocol(this.db, this.provider.id, this.scope, error, this.history);
            if (!readInterruption(error)) {
                console.error('[SubscriptionManager] Failed to start:', error);
                this.setStatus('error');
            }
            if (!(error instanceof SnapshotRecoveryPausedError) && !isStorageQuotaError(error) && !isHistoryProtocolBoundary(error)) {
                this.scheduleReconnect(generation);
            }
        }
    }

    /**
     * Stop the subscription
     */
    async stop(): Promise<void> {
        this.stopHistoryWatch?.();
        this.stopHistoryWatch = undefined;
        this.lifecycleGeneration++;
        this.requestController.abort();
        this.clearReconnectTimeout();

        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }

        // Clean up beforeunload listener
        const win = this.getWindow();
        if (win && this.boundBeforeUnload) {
            (win as Window & typeof globalThis).removeEventListener('beforeunload', this.boundBeforeUnload);
            this.boundBeforeUnload = null;
        }

        this.setStatus('disconnected');
        // Ownership may move to another window as soon as stop resolves. Fence
        // queued callbacks above, then finish any transaction already applying.
        await this.changeQueue;
    }

    /**
     * Get current subscription status
     */
    getStatus(): SubscriptionStatus {
        return this.status;
    }

    /**
     * Check if currently bootstrapping
     */
    isCurrentlyBootstrapping(): boolean {
        return this.initialSyncs > 0;
    }

    // An expired cursor can nest a rescan inside bootstrap. End each phase
    // exactly once, even when a stopped provider never settles its pull.
    private trackInitialSync(action: 'sync.bootstrap:action:end' | 'sync.rescan:action:end') {
        const hooks = useHooks();
        const signal = this.requestController.signal;
        this.initialSyncs++;
        let ended = false;
        const end = () => {
            if (ended) return;
            ended = true;
            signal.removeEventListener('abort', end);
            this.initialSyncs--;
            return observeSyncAction(hooks, action, { scope: this.scope });
        };
        signal.addEventListener('abort', end, { once: true });
        return end;
    }

    /**
     * Perform bootstrap pull (paginated)
     *
     * Uses prefetch overlap: while applying page N, the fetch for page N+1
     * is already in flight. This hides network latency behind IndexedDB writes.
     */
    private async bootstrap(generation: number): Promise<void> {
        // Check circuit breaker to prevent retry storm during outages
        if (!this.canContinueProbe(generation)) {
            throw new Error(
                'Circuit breaker is open; bootstrap cannot complete'
            );
        }

        const end = this.trackInitialSync('sync.bootstrap:action:end');
        const startTime = Date.now();

        try {
            let cursor = 0;
            let hasMore = true;
            let totalPulled = 0;

            await observeSyncAction(useHooks(), 'sync.bootstrap:action:start', {
                scope: this.scope,
            });
            if (!this.isCurrentGeneration(generation)) return;

            // Snapshot-capable providers bootstrap from materialized state so a
            // fresh client never depends on retained operation history.
            if (this.provider.snapshot) {
                await this.bootstrapFromSnapshot(generation, startTime);
                return;
            }

            // Kick off the first fetch
            let pendingFetch: Promise<PullResponse> | null = this.pull(cursor);

            while (hasMore) {
                if (!this.isCurrentGeneration(generation)) break;

                // Check circuit breaker each iteration
                if (!this.canContinueProbe(generation)) {
                    throw new Error(
                        'Circuit breaker opened during bootstrap'
                    );
                }

                const response = await pendingFetch!;
                if (!this.isCurrentGeneration(generation)) return;
                if (await this.honorRequiresSnapshot(response, generation)) return;

                // Loop guard: only error if backend says there is more data but cursor is stuck.
                if (response.hasMore && response.nextCursor <= cursor) {
                    console.error('[SubscriptionManager] Infinite loop detected during bootstrap: cursor not advancing', {
                        cursor,
                        nextCursor: response.nextCursor,
                    });
                    await observeSyncAction(useHooks(), 'sync.bootstrap:action:error', {
                        scope: this.scope,
                        error: 'Infinite loop detected: cursor not advancing',
                    });
                    throw new Error(
                        'Bootstrap pagination cursor did not advance'
                    );
                }

                // Start prefetching the next page while we apply the current one
                if (response.hasMore && response.nextCursor > cursor) {
                    pendingFetch = this.pull(response.nextCursor);
                } else {
                    pendingFetch = null;
                }

                await this.conflictResolver.applyChanges([], response.unavailable, undefined, this.history);
                if (!this.isCurrentGeneration(generation)) return;
                if (response.changes.length > 0) {
                    await this.applyChanges(response.changes);
                    if (!this.isCurrentGeneration(generation)) return;
                    totalPulled += response.changes.length;
                }

                cursor = response.nextCursor;
                hasMore = response.hasMore;

                await observeSyncAction(useHooks(), 'sync.bootstrap:action:progress', {
                    scope: this.scope,
                    cursor,
                    pulledCount: totalPulled,
                    hasMore,
                });
                if (!this.isCurrentGeneration(generation)) return;
            }

            if (!this.isCurrentGeneration(generation)) {
                return;
            }

            // Update cursor after bootstrap
            await this.cursorManager.setCursor(cursor);
            if (!this.isCurrentGeneration(generation)) return;
            await this.cursorManager.markSyncComplete();
            if (!this.isCurrentGeneration(generation)) return;

            this.acknowledgeInBackground(cursor, generation, 'bootstrap');

            const elapsedMs = Date.now() - startTime;
            await observeSyncAction(useHooks(), 'sync.bootstrap:action:complete', {
                scope: this.scope,
                cursor,
                totalPulled,
                elapsedMs,
            });

            if (import.meta.dev) {
                console.log(
                    `[SubscriptionManager] Bootstrap complete: ${totalPulled} changes in ${elapsedMs}ms`
                );
            }
        } finally {
            await end();
        }
    }

    private async fetchSnapshotPage(
        snapshot: NonNullable<SyncProvider['snapshot']>,
        request: SnapshotRequest,
        signal: AbortSignal,
        expiresAt: number
    ): Promise<SnapshotResponse> {
        const generation = this.lifecycleGeneration;
        let attempts = 0;
        // Read again after provider awaits rather than retaining a stale narrowing.
        const checkAborted = () => {
            if (signal.aborted) throw new DOMException('Snapshot cancelled', 'AbortError');
        };
        for (;;) {
            checkAborted();
            if (Date.now() >= expiresAt) throw new SnapshotIdentityExpiredError('Snapshot identity expired');
            const captured = this.history;
            try {
                const page = await snapshot({ ...request, ...(captured ? { historyIncarnation: request.historyIncarnation ?? (captured.phase === 'resetting' ? captured.resetTarget : captured.historyIncarnation) } : {}) }, { signal });
                if (this.snapshotBinding && !HistoryIncarnationSchema.safeParse(page.historyIncarnation).success) {
                    // A declared transport capability alone does not qualify an
                    // older or incompatible backend to supply a durable copy.
                    throw Object.assign(new Error('Snapshot lacks history incarnation support'), { code: 'OR3_SYNC_HISTORY_UNSUPPORTED' });
                }
                if (captured) await assertHistory(this.db, captured);
                return page;
            } catch (error) {
                if (this.fenceAccountMismatch(error, generation)) throw error;
                checkAborted();
                const fault = error as { code?: string; status?: number; statusCode?: number; retryAfterMs?: number; retryable?: boolean; name?: string } | null;
                const status = snapshotStatus(error);
                const target = changedHistoryFromError(error);
                if (target && captured) {
                    if (!await requestHistoryReset(this.db, captured, target)) throw new StaleHistoryError();
                    this.history = await readHistory(this.db);
                    throw new SnapshotIdentityExpiredError('History changed during snapshot');
                }
                if (isHistoryProtocolBoundary(error) || error instanceof StaleHistoryError) throw error;
                const transient = (status === 403 && fault?.code === 'ERR_NETWORK' && fault.retryable === true) ||
                    (status !== undefined ? [408, 429, 500, 502, 503, 504].includes(status)
                        : error instanceof TypeError || fault?.name === 'TimeoutError' || fault?.retryable === true ||
                          !!readInterruption(error));
                // 410 (invalid/expired identity), authorization and contract
                // errors escape to recovery; they must never retry this token.
                if (!transient) throw error;
                const backoff = Math.min(MAX_SNAPSHOT_BACKOFF_MS, 1000 * 2 ** Math.min(attempts++, 5));
                const retryAfter = typeof fault?.retryAfterMs === 'number' && Number.isFinite(fault.retryAfterMs)
                    ? Math.max(0, fault.retryAfterMs) : 0;
                const remaining = expiresAt - Date.now();
                const delay = Math.min(remaining, Math.max(backoff, retryAfter));
                if (delay <= 0) throw new SnapshotIdentityExpiredError('Snapshot identity expired');
                await new Promise<void>((resolve, reject) => {
                    const cancel = () => {
                        clearTimeout(timer);
                        reject(new DOMException('Snapshot cancelled', 'AbortError'));
                    };
                    const timer = setTimeout(() => {
                        signal.removeEventListener('abort', cancel);
                        resolve();
                    }, delay);
                    signal.addEventListener('abort', cancel, { once: true });
                    if (signal.aborted) cancel();
                });
            }
        }
    }

    /**
     * Install a bounded provider snapshot, then replay only changes committed
     * after its high-watermark before opening the live subscription.
     */
    private async bootstrapFromSnapshot(
        generation: number,
        startTime: number,
        replacementTables: string[] = [],
        emitBootstrapEvents = true,
        mayReplaceExpired = true,
    ): Promise<void> {
        const snapshot = this.provider.snapshot?.bind(this.provider);
        if (!snapshot) return;
        this.pacedAck?.dispose();
        this.pacedAck = undefined;

        const signal = this.requestController.signal;
        const isCurrent = () => this.isCurrentGeneration(generation);
        const paused = this.pausedSnapshot;
        const stager = paused?.stager ?? new SnapshotStager(this.db, this.scope, this.config.tables);
        if (!paused) await stager.start(this.snapshotBinding ? {
            binding: this.snapshotBinding, startedAt: startTime,
            expiresAt: startTime + SNAPSHOT_TTL_MS, isCurrent,
        } : undefined);
        if (!isCurrent()) return;
        const restored = stager.getReceipt();
        const state = paused ?? {
            stager,
            seenPageTokens: new Set<string>(), totalPulled: restored?.totalPulled ?? 0,
            downloadComplete: restored?.nextPageToken === null,
            pageToken: restored?.nextPageToken ?? undefined, pendingPage: undefined,
        };
        this.pausedSnapshot = null;
        let chainHistory = stager.getHistoryIncarnation();
        const expiresAt = restored?.expiresAt ?? startTime + SNAPSHOT_TTL_MS;
        const snapshotRequest = (pageToken?: string): SnapshotRequest => ({
            scope: this.scope,
            historyIncarnation: chainHistory,
            pageSize: this.config.bootstrapPageSize,
            unavailableRecordCapability: 'unavailable-v1',
            tables: this.config.tables,
            ...(pageToken ? { pageToken } : {}),
        });
        let highWatermark: number;
        let discard = false;
        let connection: IDBDatabase | undefined;
        try {
            if (Date.now() >= expiresAt) throw new SnapshotIdentityExpiredError('Snapshot identity expired');
            if (!paused && restored?.nextPageToken === null) {
                // The browser may have closed after the last page, before install.
                // Revalidate the original completed snapshot under current access.
                if (!restored.lastPageToken) throw new SnapshotIdentityExpiredError('No token to revalidate a completed snapshot');
                const finalPage = await this.fetchSnapshotPage(snapshot, snapshotRequest(restored.lastPageToken), signal, expiresAt);
                if (!isCurrent()) return;
                if (finalPage.workspaceId !== this.scope.workspaceId || finalPage.snapshotId !== restored.snapshotId ||
                    finalPage.historyIncarnation !== restored.historyIncarnation || finalPage.highWatermark !== restored.highWatermark ||
                    finalPage.nextPageToken !== null) throw new SnapshotIdentityExpiredError('Completed snapshot identity changed');
            }
            while (!state.downloadComplete) {
                if (!this.isCurrentGeneration(generation)) return;
                if (!this.canContinueProbe(generation)) {
                    throw new Error('Circuit breaker opened during snapshot bootstrap');
                }

                const page = state.pendingPage ?? await this.fetchSnapshotPage(
                    snapshot, snapshotRequest(state.pageToken), signal, expiresAt
                );
                if (!this.isCurrentGeneration(generation)) return;

                chainHistory = page.historyIncarnation;
                state.pendingPage = page;
                connection = nativeConnection(this.db);
                await stager.appendPage(page, state.pageToken, isCurrent);
                state.pendingPage = undefined;
                state.totalPulled += page.items.length + (page.unavailable?.length ?? 0);
                if (emitBootstrapEvents) {
                    await observeSyncAction(useHooks(), 'sync.bootstrap:action:progress', {
                        scope: this.scope,
                        cursor: page.highWatermark,
                        pulledCount: state.totalPulled,
                        hasMore: page.nextPageToken !== null,
                    });
                    if (!this.isCurrentGeneration(generation)) return;
                }

                if (page.nextPageToken === null) { state.downloadComplete = true; break; }
                if (!this.snapshotBinding) {
                    if (state.seenPageTokens.has(page.nextPageToken)) {
                        throw new Error('Snapshot pagination token repeated before completion');
                    }
                    state.seenPageTokens.add(page.nextPageToken);
                }
                state.pageToken = page.nextPageToken;
            }

            connection = nativeConnection(this.db);
            highWatermark = await stager.apply(
                this.cursorManager.getDeviceId(),
                () => this.isCurrentGeneration(generation),
                replacementTables
            );
        } catch (error) {
            // A failed write leaves the old receipt authoritative. Keep the
            // pending page and retry under the same owner after backoff.
            if (isCurrent() && !signal.aborted && readInterruption(error) && !isStorageQuotaError(error) &&
                !(error instanceof StaleHistoryError) && !(error instanceof SnapshotCancelledError) && !isHistoryProtocolBoundary(error)) {
                if (connection) resetDroppedConnection(this.db, error, connection);
                this.pausedSnapshot = state;
                throw error;
            }
            // Quota keeps the staged prefix for an explicit resume (no download loop).
            if (isStorageQuotaError(error)) {
                this.pausedSnapshot = state;
                throw error;
            }
            const status = snapshotStatus(error);
            const lostIdentity = status === 410 || error instanceof SnapshotIdentityExpiredError;
            discard = lostIdentity || error instanceof StaleHistoryError || isHistoryProtocolBoundary(error) ||
                status === 401 || status === 403;
            if (lostIdentity && restored && isCurrent() && mayReplaceExpired) {
                // Reject this receipt once. A failure of the new capture goes
                // through ordinary backoff; never loop on an expired token here.
                await stager.dispose();
                return this.bootstrapFromSnapshot(generation, Date.now(), replacementTables, emitBootstrapEvents, false);
            }
            if (lostIdentity || error instanceof StaleHistoryError || isHistoryProtocolBoundary(error) ||
                signal.aborted || isAbortLikeError(error)) throw error;
            // A fatal chain or admission failure needs deliberate recovery;
            // reconnect must not silently download a fresh identity.
            throw new SnapshotRecoveryPausedError('Snapshot recovery paused after a non-transient failure', { cause: error });
        } finally {
            if (this.pausedSnapshot !== state && (discard || !signal.aborted || !this.snapshotBinding)) await stager.dispose();
        }
        if (this.history) {
            this.history = await readHistory(this.db);
            this.cursorManager.bindHistory(this.history);
            this.pendingCursorAcknowledgement = null;
        }
        await this.completeSnapshotTail(generation, highWatermark, state.totalPulled, restored?.startedAt ?? startTime,
            stager.getReceipt() ? stager.getGeneration() : undefined, emitBootstrapEvents);
    }

    private async completeSnapshotTail(generation: number, highWatermark: number, totalPulled: number,
        startTime: number, expectedTailGeneration?: string, emitBootstrapEvents = true): Promise<void> {
        if (!this.isCurrentGeneration(generation)) return;
        const tail = expectedTailGeneration ? await readSnapshotTail(this.db, this.scope) : undefined;
        if (!this.isCurrentGeneration(generation) ||
            (tail && (tail.snapshotGeneration !== expectedTailGeneration || tail.snapshotBinding !== this.snapshotBinding))) return;
        // The watermark and materialized rows commit atomically. Pull semantics
        // are exclusive, so the first incremental request starts exactly here.
        const replay = await this.drainBacklog(highWatermark, generation);
        if (!this.isCurrentGeneration(generation)) return;
        totalPulled += replay.applied + replay.skipped;

        await this.cursorManager.setCursor(replay.cursor);
        if (!this.isCurrentGeneration(generation)) return;
        await this.cursorManager.markSyncComplete();
        if (!this.isCurrentGeneration(generation)) return;
        if (tail) await clearSnapshotTail(this.db, this.scope, tail, () => this.isCurrentGeneration(generation));
        if (!this.isCurrentGeneration(generation)) return;

        this.acknowledgeInBackground(replay.cursor, generation, 'snapshot bootstrap');

        const elapsedMs = Date.now() - startTime;
        if (emitBootstrapEvents) {
            await observeSyncAction(useHooks(), 'sync.bootstrap:action:complete', {
                scope: this.scope,
                cursor: replay.cursor,
                totalPulled,
                elapsedMs,
            });
            if (!this.isCurrentGeneration(generation)) return;
        }

        if (import.meta.dev) {
            console.log(
                `[SubscriptionManager] Snapshot bootstrap complete: ${totalPulled} records/changes in ${elapsedMs}ms`
            );
        }
    }

    private async catchUpOrCheckRetention(generation: number): Promise<boolean> {
        let cursor = await this.cursorManager.getCursor();
        if (!this.isCurrentGeneration(generation)) return true;
        if (this.provider.capabilities?.subscriptionPages === 'v1') {
            // Ownership is reacquired on return to a visible/online tab. Use
            // this first request to apply the backlog immediately, instead of
            // discarding a one-row probe and waiting for the next poll timer.
            while (this.isCurrentGeneration(generation)) {
                const page = await this.pull(cursor);
                if (!this.isCurrentGeneration(generation)) return true;
                await this.enqueuePage(cursor, page, generation);
                if (page.requiresSnapshot || !page.hasMore) return true;
                cursor = page.nextCursor;
            }
            return true;
        }
        let probe: PullResponse;
        try {
            probe = await this.pull(cursor, 1);
        } catch (error) {
            if (this.history || isHistoryProtocolBoundary(error)) throw error;
            return false;
        }
        if (!this.isCurrentGeneration(generation)) return true;
        if (typeof probe.requiresSnapshot !== 'boolean') return false;
        // An authoritative reset is no longer an optional capability probe.
        // In particular, quota must reach start's storage-pause handling.
        await this.honorRequiresSnapshot(probe, generation);
        return true;
    }

    private async recoverFromExpiredCursor(generation: number): Promise<void> {
        if (this.recoveringExpiredCursor) {
            throw new Error('Snapshot recovery did not cover the requested cursor');
        }
        this.recoveringExpiredCursor = true;
        try {
            await this.rescan(generation);
        } finally {
            this.recoveringExpiredCursor = false;
        }
    }

    private async honorRequiresSnapshot(
        response: PullResponse,
        generation: number
    ): Promise<boolean> {
        if (this.history) {
            const expected = this.history;
            await assertHistory(this.db, expected);
            if (!response.historyIncarnation) throw new Error('Server lacks history incarnation support');
            if (response.historyIncarnation !== expected.historyIncarnation) {
                if (!await requestHistoryReset(this.db, expected, response.historyIncarnation)) throw new StaleHistoryError();
                this.history = await readHistory(this.db);
                this.pendingCursorAcknowledgement = null;
                this.lastSubscriptionCursor = null;
                this.cursorManager.bindHistory(this.history);
                await this.recoverFromExpiredCursor(generation);
                return true;
            }
        }
        if (!response.requiresSnapshot) return false;
        await this.recoverFromExpiredCursor(generation);
        return true;
    }

    /**
     * Perform a full rescan when cursor is expired
     */
    private async rescan(generation: number): Promise<void> {
        // Check circuit breaker to prevent retry storm during outages
        if (!this.canContinueProbe(generation)) {
            throw new Error('Circuit breaker is open; rescan cannot complete');
        }

        const end = this.trackInitialSync('sync.rescan:action:end');

        try {
            await observeSyncAction(useHooks(), 'sync.rescan:action:starting', {
                scope: this.scope,
            });
            if (!this.isCurrentGeneration(generation)) return;

            if (this.provider.snapshot) {
                await this.bootstrapFromSnapshot(
                    generation,
                    Date.now(),
                    this.config.tables,
                    false
                );
                if (!this.isCurrentGeneration(generation)) return;
                await observeSyncAction(useHooks(), 'sync.rescan:action:completed', {
                    scope: this.scope,
                });
                return;
            }

            await this.cursorManager.reset();
            if (!this.isCurrentGeneration(generation)) return;

            let cursor = 0;
            let hasMore = true;

            while (hasMore) {
                if (!this.isCurrentGeneration(generation)) break;

                // Check circuit breaker each iteration
                if (!this.canContinueProbe(generation)) {
                    throw new Error('Circuit breaker opened during rescan');
                }

                const response = await this.pull(cursor);
                if (!this.isCurrentGeneration(generation)) return;
                if (await this.honorRequiresSnapshot(response, generation)) return;

                await this.conflictResolver.applyChanges([], response.unavailable, undefined, this.history);
                if (!this.isCurrentGeneration(generation)) return;
                if (response.changes.length) {
                    await this.applyChanges(response.changes);
                    if (!this.isCurrentGeneration(generation)) return;
                }

                // Loop guard
                if (response.hasMore && response.nextCursor <= cursor) {
                    console.error('[SubscriptionManager] Infinite loop detected during rescan', {
                        cursor,
                        nextCursor: response.nextCursor,
                    });
                    throw new Error(
                        'Rescan pagination cursor did not advance'
                    );
                }

                cursor = response.nextCursor;
                hasMore = response.hasMore;
            }

            if (!this.isCurrentGeneration(generation)) {
                return;
            }

            await this.cursorManager.setCursor(cursor);
            if (!this.isCurrentGeneration(generation)) return;
            await this.cursorManager.markSyncComplete();
            if (!this.isCurrentGeneration(generation)) return;

            this.acknowledgeInBackground(cursor, generation, 'rescan');

            await this.reapplyPendingOps();
            if (!this.isCurrentGeneration(generation)) return;

            await observeSyncAction(useHooks(), 'sync.rescan:action:completed', {
                scope: this.scope,
            });
        } finally {
            await end();
        }
    }

    private async reapplyPendingOps(): Promise<void> {
        const hookBridge = getHookBridge(this.db);
        const tables = [...SYNCED_TABLES, ...QUARANTINE_SUPPORT_TABLES]
            .map((name) => this.db.table(name));
        await this.db.transaction('rw', tables, async (tx) => {
            hookBridge.markSyncTransaction(tx);
            // Includes permanently failed work, and sets corrupt operations
            // aside (rebuilding them from local rows) rather than aborting.
            const ops = await collectReplayableOps(tx, () => true, hookBridge.getDeviceId(), this.scope.principalId);
            for (const op of ops) {
                await applyPendingOp(tx, op);
            }
        });
        await pruneResolvedQuarantineBestEffort(this.db);
    }

    /**
     * Subscribe to real-time changes
     */
    private async subscribe(generation: number): Promise<void> {
        const cursor = await this.cursorManager.getCursor();
        if (!this.isCurrentGeneration(generation)) return;

        if (this.lastSubscriptionCursor === cursor && this.unsubscribe) {
            return;
        }

        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }

        const captured = this.history;
        const unsubscribe = await this.provider.subscribe(
            this.scope,
            this.config.tables,
            (changes) => this.enqueueChanges(changes, generation),
            {
                historyIncarnation: this.history?.historyIncarnation,
                onError: async error => {
                    if (!this.isCurrentGeneration(generation)) return;
                    await this.handleError(error, generation, captured);
                },
                cursor, limit: this.config.bootstrapPageSize,
                ...(this.provider.capabilities?.subscriptionPages === 'v1' ? {
                    onPage: (fromCursor: number, page: PullResponse) => this.enqueuePage(fromCursor, page, generation, captured),
                } : {}),
            }
        );
        if (!this.isCurrentGeneration(generation)) {
            unsubscribe();
            return;
        }
        this.lastSubscriptionCursor = cursor;
        this.unsubscribe = unsubscribe;
    }

    private enqueuePage(fromCursor: number, page: PullResponse, generation: number, captured = this.history): Promise<void> {
        const apply = this.changeQueue.then(async () => {
            if (!this.isCurrentGeneration(generation)) return;
            if (captured) await assertHistory(this.db, captured);
            return this.handlePage(fromCursor, page, generation);
        });
        // Keep the queue usable after a failure, but reject this page's receipt
        // so the transport cannot advance past an unsuccessful apply.
        this.changeQueue = apply.catch(async error => {
            if (this.isCurrentGeneration(generation) && error instanceof StaleHistoryError) this.scheduleReconnect(generation);
            else if (this.isCurrentGeneration(generation) && !isAbortLikeError(error)) await this.handleError(error, generation);
        });
        return apply;
    }

    private async handlePage(fromCursor: number, page: PullResponse, generation: number): Promise<void> {
        if (!this.isCurrentGeneration(generation)) return;
        const parsed = PullResponseSchema.parse(page);
        const error = getPullResponseContractError(this.pullRequest(fromCursor), parsed);
        if (error) throw new Error(error);
        if (await this.honorRequiresSnapshot(parsed, generation)) {
            if (this.isCurrentGeneration(generation)) await this.subscribe(generation);
            return;
        }
        const cursor = await this.cursorManager.getCursor();
        if (!this.isCurrentGeneration(generation)) return;
        if (!Number.isSafeInteger(fromCursor) || fromCursor < 0 || fromCursor > cursor) {
            throw new Error('Subscription page skipped the durable cursor');
        }
        await this.conflictResolver.applyChanges([], parsed.unavailable, undefined, this.history);
        if (!this.isCurrentGeneration(generation)) return;
        const changes = parsed.changes.filter(change => change.serverVersion > cursor);
        if (changes.length) {
            await observeSyncAction(useHooks(), 'sync.pull:action:received', { scope: this.scope, changeCount: changes.length });
            if (!this.isCurrentGeneration(generation)) return;
        }
        const result = changes.length
            ? await this.applyChanges(changes)
            : { applied: 0, skipped: 0, conflicts: 0 };
        if (!this.isCurrentGeneration(generation)) return;
        if (parsed.nextCursor > cursor) {
            // nextCursor covers the full validated window, including rows
            // filtered by notification ownership or table selection.
            await this.cursorManager.setCursor(parsed.nextCursor);
            if (!this.isCurrentGeneration(generation)) return;
            await this.cursorManager.markSyncComplete();
            if (!this.isCurrentGeneration(generation)) return;
            // The in-flight ACK owns the retry window, even when a live page
            // advances durable coverage before the server replies.
            if (this.pendingCursorAcknowledgement) this.pendingCursorAcknowledgement.version = parsed.nextCursor;
            else this.pendingCursorAcknowledgement = { version: parsed.nextCursor };
        }
        if (!this.isCurrentGeneration(generation)) return;
        const pending = this.pendingCursorAcknowledgement;
        if (!parsed.hasMore && pending && !pending.inFlight && (!pending.retryAt || pending.retryAt <= Date.now())) {
            const signal = this.requestController.signal;
            if (this.provider.capabilities?.pacedCursorAcknowledgements) {
                if (this.pacedAck?.signal !== signal) {
                    this.pacedAck?.dispose();
                    this.pacedAck = createPacedCursorAck(signal,
                        (version, requestSignal) => this.acknowledgeCursor(version, requestSignal),
                        () => { if (this.isCurrentGeneration(generation)) this.scheduleReconnect(generation); },
                    );
                }
                this.pacedAck.queue(pending.version);
            } else {
                await this.acknowledgeCursor(pending.version, signal);
                if (!this.isCurrentGeneration(generation)) return;
            }
            this.pendingCursorAcknowledgement = null;
        }
        if (changes.length) {
            await observeSyncAction(useHooks(), 'sync.pull:action:applied', {
                scope: this.scope, applied: result.applied, skipped: result.skipped, conflicts: result.conflicts,
            });
        }
        // The provider owns the next page and cursor. No confirming pull or
        // unsubscribe/resubscribe cycle is needed after an acknowledged page.
    }

    private enqueueChanges(changes: SyncChange[], generation: number): Promise<void> {
        if (!this.isCurrentGeneration(generation)) return Promise.resolve();
        // Providers can emit change batches back-to-back (especially gateway polling).
        // Serialize apply cycles to keep cursor accounting correct and avoid races.
        this.changeQueue = this.changeQueue
            .then(() => this.handleChanges(changes, generation))
            .catch(async (err) => {
                if (!this.isCurrentGeneration(generation) || this.requestController.signal.aborted) {
                    return;
                }
                await this.handleError(err, generation);
            });

        return this.changeQueue;
    }

    /**
     * Handle incoming changes from subscription
     */
    private async handleChanges(changes: SyncChange[], generation: number): Promise<void> {
        if (changes.length === 0 || !this.isCurrentGeneration(generation)) return;
        for (const change of changes) {
            assertIncomingIdentity(change);
            if (!Number.isSafeInteger(change.serverVersion) || change.serverVersion <= 0) throw new Error('Invalid incoming version');
        }

        // Filter out changes we've already seen to avoid reprocessing
        const currentCursor = await this.cursorManager.getCursor();
        if (!this.isCurrentGeneration(generation)) return;
        const newChanges = changes.filter((c) => c.serverVersion > currentCursor);

        if (import.meta.dev) {
            console.debug('[sync] subscription changes', {
                scope: this.scope,
                incoming: changes.length,
                newChanges: newChanges.length,
                cursor: currentCursor,
            });
        }

        if (newChanges.length === 0) return; // Nothing new to process

        try {
            await observeSyncAction(useHooks(), 'sync.pull:action:received', {
                scope: this.scope,
                changeCount: newChanges.length,
            });
            if (!this.isCurrentGeneration(generation)) return;

            const result = await this.applyChanges(newChanges);
            if (!this.isCurrentGeneration(generation)) return;

            // Update cursor to highest server version (loop-based to avoid spread stack overflow)
            let maxVersion = currentCursor;
            for (const change of newChanges) {
                if (change.serverVersion > maxVersion) {
                    maxVersion = change.serverVersion;
                }
            }

            if (import.meta.dev) {
                console.debug('[sync] subscription apply', {
                    applied: result.applied,
                    skipped: result.skipped,
                    conflicts: result.conflicts,
                    maxVersion,
                });
            }

            const drainStartCursor = this.getBacklogDrainStartCursor(currentCursor, newChanges);
            const drainResult = await this.drainBacklog(drainStartCursor, generation);
            if (!this.isCurrentGeneration(generation)) return;
            maxVersion = Math.max(maxVersion, drainResult.cursor);
            if (maxVersion > currentCursor) {
                await this.cursorManager.setCursor(maxVersion);
            }

            await this.cursorManager.markSyncComplete();
            await this.acknowledgeCursor(maxVersion);
            if (!this.isCurrentGeneration(generation)) return;

            await this.subscribe(generation);
            if (!this.isCurrentGeneration(generation)) return;

            await observeSyncAction(useHooks(), 'sync.pull:action:applied', {
                scope: this.scope,
                applied: result.applied + drainResult.applied,
                skipped: result.skipped + drainResult.skipped,
                conflicts: result.conflicts + drainResult.conflicts,
            });
        } catch (error) {
            if (!this.isCurrentGeneration(generation) || this.requestController.signal.aborted) {
                return;
            }
            if (!readInterruption(error)) {
                await observeSyncAction(useHooks(), 'sync.pull:action:error', {
                    scope: this.scope,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            await this.handleError(error, generation);
        }
    }

    /**
     * A recent id proves only that this browser authored an edit. A peer
     * snapshot can replace it. Resolve against the local row and tombstone
     * inside the write transaction before advancing the cursor.
     */
    private async applyChanges(changes: SyncChange[]) {
        return this.conflictResolver.applyChanges(changes, [], this.requestController.signal, this.history);
    }

    private getBacklogDrainStartCursor(currentCursor: number, changes: SyncChange[]): number {
        const versions = changes
            .map((change) => change.serverVersion)
            .sort((a, b) => a - b);

        if (versions.length === 0) {
            return currentCursor;
        }

        let expected = currentCursor + 1;
        for (const version of versions) {
            if (version !== expected) {
                // A gap means we need to re-pull from current cursor to avoid missing versions.
                return currentCursor;
            }
            expected += 1;
        }

        // No observed gaps; continue from highest seen version to avoid duplicate re-pulls.
        return versions[versions.length - 1] ?? currentCursor;
    }

    private async drainBacklog(startCursor: number, generation: number) {
        let cursor = startCursor;
        let hasMore = true;
        const totals = { applied: 0, skipped: 0, conflicts: 0, cursor };

        while (hasMore) {
            if (!this.isCurrentGeneration(generation)) break;
            if (!this.canContinueProbe(generation)) {
                throw new Error(
                    'Circuit breaker opened during backlog drain'
                );
            }

            const response = await this.pull(cursor);
            if (!this.isCurrentGeneration(generation)) break;
            if (await this.honorRequiresSnapshot(response, generation)) {
                totals.cursor = await this.cursorManager.getCursor();
                break;
            }

            await this.conflictResolver.applyChanges([], response.unavailable, undefined, this.history);
            if (!this.isCurrentGeneration(generation)) break;
            const newChanges = response.changes.filter(
                (change) => change.serverVersion > cursor
            );
            if (newChanges.length) {
                const result = await this.applyChanges(newChanges);
                if (!this.isCurrentGeneration(generation)) break;
                totals.applied += result.applied;
                totals.skipped += result.skipped;
                totals.conflicts += result.conflicts;
            }

            const previousCursor = cursor;
            cursor = Math.max(cursor, response.nextCursor);
            for (const change of newChanges) {
                cursor = Math.max(cursor, change.serverVersion);
            }
            totals.cursor = cursor;
            hasMore = response.hasMore;
            if (hasMore && cursor <= previousCursor) {
                console.error('[SubscriptionManager] Infinite loop detected during backlog drain', {
                    cursor: previousCursor,
                    nextCursor: response.nextCursor,
                });
                throw new Error('Backlog pagination cursor did not advance');
            }
        }

        return totals;
    }

    private fenceAccountMismatch(error: unknown, generation: number): boolean {
        const fault = error as { statusMessage?: string; message?: string } | null;
        if (snapshotStatus(error) !== 401 ||
            (fault?.statusMessage ?? fault?.message) !== 'Workspace session changed') return false;
        // stop() fences synchronously, then waits for the change queue. This
        // handler can itself run inside that queue, so never await it here.
        if (this.isCurrentGeneration(generation)) void this.stop().catch(() => {});
        return true;
    }

    private async handleError(error: unknown, generation: number, captured = this.history): Promise<void> {
        if (!this.isCurrentGeneration(generation) || this.requestController.signal.aborted) {
            return;
        }
        if (this.fenceAccountMismatch(error, generation)) return;
        if (isHistoryProtocolBoundary(error)) await pauseHistoryProtocol(this.db, this.provider.id, this.scope, error, captured);
        if (!this.isCurrentGeneration(generation)) return;
        if (!readInterruption(error)) console.error('[SubscriptionManager] Subscription error:', error);
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
        if (!readInterruption(error)) this.setStatus('error');
        if (!(error instanceof SnapshotRecoveryPausedError) && !isStorageQuotaError(error) && !isHistoryProtocolBoundary(error)) {
            this.scheduleReconnect(generation);
        }
    }

    /**
     * Schedule reconnection attempt
     */
    private scheduleReconnect(generation: number): void {
        if (!this.isCurrentGeneration(generation)) return;
        this.clearReconnectTimeout();
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.lastSubscriptionCursor = null;

        // Retain diagnostics at the former retry limit, but never strand a
        // durable cursor after a long outage. Backoff stays capped below.
        if (this.reconnectAttempts === MAX_RECONNECT_ATTEMPTS) {
            observeSyncAction(useHooks(), 'sync.subscription:action:maxRetriesExceeded', {
                scope: this.scope, attempts: this.reconnectAttempts,
            }).catch(() => {});
        }

        const delayIndex = Math.min(
            this.reconnectAttempts,
            this.config.reconnectDelays.length - 1
        );
        const delay = this.config.reconnectDelays[delayIndex] ?? 30000;

        this.setStatus('reconnecting');
        this.reconnectAttempts++;

        this.reconnectTimeout = setTimeout(async () => {
            if (!this.isCurrentGeneration(generation)) return;
            try {
                await this.start();
            } catch (error) {
                if (!this.isCurrentGeneration(generation)) return;
                console.error('[SubscriptionManager] Reconnect failed:', error);
                this.scheduleReconnect(generation);
            }
        }, delay);
    }

    /**
     * Clear pending reconnect
     */
    private clearReconnectTimeout(): void {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
    }

    /**
     * Set status and emit hook
     */
    private setStatus(status: SubscriptionStatus): void {
        const previousStatus = this.status;
        this.status = status;

        if (previousStatus !== status) {
            void observeSyncAction(useHooks(), 'sync.subscription:action:statusChange', {
                    scope: this.scope,
                    previousStatus,
                    status,
                })
                .catch((error) => {
                    console.error('[SubscriptionManager] Hook error:', error);
                });
        }
    }

    private canContinueProbe(generation: number): boolean {
        return this.probeGeneration === generation ||
            getSyncCircuitBreaker(this.circuitBreakerKey).canRetry();
    }

    // Initial sync has already persisted the cursor. Live receipts instead
    // wait for acknowledgement or explicitly queue it with the pacer.
    private acknowledgeInBackground(version: number, generation: number, phase: 'bootstrap' | 'snapshot bootstrap' | 'rescan'): void {
        // A resumed tail supersedes the ACK reconstructed at start. Idle pages
        // must neither send that older version nor duplicate this in-flight ACK.
        const pending = { version, inFlight: true };
        this.pendingCursorAcknowledgement = pending;
        this.acknowledgeCursor(version).then(() => {
            if (!this.isCurrentGeneration(generation) || this.pendingCursorAcknowledgement !== pending) return;
            if (pending.version === version) this.pendingCursorAcknowledgement = null;
            else {
                pending.inFlight = false;
                this.nudge();
            }
        }, error => {
            if (!this.isCurrentGeneration(generation) || this.pendingCursorAcknowledgement !== pending) return;
            if (!isAbortLikeError(error)) console.warn(`[SubscriptionManager] Failed to update remote cursor after ${phase}:`, error);
            const fault = error as { retryable?: boolean; retryAfterMs?: number } | null;
            const status = snapshotStatus(error);
            if (isAbortLikeError(error) || isHistoryProtocolBoundary(error) || fault?.retryable === false ||
                (status !== undefined && status < 500 && status !== 429 && !fault?.retryable)) {
                this.pendingCursorAcknowledgement = pending.version === version ? null : { version: pending.version };
                return;
            }
            // The next terminal page retries the latest durable watermark.
            this.pendingCursorAcknowledgement = { version: pending.version, retryAt: Date.now() + cursorAckRetryDelay(fault?.retryAfterMs) };
        });
    }

    private async acknowledgeCursor(version: number, signal = this.requestController.signal): Promise<void> {
        const scope = this.scope;
        const deviceId = this.cursorManager.getDeviceId();
        const generation = this.lifecycleGeneration;
        const captured = this.history;
        if (captured) {
            await assertHistory(this.db, captured);
            if (captured.phase !== 'ready') throw new StaleHistoryError();
        }
        try {
            await this.provider.updateCursor(scope, deviceId, version, { signal, historyIncarnation: captured?.historyIncarnation });
            if (captured) await assertHistory(this.db, captured);
        } catch (error) {
            if (this.fenceAccountMismatch(error, generation)) throw error;
            const target = changedHistoryFromError(error);
            if (captured && target && await requestHistoryReset(this.db, captured, target)) this.scheduleReconnect(this.lifecycleGeneration);
            throw error;
        }
    }

    private pullRequest(cursor: number, limit = this.config.bootstrapPageSize): PullRequest {
        return { scope: this.scope, cursor, limit, tables: this.config.tables };
    }

    private async pull(cursor: number, limit?: number): Promise<PullResponse> {
        const generation = this.lifecycleGeneration;
        const captured = this.history;
        let response: PullResponse;
        try {
            response = await this.provider.pull({
                ...this.pullRequest(cursor, limit),
                ...(captured ? { historyIncarnation: captured.historyIncarnation } : {}),
                unavailableRecordCapability: 'unavailable-v1',
            }, { signal: this.requestController.signal });
        } catch (error) {
            this.fenceAccountMismatch(error, generation);
            throw error;
        }
        if (captured) await assertHistory(this.db, captured);
        // Check coverage before callers filter already-seen versions. A corrupt
        // version cannot be silently dropped by the cursor comparison.
        for (const change of response.changes) {
            assertIncomingIdentity(change);
            if (!Number.isSafeInteger(change.serverVersion) || change.serverVersion <= 0) throw new Error('Invalid incoming version');
        }
        return response;
    }

    private getWindow(): Window | null {
        if (typeof globalThis === 'undefined') return null;
        const globalWithWindow = globalThis as { window?: Window & typeof globalThis };
        return globalWithWindow.window ?? null;
    }

    private isCurrentGeneration(generation: number): boolean {
        return generation === this.lifecycleGeneration && this.status !== 'disconnected';
    }
}

export { getScopeKey, getSubscriptionManager, cleanupSubscriptionManager, cleanupSubscriptionManagersByWorkspace, _resetSubscriptionManagers } from './subscription-registry';

/** Create or replace the manager owned by a sync scope. */
export function createSubscriptionManager(
    db: Or3DB,
    provider: SyncProvider,
    scope: SyncScope,
    config?: SubscriptionManagerConfig
): SubscriptionManager {
    const key = getScopeKey(scope);

    // Clean up existing instance if any
    const existing = subscriptionManagerInstances.get(key);
    if (existing) {
        existing.stop().catch((error) => {
            console.error('[SubscriptionManager] Failed to stop existing instance:', error);
        });
    }

    const manager = new SubscriptionManager(db, provider, scope, config);
    subscriptionManagerInstances.set(key, manager);
    return manager;
}
