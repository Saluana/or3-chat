import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { getKvRecordByName, setKvByName } from '~/db/kv';
/**
 * @module composables/chat/useModelStore
 *
 * **Purpose**
 * Manages the OpenRouter model catalog with local caching, favorites, and search/filter.
 * Fetches models from OpenRouter API, caches in Dexie KV for 48h TTL, and provides
 * reactive state for UI consumption. Supports favorite models persistence.
 *
 * **Responsibilities**
 * - Fetch model catalog from OpenRouter API or models-service
 * - Cache catalog in Dexie KV with TTL (48h default)
 * - Load favorites from KV and persist changes
 * - Provide reactive search query and filters (input/output, context, price, parameters)
 * - Dedupe parallel fetch requests via in-flight promise
 *
 * **Non-responsibilities**
 * - Does NOT send API requests directly (delegates to models-service)
 * - Does NOT manage API keys (see auth/models-service)
 * - Does NOT apply model selection to chat (see useAi.ts)
 * - Does NOT validate model availability (caller should check catalog)
 *
 * **Singleton State Pattern**
 * - Module-scoped refs (`catalog`, `favoriteModels`, `searchQuery`, `filters`) ensure all callers share state
 * - Previously, each invocation created new refs, so favoriting in modal didn't propagate to chat input
 * - State persists across component mount/unmount (session lifetime)
 * - Catalog and favorites are persisted to KV (survive page reload)
 *
 * **Caching Strategy**
 * - Catalog cached in KV with key `MODELS_CATALOG` (TTL: 48h)
 * - `fetchModels({ force: true })` bypasses cache and fetches fresh
 * - `fetchModels({ ttlMs })` uses custom TTL for cache freshness check
 * - In-flight promise dedupes parallel fetches (singleton pattern)
 *
 * **Favorites Persistence**
 * - Favorites stored in KV with key `FAVORITE_MODELS`
 * - Updated via `addFavorite(model)` / `removeFavorite(modelId)`
 * - Validated against Zod schema on load
 *
 * **Performance**
 * - In-memory catalog typically 200-500 models (5-50KB JSON)
 * - Search/filter operations are client-side (no backend queries)
 * - Lazy-load: catalog not fetched until first access
 * - Stale-while-revalidate: shows cached data immediately, fetches fresh in background
 *
 * **Error Handling**
 * - Fetch errors logged but do not throw (returns cached or empty array)
 * - KV read errors logged and fall back to empty state
 * - Write errors should propagate (caller handles)
 */

import { kv } from '~/db';
import { getWorkspaceGeneration, getDb, type Or3DB } from '~/db/client';
import { ref } from 'vue';
import {
    CATALOG_MAX_STALE_MS, CATALOG_TTL_MS, LEGACY_CATALOG, modelCatalogIdentity,
} from '~/core/auth/catalog-identity';

import modelsService, {
    type OpenRouterModel,
    type PriceBucket,
    type ModelCatalogResult,
    type CatalogProvenance,
    type PlatformCatalogStatus,
} from '~/core/auth/models-service';

import { isOpenAiModel } from '~~/shared/openai/models';
import { openRouterModelSchema, openRouterModelListSchema } from '~~/shared/openrouter/types';
import { openRouterCatalogLookupId } from '~~/shared/openrouter/selection';
import type { ContextModelMetadata } from '~~/shared/chat/context-budget';
import { canAdmitTurnModel } from '~/utils/chat/turn-model';

// Module-level in-flight promise for deduping parallel fetches across composable instances
let inFlight: Promise<OpenRouterModel[]> | null = null;
// Retain the latest existing request identity after settlement. A delayed
// cache read must not regain ownership when inFlight becomes null again.
let latestCatalogRequest: Promise<OpenRouterModel[]> | null = null;
// Request identity alone cannot detect completion of the same owner while
// a cache read is held. Capture live publication too before awaiting KV.
let catalogPublication = 0;
let inFlightForced = false;
let remainingModelsInFlight: Promise<void> | null = null;
type Platform = 'openai' | 'openrouter';
type CatalogOrigins = Partial<Record<Platform, CatalogProvenance>>;
let catalogOrigins: CatalogOrigins = {};
const modelPlatform = (id: string): Platform => isOpenAiModel(id) ? 'openai' : 'openrouter';
const cachedOrigin = (id: string, fetchedAt: number | null): CatalogProvenance => ({ source: `${modelPlatform(id)}-cache`, fetchedAt });

