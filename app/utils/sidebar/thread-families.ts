import Dexie, { cmp } from 'dexie';
import { matchesSidebarTitle } from './title-match';
import type { Or3DB } from '~/db/client';
import type { Thread, Post, Project, ExplorerItemKey } from '~/db/schema';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import { getKvByName, tombstoneKvByName } from '~/db/kv';
import { normalizeProjectData, preservedProjectEntries, projectEntryIdentity } from '~/utils/projects/normalizeProjectData';
import { PROJECT_POST_TYPES, ProjectSourceSchema, readPersistedProjectRecord } from '~~/shared/projects/workspace';

import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';

export const FAMILY_PAGE_SIZE = 50;
export const familyExpansionPreferenceName = (rootId: string) => 'compaction-family:expanded:' + encodeURIComponent(rootId);
export interface FamilyFilter {
    query?: string;
    projectId?: string;
    pinned?: boolean;
    excludedIds?: Readonly<Record<UnifiedSidebarItem['type'], ReadonlySet<string>>>;
}
type Root = { id: string; damaged?: boolean; cyclic?: boolean; original?: Thread };
const compare = (a: { updated_at: number; created_at: number; id: string }, b: typeof a) =>
    b.updated_at - a.updated_at || b.created_at - a.created_at || b.id.localeCompare(a.id);
