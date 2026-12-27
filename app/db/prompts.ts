/**
 * @module app/db/prompts
 *
 * Purpose:
 * Prompt CRUD utilities built on top of the posts table with hook support.
 *
 * Responsibilities:
 * - Manage prompt-specific metadata and content parsing
 * - Emit hook actions and filters for prompt lifecycle events
 *
 * Non-responsibilities:
 * - Prompt templating or formatting for providers
 * - Server-side prompt synchronization
 */
import { getDb, getWorkspaceGeneration, type Or3DB } from './client';
import { newId, nowSec, nextClock } from './util';
import { withPostWrite } from './post-write';
import { useHooks } from '../core/hooks/useHooks';
import type {
    DbCreatePayload,
    DbDeletePayload,
    DbUpdatePayload,
    PromptEntity,
} from '../core/hooks/hook-types';
import type { TipTapDocument } from '~/types/database';
import type { Post } from './schema';

/**
 * Type guard to check if a post is a prompt
 */
function isPromptPost(
    post: Post | undefined | null
): post is Post & { postType: 'prompt' } {
    return post !== undefined && post !== null && post.postType === 'prompt';
}

/**
 * Internal stored row shape (reuses posts table with postType = 'prompt').
 * We intentionally DO NOT add a new Dexie version / table to keep scope minimal.
 * Content is persisted as a JSON string (TipTap JSON) for flexibility.
 */
/**
 * Purpose:
 * Internal storage shape for prompt rows in the posts table.
 *
 * Behavior:
 * Persists TipTap JSON as a string for compact storage.
 *
 * Constraints:
 * - `postType` must be `prompt`.
 *
 * Non-Goals:
 * - Not intended for direct UI consumption.
 */
export interface PromptRow {
    id: string;
    title: string; // non-empty trimmed
    content: string; // JSON string
    postType: string; // always 'prompt'
    created_at: number; // seconds
    updated_at: number; // seconds
    deleted: boolean;
    meta: Post['meta'];
    clock?: number;
}

export interface PromptMeta {
    tags: string[];
    favorite: boolean;
    /** The Shop listing this prompt was copied from. */
    shopListing?: string;
}

/** Public facing record with content already parsed. */
/**
 * Purpose:
 * Public prompt record shape returned to callers.
 *
 * Behavior:
 * Parses stored JSON content into a TipTap document.
 *
 * Constraints:
 * - Content is normalized to valid TipTap JSON.
 *
 * Non-Goals:
 * - Does not retain raw JSON strings.
 */
export interface PromptRecord {
    id: string;
    title: string;
    content: TipTapDocument | null; // TipTap JSON object
    tags: string[];
    favorite: boolean;
    shopListing?: string;
    created_at: number;
    updated_at: number;
    deleted: boolean;
}

const PROMPT_TABLE = 'prompts';

function assertPromptWorkspace(db: Or3DB, generation: number) {
    if (getDb() !== db || getWorkspaceGeneration() !== generation)
        throw new Error('The workspace changed before the prompt was saved.');
}

export class PromptConflictError extends Error {
    constructor() {
        super('Prompt conflict. Reload the prompt before saving.');
    }
}

async function putPromptPostRow(db: Or3DB, generation: number, baseline: Post, row?: Post) {
    assertPromptWorkspace(db, generation);
    await withPostWrite(db, !row || row.deleted, async () => {
        const current = await db.posts.get(baseline.id);
        assertPromptWorkspace(db, generation);
        if (!isPromptPost(current) || (row && current.deleted) || JSON.stringify(current) !== JSON.stringify(baseline)
            || (row && row.id !== baseline.id)) {
            throw new PromptConflictError();
        }
        if (row) await db.posts.put(row);
        else await db.posts.delete(baseline.id);
    });
}

function toPromptRow(post: Post): PromptRow {
    const { id, title, content, postType, created_at, updated_at, deleted, meta, clock } = post;
    return { id, title, content, postType, created_at, updated_at, deleted, meta, clock };
}

function toPromptEntity(row: PromptRow): PromptEntity {
    const meta = parsePromptMeta(row.meta);
    return {
        id: row.id,
        name: row.title,
        text: row.content,
        tags: meta.tags,
        favorite: meta.favorite,
    };
}

function promptEntityToRow(entity: PromptEntity, base?: PromptRow): PromptRow {
    const fallback: PromptRow =
        base ??
        ({
            id: entity.id,
            title: normalizeTitle(entity.name, {
                allowEmpty: false,
            }),
            content: entity.text,
            postType: 'prompt',
            created_at: nowSec(),
            updated_at: nowSec(),
            deleted: false,
            meta: serializePromptMeta(),
            clock: 0,
        } as PromptRow);

    const fallbackMeta = parsePromptMeta(fallback.meta);
    return {
        ...fallback,
        id: entity.id,
        title: entity.name,
        content: entity.text,
        created_at: fallback.created_at,
        updated_at: fallback.updated_at,
        postType: 'prompt',
        deleted: fallback.deleted,
        meta: serializePromptMeta({
            ...fallbackMeta,
            tags: entity.tags ?? fallbackMeta.tags,
            favorite: entity.favorite ?? fallbackMeta.favorite,
        }),
        clock: fallback.clock,
    };
}