function oldestFetch(list: OpenRouterModel[], origins: CatalogOrigins): number | null {
    const dates = [...new Set(list.map(model => modelPlatform(model.id)))].map(platform => origins[platform]?.fetchedAt ?? null);
    return dates.length && dates.every((date): date is number => date !== null) ? Math.min(...dates) : null;
}

export type ContextModelReadiness =
    | { ok: false; code: 'model_metadata_unavailable' }
    | { ok: true; selectedModelId: string; modelId: string; source: ModelCatalogResult['source'];
        fetchedAt: number | null; metadata: ContextModelMetadata; model: OpenRouterModel };

/** Decode the existing cache key; legacy lists retain unknown fetch provenance. */
async function decodeCatalog(raw: string, identity: ReturnType<typeof modelCatalogIdentity>):
    Promise<(Pick<ModelCatalogResult, 'data' | 'fetchedAt'> & { origins: CatalogOrigins }) | null> {
    const parsed: unknown = JSON.parse(raw);
    const envelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown> : null;
    if (envelope && envelope.version !== 1) return null;
    if (envelope?.owner !== undefined ? envelope.owner !== await identity.persistent() : !identity.legacy) return null;
    const validated = openRouterModelListSchema.safeParse(envelope ? envelope.data : parsed);
    if (!validated.success) return null;
    const timestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
    const saved = envelope?.origins as CatalogOrigins | undefined;
    const origins: CatalogOrigins = {};
    for (const model of validated.data) {
        const platform = modelPlatform(model.id);
        // Rehydrated metadata is cached, even when originally fetched live.
        origins[platform] = cachedOrigin(model.id, timestamp(saved?.[platform]?.fetchedAt ?? envelope?.fetchedAt));
    }
    return { data: validated.data, fetchedAt: oldestFetch(validated.data, origins), origins };
}

/** Cancel one waiter promptly without canceling the catalog refresh shared by other callers. */
function waitForCatalog<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Model preparation canceled.', 'AbortError')); };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        void pending.then((value) => {
            signal.removeEventListener('abort', abort); resolve(value);
        }, (error: unknown) => {
            signal.removeEventListener('abort', abort); reject(error);
        });
    });
}

export const MODELS_CACHE_KEY = 'MODELS_CATALOG';
export const MODELS_TTL_MS = CATALOG_TTL_MS;

// A guarded write the workspace left behind is refused on purpose, not a failure.
const isCancelled = (e: unknown) => (e as { rpcCode?: unknown } | null)?.rpcCode === 'cancelled';

function canUseDexie() {
    try {
        return (
            typeof window !== 'undefined' && typeof indexedDB !== 'undefined'
        );
    } catch {
        return false;
    }
}

// --- Singleton reactive state (shared across all composable callers) ---
// These are intentionally hoisted so that different components (e.g. SettingsModal
// and ChatInputDropper) mutate the SAME refs. Previously, each invocation of
// useModelStore() created new refs, so favoriting a model in the modal did not
// propagate to the chat input until a full reload re-hydrated from KV.
const favoriteModels = ref<OpenRouterModel[]>([]);
const recentModelIds = ref<string[]>([]);
let recentWrites = Promise.resolve();
let recentRevision = 0;
const catalog = ref<OpenRouterModel[]>([]);
const platformStatus = ref<Partial<Record<'openai' | 'openrouter', PlatformCatalogStatus>>>({});
const searchQuery = ref('');
const filters = ref<{
    input?: string[];
    output?: string[];
    minContext?: number;
    parameters?: string[];
    price?: PriceBucket;
}>({});
// Reactive timestamp (ms) of when catalog was last loaded into memory
const lastLoadedAt = ref<number | undefined>(undefined);

