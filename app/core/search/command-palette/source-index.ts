import {
    createDb,
    insertDocumentsBatched,
    removeDoc,
    searchWithIndex,
} from '~/core/search/orama';
import { ResourceChunkTracker, resourceToIndexDocuments } from './chunker';
import { groupHitsByResource, resourceToResult } from './group-hits';
import { buildEscapedSnippet } from './snippets';
import {
    PALETTE_INSERT_BATCH_SIZE,
    PALETTE_ORAMA_LIMIT,
    type PaletteIndexDocument,
    type PaletteResource,
    type PaletteResult,
} from './types';

const SCOPED_PAGES_PER_RETRY = 32;

const PALETTE_SCHEMA = {
    // Orama retains the complete chunk for snippets and distinct hits. Only
    // searchable fields and the exact membership filter need indexes.
    resourceKey: 'enum',
    title: 'string',
    subtitle: 'string',
    keywords: 'string',
    body: 'string',
} as const;

export interface PaletteSourceIndexSearchOptions {
    term: string;
    limit?: number;
    forceFallback?: boolean;
    signal?: AbortSignal;
    /** Apply scope/project membership before consuming a result slot. */
    accepts?: (resource: PaletteResource) => boolean;
}

export interface PaletteSourceIndexSearchResult {
    results: PaletteResult[];
    /** Immutable title/body provenance captured when these results were scored. */
    snapshots: ReadonlyMap<string, PaletteResource>;
    usingFallback: boolean;
    oramaFailed: boolean;
}

/**
 * Per-source in-memory Orama index with substring fallback over normalized records.
 */
export class PaletteSourceIndex {
    readonly sourceId: string;
    private db: unknown | null = null;
    private oramaAvailable = true;
    private readonly resources = new Map<string, PaletteResource>();
    private readonly tracker = new ResourceChunkTracker();
    // Keep references to the documents Orama accepted. The resource objects
    // returned by getResource can be mutated before the next delta arrives.
    private chatChunks = new Map<string, PaletteIndexDocument[]>();
    private disposed = false;
    private revision = 0;

    constructor(sourceId: string) {
        this.sourceId = sourceId;
    }

    get resourceCount(): number {
        return this.resources.size;
    }

    getResources(): PaletteResource[] {
        return [...this.resources.values()];
    }

    getResource(resourceKey: string): PaletteResource | undefined {
        return this.resources.get(resourceKey);
    }

    async ensureDb(): Promise<unknown | null> {
        if (this.disposed) return null;
        if (!this.oramaAvailable) return null;
        if (this.db) return this.db;
        try {
            this.db = await createDb(PALETTE_SCHEMA, { sort: { enabled: false } });
            return this.db;
        } catch {
            this.oramaAvailable = false;
            this.db = null;
            return null;
        }
    }

    async replaceAll(
        resources: readonly PaletteResource[],
        options?: {
            signal?: AbortSignal;
            onBatchComplete?: (durationMs: number, count: number) => void;
        }
    ): Promise<void> {
        this.revision += 1;
        const revision = this.revision;
        this.resources.clear();
        this.tracker.clear();
        this.chatChunks.clear();
        this.db = null;
        for (const resource of resources) {
            this.resources.set(resource.key, resource);
        }
        const pending = new Map<string, PaletteIndexDocument[]>();
        const docs = resources.flatMap((resource) => {
            const documents = resourceToIndexDocuments(resource);
            if (this.isBuiltinChat(resource)) pending.set(resource.key, documents);
            this.tracker.set(
                resource.key,
                documents.map((doc) => doc.id)
            );
            return documents;
        });
        const db = await this.ensureDb();
        if (!db || options?.signal?.aborted) return;
        try {
            await insertDocumentsBatched(db, docs, {
                batchSize: PALETTE_INSERT_BATCH_SIZE,
                signal: options?.signal,
                onBatchComplete: options?.onBatchComplete,
            });
            if (db === this.db && revision === this.revision && !options?.signal?.aborted) {
                this.chatChunks = pending;
            }
        } catch (error) {
            if (isAbortError(error)) throw error;
            this.oramaAvailable = false;
            this.db = null;
        }
    }

