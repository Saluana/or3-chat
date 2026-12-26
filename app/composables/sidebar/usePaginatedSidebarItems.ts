import { ref, shallowRef, type Ref, onUnmounted, onActivated, onDeactivated, watch } from 'vue';
import { useHooks } from '~/core/hooks/useHooks';
import { retryLiveQuery } from '~/utils/db/live-query-retry';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { getKvByName, setKvByName } from '~/db/kv';
import type { KvEntry } from '~/core/hooks/hook-types';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import { readFamilyPage, createFamilyFallback, readFamilyMembers, latestFamilyCompaction, resolveSidebarFamilyId, threadToSidebar, documentToSidebar, familyExpansionPreferenceName, FAMILY_PAGE_SIZE, type FamilyFilter } from '~/utils/sidebar/thread-families';

export const threadToUnified = threadToSidebar;
export const docToUnified = documentToSidebar;
const preferenceName = familyExpansionPreferenceName;

/** One flat family model shared by both sidebar consumers. */
export function usePaginatedSidebarItems(options: { type?: 'all' | 'thread' | 'document'; query?: Ref<string>; enabled?: Ref<boolean>;
    projectId?: Ref<string | undefined>; pinned?: Ref<boolean | undefined>; activeIds?: Ref<string[]>;
    excludedIds?: Readonly<Ref<FamilyFilter['excludedIds']>>;
    /** While false, wait (as loading) before reading, e.g. until `excludedIds` is known. */
    ready?: Readonly<Ref<boolean>> } = {}) {
    const items = shallowRef<UnifiedSidebarItem[]>([]); const hasMore = ref(true); const loading = ref(false);
    // The active workspace's history has answered (rows or failure) at least once.
    const loaded = ref(false);
    const activeFamilyIds = shallowRef(new Set<string>());
    const targetCount = ref(FAMILY_PAGE_SIZE); const memberLimits = new Map<string, number>();
    let subscription: { unsubscribe(): void } | undefined; let subscriptionToken = 0; let mounted = false;
    // `loading` controls the empty-view overlay. Existing rows stay visible
    // while paging, but bottom events must still wait for that page to settle.
    let pageRequestPending = false;
    const readFailed = ref(false);
    const filter = (): FamilyFilter => ({ query: options.query?.value.trim(), projectId: options.projectId?.value, pinned: options.pinned?.value });
    async function fetchItems() {
        const db = getDb(); const generation = getWorkspaceGeneration();
        const familyFilter = filter();
        const currentFilter = { ...familyFilter, excludedIds: options.excludedIds?.value };
        const page = await readFamilyPage(db, {
            limit: targetCount.value, type: options.type ?? 'all', filter: currentFilter,
        });
        const names = page.items.flatMap(item => item.family ? [preferenceName(item.family.rootId)] : []);
        let preferences: KvEntry[];
        let filtered = false;
        try {
            preferences = names.length ? await db.kv.where('name').anyOf(names).toArray() : [];
        } catch {
            // Individual reads already apply the KV output hook.
            filtered = true;
            const results = await Promise.all(names.map(name => getKvByName(name, db).catch(() => undefined)));
            preferences = results.filter(row => row !== undefined);
        }
        const hooks = names.length && !filtered ? useHooks() : undefined;
        const filterPreferences = hooks?.hasFilter('db.kv.getByName:filter:output');
        const byName = new Map(preferences.map(row => [row.name, row]));
        const rows: UnifiedSidebarItem[] = []; const fallback = createFamilyFallback(db, currentFilter);
        for (const item of page.items) {
            if (!item.family) { rows.push(item); continue; }
            const rootId = item.family.rootId;
            const preference = byName.get(preferenceName(rootId));
            const saved = hooks && filterPreferences
                ? await hooks.applyFilters('db.kv.getByName:filter:output', preference)
                : preference;
            const expanded = Boolean(currentFilter.query) || saved?.value === 'true';
            item.family.expanded = expanded; item.family.searchExpanded = Boolean(currentFilter.query); rows.push(item);
            if (!expanded) continue;
            const [memberPage, latestCompactionId] = await Promise.all([
                readFamilyMembers(db, rootId, memberLimits.get(rootId) ?? FAMILY_PAGE_SIZE, currentFilter, fallback),
                latestFamilyCompaction(db, rootId, familyFilter, fallback),
            ]);
            const members = memberPage.members.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
            for (const [index, member] of members.entries()) rows.push({ ...threadToSidebar(member),
                family: { kind: 'thread-member', key: 'member:' + rootId + ':' + member.id, rootId, expanded: true,
                    groupUpdatedAt: item.updatedAt,
                    label: member.id === rootId ? 'Original conversation' : member.branch_mode === 'compacted'
                        ? member.id === latestCompactionId ? 'Latest compacted version' : 'Earlier compacted version'
                        : member.fork_reason === 'retry' ? 'Retry' : 'Branch',
                    latestCompactionId, firstMember: index === 0, lastMember: index === members.length - 1 && !memberPage.hasMore,
                    damaged: item.family.damaged, originalId: item.family.originalId } });
            if (memberPage.hasMore) rows.push({ ...item, family: { ...item.family, kind: 'load-more-members', key: 'more-members:' + rootId } });
        }
        if (getDb() !== db || getWorkspaceGeneration() !== generation) throw new Error('Sidebar workspace changed.');
        return { rows, hasMore: page.hasMore };
    }
    function startSubscription() {
        readFailed.value = false;
        if (!mounted) return;
        const token = ++subscriptionToken;
        subscription?.unsubscribe();
        if (options.enabled?.value === false) {
            pageRequestPending = false;
            loading.value = false;
            return;
        }
        pageRequestPending = true;
        loading.value = items.value.length === 0;
        // Reading before the caller's filter is known would show rows that
        // then move elsewhere and cost a second query.
        if (options.ready?.value === false) return;
        const db = getDb(); const generation = getWorkspaceGeneration();
        const current = () => mounted && token === subscriptionToken && getDb() === db && generation === getWorkspaceGeneration();
        subscription = retryLiveQuery(fetchItems, db, current).subscribe({ next: (result) => {
            pageRequestPending = false;
            items.value = result.rows; hasMore.value = result.hasMore; loading.value = false; loaded.value = true;
        }, error: (error) => {
            console.warn('[sidebar] History read failed', error instanceof Error ? error.name : undefined);
            pageRequestPending = false;
            loading.value = false;
            loaded.value = true;
            readFailed.value = true;
        } });
    }
    function loadMore() { if (readFailed.value || pageRequestPending || loading.value || !hasMore.value) return; targetCount.value += FAMILY_PAGE_SIZE; startSubscription(); }
    function reset() { targetCount.value = FAMILY_PAGE_SIZE; memberLimits.clear(); hasMore.value = true; startSubscription(); }
    async function toggleFamily(rootId: string) {
        const db = getDb(); const generation = getWorkspaceGeneration();
        const saved = await getKvByName(preferenceName(rootId), db);
        if (getDb() !== db || generation !== getWorkspaceGeneration()) return;
        await setKvByName(preferenceName(rootId), saved?.value === 'true' ? 'false' : 'true', db,
            { isValid: () => getDb() === db && generation === getWorkspaceGeneration() });
    }
    function loadMoreMembers(rootId: string) { memberLimits.set(rootId, (memberLimits.get(rootId) ?? FAMILY_PAGE_SIZE) + FAMILY_PAGE_SIZE); startSubscription(); }
    async function latestCompaction(rootId: string) {
        const db = getDb(); const generation = getWorkspaceGeneration(); const id = await latestFamilyCompaction(db, rootId, filter());
        return getDb() === db && generation === getWorkspaceGeneration() ? id : undefined;
    }
    // Pane activation only changes highlighting. Do not restart pagination or
    // wait for ancestor lookups before showing the first page.
    let activeSubscription: { unsubscribe(): void } | undefined;
    let activeToken = 0;
    function observeActiveFamilies() {
        const token = ++activeToken;
        activeSubscription?.unsubscribe();
        const ids = options.activeIds?.value.slice() ?? [];
        activeFamilyIds.value = new Set();
        if (!mounted || !ids.length || options.enabled?.value === false) return;
        const db = getDb();
        const generation = getWorkspaceGeneration();
        activeSubscription = retryLiveQuery(async () => {
            const threads = await db.threads.bulkGet(ids);
            return Promise.all(threads.flatMap(thread => thread ? [resolveSidebarFamilyId(db, thread)] : []));
        }, db, () => mounted && token === activeToken && db === getDb() && generation === getWorkspaceGeneration(), [250]).subscribe({
            next(roots) { activeFamilyIds.value = new Set(roots); },
            error() { /* indexeddb-resilience: Missing highlights must not hide the list. */ },
        });
    }
    const stopWorkspace = subscribeActiveWorkspaceDb(() => {
        items.value = [];
        loaded.value = false;
        reset();
        observeActiveFamilies();
    });
    watch(() => [options.query?.value, options.projectId?.value, options.pinned?.value, options.enabled?.value], reset);
    // One restart when the exclusions arrive together with readiness.
    watch([() => options.excludedIds?.value, () => options.ready?.value], startSubscription);
    watch(() => options.enabled?.value, observeActiveFamilies);
    watch(() => options.activeIds?.value.slice(), (ids, previous) => {
        if (ids?.length !== previous?.length || ids?.some((id, index) => id !== previous?.[index])) observeActiveFamilies();
    });
    function activate() {
        if (mounted) return;
        mounted = true;
        startSubscription();
        observeActiveFamilies();
    }
    function deactivate() {
        mounted = false;
        subscriptionToken++;
        activeToken++;
        subscription?.unsubscribe();
        activeSubscription?.unsubscribe();
        pageRequestPending = false;
        loading.value = false;
    }
    if (typeof window !== 'undefined') activate();
    onActivated(activate);
    onDeactivated(deactivate);
    onUnmounted(() => { deactivate(); stopWorkspace(); });
    return { items, activeFamilyIds, hasMore, loading, loaded, readFailed, loadMore, reset, toggleFamily, loadMoreMembers, latestCompaction };
}
