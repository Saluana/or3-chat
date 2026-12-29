import {
    getActiveWorkspaceId,
    getDb,
    getWorkspaceGeneration,
    subscribeActiveWorkspaceDb,
} from '~/db/client';
import { subscribePluginGateChanges } from '~/utils/plugins/access-gate';
import { subscribeDashboardRegistry } from '~/composables/dashboard/useDashboardPlugins';
import { parsePaletteQuery } from './parse-query';
import {
    getPaletteAliasMap,
    listPaletteSources,
    subscribePaletteRegistry,
} from './registry';
import { resourceToResult } from './group-hits';
import { listProfileCommands } from './sources/command-source';
import {
    buildFallbackPalettePreview,
    buildUnavailablePalettePreview,
} from './preview';
import { PaletteSourceIndex } from './source-index';
import { emitPaletteTelemetry } from './telemetry';
import {
    PALETTE_EMPTY_COMMANDS,
    PALETTE_EMPTY_RECENTS,
    PALETTE_MAX_PER_SOURCE,
    PALETTE_MAX_TOTAL,
    PALETTE_QUERY_DEBOUNCE_MS,
    type PaletteLoadContext,
    type PalettePreview,
    type PaletteResource,
    type PaletteResult,
    type PaletteSearchSource,
    type PaletteSourceStatus,
    type RegisteredPaletteCommand,
} from './types';

export interface PaletteCoordinatorSnapshot {
    query: string;
    parsedKind: 'all' | 'category';
    categoryId?: string;
    results: PaletteResult[];
    statuses: PaletteSourceStatus[];
    workspaceGeneration: number;
    loading: boolean;
}

type SnapshotListener = (snapshot: PaletteCoordinatorSnapshot) => void;

export interface PaletteCoordinator {
    setQuery(raw: string): void;
    getSnapshot(): PaletteCoordinatorSnapshot;
    subscribe(listener: SnapshotListener): () => void;
    ensureWarm(): Promise<void>;
    refreshSources(sourceIds?: readonly string[], recordIds?: ReadonlyMap<string, readonly string[]>): Promise<void>;
    retrySource(sourceId: string): Promise<void>;
    getResource(
        sourceId: string,
        resourceKey: string
    ): PaletteResource | undefined;
    searchSource(sourceId: string, term: string, limit: number): Promise<PaletteResult[]>;
    searchOnce(options: {
        term: string;
        sourceIds: readonly string[];
        limit: number;
        signal?: AbortSignal;
        accepts?: (resource: PaletteResource) => boolean;
    }): Promise<{ results: PaletteResult[]; statuses: PaletteSourceStatus[]; snapshots: ReadonlyMap<string, PaletteResource> }>;
    hydratePreview(
        result: PaletteResult,
        options?: { signal?: AbortSignal }
    ): Promise<PalettePreview>;
    dispose(): void;
}

interface BoundSource {
    source: PaletteSearchSource;
    index: PaletteSourceIndex;
    status: PaletteSourceStatus;
    ready: boolean;
}

/**
 * Debounced multi-source query coordinator with workspace generation guards.
 */