    private isBuiltinChat(resource: PaletteResource): boolean {
        return this.sourceId === 'chat' && resource.sourceId === 'chat' &&
            resource.categoryId === 'chat' && resource.pluginGeneration === undefined;
    }

    async upsertResource(
        resource: PaletteResource,
        options?: { signal?: AbortSignal }
    ): Promise<void> {
        throwIfAborted(options?.signal);
        const previous = this.isBuiltinChat(resource) && this.db
            ? this.chatChunks.get(resource.key) : undefined;
        const candidate = previous && resourceToIndexDocuments(resource);
        if (candidate && previous.length === candidate.length &&
            previous.every((doc, i) => sameChunk(doc, candidate[i]!))) {
            // Preserve empty-query tie order and invalidate in-flight searches.
            this.revision += 1;
            this.resources.delete(resource.key);
            this.resources.set(resource.key, resource);
            return;
        }
        await this.removeResource(resource.key);
        const docs = candidate ?? resourceToIndexDocuments(resource);
        const db = await this.ensureDb();
        if (db) {
            try {
                await insertDocumentsBatched(db, docs, {
                    batchSize: PALETTE_INSERT_BATCH_SIZE,
                    signal: options?.signal,
                });
                throwIfAborted(options?.signal);
            } catch (error) {
                // A batch may have landed before interruption. Remove its
                // deterministic IDs before a retry inserts the same chunks.
                await this.removeChunks(db, docs.map(doc => doc.id));
                throw error;
            }
        }
        throwIfAborted(options?.signal);
        this.revision += 1;
        this.resources.set(resource.key, resource);
        if (db && db === this.db && this.isBuiltinChat(resource)) {
            this.chatChunks.set(resource.key, docs);
        }
        if (this.oramaAvailable) this.tracker.set(resource.key, docs.map(doc => doc.id));
    }

    async reconcileAll(
        resources: readonly PaletteResource[],
        options?: { signal?: AbortSignal }
    ): Promise<void> {
        const nextByKey = new Map(resources.map((resource) => [resource.key, resource]));
        for (const key of [...this.resources.keys()]) {
            throwIfAborted(options?.signal);
            if (!nextByKey.has(key)) await this.removeResource(key);
        }
        for (const resource of resources) {
            throwIfAborted(options?.signal);
            const current = this.resources.get(resource.key);
            if (current && resourcesEqual(current, resource)) continue;
            await this.upsertResource(resource, options);
        }
    }

    async removeResource(resourceKey: string): Promise<void> {
        this.revision += 1;
        this.resources.delete(resourceKey);
        this.chatChunks.delete(resourceKey);
        const chunkIds = this.tracker.remove(resourceKey);
        const db = this.db;
        if (!db || !this.oramaAvailable) return;
        await this.removeChunks(db, chunkIds);
    }

    private async removeChunks(db: unknown, chunkIds: string[]): Promise<void> {
        try {
            for (const id of chunkIds) await removeDoc(db, id);
        } catch {
            // Missing documents are harmless, but a thrown removal can leave
            // obsolete text searchable under the replacement resource's key.
            if (db !== this.db) return;
            this.revision += 1;
            this.oramaAvailable = false;
            this.db = null;
            this.tracker.clear();
            this.chatChunks.clear();
        }
    }

