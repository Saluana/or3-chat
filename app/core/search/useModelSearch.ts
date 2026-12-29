import { policyNumber } from '../../../shared/config/operator-policy';
import { modelNickname, type WorkspaceModelChoices } from '~~/shared/ai/workspace-models';
import { getContextLength, modelSearchText } from '~/utils/modelCatalog';
/**
 * @module app/core/search/useModelSearch
 *
 * Purpose:
 * Vue composable that provides client-side full-text search over the
 * OpenRouter model catalog using Orama. Builds an index on first use and
 * rebuilds automatically when the model list changes.
 *
 * Behavior:
 * - Creates an Orama index covering id, slug, name, description, context
 *   length, and modalities
 * - Debounces query input at ~120 ms to avoid excessive re-indexing
 * - Falls back to substring search if Orama returns empty results or errors
 * - Uses a token-based race guard to drop stale search results
 *
 * Constraints:
 * - Client-only (`process.client` guard on index build)
 * - Orama is dynamically imported to keep it off the critical path
 * - Each catalog owns its index and pending searches
 * - Index is rebuilt when the catalog array or its length changes; rebuild() forces a refresh
 *
 * Non-goals:
 * - Does not handle model fetching (see core/auth/models-service)
 * - Does not provide server-side search
 *
 * @see core/search/orama for the Orama wrapper utilities
 * @see core/auth/models-service for the model catalog source
 */
import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { OpenRouterModel } from '~/core/auth/models-service';
import {
    createDb,
    buildIndex as buildOramaIndex,
    searchWithIndex,
} from '~/core/search/orama';

// Simple Orama-based search composable for the model catalog.
// Builds an index client-side and performs search across id, slug, name, description, modalities.
// Debounced query for responsiveness.

interface ModelDoc {
    id: string;
    slug: string;
    name: string;
    description: string;
}

function modelSearchPageSize(): number {
    return policyNumber('workspaceDefaults.search.modelSearchPageSize', 100);
}

// Literal and indexed searches need the same capabilities. Orama only
// tokenizes string fields, and requires all terms in one field at threshold 0.
function searchableText(model: OpenRouterModel): string {
    return [
        modelSearchText(model),
        ...(model.architecture?.input_modalities ?? []),
        ...(model.architecture?.output_modalities ?? []),
        getContextLength(model) || '',
    ].join(' ').toLowerCase().normalize();
}

// Orama instance type (opaque to avoid @orama/orama type dependency)
type OramaInstance = Record<string, unknown>;

async function buildIndex(
    models: OpenRouterModel[]
): Promise<OramaInstance | null> {
    const db = (await createDb({
        id: 'string',
        slug: 'string',
        name: 'string',
        description: 'string',
    })) as OramaInstance | null;
    if (!db) return null;
    const docs: ModelDoc[] = models.map((m) => ({
        id: m.id,
        slug: m.canonical_slug || m.id,
        name: m.name || '',
        description: searchableText(m),
    }));
    await buildOramaIndex(db, docs);
    return db;
}

/**
 * Purpose:
 * Provide a reactive, client-side search experience over the OpenRouter model list.
 *
 * Behavior:
 * - Builds an Orama index when a query needs full-text matching
 * - Debounces queries and maps hits back to `OpenRouterModel` objects
 * - Falls back to substring search when Orama fails or returns empty results
 *
 * Constraints:
 * - Client-only indexing
 * - Index and search lifetimes belong to the calling catalog
 */