let favoriteRevision = 0;
let favoriteWrites = Promise.resolve();
let stopWorkspace: (() => void) | undefined;
let catalogOwner: string | undefined;
function claimCatalog() {
    const identity = modelCatalogIdentity();
    if (catalogOwner && catalogOwner !== identity.memory) resetCatalog();
    catalogOwner = identity.memory;
    return identity;
}

function resetCatalog() {
    catalogOwner = undefined;
    catalogPublication++;
    latestCatalogRequest = null;
    inFlight = null;
    inFlightForced = false;
    remainingModelsInFlight = null;
    catalog.value = [];
    platformStatus.value = {};
    lastLoadedAt.value = undefined;
    catalogOrigins = {};
}
function resetMemory() {
    resetCatalog();
    favoriteModels.value = [];
    favoriteRevision++;
    favoriteWrites = Promise.resolve();
    recentModelIds.value = [];
    recentRevision++;
    recentWrites = Promise.resolve();
}
if (import.meta.hot) import.meta.hot.dispose(() => { stopWorkspace?.(); resetMemory(); });

export function useModelStore() {
    if (typeof window !== 'undefined' && !stopWorkspace) {
        stopWorkspace = subscribePrivateCacheReset(resetMemory);
    }
    function isFresh(ts: number | undefined, ttl: number) {
        if (!ts) return false;
        const age = Date.now() - ts;
        return age >= 0 && age < ttl;
    }

    async function loadFromDexie(
        ttl: number
    ): Promise<OpenRouterModel[] | null> {
        if (!canUseDexie()) return null;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const identity = claimCatalog();
        const current = () => db === getDb() && generation === getWorkspaceGeneration() &&
            identity.memory === modelCatalogIdentity().memory;
        // A cache-only reader can arrive after publication but before the
        // asynchronous KV write. Keep the same fresh result as fetchModels.
        if (catalog.value.length && isFresh(lastLoadedAt.value, ttl)) return catalog.value;
        const requestOwner = latestCatalogRequest;
        const publication = catalogPublication;
        try {
            const rec = await kv.get(MODELS_CACHE_KEY, db);
            if (!current()) return null;
            if (requestOwner !== latestCatalogRequest || publication !== catalogPublication) return inFlight ?? catalog.value;
            if (!rec) return null;
            // rec.updated_at is seconds in Kv schema; convert to ms
            const updatedAtMs = rec.updated_at
                ? rec.updated_at * 1000
                : undefined;
            if (!updatedAtMs || !isFresh(updatedAtMs, ttl)) {
                if (import.meta.dev)
                    console.debug(
                        '[models-cache] dexie record stale or missing timestamp',
                        {
                            updatedAtMs,
                            ttl,
                        }
                    );
                return null;
            }
            const raw = rec.value;
            if (!raw || typeof raw !== 'string') return null;
            try {
                const validated = await decodeCatalog(raw, identity);
                if (!current()) return null;
                if (requestOwner !== latestCatalogRequest || publication !== catalogPublication) return inFlight ?? catalog.value;
                if (!validated || Object.values(validated.origins).some(origin => origin.fetchedAt !== null && !isFresh(origin.fetchedAt, ttl))) return null;
                catalog.value = validated.data;
                lastLoadedAt.value = validated.fetchedAt ?? updatedAtMs;
                catalogOrigins = validated.origins;
                if (import.meta.dev)
                    console.debug(
                        '[models-cache] dexie hit — hydrated catalog from cache',
                        {
                            updatedAtMs,
                            count: validated.data.length,
                        }
                    );
                return validated.data;
            } catch (parseErr) {
                console.warn(
                    '[models-cache] JSON parse failed; deleting corrupt record',
                    parseErr
                );
                // best-effort cleanup
                try {
                    await kv.delete(MODELS_CACHE_KEY, db, { isValid: current });
                } catch {
                    /* intentionally empty */
                }
                return null;
            }
        } catch (e) {
            console.warn('[models-cache] Dexie load failed', e);
            return null;
        }
    }

    async function saveToDexie(list: OpenRouterModel[], origins: CatalogOrigins, db: Or3DB, isValid: () => boolean) {
        if (!canUseDexie()) return;
        try {
            const identity = modelCatalogIdentity();
            if (!identity.durable) return;
            const owner = await identity.persistent();
            if (!isValid()) return;
            await kv.set(MODELS_CACHE_KEY, JSON.stringify({ version: 1, owner, data: list, fetchedAt: oldestFetch(list, origins), origins }), db, { isValid });
            if (list.length && isValid() && modelCatalogIdentity().legacy) {
                try { localStorage.removeItem(LEGACY_CATALOG); } catch { /* best effort migration */ }
            }
            if (import.meta.dev)
                console.debug('[models-cache] saved catalog to Dexie', {
                    count: list.length,
                });
        } catch (e) {
            if (!isCancelled(e)) console.warn('[models-cache] Dexie save failed', e);
        }
    }

    async function invalidate() {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const current = () => db === getDb() && generation === getWorkspaceGeneration();
        resetCatalog();
        recentModelIds.value = [];
        recentRevision++;
        if (!canUseDexie()) return;
        try {
            await kv.delete(MODELS_CACHE_KEY, db, { isValid: current });
            if (import.meta.dev)
                console.debug('[models-cache] Dexie record deleted');
        } catch (e) {
            if (!isCancelled(e)) console.warn('[models-cache] Dexie delete failed', e);
        }
    }

    async function fetchModels(opts?: { force?: boolean; ttlMs?: number }): Promise<OpenRouterModel[]> {
        const ttl = opts?.ttlMs ?? MODELS_TTL_MS;
        const db = getDb();
        const workspaceGeneration = getWorkspaceGeneration();
        const identity = claimCatalog();
        const current = () => db === getDb() && workspaceGeneration === getWorkspaceGeneration() &&
            identity.memory === modelCatalogIdentity().memory;

        // Memory fast-path
        if (
            !opts?.force &&
            catalog.value.length &&
            isFresh(lastLoadedAt.value, ttl)
        ) {
            if (import.meta.dev)
                console.debug(
                    '[models-cache] memory hit — returning in-memory catalog',
                    {
                        lastLoadedAt: lastLoadedAt.value,
                        count: catalog.value.length,
                    }
                );
            return catalog.value;
        }

        // Try Dexie if available and not forced
        if (!opts?.force) {
            const dexieHit = await loadFromDexie(ttl);
            if (!current()) return [];
            if (dexieHit) return dexieHit;
            if (import.meta.dev)
                console.debug(
                    '[models-cache] no fresh Dexie hit; proceeding to network fetch'
                );
        }

        // Dedupe in-flight network requests
        if (inFlight) {
            if (!opts?.force || inFlightForced) return inFlight;
            // A forced refresh must not inherit a normal service cache hit.
            // Wait for that owner, then coalesce one genuinely forced refresh.
            await inFlight.catch(() => undefined);
            return current() ? fetchModels(opts) : [];
        }

        // Capture the last published rows before this refresh can replace them.
        // They belong to the current workspace/connection, even if its cache write is still pending.
        const previousCatalog = catalog.value;
        const previousOrigins = catalogOrigins;
        const fetchPromise = (async () => {
            const ownsRequest = () => current() && latestCatalogRequest === pending;
            if (import.meta.dev) {
                console.info('[models-cache] loading model catalog');
            }
            try {
                const origins: CatalogOrigins = {};
                // Only consult the stale snapshot when a provider actually failed.
                // Never resurrect a disconnected provider or extend its timestamp.
                let stale: ReturnType<typeof decodeCatalog> | undefined;
                const fallback = async (platform: Platform): Promise<ModelCatalogResult | undefined> => {
                    if (!ownsRequest()) return;
                    const previousOrigin = previousOrigins[platform];
                    if (previousOrigin?.fetchedAt != null && isFresh(previousOrigin.fetchedAt, CATALOG_MAX_STALE_MS)) {
                        const data = previousCatalog.filter(row => modelPlatform(row.id) === platform);
                        if (data.length) return { ...cachedOrigin(data[0]!.id, previousOrigin.fetchedAt), data, stale: true };
                    }
                    if (!canUseDexie()) return;
                    stale ??= (async () => {
                        const record = await kv.get(MODELS_CACHE_KEY, db);
                        if (!record?.updated_at || !isFresh(record.updated_at * 1000, CATALOG_MAX_STALE_MS) ||
                            typeof record.value !== 'string' || !ownsRequest()) return null;
                        return decodeCatalog(record.value, identity);
                    })().catch(() => null);
                    const saved = await stale;
                    const origin = saved?.origins[platform];
                    if (!saved || !origin || !ownsRequest() ||
                        (origin.fetchedAt !== null && !isFresh(origin.fetchedAt, CATALOG_MAX_STALE_MS))) return;
                    const data = saved.data.filter(row => modelPlatform(row.id) === platform);
                    if (data.length) return { ...origin, data, stale: true };
                };
                const result = await modelsService.fetchModelCatalog({ ...opts, ttlMs: ttl, fallback, onPlatformStatus(platform, status, provenance) {
                    if (provenance) origins[platform] = { source: provenance.source, fetchedAt: provenance.fetchedAt };
                    queueMicrotask(() => {
                        if (ownsRequest())
                            platformStatus.value = { ...platformStatus.value, [platform]: status };
                    });
                } });
                if (!ownsRequest()) return current() ? catalog.value : [];
                const list = result.data;
                catalogPublication += 1;
                catalog.value = list;
                for (const model of list) origins[modelPlatform(model.id)] ??= { source: result.source, fetchedAt: result.fetchedAt };
                catalogOrigins = { ...origins };
                lastLoadedAt.value = oldestFetch(list, catalogOrigins) ?? undefined;
                if (import.meta.dev) {
                    console.info('[models-cache] catalog loaded', {
                        source: result.source, fetchedAt: result.fetchedAt,
                    });
                }
                // persist async (don't block response)
                if (!result.openAiPending && !result.openRouterPending) void saveToDexie(list, catalogOrigins, db, ownsRequest).catch(() => {});
                if (result.openAiPending || result.openRouterPending) remainingModelsInFlight = (result.openAiPending ?? result.openRouterPending)!.then(models => {
                    if (!ownsRequest()) return;
                    const merged = [...list, ...models];
                    catalogPublication += 1;
                    catalog.value = merged;
                    catalogOrigins = { ...origins };
                    lastLoadedAt.value = oldestFetch(merged, catalogOrigins) ?? undefined;
                    void saveToDexie(merged, catalogOrigins, db, ownsRequest).catch(() => {});
                });
                return list;
            } catch (err) {
                if (!ownsRequest()) return [];
                console.warn('[models-cache] network fetch failed', err);
                throw err;
            }
        })();

        const pending = fetchPromise.finally(() => {
            if (inFlight === pending) { inFlight = null; inFlightForced = false; }
        });
        inFlight = pending;
        latestCatalogRequest = pending;
        inFlightForced = opts?.force === true;
        return pending;
    }

    function resolveKnownModel(selectedModelId: string) {
        const id = openRouterCatalogLookupId(selectedModelId);
        const find = (field: 'id' | 'canonical_slug') => [
            { model: catalog.value.find((entry) => entry[field] === id), fromCatalog: true },
            { model: favoriteModels.value.find((entry) => entry[field] === id), fromCatalog: false },
        ];
        const exact = find('id');
        const candidates = exact.some((candidate) => candidate.model) ? exact : find('canonical_slug');
        const admitted = candidates.find((candidate) => canAdmitTurnModel(candidate.model));
        return { model: (admitted ?? candidates.find((candidate) => candidate.model))?.model, admitted };
    }

    /** Capture validated catalog facts. This prepares metadata only, never a chat turn. */
    async function resolveContextModel(selectedModelId: string, opts?: { signal?: AbortSignal; onCatalogWait?: () => void }): Promise<ContextModelReadiness> {
        const signal = opts?.signal;
        const identity = claimCatalog();
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const checkCanceled = () => {
            if (signal?.aborted || db !== getDb() || generation !== getWorkspaceGeneration() || identity.memory !== modelCatalogIdentity().memory)
                throw new DOMException('Model preparation canceled.', 'AbortError');
        };
        checkCanceled();
        const lookup = (): Extract<ContextModelReadiness, { ok: true }> | undefined => {
            const candidate = resolveKnownModel(selectedModelId).admitted;
            if (!candidate?.model) return;
            const model = candidate.model;
            const metadata = Object.freeze({ context_length: model.context_length,
                architecture: model.architecture ? Object.freeze({
                    input_modalities: Object.freeze([...(model.architecture.input_modalities ?? [])]),
                    output_modalities: Object.freeze([...(model.architecture.output_modalities ?? [])]),
                    tokenizer: model.architecture.tokenizer,
                }) : undefined,
                top_provider: model.top_provider ? Object.freeze({ context_length: model.top_provider.context_length,
                    max_completion_tokens: model.top_provider.max_completion_tokens }) : undefined });
            return Object.freeze({ ok: true, selectedModelId, modelId: model.id, model,
                ...(candidate.fromCatalog ? catalogOrigins[modelPlatform(model.id)] ?? cachedOrigin(model.id, null) : cachedOrigin(model.id, null)), metadata });
        };
        let known = lookup();
        if (known) return known;
        try {
            opts?.onCatalogWait?.();
            // Workspace changes clear memory. A send must also restore saved
            // model metadata when the picker has not mounted again yet.
            await waitForCatalog(getFavoriteModels(), signal);
            checkCanceled(); known = lookup();
            if (known) return known;
            await waitForCatalog(fetchModels(), signal);
            checkCanceled(); known = lookup();
            if (known) return known;
            if (remainingModelsInFlight) await waitForCatalog(remainingModelsInFlight, signal);
            checkCanceled(); known = lookup();
            if (known) return known;
            await waitForCatalog(fetchModels({ force: true }), signal);
            checkCanceled(); known = lookup();
            if (known) return known;
            if (remainingModelsInFlight) await waitForCatalog(remainingModelsInFlight, signal);
        } catch {
            checkCanceled();
            // Failed refresh can still leave valid last-known metadata.
        }
        checkCanceled();
        return lookup() ?? { ok: false, code: 'model_metadata_unavailable' };
    }

    // Each tab queues its own local writes independently.
    // Read strictly and merge again if the saved revision changed in a hook.
    async function updateModelList<T>(key: string, db: Or3DB, current: () => boolean, merge: (raw: string) => T[]) {
        for (let attempt = 1; attempt <= 3 && current(); attempt++) {
            const { row, revision } = await getKvRecordByName(key, db);
            if (!current()) return;
            const next = merge(row?.value ?? '[]');
            try {
                await setKvByName(key, JSON.stringify(next), db, { isValid: current, ifClock: revision });
                return next;
            } catch (error) {
                if (attempt === 3 || !(error instanceof Error && 'rpcCode' in error && error.rpcCode === 'conflict')) throw error;
            }
        }
    }

    function parseFavorites(raw: string) {
        const rows: unknown = JSON.parse(raw);
        if (!Array.isArray(rows)) throw new Error('Invalid favorite model list');
        return rows.flatMap(row => {
            const parsed = openRouterModelSchema.safeParse(row);
            return parsed.success ? [parsed.data] : [];
        });
    }

    function persistFavorites(update: (models: OpenRouterModel[]) => OpenRouterModel[]): Promise<void> {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        favoriteRevision++;
        const current = () => db === getDb() && generation === getWorkspaceGeneration();
        const write = favoriteWrites.then(async () => {
            const next = await updateModelList('favorite_models', db, current, raw => update(parseFavorites(raw)));
            if (next && current()) favoriteModels.value = next;
        });
        favoriteWrites = write.catch(error => { console.warn('[useModelStore] persist favorites failed', error); });
        return favoriteWrites;
    }

    async function addFavoriteModel(model: OpenRouterModel) {
        await persistFavorites(rows => rows.some(row => row.id === model.id) ? rows : [...rows, model]);
    }

    async function removeFavoriteModel(model: OpenRouterModel) {
        await persistFavorites(rows => rows.filter(row => row.id !== model.id));
    }

    async function clearFavoriteModels() {
        await persistFavorites(() => []);
    }

    async function getFavoriteModels() {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const revision = favoriteRevision;
        const current = () => db === getDb() && generation === getWorkspaceGeneration() && revision === favoriteRevision;
        try {
            await favoriteWrites;
            if (!current()) return favoriteModels.value;
            const rows = parseFavorites((await kv.get('favorite_models', db))?.value ?? '[]');
            if (current()) favoriteModels.value = rows;
        } catch {
            // A failed read says nothing about the saved choices.
        }
        return favoriteModels.value;
    }

    function parseRecentModels(raw: string) {
        try {
            const ids: unknown = JSON.parse(raw);
            return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(0, 20) : [];
        } catch { return []; }
    }

    async function loadRecentModels() {
        const db = getDb(); const generation = getWorkspaceGeneration();
        const revision = recentRevision;
        const result = await getKvRecordByName('RECENT_MODELS', db);
        if (db !== getDb() || generation !== getWorkspaceGeneration() || revision !== recentRevision) return;
        recentModelIds.value = parseRecentModels(result.row?.value ?? '[]');
    }
    function recordRecentModel(id: string) {
        const db = getDb(); const generation = getWorkspaceGeneration();
        const isCurrent = () => db === getDb() && generation === getWorkspaceGeneration();
        recentWrites = recentWrites.catch(() => {}).then(async () => {
            const route = openRouterCatalogLookupId(id);
            const next = await updateModelList('RECENT_MODELS', db, isCurrent, raw =>
                [route, ...parseRecentModels(raw).filter(value => value !== route)].slice(0, 20));
            if (!next || !isCurrent()) return;
            recentRevision++;
            recentModelIds.value = next;
        });
        return recentWrites;
    }
    // Convenience wrapper to force network refresh
    async function refreshModels() {
        return fetchModels({ force: true });
    }

    /**
     * The picker publishes the first platform that answers. Callers that choose
     * or list models must also wait for the slower platform, or they would treat
     * a partial catalog as complete and substitute another model.
     */
    async function ensureCompleteCatalog(opts?: { ttlMs?: number }): Promise<OpenRouterModel[]> {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const identity = claimCatalog();
        if (!catalog.value.length || (lastLoadedAt.value !== undefined &&
            !isFresh(lastLoadedAt.value, opts?.ttlMs ?? MODELS_TTL_MS))) await fetchModels(opts);
        const current = () => db === getDb() && generation === getWorkspaceGeneration() &&
            identity.memory === modelCatalogIdentity().memory;
        // A replacement request owns the catalog before either platform
        // answers. Follow that request (including failures), then its sibling.
        if (!current()) return [];
        let owner = latestCatalogRequest;
        if (inFlight) await inFlight;
        while (current()) {
            if (owner !== latestCatalogRequest) {
                owner = latestCatalogRequest;
                await owner;
                continue;
            }
            if (remainingModelsInFlight) await remainingModelsInFlight;
            if (owner === latestCatalogRequest) break;
        }
        return current() ? catalog.value : [];
    }

    return {
        favoriteModels,
        catalog,
        platformStatus,
        recentModelIds, loadRecentModels, recordRecentModel,
        searchQuery,
        filters,
        fetchModels,
        loadCachedModels: () => loadFromDexie(MODELS_TTL_MS),
        resolveContextModel,
        resolveKnownModel,
        refreshModels,
        ensureCompleteCatalog,
        invalidate,
        getFavoriteModels,
        addFavoriteModel,
        removeFavoriteModel,
        clearFavoriteModels,
        lastLoadedAt,
    };
}