function mergePromptEntities(
    entities: PromptEntity[],
    baseRows: Map<string, PromptRow>
): PromptRow[] {
    return entities.map((entity) =>
        promptEntityToRow(entity, baseRows.get(entity.id))
    );
}

function buildPromptUpdatePayload(
    existingRow: PromptRow,
    updatedRow: PromptRow,
    patch: UpdatePromptPatch
): DbUpdatePayload<PromptEntity> {
    const patchEntity: Partial<PromptEntity> = {
        id: existingRow.id,
    };
    if (patch.title !== undefined) patchEntity.name = updatedRow.title;
    if (patch.content !== undefined) patchEntity.text = updatedRow.content;
    if (patch.tags !== undefined) {
        patchEntity.tags = parsePromptMeta(updatedRow.meta).tags;
    }
    if (patch.favorite !== undefined) {
        patchEntity.favorite = parsePromptMeta(updatedRow.meta).favorite;
    }

    return {
        existing: toPromptEntity(existingRow),
        updated: toPromptEntity(updatedRow),
        patch: patchEntity,
        tableName: PROMPT_TABLE,
    };
}

function emptyPromptJSON(): TipTapDocument {
    return { type: 'doc', content: [] };
}

export function normalizePromptTags(tags: unknown): string[] {
    if (!Array.isArray(tags)) return [];
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const value of tags) {
        if (typeof value !== 'string') continue;
        const tag = value.trim();
        if (!tag) continue;
        const key = tag.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push(tag);
    }
    return normalized;
}