export function useModelSearch(models: Ref<OpenRouterModel[]>, nicknames?: Ref<WorkspaceModelChoices['nicknames']>) {
    const query = ref('');
    const results = ref<OpenRouterModel[]>([]);
    const ready = ref(false);
    const busy = ref(false);
    const searching = ref(false);
    let currentDb: OramaInstance | null = null;
    let lastIndexedCount = -1;
    let lastIndexedCatalog: OpenRouterModel[] | null = null;
    let lastQueryToken = 0;
    let disposed = false;
    // Unmount may run while an index/search promise is pending.
    const isDisposed = (): boolean => disposed;
    let indexBuild: Promise<void> | null = null;
    const idToModel = computed<Record<string, OpenRouterModel>>(() => Object.fromEntries(models.value.map(model => [model.id, model])));

    function matchesCatalog(catalog: OpenRouterModel[] | null, count: number) {
        return models.value === catalog && models.value.length === count;
    }

    async function ensureIndex() {
        if (!process.client || isDisposed()) return;
        if (indexBuild) return await indexBuild;
        if (matchesCatalog(lastIndexedCatalog, lastIndexedCount)) return;
        indexBuild = (async () => {
            busy.value = true;
            try {
                while (!isDisposed() && !matchesCatalog(lastIndexedCatalog, lastIndexedCount)) {
                    const catalog = models.value;
                    const snapshot = catalog.slice();
                    let db: OramaInstance | null = null;
                    try { db = await buildIndex(snapshot); }
                    catch (error) { console.warn('[useModelSearch] Using substring search; index unavailable:', error); }
                    if (isDisposed()) return;
                    if (!matchesCatalog(catalog, snapshot.length)) continue;
                    currentDb = db;
                    lastIndexedCount = snapshot.length;
                    lastIndexedCatalog = catalog;
                }
            } finally { busy.value = false; }
        })();
        try { await indexBuild; }
        finally { indexBuild = null; }
    }

    const fallbackSearch = (raw: string) => {
        const terms = raw.toLowerCase().split(/\s+/).filter(Boolean);
        const limit = modelSearchPageSize();
        const matches: OpenRouterModel[] = [];
        for (const model of models.value) {
            const text = [searchableText(model), modelNickname(nicknames?.value, model.id)?.toLowerCase().normalize()].join(' ');
            if (terms.every(term => text.includes(term))) matches.push(model);
            if (matches.length >= limit) break;
        }
        return matches;
    };
    async function runSearch(token: number) {
        if (isDisposed() || token !== lastQueryToken) return;
        searching.value = true;
        try {
            await resolveQuery(token);
        } finally {
            if (!isDisposed() && token === lastQueryToken) {
                // Search readiness only describes this snapshot, even when
                // providers have not published the first catalog yet.
                ready.value = true;
                searching.value = false;
            }
        }
    }

    async function resolveQuery(token: number) {
        const raw = query.value.trim().normalize();
        if (!raw) {
            results.value = models.value;
            return;
        }
        // Model identifiers use punctuation where display names use spaces.
        // Prefer those literal names/IDs before broad full-text description
        // matches consume the result limit and bury the requested model.
        const normalizeName = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        const nameQuery = normalizeName(raw);
        const literalName = raw.toLowerCase();
        // Exact names first, then names starting with the query, then the
        // rest, each in catalog order; "Provider: " and "provider/" prefixes
        // are optional, so "gpt-6 luna" lists GPT-6 Luna before GPT-6 Luna Pro.
        const nameRank = (model: OpenRouterModel) => {
            let rank = 3;
            for (const field of [model.id, model.canonical_slug ?? '', model.name, modelNickname(nicknames?.value, model.id) ?? '']) {
                const value = field.normalize();
                for (const form of [value, value.slice(value.lastIndexOf('/') + 1), value.slice(value.indexOf(': ') + 1)]) {
                    const name = normalizeName(form);
                    if (name === nameQuery) {
                        // Keep punctuation significant for exact names like "Fast+".
                        if (form.trim().toLowerCase() === literalName) return -1;
                        rank = 0;
                    } else if (name.startsWith(nameQuery)) rank = Math.min(rank, 1);
                    else if (name.includes(nameQuery)) rank = Math.min(rank, 2);
                }
            }
            return rank;
        };
        const named = nameQuery ? models.value.map((model) => ({ model, rank: nameRank(model) }))
            .filter((entry) => entry.rank < 3).sort((a, b) => a.rank - b.rank).map((entry) => entry.model) : [];
        if (named.length) {
            results.value = named.slice(0, modelSearchPageSize());
            return;
        }
        const literal = fallbackSearch(raw);
        // Literal matches already win over full-text matches. Only build the
        // index when the query actually needs tokenized description search.
        // The default tokenizer drops non-Latin words. A missing nickname
        // in "東京 audio" must not turn into a search for just "audio".
        if (literal.length || /[^\x00-\x7f\p{Script=Latin}]/u.test(raw)) {
            results.value = literal;
            return;
        }
        await ensureIndex();
        if (isDisposed() || token !== lastQueryToken) return;
        if (!currentDb) {
            results.value = literal;
            return;
        }
        try {
            const r = await searchWithIndex(
                currentDb, raw, modelSearchPageSize(),
                { threshold: 0 }
            );
            if (isDisposed() || token !== lastQueryToken) return;
            const hits = (Array.isArray(r.hits) ? r.hits : []) as Array<{
                document?: { id?: string };
                id?: string;
            }>;
            const mapped = hits
                .map((h) => {
                    const doc = h.document || h; // support differing shapes
                    const docId = doc.id;
                    return docId ? idToModel.value[docId] : undefined;
                })
                .filter(
                    (m: OpenRouterModel | undefined): m is OpenRouterModel =>
                        !!m
                );
            results.value = mapped;
        } catch (err) {
            if (isDisposed() || token !== lastQueryToken) return;
            results.value = literal;
            console.warn(
                '[useModelSearch] Fallback substring search used:',
                err
            );
        }
    }

    watch([models, () => models.value.length, () => nicknames?.value], () => {
        // Never retain matches across a catalog or policy replacement.
        results.value = [];
        const token = ++lastQueryToken;
        void runSearch(token);
    }, { immediate: true });

    let searchTimeout: ReturnType<typeof setTimeout> | undefined;
    watch(query, () => {
        const token = ++lastQueryToken;
        searching.value = true;
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
            void runSearch(token);
        }, 120);
    }, { flush: 'sync' });
    onScopeDispose(() => { disposed = true; lastQueryToken++; clearTimeout(searchTimeout); });

    return { query, results, ready, busy, searching, rebuild: async () => { lastIndexedCatalog = null; await ensureIndex(); } };
}

export default useModelSearch;
