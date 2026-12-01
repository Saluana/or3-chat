import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { Thread, Project, Post } from '~/db';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { createDb, buildIndex, searchWithIndex } from '~/core/search/orama';

interface IndexDoc {
    id: string;
    recordId: string;
    kind: 'thread' | 'project' | 'doc';
    title: string;
    updated_at: number;
}

const isDocPost = (post: Post) => post.postType === 'doc' && isVisibleWorkspaceItem(post);

/** Restore input order from the bounded hit list without scanning every row per query. */
function orderedMatches<T extends { id: string }>(rows: Ref<T[]>, kind: IndexDoc['kind']) {
    const positions = computed(() => {
        const byId = new Map<string, number>();
        rows.value.forEach((row, position) => byId.set(`${kind}:${row.id}`, position));
        return byId;
    });
    return (hits: ReadonlySet<string>) => {
        const matched: number[] = [];
        const byId = positions.value;
        for (const hit of hits) {
            const position = byId.get(hit);
            if (position !== undefined) matched.push(position);
        }
        return matched.sort((a, b) => a - b).map(position => rows.value[position]!);
    };
}

/** Title search with an instance-owned index and immediate stale-result retirement. */
export function useSidebarSearch(
    threads: Ref<Thread[]>,
    projects: Ref<Project[]>,
    documents: Ref<Post[]>
) {
    const query = ref('');
    const threadResults = ref<Thread[]>([]);
    const projectResults = ref<Project[]>([]);
    const documentResults = ref<Post[]>([]);
    const ready = ref(false);
    const busy = ref(false);
    let dbInstance: unknown = null;
    let indexedDocs: IndexDoc[] | null = null;
    let revision = 0;
    let queryToken = 0;
    let disposed = false;
    // Re-read after awaits: scope disposal can run while indexing is suspended.
    const isDisposed = () => disposed;
    let warnedFallback = false;
    let pendingBuild: Promise<void> | null = null;
    let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
    let queryTimer: ReturnType<typeof setTimeout> | undefined;
    // Owners replace these arrays when the new workspace loads. Until then,
    // neither a pending timer nor a manual search may expose their previous rows.
    const retiredInputs = shallowRef<[Thread[] | null, Project[] | null, Post[] | null]>([null, null, null]);
    watch([threads, projects, documents], ([nextThreads, nextProjects, nextDocuments]) => {
        const retired = retiredInputs.value;
        if (retired[0] && retired[0] !== nextThreads) retired[0] = null;
        if (retired[1] && retired[1] !== nextProjects) retired[1] = null;
        if (retired[2] && retired[2] !== nextDocuments) retired[2] = null;
    }, { flush: 'sync' });
    const visibleThreads = computed(() => threads.value === retiredInputs.value[0] ? [] : threads.value.filter(t => !t.deleted));
    const visibleProjects = computed(() => projects.value === retiredInputs.value[1] ? [] : projects.value.filter(p => !p.deleted));
    const visibleDocuments = computed(() => documents.value === retiredInputs.value[2] ? [] : documents.value.filter(isDocPost));
    const matchingThreads = orderedMatches(visibleThreads, 'thread');
    const matchingProjects = orderedMatches(visibleProjects, 'project');
    const matchingDocuments = orderedMatches(visibleDocuments, 'doc');
    const docs = computed<IndexDoc[]>(() => [
        ...visibleThreads.value.map(t => ({ id: `thread:${t.id}`, recordId: t.id, kind: 'thread' as const,
            title: t.title?.trim() || 'Untitled Thread', updated_at: t.updated_at })),
        ...visibleProjects.value.map(p => ({ id: `project:${p.id}`, recordId: p.id, kind: 'project' as const,
            title: p.name.trim() || 'Untitled Project', updated_at: p.updated_at })),
        ...visibleDocuments.value.map(d => ({ id: `doc:${d.id}`, recordId: d.id, kind: 'doc' as const,
            title: d.title.trim() || 'Untitled', updated_at: d.updated_at })),
    ]);

    function fallback(raw: string, failed = false) {
        const needle = raw.toLowerCase();
        threadResults.value = visibleThreads.value.filter(t => (t.title?.trim() || 'Untitled Thread').toLowerCase().includes(needle));
        projectResults.value = visibleProjects.value.filter(p => (p.name.trim() || 'Untitled Project').toLowerCase().includes(needle));
        documentResults.value = visibleDocuments.value.filter(d => (d.title.trim() || 'Untitled').toLowerCase().includes(needle));
        if (failed && !warnedFallback) {
            warnedFallback = true;
            console.warn('[useSidebarSearch] fallback substring search used');
        }
    }

    async function ensureIndex(): Promise<void> {
        if (import.meta.server || disposed) return;
        if (pendingBuild) return pendingBuild;
        if (dbInstance && indexedDocs === docs.value) return;
        const build = (async () => {
            busy.value = true;
            try {
                while (!isDisposed()) {
                    const snapshot = docs.value;
                    // Dexie can publish new objects with identical indexed fields.
                    // IDs include the kind, so this also checks membership and order.
                    const previousDocs = indexedDocs;
                    if (dbInstance && previousDocs?.length === snapshot.length && snapshot.every((doc, i) => {
                        const previous = previousDocs[i]!;
                        return doc.id === previous.id && doc.title === previous.title
                            && doc.updated_at === previous.updated_at;
                    })) {
                        indexedDocs = snapshot;
                        ready.value = true;
                        return;
                    }
                    const version = revision;
                    let next: unknown = null;
                    try {
                        next = await createDb({ id: 'string', recordId: 'string', kind: 'string', title: 'string', updated_at: 'number' });
                        if (next) await buildIndex(next, snapshot);
                    } catch {
                        next = null;
                        if (!isDisposed() && version === revision) fallback(query.value.trim(), true);
                    }
                    if (isDisposed()) return;
                    if (version !== revision) continue;
                    dbInstance = next;
                    indexedDocs = next ? snapshot : null;
                    ready.value = Boolean(next);
                    return;
                }
            } finally { busy.value = false; }
        })();
        pendingBuild = build;
        try { await build; }
        finally { if (pendingBuild === build) pendingBuild = null; }
    }

    async function runSearch(): Promise<void> {
        if (isDisposed()) return;
        const token = ++queryToken;
        const version = revision;
        const raw = query.value.trim();
        const isCurrent = () => !disposed && token === queryToken && version === revision && raw === query.value.trim();
        if (!raw) { fallback(raw); return; }
        await ensureIndex();
        if (!isCurrent()) return;
        if (!dbInstance) { fallback(raw); return; }
        try {
            const response = await searchWithIndex(dbInstance, raw, 500, { properties: ['title'] });
            if (!isCurrent()) return;
            const hits = new Set<string>();
            for (const hit of response.hits) {
                const row = hit as { document?: IndexDoc; id?: string };
                const id = row.document?.id ?? row.id;
                if (id !== undefined) hits.add(id);
            }
            if (!hits.size) { fallback(raw); return; }
            threadResults.value = matchingThreads(hits);
            projectResults.value = matchingProjects(hits);
            documentResults.value = matchingDocuments(hits);
        } catch { if (isCurrent()) fallback(raw, true); }
    }

    watch(docs, () => {
        revision += 1;
        queryToken += 1;
        ready.value = false;
        // Retire stale hits synchronously; substring results remain usable while
        // rebuilding, including edits that leave IDs and timestamps unchanged.
        fallback(query.value.trim());
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(() => { void runSearch(); }, 300);
    }, { flush: 'sync' });
    watch(query, () => {
        queryToken += 1;
        clearTimeout(queryTimer);
        // A cleared query is pass-through immediately. Other queries keep their
        // previous display until debounce, but cannot receive old completions.
        if (!query.value.trim()) { fallback(''); return; }
        queryTimer = setTimeout(() => { void runSearch(); }, 120);
    }, { flush: 'sync' });
    const stopWorkspace = subscribeActiveWorkspaceDb(() => {
        revision += 1;
        queryToken += 1;
        dbInstance = null;
        indexedDocs = null;
        ready.value = false;
        retiredInputs.value = [threads.value, projects.value, documents.value];
        fallback(query.value.trim());
    });
    fallback('');
    onScopeDispose(() => {
        disposed = true;
        queryToken += 1;
        clearTimeout(rebuildTimer);
        clearTimeout(queryTimer);
        stopWorkspace();
    });
    return { query, threadResults, projectResults, documentResults, ready, busy, rebuild: ensureIndex, runSearch };
}

export default useSidebarSearch;