    async search(
        options: PaletteSourceIndexSearchOptions
    ): Promise<PaletteSourceIndexSearchResult> {
        const revision = this.revision;
        const assertIndexCurrent = () => {
            throwIfAborted(options.signal);
            if (this.disposed || this.revision !== revision) throw new Error('Search source changed while scoring. Retry the query.');
        };
        const finish = (result: Omit<PaletteSourceIndexSearchResult, 'snapshots'>): PaletteSourceIndexSearchResult => {
            assertIndexCurrent();
            return { ...result, snapshots: new Map(result.results.flatMap((hit) => {
                const resource = this.resources.get(hit.key);
                return resource ? [[hit.key, { ...resource }] as const] : [];
            })) };
        };
        const term = options.term.trim().normalize();
        const limit = options.limit ?? PALETTE_ORAMA_LIMIT;
        if (!term) {
            return finish({
                results: this.getResources()
                    .filter((resource) => !options.accepts || options.accepts(resource))
                    .sort(
                        (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
                    )
                    .slice(0, limit)
                    .map((resource) => resourceToResult(resource)),
                usingFallback: false,
                oramaFailed: false,
            });
        }

        if (!options.forceFallback && this.oramaAvailable) {
            const db = await this.ensureDb();
            assertIndexCurrent();
            if (db) {
                try {
                    const tolerance = term.length >= 4 ? 1 : 0;
                    const pageSize = Math.max(
                        PALETTE_ORAMA_LIMIT,
                        Math.min(100, limit * 3)
                    );
                    const scopedKeys = options.accepts
                        ? this.keysWithinLimit(options.accepts, limit)
                        : undefined;
                    // Orama scores once per page and returns the best chunk of
                    // each resource. A long conversation cannot consume pages
                    // of duplicate chunks before another result is considered.
                    const hits = new Map<string, ReturnType<typeof normalizeOramaHits>[number]>();
                    let offset = 0;
                    let grouped: PaletteResult[] = [];
                    while (grouped.length < limit) {
                        throwIfAborted(options.signal);
                        // Only widen retries after a scoped page falls short.
                        // Orama re-scores the entire query on every offset.
                        const batchSize = offset > 0 && options.accepts && !scopedKeys
                            ? pageSize * SCOPED_PAGES_PER_RETRY
                            : pageSize;
                        const raw = await searchWithIndex(db, term, batchSize, {
                            properties: ['title', 'keywords', 'subtitle', 'body'],
                            boost: {
                                title: 5,
                                keywords: 3,
                                subtitle: 2,
                                body: 1,
                            },
                            tolerance,
                            offset,
                            where: scopedKeys ? { resourceKey: { in: scopedKeys } } : undefined,
                            distinctOn: 'resourceKey',
                        });
                        assertIndexCurrent();
                        // Finish the original page containing the last slot.
                        // Later tied hits could otherwise win on recency when grouped.
                        for (let start = 0; start < raw.hits.length; start += pageSize) {
                            const page = raw.hits.slice(start, start + pageSize);
                            for (const hit of normalizeOramaHits(page)) {
                                const resource = this.resources.get(hit.document.resourceKey);
                                if (resource && (!options.accepts || options.accepts(resource))) {
                                    hits.set(resource.key, hit);
                                }
                            }
                            if (hits.size >= limit) break;
                        }
                        grouped = groupHitsByResource(
                            [...hits.values()],
                            this.resources,
                            term
                        ).filter((result) => {
                            const resource = this.resources.get(result.key);
                            return Boolean(resource && (!options.accepts || options.accepts(resource)));
                        });
                        if (grouped.length >= limit || raw.hits.length < batchSize) break;
                        offset += raw.hits.length;
                        await new Promise<void>(resolve => setTimeout(resolve, 0));
                        assertIndexCurrent();
                    }
                    // Tokens can omit scripts and punctuation even when Orama
                    // returns hits (e.g. C++ and C# both become "c"). Keep
                    // literal matches ahead of partial hits before capping.
                    const needsLiteral = /[^\w\s'-]/u.test(term) ||
                        (!grouped.length && !/[a-z0-9]/i.test(term));
                    const literalMatches = needsLiteral
                        ? this.fallbackSearch(term, limit, options.accepts)
                        : [];
                    const combined = new Map<string, PaletteResult>();
                    for (const result of [...literalMatches, ...grouped]) {
                        if (!combined.has(result.key)) combined.set(result.key, result);
                    }
                    return finish({
                        results: [...combined.values()].slice(0, limit),
                        usingFallback: false,
                        oramaFailed: false,
                    });
                } catch (error) {
                    assertIndexCurrent();
                    if (isAbortError(error)) throw error;
                    this.oramaAvailable = false;
                    this.chatChunks.clear();
                    this.db = null;
                }
            }
        }

        return finish({
            results: this.fallbackSearch(term, limit, options.accepts),
            usingFallback: true,
            oramaFailed: !this.oramaAvailable || Boolean(options.forceFallback),
        });
    }

    dispose(): void {
        this.disposed = true;
        this.db = null;
        this.resources.clear();
        this.tracker.clear();
        this.chatChunks.clear();
    }

    /** When the entire scope fits, filtering inside Orama avoids scoring page
     * after page of unrelated hits. Larger scopes keep ranked pagination. */
    private keysWithinLimit(
        accepts: (resource: PaletteResource) => boolean,
        limit: number
    ): string[] | undefined {
        const keys: string[] = [];
        for (const resource of this.resources.values()) {
            if (!accepts(resource)) continue;
            if (keys.length >= limit) return undefined;
            keys.push(resource.key);
        }
        return keys;
    }

    private fallbackSearch(term: string, limit: number, accepts?: (resource: PaletteResource) => boolean): PaletteResult[] {
        const needle = term.toLowerCase();
        // Uncased queries can match the normalized body directly. Keep marks
        // (İ lowercases to i + U+0307) and lone UTF-16 surrogates on the
        // original path since they can match part of a lowercase mapping.
        const foldBody = /[\p{Cased}\p{Mark}\p{Surrogate}]/u.test(needle);
        const scored: Array<{ resource: PaletteResource; score: number; body: string }> =
            [];
        for (const resource of this.resources.values()) {
            if (accepts && !accepts(resource)) continue;
            const title = resource.title.normalize().toLowerCase();
            const subtitle = (resource.subtitle ?? '').normalize().toLowerCase();
            const keywords = (resource.keywords ?? []).join(' ').normalize().toLowerCase();
            const body = resource.content?.normalize();
            let score = 0;
            if (title.includes(needle)) score += 50;
            if (keywords.includes(needle)) score += 30;
            if (subtitle.includes(needle)) score += 20;
            if ((foldBody ? body?.toLowerCase() : body)?.includes(needle)) score += 10;
            if (score > 0) {
                scored.push({
                    resource,
                    score,
                    body: body ?? resource.title.normalize(),
                });
            }
        }
        scored.sort(
            (a, b) =>
                b.score - a.score ||
                (b.resource.updatedAt ?? 0) - (a.resource.updatedAt ?? 0) ||
                a.resource.key.localeCompare(b.resource.key)
        );
        return scored.slice(0, limit).map(({ resource, score, body }) =>
            resourceToResult(resource, {
                score,
                snippet: buildEscapedSnippet(body, term),
            })
        );
    }
}

function sameChunk(a: PaletteIndexDocument, b: PaletteIndexDocument): boolean {
    return a.id === b.id && a.resourceKey === b.resourceKey &&
        a.recordId === b.recordId && a.chunkIndex === b.chunkIndex &&
        a.updatedAt === b.updatedAt && a.title === b.title &&
        a.subtitle === b.subtitle && a.keywords === b.keywords && a.body === b.body;
}

function resourcesEqual(
    left: PaletteResource,
    right: PaletteResource
): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error('Palette operation aborted');
    error.name = 'AbortError';
    throw error;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

function normalizeOramaHits(
    hits: unknown[]
): Array<{ document: PaletteIndexDocument; score: number }> {
    const out: Array<{ document: PaletteIndexDocument; score: number }> = [];
    for (const hit of hits) {
        if (!hit || typeof hit !== 'object') continue;
        const record = hit as {
            score?: number;
            document?: PaletteIndexDocument;
            id?: string;
        };
        const document =
            record.document ??
            (isPaletteIndexDocument(hit)
                ? (hit as PaletteIndexDocument)
                : null);
        if (!document) continue;
        out.push({
            document,
            score: typeof record.score === 'number' ? record.score : 0,
        });
    }
    return out;
}

function isPaletteIndexDocument(value: unknown): value is PaletteIndexDocument {
    if (!value || typeof value !== 'object') return false;
    const doc = value as Partial<PaletteIndexDocument>;
    return typeof doc.id === 'string' && typeof doc.resourceKey === 'string';
}