const hasActivityKey = (row: Thread) => Number.isFinite(row.updated_at) && Number.isFinite(row.created_at);
export function threadToSidebar(thread: Thread): UnifiedSidebarItem {
    return { id: thread.id, type: 'thread', title: thread.title || 'Untitled Chat', updatedAt: thread.updated_at,
        createdAt: thread.created_at, lastMessageAt: thread.last_message_at, forked: thread.forked,
        parentThreadId: thread.parent_thread_id, rootThreadId: thread.root_thread_id, branchMode: thread.branch_mode,
        anchorIndex: thread.anchor_index, forkReason: thread.fork_reason };
}
type SidebarDocument = Pick<Post, 'id' | 'title' | 'updated_at' | 'created_at' | 'postType'>;
export function documentToSidebar(post: SidebarDocument): UnifiedSidebarItem {
    return { id: post.id, type: 'document', title: post.title || 'Untitled Document', updatedAt: post.updated_at,
        createdAt: post.created_at, postType: post.postType };
}
function allowed(thread: Thread, filter: FamilyFilter, legacy?: ReadonlySet<string>) {
    return !thread.deleted && (filter.projectId === undefined || thread.project_id === filter.projectId
        || !thread.project_id && legacy?.has(thread.id))
        && !filter.excludedIds?.thread.has(thread.id)
        && (filter.pinned === undefined || thread.pinned === filter.pinned)
        && matchesSidebarTitle(thread.title, filter.query, 'Untitled Chat');
}
function documentMatches(post: Post, filter: FamilyFilter) {
    return post.postType === 'doc' && isVisibleWorkspaceItem(post)
        && !filter.excludedIds?.document.has(post.id)
        && matchesSidebarTitle(post.title, filter.query, 'Untitled Document');
}
function rootResolver(db: Or3DB) {
    const resolved = new Map<string, Root>(); const known = new Map<string, Thread | undefined>();
    return { seed: (rows: Thread[]) => rows.forEach((row) => known.set(row.id, row)),
        resolve: async (start: Thread): Promise<Root> => {
            if (resolved.has(start.id)) return resolved.get(start.id)!;
            const path: string[] = []; const visited = new Set<string>(); let row: Thread | undefined = start;
            let result: Root; let standalone = false;
            for (;;) {
                if (visited.has(row.id)) { standalone = true; result = { id: start.id, damaged: true, cyclic: true }; break; }
                const cached = resolved.get(row.id);
                if (cached?.cyclic) { standalone = true; result = { id: start.id, damaged: true, cyclic: true }; break; }
                if (cached) { result = cached; break; }
                visited.add(row.id); path.push(row.id);
                if (!row.parent_thread_id) { result = { id: row.id, original: row.deleted ? undefined : row }; break; }
                const parent: string = row.parent_thread_id;
                if (!known.has(parent)) known.set(parent, await db.threads.get(parent));
                row = known.get(parent);
                if (!row) { result = { id: parent, damaged: true }; break; }
            }
            // Cycles remain standalone, rather than hiding their usable rows
            // behind whichever member happened to be encountered first.
            if (standalone) { resolved.set(start.id, result); return result; }
            for (const id of path) resolved.set(id, result);
            return result;
        } };
}
export async function resolveSidebarFamilyId(db: Or3DB, thread: Thread): Promise<string> {
    return (await rootResolver(db).resolve(thread)).id;
}
/** Called inside central deletion's transaction: no new child can race cleanup. */
export async function pruneRetiredFamilyPreference(db: Or3DB, rootId: string): Promise<void> {
    const name = familyExpansionPreferenceName(rootId); const preference = await getKvByName(name, db);
    if (!preference || preference.deleted) return;
    const resolver = rootResolver(db);
    for await (const page of threadPages(db)) {
        resolver.seed(page);
        for (const row of page) if (!row.deleted && (await resolver.resolve(row)).id === rootId) return;
    }
    await tombstoneKvByName(name, db);
}
async function* threadPages(db: Or3DB) {
    let before: [number, number, string] | undefined;
    for (;;) {
        let page: Thread[];
        try {
            const query = before ? db.threads.where('[updated_at+created_at+id]').below(before)
                : db.threads.orderBy('[updated_at+created_at+id]');
            page = await query.reverse().limit(100).toArray();
        } catch {
            // A later range can fail after earlier pages have already been yielded.
            // Mirror IndexedDB ordering (including mixed-case IDs) and retain only
            // sort keys. Hydrate one batch at a time as the consumer requests it.
            const keys: [number, number, string][] = [];
            await db.threads.each(row => {
                const key: [number, number, string] = [row.updated_at, row.created_at, row.id];
                if (hasActivityKey(row) && (!before || cmp(key, before) < 0)) keys.push(key);
            });
            keys.sort((a, b) => cmp(b, a));
            for (let offset = 0; offset < keys.length; offset += 100) {
                const rows = await db.threads.bulkGet(keys.slice(offset, offset + 100).map(key => key[2]));
                yield rows.filter((row): row is Thread => !!row);
            }
            return;
        }
        if (!page.length) return;
        yield page;
        const last = page.at(-1)!; before = [last.updated_at, last.created_at, last.id];
        if (page.length < 100) return;
        await Dexie.waitFor(new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
}

/** Match chatOwnerIn for unassigned chats within this read’s project snapshot. */
async function legacyProjectMembers(db: Or3DB, projectId?: string, explicit?: ReadonlyMap<string, Thread>) {
    const legacy = new Set<string>();
    if (projectId === undefined) return legacy;
    const project = await db.projects.get(projectId);
    if (!project || project.deleted) return legacy;
    // New chats are also listed in project.data. The project index already
    // supplied their owners. Empty project IDs still count as unassigned.
    const ids = [...new Set(normalizeProjectData(project.data)
        .filter(entry => entry.kind === 'chat' && !explicit?.get(entry.id)?.project_id)
        .map(entry => entry.id))];
    if (!ids.length) return legacy;
    const candidateIds: string[] = [];
    for (const thread of await db.threads.bulkGet(ids)) {
        if (thread && !thread.deleted && !thread.project_id) candidateIds.push(thread.id);
    }
    if (!candidateIds.length) return legacy;

    let owners: Project[];
    try {
        owners = await db.projects.where('chat_ids').anyOf(candidateIds).distinct().toArray();
    } catch {
        owners = await db.projects.toArray();
    }
    const candidates = new Map<string, Project | null | undefined>();
    for (const id of candidateIds) candidates.set(`chat:${id}`, undefined);

    // Repeated entries in one row count once. A second row makes the owner ambiguous.
    for (const owner of owners) {
        if (owner.deleted) continue;
        for (const entry of preservedProjectEntries(owner.data)) {
            const key = projectEntryIdentity(entry);
            if (!key || !candidates.has(key)) continue;
            const previous = candidates.get(key);
            candidates.set(key, previous === undefined || previous === owner ? owner : null);
        }
    }
    for (const id of candidateIds) {
        if (candidates.get(`chat:${id}`)?.id === projectId) legacy.add(id);
    }
    return legacy;
}

async function projectThreadRows(db: Or3DB, projectId: string) {
    const explicit = await db.threads.where('project_id').equals(projectId).toArray();
    const rows = new Map(explicit.map(row => [row.id, row]));
    const legacy = await legacyProjectMembers(db, projectId, rows);
    if (legacy.size) {
        for (const row of await db.threads.bulkGet([...legacy])) {
            if (row && !row.project_id) rows.set(row.id, row);
        }
    }
    return { rows: [...rows.values()].sort(compare), legacy };
}

interface PageOptions { limit: number; type: 'all' | 'thread' | 'document'; filter: FamilyFilter }

export async function readFamilyPage(db: Or3DB, options: PageOptions) {
    const [threads, documents] = await Promise.all([
        readThreadHeaders(db, options),
        readDocuments(db, options),
    ]);
    const top = [...threads,
        ...documents.map((record) => ({ record, item: documentToSidebar(record) }))].sort((a, b) => compare(a.record, b.record));
    return { items: top.slice(0, options.limit).map((row) => row.item), hasMore: top.length > options.limit };
}

// The sparse index includes titles but not created_at. Keep ties at the
// activity boundary so the final sort can use the same ordering as threads.
async function recentDocumentIds(db: Or3DB, { limit, filter }: PageOptions) {
    const ids: string[] = [];
    let before: ExplorerItemKey | undefined;
    let boundary: number | undefined;
    for (;;) {
        // indexeddb-resilience: readDocuments retries the entire selection on the postType index.
        const keys = await db.posts.where('explorer_item_key')
            .between(['active', 'document'], before ?? ['active', 'document', Dexie.maxKey], true, false)
            .reverse().limit(100).keys() as unknown as ExplorerItemKey[];
        for (const [, , updated, title, id] of keys) {
            if (boundary !== undefined && updated < boundary) return ids;
            if (filter.excludedIds?.document.has(id)
                || !matchesSidebarTitle(title, filter.query, 'Untitled Document')) continue;
            ids.push(id);
            if (ids.length > limit) boundary = updated;
        }
        if (keys.length < 100) return ids;
        before = keys.at(-1);
    }
}

async function readDocuments(db: Or3DB, options: PageOptions) {
    if (options.type === 'thread' || options.filter.pinned === true) return [];
    const documents: SidebarDocument[] = [];
    const projectId = options.filter.projectId;
    if (projectId !== undefined) {
        const project = await db.projects.get(projectId);
        if (!project || project.deleted) return [];
        const ids = new Set(normalizeProjectData(project.data).filter(entry => entry.kind === 'doc').map(entry => entry.id));
        const sources = await db.posts.where('[postType+title]')
            .equals([PROJECT_POST_TYPES.source, project.id]).toArray();
        for (const row of sources) {
            if (row.deleted) continue;
            const source = readPersistedProjectRecord(ProjectSourceSchema, row.content);
            if (source?.kind === 'document') ids.add(source.item_id);
        }
        for (const row of await db.posts.bulkGet([...ids])) {
            if (row && documentMatches(row, options.filter)) documents.push(row);
        }
    } else {
        // Small catalogs use getAll on the type index. Avoid loading every
        // document body in large workspaces, especially during title search.
        const docs = db.posts.where('postType').equals('doc');
        const count = await docs.count();
        if (!count) return [];
        let rows: (Post | undefined)[];
        if (count <= 100) rows = await docs.toArray();
        else {
            try {
                rows = await db.posts.bulkGet(await recentDocumentIds(db, options));
            } catch {
                // Keep only the most recent page, even on a large document catalog.
                await docs.each(row => {
                    if (!documentMatches(row, options.filter)) return;
                    const { id, title, updated_at, created_at, postType } = row;
                    documents.push({ id, title, updated_at, created_at, postType });
                    if (documents.length >= 2 * (options.limit + 1)) {
                        documents.sort(compare);
                        documents.length = options.limit + 1;
                    }
                });
                rows = [];
            }
        }
        for (const row of rows) if (row && documentMatches(row, options.filter)) documents.push(row);
    }
    return documents.sort(compare).slice(0, options.limit + 1);
}

async function parentIds(db: Or3DB, candidates: string[]) {
    if (!candidates.length) return [];
    try {
        return await db.threads.where('parent_thread_id').anyOf(candidates).uniqueKeys();
    } catch {
        // Fall back to the original point reads if the browser rejects a key cursor.
        const ids = await Promise.all(candidates.map(async id =>
            await db.threads.where('parent_thread_id').equals(id).first() ? id : undefined));
        return ids.filter((id): id is string => id !== undefined);
    }
}

async function readThreadHeaders(db: Or3DB, options: PageOptions) {
    if (options.type === 'document') return [];
    const resolver = rootResolver(db); const roots = new Set<string>();
    const project = options.filter.projectId === undefined ? undefined : await projectThreadRows(db, options.filter.projectId);
    const legacy = project?.legacy;
    const families: Array<{ member: Thread; root: Root }> = [];
    // A small library fits in one bounded primary-store read. Derive parents
    // from all rows (including hidden children) without a second index cursor.
    const small = options.filter.projectId === undefined && await db.threads.count() <= FAMILY_PAGE_SIZE
        ? await db.threads.limit(FAMILY_PAGE_SIZE + 1).toArray() : undefined;
    const complete = small && small.length <= FAMILY_PAGE_SIZE ? small.sort(compare) : undefined;
    const pages = complete ? [complete] : project ? [project.rows] : threadPages(db);
    for await (const page of pages) {
        resolver.seed(page);
        for (const member of page) {
            if (!allowed(member, options.filter, legacy)) continue;
            // A visible root is already its own original. Only branches need
            // the asynchronous ancestry walk (including damaged-link handling).
            const root = member.parent_thread_id ? await resolver.resolve(member) : { id: member.id, original: member };
            if (roots.has(root.id)) continue;
            roots.add(root.id); families.push({ member, root });
            if (families.length > options.limit) break;
        }
        if (families.length > options.limit) break;
    }
    const isBranch = (row: Thread) => row.parent_thread_id || row.forked || row.branch_mode === 'compacted';
    const candidates = families.flatMap(({ member }) => isBranch(member) ? [] : [member.id]);
    const parents = new Set(complete
        ? complete.flatMap(row => row.parent_thread_id ? [row.parent_thread_id] : [])
        : await parentIds(db, candidates));
    const threads: Array<{ record: Thread; item: UnifiedSidebarItem }> = [];
    for (const { member, root } of families) {
        const item = threadToSidebar(member);
        if (isBranch(member) || parents.has(member.id)) {
            const original = root.original && allowed(root.original, { projectId: options.filter.projectId }, legacy)
                ? root.original : undefined;
            item.title = original ? original.title || 'Untitled Chat' : item.title;
            item.family = { kind: 'group-header', key: `family:${root.id}`,
            rootId: root.id, expanded: false, searchExpanded: false, damaged: root.damaged, originalId: original?.id };
        }
        threads.push({ record: member, item });
    }
    return threads;
}

async function legacyFamilyRows(db: Or3DB, rootId: string) {
    return db.transaction('r', db.threads, async () => {
        const original = await db.threads.get(rootId);
        // Historical rows can lack an activity-index key. Let the same index
        // used by family paging decide membership when we encounter one.
        if (original && !hasActivityKey(original)) return undefined;
        if (original?.parent_thread_id) {
            // A cycle (including a path into one) leaves each row standalone.
            return original.root_thread_id !== rootId && (await resolveSidebarFamilyId(db, original)) === rootId
                ? [original] : [];
        }

        // Parent links, including links through tombstones or to a missing
        // root, define membership. Read keys until a row needs the fallback.
        let indexed: Set<string>;
        try {
            // indexeddb-resilience: undefined selects the shared family scan in createFamilyFallback.
            indexed = new Set(await db.threads.where('root_thread_id').equals(rootId).primaryKeys());
        } catch {
            return undefined;
        }
        const queue = [rootId];
        const legacy: Thread[] = [];
        let narrowReads = 0;
        let scanPages: number | undefined;
        for (let offset = 0; offset < queue.length;) {
            const batch = queue.slice(offset, offset + 100);
            offset += batch.length;
            const missing = batch.filter(id => !indexed.has(id) && id !== rootId);
            if (missing.length) {
                for (const row of await db.threads.bulkGet(missing)) {
                    if (!row) continue;
                    if (!hasActivityKey(row)) return undefined;
                    legacy.push(row);
                }
            }
            // An empty parent ID is treated as absent by the lineage resolver.
            const parents = batch.filter(Boolean);
            if (!parents.length) continue;
            let keys: string[];
            try {
                const children = db.threads.where('parent_thread_id');
                // indexeddb-resilience: undefined selects the shared family scan in createFamilyFallback.
                keys = await (parents.length === 1 ? children.equals(parents[0]!) : children.anyOf(parents)).primaryKeys();
            } catch {
                return undefined;
            }
            for (const id of keys) queue.push(id);
            // A long chain can require one serial read per member. Switch to
            // the shared metadata scan once that costs a workspace page per hop.
            if (keys.length && batch.length < 100 && ++narrowReads >= 8) {
                scanPages ??= Math.ceil(await db.threads.count() / 100);
                if (narrowReads >= scanPages) return undefined;
            }
        }
        if (original && !indexed.has(rootId)) legacy.push(original);
        return legacy;
    });
}

async function scanFamilies(db: Or3DB, projectId?: string) {
    const project = projectId === undefined ? undefined : await projectThreadRows(db, projectId);
    const rows = project?.rows ?? [];
    if (!project) {
        for await (const page of threadPages(db)) rows.push(...page);
    }
    const resolver = rootResolver(db);
    resolver.seed(rows);
    const families = new Map<string, Thread[]>();
    for (const row of rows) {
        const rootId = (await resolver.resolve(row)).id;
        if (projectId === undefined && row.root_thread_id === rootId) continue;
        const members = families.get(rootId);
        if (members) members.push(row);
        else families.set(rootId, [row]);
    }
    return { families, legacy: project?.legacy };
}

/** Share discovered metadata between member paging and latest-compaction lookup in a refresh. */
export function createFamilyFallback(db: Or3DB, filter: FamilyFilter = {}) {
    const byRoot = new Map<string, Promise<Thread[]>>();
    const projectId = filter.projectId;
    let snapshot: ReturnType<typeof scanFamilies> | undefined;
    const scan = () => snapshot ??= scanFamilies(db, projectId);
    const fromSnapshot = (rootId: string) => scan().then(({ families }) => families.get(rootId) ?? []);
    function lookup(rootId: string) {
        if (projectId !== undefined || snapshot) return fromSnapshot(rootId);
        const cached = byRoot.get(rootId);
        if (cached) return cached;
        const rows = legacyFamilyRows(db, rootId).then(found => found ?? fromSnapshot(rootId));
        byRoot.set(rootId, rows);
        return rows;
    }
    // Project expansion always uses the shared scan. Reuse its ownership
    // decisions for every member page and compaction in this refresh only.
    lookup.projectMembers = async (source: Or3DB, id?: string) => {
        if (id === undefined) return;
        if (source !== db || id !== projectId) return legacyProjectMembers(source, id);
        return (await scan()).legacy;
    };
    return lookup;
}

interface FamilyFallback {
    (rootId: string): Promise<Thread[]>;
    projectMembers?(db: Or3DB, projectId?: string): Promise<ReadonlySet<string> | undefined>;
}

// The shared legacy snapshot deliberately omits rows with the correct root
// index. Recover that partition separately if a compound range is rejected.
async function indexedRootRows(db: Or3DB, rootId: string) {
    try {
        return await db.threads.where('root_thread_id').equals(rootId).toArray();
    } catch {
        const rows: Thread[] = [];
        for await (const page of threadPages(db)) {
            for (const row of page) if (row.root_thread_id === rootId) rows.push(row);
        }
        return rows;
    }
}

/** Indexed new members plus lazy legacy discovery, retained only one member page. */
export async function readFamilyMembers(db: Or3DB, rootId: string, limit: number, filter: FamilyFilter, fallback: FamilyFallback = createFamilyFallback(db, filter)) {
    const resolver = rootResolver(db); const members = new Map<string, Thread>();
    const projectMembers = await (fallback.projectMembers ?? legacyProjectMembers)(db, filter.projectId);
    let before: [string, number, number, string] | undefined;
    while (filter.projectId === undefined && members.size <= limit) {
        let indexed: Thread[];
        try {
            indexed = await db.threads.where('[root_thread_id+updated_at+created_at+id]')
                .between([rootId], before ?? [rootId, Dexie.maxKey], true, !before)
                .reverse().limit(50).toArray();
        } catch {
            const rows = await indexedRootRows(db, rootId);
            resolver.seed(rows);
            for (const row of rows) if (hasActivityKey(row) && allowed(row, filter, projectMembers)
                && (await resolver.resolve(row)).id === rootId) members.set(row.id, row);
            break;
        }
        if (!indexed.length) break;
        resolver.seed(indexed);
        for (const row of indexed) if (allowed(row, filter, projectMembers) && (await resolver.resolve(row)).id === rootId) members.set(row.id, row);
        const last = indexed.at(-1)!; before = [rootId, last.updated_at, last.created_at, last.id];
        if (indexed.length < 50) break;
        await Dexie.waitFor(new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
    const original = await db.threads.get(rootId);
    if (original && allowed(original, filter, projectMembers)) members.set(original.id, original);
    const legacy = await fallback(rootId);
    for (const row of legacy) if (allowed(row, filter, projectMembers)) {
        members.set(row.id, row);
        if (members.size > limit + 1) {
            const keep = [...members.values()].sort(compare).slice(0, limit + 1); members.clear(); keep.forEach((row) => members.set(row.id, row));
        }
    }
    const ordered = [...members.values()].sort(compare);
    return { members: ordered.slice(0, limit), hasMore: ordered.length > limit };
}

export async function latestFamilyCompaction(db: Or3DB, rootId: string, filter: FamilyFilter, fallback: FamilyFallback = createFamilyFallback(db, filter)): Promise<string | undefined> {
    const resolver = rootResolver(db); let latest: Thread | undefined;
    const projectMembers = await (fallback.projectMembers ?? legacyProjectMembers)(db, filter.projectId);
    const accept = (row: Thread) => {
        if (!latest || row.created_at > latest.created_at || row.created_at === latest.created_at && row.id > latest.id) latest = row;
    };
    let before: [string, string, number, string] | undefined;
    if (filter.projectId === undefined) for (;;) {
        let page: Thread[];
        try {
            page = await db.threads.where('[root_thread_id+branch_mode+created_at+id]')
                .between([rootId, 'compacted'], before ?? [rootId, 'compacted', Dexie.maxKey], true, !before)
                .reverse().limit(50).toArray();
        } catch {
            const rows = await indexedRootRows(db, rootId);
            resolver.seed(rows);
            for (const row of rows) if (row.branch_mode === 'compacted' && Number.isFinite(row.created_at)
                && allowed(row, { ...filter, query: undefined }, projectMembers)
                && (await resolver.resolve(row)).id === rootId) accept(row);
            break;
        }
        resolver.seed(page);
        for (const row of page) if (allowed(row, { ...filter, query: undefined }, projectMembers) && (await resolver.resolve(row)).id === rootId) { accept(row); break; }
        if (latest || page.length < 50) break;
        const last = page.at(-1)!; before = [rootId, 'compacted', last.created_at, last.id];
    }
    const legacy = await fallback(rootId);
    for (const row of legacy) if (row.branch_mode === 'compacted' && allowed(row, { ...filter, query: undefined }, projectMembers)) accept(row);
    return latest?.id;
}