export function parsePromptMeta(raw: unknown): PromptMeta {
    let value = raw;
    if (typeof value === 'string') {
        if (!value.trim()) return { tags: [], favorite: false };
        try {
            value = JSON.parse(value);
        } catch {
            return { tags: [], favorite: false };
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { tags: [], favorite: false };
    }
    const record = value as Record<string, unknown>;
    return {
        tags: normalizePromptTags(record.tags),
        favorite: record.favorite === true,
        ...(typeof record.shopListing === 'string' ? { shopListing: record.shopListing } : {}),
    };
}

function serializePromptMeta(
    meta: Partial<PromptMeta> = {}
): string {
    return JSON.stringify({
        tags: normalizePromptTags(meta.tags),
        favorite: meta.favorite === true,
        shopListing: meta.shopListing,
    } satisfies PromptMeta);
}

function normalizeTitle(
    title?: string | null,
    {
        fallback = 'Untitled Prompt',
        allowEmpty = true,
    }: { fallback?: string; allowEmpty?: boolean } = {}
): string {
    const raw = title ?? '';
    const trimmed = raw.trim();
    if (!trimmed && !allowEmpty) return fallback;
    return trimmed; // may be '' when allowEmpty true
}

function parseContent(raw: string | null | undefined): TipTapDocument {
    if (!raw) return emptyPromptJSON();
    try {
        const parsed: unknown = JSON.parse(raw);
        // Basic structural guard - ensure it's a valid TipTap document
        if (
            parsed &&
            typeof parsed === 'object' &&
            'type' in parsed &&
            (parsed as { type: unknown }).type === 'doc'
        ) {
            return parsed as TipTapDocument;
        }
        return emptyPromptJSON();
    } catch {
        return emptyPromptJSON();
    }
}

function rowToRecord(row: PromptRow): PromptRecord {
    const meta = parsePromptMeta(row.meta);
    return {
        id: row.id,
        title: row.title,
        content: parseContent(row.content),
        tags: meta.tags,
        favorite: meta.favorite,
        shopListing: meta.shopListing,
        created_at: row.created_at,
        updated_at: row.updated_at,
        deleted: row.deleted,
    };
}

/**
 * Purpose:
 * Input payload for creating prompts.
 *
 * Behavior:
 * Allows optional title and TipTap JSON content.
 *
 * Constraints:
 * - Title is normalized and may be empty when allowed.
 *
 * Non-Goals:
 * - Does not accept markdown or other formats.
 */
export interface CreatePromptInput {
    title?: string | null;
    content?: TipTapDocument | null; // TipTap JSON object
    tags?: string[];
    favorite?: boolean;
    /** Creating from a listing that already has a copy returns that copy. */
    shopListing?: string;
}

/**
 * Purpose:
 * Create and persist a prompt record.
 *
 * Behavior:
 * Normalizes title, validates content, writes to the posts table, and emits
 * lifecycle hooks.
 *
 * Constraints:
 * - Stored content is JSON-stringified TipTap documents.
 *
 * Non-Goals:
 * - Does not apply server-side validation.
 */
export async function createPrompt(
    input: CreatePromptInput = {}
): Promise<PromptRecord> {
    const hooks = useHooks();
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const baseRow: PromptRow = {
        id: newId(),
        title: normalizeTitle(input.title, { allowEmpty: false }),
        content: JSON.stringify(input.content ?? emptyPromptJSON()),
        postType: 'prompt',
        created_at: nowSec(),
        updated_at: nowSec(),
        deleted: false,
        meta: serializePromptMeta({
            tags: input.tags,
            favorite: input.favorite,
            shopListing: input.shopListing,
        }),
        clock: nextClock(),
    };
    const filteredEntity = await hooks.applyFilters(
        'db.prompts.create:filter:input',
        toPromptEntity(baseRow)
    );
    const filteredRow = promptEntityToRow(filteredEntity, baseRow);
    let actionPayload: DbCreatePayload<PromptEntity> = {
        entity: toPromptEntity(filteredRow),
        tableName: PROMPT_TABLE,
    };
    await hooks.doAction('db.prompts.create:action:before', actionPayload);
    const persistedRow = promptEntityToRow(actionPayload.entity, filteredRow);
    // Hooks can outlast a workspace switch.
    assertPromptWorkspace(db, generation);
    const copy = await withPostWrite(db, false, async () => {
        // Checked with the write, so two tabs cannot both add the same Shop prompt.
        const existing = input.shopListing && await db.posts.where('postType').equals('prompt')
            .and((post) => !post.deleted && parsePromptMeta(post.meta).shopListing === input.shopListing).first();
        assertPromptWorkspace(db, generation);
        if (existing) return existing;
        await db.posts.put({ ...persistedRow, clock: persistedRow.clock ?? 0 });
    });
    if (copy) return rowToRecord(toPromptRow(copy));
    actionPayload = {
        ...actionPayload,
        entity: toPromptEntity(persistedRow),
    };
    await hooks.doAction('db.prompts.create:action:after', actionPayload);
    return rowToRecord(persistedRow);
}

/**
 * Purpose:
 * Fetch a single prompt by id.
 *
 * Behavior:
 * Reads the post row, filters through hooks, and returns a parsed record.
 *
 * Constraints:
 * - Returns undefined when missing or filtered out.
 *
 * Non-Goals:
 * - Does not resolve linked entities.
 */
export async function getPrompt(id: string): Promise<PromptRecord | undefined> {
    return (await readPrompt(getDb(), id))?.record;
}

async function readPrompt(db: Or3DB, id: string) {
    const hooks = useHooks();
    const row = await db.posts.get(id);
    if (!isPromptPost(row) || row.deleted) return undefined;
    const baseRow = toPromptRow(row);
    const filteredEntity = await hooks.applyFilters(
        'db.prompts.get:filter:output',
        toPromptEntity(baseRow)
    );
    if (!filteredEntity) return undefined;
    const mergedRow = promptEntityToRow(filteredEntity, baseRow);
    return { row, record: rowToRecord(mergedRow) };
}

// Keep the raw row behind the editor's filtered view. Only this editor's
// successful writes can advance its baseline, including metadata-only saves.
export async function openPromptForEditing(id: string) {
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const opened = await readPrompt(db, id);
    if (!opened || opened.record.id !== id) return undefined;
    let baseline = JSON.stringify(opened.row);
    return {
        record: opened.record,
        async save(patch: UpdatePromptPatch) {
            assertPromptWorkspace(db, generation);
            const result = await writePrompt(id, patch, baseline);
            if (!result) return undefined;
            baseline = JSON.stringify(result.row);
            return result.record;
        },
    };
}

/**
 * Purpose:
 * List prompts ordered by most recently updated, with optional limiting.
 *
 * Behavior:
 * Filters by `postType = prompt`, excludes deleted rows, and sorts by `updated_at`.
 *
 * Constraints:
 * - Sorting is done in-memory for small result sets.
 *
 * Non-Goals:
 * - Does not paginate via cursor semantics.
 */
export async function listPrompts(limit?: number): Promise<PromptRecord[]> {
    const hooks = useHooks();
    // Filter by postType (indexed) and non-deleted
    const rows = await getDb().posts
        .where('postType')
        .equals('prompt')
        .and((r) => !r.deleted)
        .reverse() // by primary key order soon? we'll sort manually after fetch
        .toArray();
    // Sort by updated_at desc (Dexie compound index not defined for this pair; manual sort ok for small N)
    rows.sort((a, b) => b.updated_at - a.updated_at);
    const sliced = (
        typeof limit === 'number' ? rows.slice(0, limit) : rows
    ) as PromptRow[];
    const baseMap = new Map(sliced.map((row) => [row.id, row]));
    const filteredEntities = await hooks.applyFilters(
        'db.prompts.list:filter:output',
        sliced.map(toPromptEntity)
    );
    return mergePromptEntities(filteredEntities, baseMap).map(rowToRecord);
}

/**
 * Purpose:
 * Patch payload for prompt updates.
 *
 * Behavior:
 * Accepts optional title and content updates.
 *
 * Constraints:
 * - Undefined values are ignored.
 *
 * Non-Goals:
 * - Does not apply partial TipTap patches.
 */
export interface UpdatePromptPatch {
    title?: string;
    content?: TipTapDocument | null; // TipTap JSON object
    tags?: string[];
    favorite?: boolean;
}

/**
 * Purpose:
 * Update an existing prompt record.
 *
 * Behavior:
 * Loads the row, applies the patch, persists changes, and emits hooks.
 *
 * Constraints:
 * - Returns undefined if the prompt does not exist.
 *
 * Non-Goals:
 * - Does not merge concurrent edits.
 */
export async function updatePrompt(
    id: string,
    patch: UpdatePromptPatch
): Promise<PromptRecord | undefined> {
    return (await writePrompt(id, patch))?.record;
}

async function writePrompt(id: string, patch: UpdatePromptPatch, baseline?: string) {
    const hooks = useHooks();
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const existing = await db.posts.get(id);
    if (!isPromptPost(existing) || existing.deleted) return undefined;
    if (baseline !== undefined && JSON.stringify(existing) !== baseline) {
        throw new PromptConflictError();
    }
    const existingRow = toPromptRow(existing);
    const existingMeta = parsePromptMeta(existingRow.meta);
    const updatedRow: PromptRow = {
        id: existingRow.id,
        title:
            patch.title !== undefined
                ? normalizeTitle(patch.title, { allowEmpty: true })
                : existingRow.title,
        content:
            patch.content !== undefined
                ? JSON.stringify(patch.content ?? emptyPromptJSON())
                : existingRow.content,
        postType: 'prompt',
        created_at: existingRow.created_at,
        updated_at: nowSec(),
        deleted: existingRow.deleted,
        meta: serializePromptMeta({
            ...existingMeta,
            tags:
                patch.tags !== undefined
                    ? patch.tags
                    : existingMeta.tags,
            favorite:
                patch.favorite !== undefined
                    ? patch.favorite
                    : existingMeta.favorite,
        }),
        clock: nextClock(existingRow.clock),
    };

    const basePayload = buildPromptUpdatePayload(
        existingRow,
        updatedRow,
        patch
    );
    const filteredPayload = await hooks.applyFilters(
        'db.prompts.update:filter:input',
        basePayload
    );
    const mergedRow = promptEntityToRow(filteredPayload.updated, updatedRow);

    let actionPayload: DbUpdatePayload<PromptEntity> = {
        ...filteredPayload,
        updated: toPromptEntity(mergedRow),
    };

    await hooks.doAction('db.prompts.update:action:before', actionPayload);
    const persistedRow = promptEntityToRow(actionPayload.updated, mergedRow);
    const row = { ...persistedRow, clock: persistedRow.clock ?? 0 };
    await putPromptPostRow(db, generation, existing, row);
    actionPayload = {
        ...actionPayload,
        updated: toPromptEntity(persistedRow),
    };
    await hooks.doAction('db.prompts.update:action:after', actionPayload);
    return { row, record: rowToRecord(persistedRow) };
}

export function softDeletePrompt(id: string): Promise<void> {
    return deletePrompt(id, 'soft');
}

export function hardDeletePrompt(id: string): Promise<void> {
    return deletePrompt(id, 'hard');
}

async function deletePrompt(id: string, kind: 'soft' | 'hard'): Promise<void> {
    const hooks = useHooks();
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const existing = await db.posts.get(id);
    if (!isPromptPost(existing) || (kind === 'soft' && existing.deleted)) return;
    const row = toPromptRow(existing);
    const payload: DbDeletePayload<PromptEntity> = {
        entity: toPromptEntity(row), id: row.id, tableName: PROMPT_TABLE,
    };
    await hooks.doAction(`db.prompts.delete:action:${kind}:before`, payload);
    await putPromptPostRow(db, generation, existing, kind === 'soft'
        ? { ...row, deleted: true, updated_at: nowSec(), clock: nextClock(row.clock) }
        : undefined);
    await hooks.doAction(`db.prompts.delete:action:${kind}:after`, payload);
}