export function createPaletteCoordinator(options?: {
    debounceMs?: number;
    canOpenNewPane?: () => boolean;
}): PaletteCoordinator {
    const debounceMs = options?.debounceMs ?? PALETTE_QUERY_DEBOUNCE_MS;
    const canOpenNewPane = options?.canOpenNewPane ?? (() => true);

    let disposed = false;
    const isDisposed = (): boolean => disposed;
    let rawQuery = '';
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let queryGeneration = 0;
    let workspaceGeneration = getWorkspaceGeneration();
    let loading = false;
    let results: PaletteResult[] = [];
    let statuses: PaletteSourceStatus[] = [];
    let warmPromise: Promise<void> | null = null;
    let requestedWarmVersion = 0;
    let completedWarmVersion = -1;
    let warmAbortController = new AbortController();
    let queryAbortController = new AbortController();
    let refreshChain = Promise.resolve();
    let activeRefresh: Promise<void> | null = null;
    const pendingRefreshes = new Map<string, Promise<void>>();
    const listeners = new Set<SnapshotListener>();
    const bound = new Map<string, BoundSource>();

    const unsubWorkspace = subscribeActiveWorkspaceDb((event) => {
        warmAbortController.abort();
        warmAbortController = new AbortController();
        workspaceGeneration = event.generation;
        clearResultsSync();
        disposeBoundSources();
        requestedWarmVersion += 1;
        void startWarm();
    });
    const unsubRegistry = subscribePaletteRegistry(() => {
        void invalidateFullWarm();
    });
    const unsubGate = subscribePluginGateChanges(() => {
        void invalidateFullWarm();
    });
    const unsubDashboard = subscribeDashboardRegistry(() => {
        void refreshSources(['dashboard']);
    });

    function invalidateFullWarm(): Promise<void> {
        requestedWarmVersion += 1;
        warmAbortController.abort();
        warmAbortController = new AbortController();
        return startWarm();
    }

    function loadContext(signal?: AbortSignal): PaletteLoadContext {
        const db = getDb();
        return {
            workspaceId: getActiveWorkspaceId() ?? 'default',
            workspaceGeneration,
            getDb: async () => db,
            canOpenNewPane,
            signal,
        };
    }

    function clearResultsSync(): void {
        queryGeneration += 1;
        queryAbortController.abort();
        queryAbortController = new AbortController();
        results = [];
        statuses = [];
        loading = false;
        emitSnapshot();
    }

    function disposeBoundSources(): void {
        for (const entry of bound.values()) {
            entry.index.dispose();
        }
        bound.clear();
    }

    function emitSnapshot(): void {
        const parsed = parsePaletteQuery(rawQuery, getPaletteAliasMap());
        const snapshot: PaletteCoordinatorSnapshot = {
            query: rawQuery,
            parsedKind: parsed.kind,
            categoryId:
                parsed.kind === 'category' ? parsed.categoryId : undefined,
            results,
            statuses,
            workspaceGeneration,
            loading,
        };
        for (const listener of [...listeners]) {
            try {
                listener(snapshot);
            } catch {
                // Ignore listener failures.
            }
        }
    }

    async function reconcileSources(
        generation: number,
        options?: {
            sourceIds?: ReadonlySet<string>;
            recordIds?: ReadonlyMap<string, readonly string[]>;
            signal?: AbortSignal;
        }
    ): Promise<void> {
        const context = loadContext(options?.signal);
        const sources = listPaletteSources();
        const liveIds = new Set(sources.map((source) => source.id));
        if (!options?.sourceIds) {
            for (const [sourceId, entry] of [...bound]) {
                if (liveIds.has(sourceId)) continue;
                entry.index.dispose();
                bound.delete(sourceId);
            }
        }

        const selectedSources = options?.sourceIds
            ? sources.filter((source) => options.sourceIds?.has(source.id))
            : sources;
        for (const source of selectedSources) {
            if (isDisposed() || generation !== workspaceGeneration) return;
            const existing = bound.get(source.id);
            if (existing) {
                existing.source = source;
                existing.status = { sourceId: source.id, state: 'loading' };
                continue;
            }
            bound.set(source.id, {
                source,
                index: new PaletteSourceIndex(source.id),
                status: { sourceId: source.id, state: 'loading' },
                ready: false,
            });
        }

        statuses = [...bound.values()].map((entry) => entry.status);
        emitSnapshot();

        await Promise.all(
            selectedSources.map(async (source) => {
                const entry = bound.get(source.id);
                if (!entry) return;
                try {
                    throwIfAborted(options?.signal);
                    const recordIds = options?.recordIds?.get(source.id);
                    const delta = entry.ready && recordIds && source.loadRecords
                        ? await abortable(source.loadRecords(context, recordIds), options?.signal)
                        : undefined;
                    const resources = delta?.resources ?? await abortable(source.load(context), options?.signal);
                    throwIfAborted(options?.signal);
                    if (isDisposed() || generation !== workspaceGeneration) return;
                    if (bound.get(source.id) !== entry) {
                        return;
                    }
                    if (delta) {
                        for (const key of delta.removedKeys) {
                            throwIfAborted(options?.signal);
                            await entry.index.removeResource(key);
                        }
                        for (const resource of resources) {
                            throwIfAborted(options?.signal);
                            await entry.index.upsertResource(resource, { signal: options?.signal });
                        }
                    } else if (entry.ready) {
                        await entry.index.reconcileAll(resources, {
                            signal: options?.signal,
                        });
                    } else {
                        const nextIndex = new PaletteSourceIndex(source.id);
                        try {
                            await nextIndex.replaceAll(resources, {
                                signal: options?.signal,
                            });
                            throwIfAborted(options?.signal);
                            if (
                                isDisposed() ||
                                generation !== workspaceGeneration ||
                                bound.get(source.id) !== entry
                            ) {
                                nextIndex.dispose();
                                return;
                            }
                            entry.index.dispose();
                            entry.index = nextIndex;
                        } catch (error) {
                            nextIndex.dispose();
                            throw error;
                        }
                    }
                    entry.ready = true;
                    entry.status = { sourceId: source.id, state: 'ready' };
                } catch (error) {
                    // A database transaction can abort independently of this refresh.
                    if (options?.signal?.aborted) return;
                    if (isDisposed() || generation !== workspaceGeneration) return;
                    if (bound.get(source.id) !== entry) return;
                    // A later delta may cover different records. Reload this
                    // source in full before trusting incremental changes again.
                    entry.index.dispose();
                    entry.ready = false;
                    entry.status = {
                        sourceId: source.id,
                        state: 'error',
                        error: {
                            code: 'load-failed',
                            message:
                                error instanceof Error
                                    ? error.message
                                    : 'Source failed to load',
                            cause: error,
                        },
                    };
                }
            })
        );

        if (isDisposed() || generation !== workspaceGeneration) return;
        statuses = [...bound.values()].map((entry) => entry.status);
        emitSnapshot();
    }

    async function performWarm(version: number): Promise<void> {
        if (disposed) return;
        const generation = workspaceGeneration;
        const signal = warmAbortController.signal;
        const started = performance.now();
        // A cancelled edit may still be removing chunks whose IDs the reload reuses.
        if (activeRefresh) {
            await activeRefresh;
            if (signal.aborted || isDisposed() || generation !== workspaceGeneration) return;
        }
        await reconcileSources(generation, { signal });
        if (isDisposed() || generation !== workspaceGeneration) {
            emitPaletteTelemetry({
                kind: 'build',
                durationMs: performance.now() - started,
                outcome: 'stale',
            });
            return;
        }
        if (signal.aborted) return;
        completedWarmVersion = Math.max(completedWarmVersion, version);
        emitPaletteTelemetry({
            kind: 'build',
            sourceIds: [...bound.keys()],
            durationMs: performance.now() - started,
            counts: { sources: bound.size },
            outcome: 'success',
        });
        await runSearch(rawQuery, true);
    }

    function startWarm(): Promise<void> {
        if (disposed) return Promise.resolve();
        if (warmPromise) return warmPromise;
        const version = requestedWarmVersion;
        warmPromise = performWarm(version).finally(async () => {
            warmPromise = null;
            if (!disposed && completedWarmVersion < requestedWarmVersion) {
                await startWarm();
            }
        });
        return warmPromise;
    }

    function ensureWarm(): Promise<void> {
        if (disposed) return Promise.resolve();
        // A full reload supersedes any older record reads still in flight.
        return warmPromise ?? invalidateFullWarm();
    }

    async function searchSource(sourceId: string, term: string, limit: number): Promise<PaletteResult[]> {
        const generation = workspaceGeneration;
        const pending = pendingRefreshes.get(sourceId);
        if (pending) await pending;
        if (warmPromise) await warmPromise;
        else if (!bound.get(sourceId)?.ready) await ensureWarm();
        if (isDisposed() || generation !== workspaceGeneration) {
            throw new Error('The workspace changed during search.');
        }
        const entry = bound.get(sourceId);
        if (!entry?.ready) throw new Error('Document search is unavailable right now.');
        const search = await entry.index.search({ term, limit });
        if (isDisposed() || generation !== workspaceGeneration) {
            throw new Error('The workspace changed during search.');
        }
        return search.results.slice(0, limit);
    }

    async function searchOnce(options: {
        term: string; sourceIds: readonly string[]; limit: number;
        signal?: AbortSignal; accepts?: (resource: PaletteResource) => boolean;
    }): Promise<{ results: PaletteResult[]; statuses: PaletteSourceStatus[]; snapshots: ReadonlyMap<string, PaletteResource> }> {
        const generation = workspaceGeneration;
        const assertCurrent = () => {
            options.signal?.throwIfAborted();
            if (isDisposed() || generation !== workspaceGeneration) {
                throw new Error('The workspace changed during search.');
            }
        };
        assertCurrent();
        // Wait for edits already queued for these sources, without delaying
        // unrelated reads or cancelling the shared refresh.
        for (const id of options.sourceIds) {
            const pending = pendingRefreshes.get(id);
            if (pending) await abortable(pending, options.signal);
        }
        if (warmPromise) await abortable(warmPromise, options.signal);
        else if (options.sourceIds.some((id) => !bound.get(id)?.ready)) {
            await abortable(ensureWarm(), options.signal);
        }
        assertCurrent();
        const queryResults: PaletteResult[] = [];
        const snapshots = new Map<string, PaletteResource>();
        const queryStatuses: PaletteSourceStatus[] = [];
        for (const sourceId of options.sourceIds) {
            const entry = bound.get(sourceId);
            if (!entry?.ready) {
                queryStatuses.push(entry?.status ?? { sourceId, state: 'error', error: { code: 'load-failed', message: 'Source unavailable.' } });
                continue;
            }
            try {
                const response = await entry.index.search({
                    term: options.term, limit: options.limit,
                    signal: options.signal, accepts: options.accepts,
                });
                assertCurrent();
                queryResults.push(...response.results);
                for (const [key, resource] of response.snapshots) snapshots.set(key, resource);
                queryStatuses.push({ ...entry.status, usingFallback: response.usingFallback });
            } catch (error) {
                assertCurrent();
                queryStatuses.push({ sourceId, state: 'error', error: { code: 'search-failed', message: error instanceof Error ? error.message : 'Search failed.' } });
            }
        }
        assertCurrent();
        queryResults.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)
            || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key));
        return { results: queryResults.slice(0, options.limit), statuses: queryStatuses, snapshots };
    }

    function setQuery(raw: string): void {
        if (disposed) return;
        rawQuery = raw;
        if (debounceTimer) clearTimeout(debounceTimer);
        // Invalidate the old search immediately, including during the debounce.
        // Its rows must not remain actionable under a different query.
        queryGeneration += 1;
        queryAbortController.abort();
        results = [];
        loading = true;
        emitSnapshot();
        if (!raw) {
            debounceTimer = null;
            void runSearch(raw, true);
            return;
        }
        debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void runSearch(rawQuery, false);
        }, debounceMs);
    }

    async function runSearch(raw: string, immediate: boolean): Promise<void> {
        if (disposed) return;
        const generationAtStart = workspaceGeneration;
        const requestId = ++queryGeneration;
        queryAbortController.abort();
        queryAbortController = new AbortController();
        const querySignal = queryAbortController.signal;
        loading = true;
        emitSnapshot();

        if (!immediate && !bound.size) {
            // Warming runs the latest query. Resuming this request afterwards
            // could overwrite that result with an obsolete category listing.
            return ensureWarm();
        }

        const started = performance.now();
        const parsed = parsePaletteQuery(raw, getPaletteAliasMap());
        const term = parsed.term;
        const eligible = [...bound.values()].filter((entry) => {
            if (!entry.ready) return false;
            if (parsed.kind === 'category') {
                return (
                    entry.source.category.id === parsed.categoryId ||
                    entry.index
                        .getResources()
                        .some((resource) => resource.categoryId === parsed.categoryId)
                );
            }
            return true;
        });

        try {
            if (!term) {
                results = buildEmptyQueryResults(parsed.kind, parsed.kind === 'category' ? parsed.categoryId : undefined);
            } else {
                const settled = await Promise.all(
                    eligible.map(async (entry) => {
                        // A concurrent refresh owns the newer source status.
                        const statusAtStart = entry.status;
                        const canUpdateStatus = () => !querySignal.aborted &&
                            entry.status === statusAtStart && statusAtStart.state !== 'loading';
                        try {
                            const searchResult = await entry.index.search({
                                term,
                                limit: PALETTE_MAX_PER_SOURCE,
                                signal: querySignal,
                                accepts: parsed.kind === 'category'
                                    ? resource => resource.categoryId === parsed.categoryId
                                    : undefined,
                            });
                            if (canUpdateStatus() &&
                                (searchResult.usingFallback || entry.status.error?.code === 'search-failed')) {
                                entry.status = {
                                    sourceId: entry.source.id,
                                    state: 'ready',
                                    usingFallback: searchResult.usingFallback,
                                };
                            }
                            return searchResult.results.slice(
                                0,
                                PALETTE_MAX_PER_SOURCE
                            );
                        } catch (error) {
                            if (!canUpdateStatus() || isAbortError(error)) {
                                return [] as PaletteResult[];
                            }
                            entry.status = {
                                sourceId: entry.source.id,
                                state: 'error',
                                error: {
                                    code: 'search-failed',
                                    message:
                                        error instanceof Error
                                            ? error.message
                                            : 'Search failed',
                                    cause: error,
                                },
                            };
                            return [] as PaletteResult[];
                        }
                    })
                );

                if (
                    isDisposed() ||
                    requestId !== queryGeneration ||
                    generationAtStart !== workspaceGeneration
                ) {
                    emitPaletteTelemetry({
                        kind: 'query',
                        sourceIds: eligible.map((e) => e.source.id),
                        durationMs: performance.now() - started,
                        outcome: 'stale',
                    });
                    return;
                }

                // Preserve source section order; do not compare cross-source scores.
                const orderedSources = eligible
                    .slice()
                    .sort(
                        (a, b) =>
                            a.source.order - b.source.order ||
                            a.source.id.localeCompare(b.source.id)
                    );
                const bySourceId = new Map(
                    eligible.map((entry, index) => [
                        entry.source.id,
                        settled[index] ?? [],
                    ])
                );
                const flattened: PaletteResult[] = [];
                for (const entry of orderedSources) {
                    flattened.push(...(bySourceId.get(entry.source.id) ?? []));
                    if (flattened.length >= PALETTE_MAX_TOTAL) break;
                }
                results = flattened.slice(0, PALETTE_MAX_TOTAL);
            }

            if (
                isDisposed() ||
                requestId !== queryGeneration ||
                generationAtStart !== workspaceGeneration
            ) {
                return;
            }

            statuses = [...bound.values()].map((b) => b.status);
            loading = false;
            emitSnapshot();
            emitPaletteTelemetry({
                kind: 'query',
                sourceIds: eligible.map((e) => e.source.id),
                durationMs: performance.now() - started,
                counts: {
                    results: results.length,
                    sources: eligible.length,
                },
                outcome: 'success',
            });
        } catch (error) {
            if (
                isAbortError(error) ||
                isDisposed() ||
                requestId !== queryGeneration ||
                generationAtStart !== workspaceGeneration
            ) {
                return;
            }
            loading = false;
            emitSnapshot();
            emitPaletteTelemetry({
                kind: 'query',
                durationMs: performance.now() - started,
                outcome: 'failure',
                errorCategory:
                    error instanceof Error ? error.name : 'unknown',
            });
        }
    }

    function buildEmptyQueryResults(
        kind: 'all' | 'category',
        categoryId?: string
    ): PaletteResult[] {
        const out: PaletteResult[] = [];
        if (kind === 'all' || categoryId === 'command') {
            const commands = listProfileCommands().ordered.slice(0, PALETTE_EMPTY_COMMANDS);
            out.push(...commands.map(commandToResult));
            if (out.length > PALETTE_MAX_PER_SOURCE) out.length = PALETTE_MAX_PER_SOURCE;
        }

        if (kind === 'all' || (categoryId && categoryId !== 'command')) {
            const recentResources = [...bound.values()]
                .filter((entry) => {
                    if (kind === 'category') {
                        return (
                            entry.source.category.id === categoryId ||
                            entry.index
                                .getResources()
                                .some(
                                    (resource) =>
                                        resource.categoryId === categoryId
                                )
                        );
                    }
                    return entry.source.category.id !== 'command';
                })
                .flatMap((entry) => entry.index.getResources())
                .filter((resource) => kind !== 'category' || resource.categoryId === categoryId)
                .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
            const counts = new Map<string, number>();
            let remaining = PALETTE_EMPTY_RECENTS;
            for (const resource of recentResources) {
                const count = counts.get(resource.sourceId) ?? 0;
                if (count >= PALETTE_MAX_PER_SOURCE) continue;
                counts.set(resource.sourceId, count + 1);
                out.push(resourceToResult(resource));
                if (--remaining === 0) break;
            }
        }

        return out.slice(0, PALETTE_MAX_TOTAL);
    }

    function getResource(
        sourceId: string,
        resourceKey: string
    ): PaletteResource | undefined {
        return bound.get(sourceId)?.index.getResource(resourceKey);
    }

    async function hydratePreview(
        result: PaletteResult,
        options?: { signal?: AbortSignal }
    ): Promise<PalettePreview> {
        const entry = bound.get(result.sourceId);
        const resource = entry?.index.getResource(result.key);
        if (!entry || !resource) return buildUnavailablePalettePreview(result);

        const fallback = buildFallbackPalettePreview(resource, result);
        if (!entry.source.hydratePreview) return fallback;

        try {
            return await entry.source.hydratePreview(resource, {
                workspaceId: getActiveWorkspaceId() ?? 'default',
                workspaceGeneration,
                getDb: async () => getDb(),
                signal: options?.signal,
            });
        } catch {
            return { ...fallback, unavailable: true };
        }
    }

    async function retrySource(sourceId: string): Promise<void> {
        await refreshSources([sourceId]);
    }

    function refreshSources(sourceIds?: readonly string[], recordIds?: ReadonlyMap<string, readonly string[]>): Promise<void> {
        if (!sourceIds) return invalidateFullWarm();
        const ids = new Set(sourceIds);
        if (!ids.size || disposed) return Promise.resolve();
        const generation = workspaceGeneration;
        const refresh: Promise<void> = refreshChain
            .catch(() => undefined)
            .then(async () => {
                if (!bound.size) await startWarm();
                else if (warmPromise) await warmPromise;
                if (isDisposed() || generation !== workspaceGeneration) return;
                const signal = warmAbortController.signal;
                activeRefresh = refresh;
                try {
                    await reconcileSources(generation, {
                        sourceIds: ids,
                        recordIds,
                        signal,
                    });
                } finally {
                    activeRefresh = null;
                }
                if (!signal.aborted) await runSearch(rawQuery, true);
            })
            .finally(() => {
                for (const id of ids) {
                    if (pendingRefreshes.get(id) === refresh) pendingRefreshes.delete(id);
                }
            });
        for (const id of ids) pendingRefreshes.set(id, refresh);
        refreshChain = refresh;
        return refresh;
    }

    return {
        setQuery,
        getSnapshot: () => {
            const parsed = parsePaletteQuery(rawQuery, getPaletteAliasMap());
            return {
                query: rawQuery,
                parsedKind: parsed.kind,
                categoryId:
                    parsed.kind === 'category' ? parsed.categoryId : undefined,
                results,
                statuses,
                workspaceGeneration,
                loading,
            };
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        ensureWarm,
        searchSource,
        searchOnce,
        refreshSources,
        retrySource,
        getResource,
        hydratePreview,
        dispose: () => {
            disposed = true;
            warmAbortController.abort();
            queryAbortController.abort();
            if (debounceTimer) clearTimeout(debounceTimer);
            unsubWorkspace();
            unsubRegistry();
            unsubGate();
            unsubDashboard();
            disposeBoundSources();
            listeners.clear();
            clearResultsSync();
        },
    };
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('Palette operation aborted');
    error.name = 'AbortError';
    throw error;
}

function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return operation;
    if (signal.aborted) {
        return Promise.reject(createAbortError());
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(createAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        operation.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            }
        );
    });
}

function createAbortError(): Error {
    const error = new Error('Palette operation aborted');
    error.name = 'AbortError';
    return error;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

function commandToResult(command: RegisteredPaletteCommand): PaletteResult {
    return {
        key: `command:${command.id}`,
        sourceId: 'command',
        categoryId: 'command',
        recordId: command.id,
        title: command.label,
        subtitle: command.description,
        icon: command.icon,
        primaryAction: {
            id: `command:${command.id}`,
            label: command.label,
            icon: command.icon,
            closeOnSuccess: command.closeOnSuccess,
            target: {
                kind: 'command',
                commandId: command.id,
                expectedPluginGeneration: command.pluginGeneration,
            },
        },
        secondaryActions: [],
        metadata: {},
    };
}
