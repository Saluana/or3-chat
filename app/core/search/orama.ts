/**
 * Shared Orama search helpers for client-side indexing and search.
 * Preserves SSR safety and handles import failures gracefully.
 *
 * Design goals:
 * - Dynamic import to keep bundle small when search unused
 * - SSR-safe (only imports on client)
 * - Memoized import to avoid repeated loads
 * - Isolated DB instances per schema (no cross-contamination)
 */

import type { AnySchema } from '@orama/orama';

type OramaInstance = unknown;
type MaybePromise<T> = T | Promise<T>;

// Callers own the schema and pass opaque databases and documents back to
// Orama. Check the lazy module against just the operations we use.
interface OramaModule {
    create: typeof import('@orama/orama').create;
    insertMultiple(db: OramaInstance, docs: unknown[]): MaybePromise<string[]>;
    search(
        db: OramaInstance,
        query: Record<string, unknown>
    ): MaybePromise<{ hits: unknown[] } | null | undefined>;
    insert(db: OramaInstance, doc: unknown): MaybePromise<string>;
    remove(db: OramaInstance, id: string): MaybePromise<boolean>;
    update(db: OramaInstance, id: string, doc: unknown): MaybePromise<string>;
}

let oramaModuleCache: OramaModule | null = null;

/**
 * Dynamic import of Orama with SSR guard and friendly error.
 * Returns the Orama module or throws if unavailable.
 * Memoized after first successful import.
 */
async function importOrama(): Promise<OramaModule> {
    if (typeof window === 'undefined') {
        throw new Error('Orama import attempted on server (SSR guard)');
    }

    if (oramaModuleCache) return oramaModuleCache;

    try {
        oramaModuleCache = await import('@orama/orama');
        return oramaModuleCache;
    } catch (error) {
        throw new Error(`Failed to import Orama: ${String(error)}`);
    }
}

/**
 * Create an isolated Orama database instance with the given schema.
 * Schema keys map to Orama types: 'string' | 'number' | 'boolean' | etc.
 *
 * @param schema - Record of field names to Orama type strings
 * @returns Promise resolving to a new Orama DB instance
 */
export async function createDb(
    schema: Record<string, string>,
    options?: { sort: { enabled: boolean } }
): Promise<OramaInstance> {
    const { create } = await importOrama();
    return create({ schema: schema as AnySchema, ...options });
}

/**
 * Build/populate an Orama index by inserting documents.
 *
 * @param db - Orama database instance
 * @param docs - Array of documents to index
 * @returns Promise resolving to the DB instance (for chaining)
 */
export async function buildIndex<T = unknown>(
    db: OramaInstance,
    docs: T[]
): Promise<OramaInstance> {
    if (!docs.length) return db;
    const { insertMultiple } = await importOrama();
    await insertMultiple(db, docs);
    return db;
}

export interface OramaSearchOptions {
    returning?: string[];
    where?: Record<string, unknown>;
    properties?: string[] | '*';
    boost?: Record<string, number>;
    tolerance?: number;
    threshold?: number;
    offset?: number;
    distinctOn?: string;
}

/**
 * Search the Orama index with a term and limit.
 *
 * @param db - Orama database instance
 * @param term - Search query string
 * @param limit - Max number of results (default 100)
 * @returns Promise resolving to Orama search results
 */
export async function searchWithIndex(
    db: OramaInstance,
    term: string,
    limit = 100,
    options?: OramaSearchOptions
): Promise<{ hits: unknown[] }> {
    const { search } = await importOrama();
    const query: Record<string, unknown> = { term, limit };
    if (options?.returning && Array.isArray(options.returning)) {
        query.returning = options.returning;
    }
    if (options?.where) {
        query.where = options.where;
    }
    if (options?.properties) {
        query.properties = options.properties;
    }
    if (options?.boost) {
        query.boost = options.boost;
    }
    if (typeof options?.tolerance === 'number') {
        query.tolerance = options.tolerance;
    }
    if (typeof options?.threshold === 'number') {
        query.threshold = options.threshold;
    }
    if (typeof options?.offset === 'number') {
        query.offset = options.offset;
    }
    if (options?.distinctOn) query.distinctOn = options.distinctOn;
    const result = await search(db, query);
    return result ?? { hits: [] };
}

/**
 * Insert documents in bounded batches, yielding between batches so the main
 * thread can remain responsive during large index builds.
 */
export async function insertDocumentsBatched<T = unknown>(
    db: OramaInstance,
    docs: readonly T[],
    options?: {
        batchSize?: number;
        yieldBetweenBatches?: boolean;
        signal?: AbortSignal;
        onBatchComplete?: (durationMs: number, count: number) => void;
    }
): Promise<void> {
    if (!docs.length) return;
    const requestedBatchSize = options?.batchSize ?? 500;
    const batchSize =
        Number.isFinite(requestedBatchSize) && requestedBatchSize > 0
            ? Math.floor(requestedBatchSize)
            : 500;
    const shouldYield = options?.yieldBetweenBatches !== false;
    let lastYield = performance.now();
    for (let i = 0; i < docs.length; i += batchSize) {
        if (options?.signal?.aborted) {
            throw new DOMException('Index insert aborted', 'AbortError');
        }
        const batch = docs.slice(i, i + batchSize);
        const started = performance.now();
        await buildIndex(db, batch);
        options?.onBatchComplete?.(performance.now() - started, batch.length);
        // A zero-delay browser timer is clamped after consecutive yields.
        // Spend a short task budget across cheap batches while retaining the
        // per-batch insertion bound and cancellation check.
        if (shouldYield && i + batchSize < docs.length && performance.now() - lastYield >= 8) {
            await yieldToMain();
            lastYield = performance.now();
        }
    }
}

export function yieldToMain(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof globalThis.setTimeout === 'function') {
            globalThis.setTimeout(() => resolve(), 0);
            return;
        }
        resolve();
    });
}

/**
 * Insert a single document into the Orama index.
 *
 * @param db - Orama database instance
 * @param doc - Document to insert
 * @returns Promise resolving to the new document ID
 */
export async function insertDoc<T = unknown>(
    db: OramaInstance,
    doc: T
): Promise<string> {
    const { insert } = await importOrama();
    return insert(db, doc);
}

/**
 * Remove a document from the Orama index by ID.
 *
 * @param db - Orama database instance
 * @param id - ID of the document to remove
 */
export async function removeDoc(
    db: OramaInstance,
    id: string
): Promise<void> {
    const { remove } = await importOrama();
    await remove(db, id);
}

/**
 * Update a document in the Orama index by ID.
 *
 * @param db - Orama database instance
 * @param id - ID of the document to update
 * @param doc - New document content
 * @returns Promise resolving to the updated document ID
 */
export async function updateDoc<T = unknown>(
    db: OramaInstance,
    id: string,
    doc: T
): Promise<string> {
    const { update } = await importOrama();
    return update(db, id, doc);
}
