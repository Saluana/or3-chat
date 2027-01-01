<script setup lang="ts">
import { pluginApi } from '~/utils/remote-plugin-api';

/** The Shop and My plugins. My plugins also works while the Shop is closed. Prompts and connectors live in their own places. */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { PanePluginApi } from '~/plugins/pane-plugin-api.client';
import type { ShopFront } from '~~/shared/shop/storefront';
import { SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { ShopCardItem, ShopCatalogPage, ShopCatalogResponse, ShopShelfPage, ShopItem, ShopPlugin, ShopPluginDetails } from '~~/shared/shop/view';
import { useMarketplaceAccount } from '~/composables/marketplace/useMarketplace';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import {
    findOpenShopTab, MY_PLUGINS_PANE_ID, openShopPane, SHOP_PANE_ID, useShopListingIntent,
    useShopChanges, useShopSessionVersion, useShopTabViews, useShopViewIntent, type ShopView,
} from '~/composables/shop/useShopNavigation';
import { holdLeavingView } from '~/utils/motion';
import ShopCard from './ShopCard.vue';
import ShopFilters from './ShopFilters.vue';
import ShopFeatured from './ShopFeatured.vue';
import ShopLibrary from './ShopLibrary.vue';
import ShopPluginPage from './ShopPluginPage.vue';
import ShopStorefront from './ShopStorefront.vue';
import { sameListing, shopDetailsCache } from './shop-details-cache';
import { shopError, shopNoun } from './shop-ui';

defineOptions({ name: 'ShopPane' });

const props = withDefaults(defineProps<{
    initialView?: ShopView;
    paneId?: string;
    tabId?: string;
    focused?: boolean;
    recordId?: string | null;
    postType?: string;
    postApi?: PanePluginApi['posts'] | null;
}>(), { initialView: 'home', focused: true });
const emit = defineEmits<{ 'tab-title': [title: string, tabId?: string] }>();

const session = useSessionContext();
const listingIntent = useShopListingIntent();
const viewIntent = useShopViewIntent();
const tabViews = useShopTabViews();
const sessionVersion = useShopSessionVersion();
const paneSessionVersion = sessionVersion.value;
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);
const root = useTemplateRef<HTMLElement>('root');
/** The open view. The one it replaces stays in the page while it fades out. */
const currentView = useTemplateRef<HTMLElement>('current-view');

const isActive = ref(true);
let savedScrollTop = 0;
const view = ref<ShopView>(props.initialView);
const tabView = reactive({ view: view.value });
const shopOpen = ref(session.data.value?.shopEnabled === true);
const catalog = shallowRef<ShopCatalogPage | null>(null);
const rows = shallowRef<ShopCatalogPage['categoryPreviews']>([]);
type PluginLibrary = { items: ShopPlugin[]; hiddenItems: ShopPlugin[]; complete: boolean };
const library = shallowRef<PluginLibrary | null>(null);
// A site owner may open the release review. Shop itself never needs a linked account.
const site = useMarketplaceAccount();
watch([view, workspaceId, sessionVersion, () => session.data.value?.session?.user?.id],
    ([current, workspace, , user]) => {
        site.invalidate();
        if (current === 'library' && workspace && user) void site.load();
    }, { immediate: true, flush: 'sync' });
const showHidden = ref(false);
const hiddenCount = computed(() => library.value?.hiddenItems?.length ?? 0);
watch(hiddenCount, count => { if (!count) showHidden.value = false; });
const search = ref('');
const category = ref('');
const kind = ref<ShopItemKind | ''>('');
const loading = ref(true);
const loadingMore = ref(false);
const failure = ref('');
const loadMoreFailure = ref('');
const libraryDirty = ref(false);
let libraryRevision = 0;

const selected = shallowRef<ShopCardItem | null>(null);
const details = shallowRef<ShopPluginDetails | null>(null);
const detailsFailed = ref(false);
const detailsUnavailable = ref(false);
const loadingDetails = ref(false);
const loadingLinked = ref(false);
const failedLinkedId = ref<string | null>(null);
let selectedMutated = false;
const mediaCache = shopDetailsCache((id, signal) => fetchDetails(id, signal, false, true));

// Commit filters with their results so pending requests cannot relabel the previous grid.
const shelf = ref('');
const displayedFilters = shallowRef({ search: '', category: '', kind: '' as ShopItemKind | '', shelf: '' });
const shelfTitle = ref('');
const automatic = computed<ShopFront<ShopCardItem>>(() => ({
    sections: rows.value.map(row => ({ ...row, kind: 'shelf', title: row.name, subtitle: '', visible: true })),
}));
const filtering = computed(() => Object.values(displayedFilters.value).some(Boolean));
const featuredId = ref('');
const featured = computed(() => {
    const page = catalog.value;
    return page?.featured.length ? page.featured : page?.items.length ? page.items.slice(0, 1) : rows.value[0]?.items.slice(0, 1) ?? [];
});
const resultCount = computed(() => {
    const total = catalog.value?.total ?? 0;
    return `${total} ${noun(total)}`;
});
/** Choosing a filter fades the new results in. Typing does not, so the cards stay steady. */
const resultsKey = computed(() => `${filtering.value}:${displayedFilters.value.kind}:${displayedFilters.value.category}:${displayedFilters.value.shelf}`);
const noun = (count?: number) => shopNoun(displayedFilters.value.kind ? [displayedFilters.value.kind] : catalog.value?.kinds ?? [], count);
const resultsTitle = computed(() => {
    const { category, shelf, kind, search } = displayedFilters.value;
    if (shelf) return shelfTitle.value;
    if (category) return catalog.value?.categories.find(group => group.id === category)?.name ?? 'Results';
    if (kind && !search) return SHOP_KIND_LABELS[kind].many;
    return filtering.value ? 'Results' : `All ${noun()}`;
});
const searchLabel = computed(() => `Search ${(catalog.value?.kinds.length ?? 1) > 1 ? 'the Shop' : shopNoun(catalog.value?.kinds ?? ['plugin'])}`);
let listRequest: AbortController | undefined;
let detailRequest: AbortController | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

const filters = () => ({ search: search.value.trim(), category: category.value, kind: kind.value, shelf: shelf.value });
const draftPending = computed(() => {
    const displayed = displayedFilters.value;
    const draft = filters();
    return draft.search !== displayed.search || draft.category !== displayed.category || draft.kind !== displayed.kind || draft.shelf !== displayed.shelf;
});
async function fetchCatalog(query: ReturnType<typeof filters> & { page?: number }, signal: AbortSignal): Promise<ShopCatalogPage> {
    if (query.shelf) {
        const result = await pluginApi($fetch)<ShopShelfPage, `/api/shop/shelves/${string}`>(`/api/shop/shelves/${encodeURIComponent(query.shelf)}`, {
            query: { page: query.page }, signal,
        });
        if (!signal.aborted) shelfTitle.value = result.title;
        return { ...result, kinds: catalog.value?.kinds ?? [], categories: [], featured: [], categoryPreviews: [], storefront: null };
    }
    const page = await pluginApi($fetch)<ShopCatalogResponse, '/api/shop/catalog'>('/api/shop/catalog', { query: {
        search: query.search || undefined, category: query.category || undefined, kind: query.kind || undefined, page: query.page,
    }, signal });
    const byId = new Map([...page.items, ...page.cards].map(card => [card.pluginId, card]));
    const cards = (ids: string[]) => ids.map(id => byId.get(id)!);
    return {
        ...page, featured: cards(page.featured),
        categoryPreviews: page.categoryPreviews.map(row => ({ ...row, items: cards(row.items) })),
        storefront: page.storefront && { sections: page.storefront.sections.map(section =>
            section.kind === 'banner' ? section : { ...section, items: cards(section.items) }) },
    };
}

async function load(): Promise<void> {
    if (paneSessionVersion !== sessionVersion.value) return;
    listRequest?.abort();
    const request = listRequest = new AbortController();
    const { signal } = request;
    const loadingLibrary = view.value === 'library';
    const revision = libraryRevision;
    loadingMore.value = false;
    loadMoreFailure.value = '';
    loading.value = true;
    failure.value = '';

    try {
        if (loadingLibrary) {
            const answer = await pluginApi($fetch)<PluginLibrary, '/api/shop/library'>('/api/shop/library', { signal });
            if (!signal.aborted && revision === libraryRevision) {
                clearDetailsCache();
                library.value = answer;
                libraryDirty.value = false;
            }
        } else {
            const query = filters();
            const page = await fetchCatalog(query, signal);
            if (signal.aborted) return;
            displayedFilters.value = query;
            catalog.value = page;
            rows.value = page.categoryPreviews;
            clearDetailsCache();
            shopOpen.value = true;
        }
    } catch (error) {
        if (signal.aborted) return;
        if (loadingLibrary) libraryDirty.value = true;
        const { code, message } = shopError(error);
        if (code === 'shop_closed') {
            shopOpen.value = false;
            catalog.value = null;
        } else failure.value = message;
    } finally {
        if (listRequest === request) {
            listRequest = undefined;
            loading.value = false;
        }
    }
}

async function loadMore(): Promise<void> {
    const before = catalog.value;
    if (!before || loading.value || loadingMore.value || draftPending.value) return;
    listRequest?.abort();
    const request = listRequest = new AbortController();
    const { signal } = request;
    loadingMore.value = true;
    try {
        const next = await fetchCatalog({ ...displayedFilters.value, page: before.page + 1 }, signal);
        if (signal.aborted) return;
        const known = new Set(before.items.map((plugin) => plugin.pluginId));
        const added = next.items.filter((plugin) => !known.has(plugin.pluginId));
        const latest = catalog.value ?? before;
        loadMoreFailure.value = '';
        catalog.value = { ...next, featured: latest.featured, storefront: latest.storefront, items: [...latest.items, ...added] };
        await nextTick();
        if (!signal.aborted && added[0]) focusPlugin(added[0].pluginId, '[data-shop-results] ', false);
    } catch (error) {
        if (!signal.aborted) loadMoreFailure.value = shopError(error).message;
    } finally {
        if (listRequest === request) {
            listRequest = undefined;
            loadingMore.value = false;
        }
    }
}

function onSearch(): void {
    clearTimeout(searchTimer);
    listRequest?.abort();
    listRequest = undefined;
    loadingMore.value = false;
    loadMoreFailure.value = '';
    loading.value = true;
    searchTimer = setTimeout(load, 250);
}
function chooseCategory(id: string): Promise<void> {
    clearTimeout(searchTimer);
    category.value = id;
    return load();
}
function chooseKind(id: ShopItemKind | ''): void {
    if (kind.value === id) return;
    clearTimeout(searchTimer);
    kind.value = id;
    category.value = '';
    void load();
}
const shelfReturn = shallowRef<{ section: string; top: number } | null>(null);
async function seeAll(id: string, automatic: boolean): Promise<void> {
    clearTimeout(searchTimer);
    rememberScroll();
    shelfReturn.value = { section: (automatic ? 'category:' : 'shelf:') + id, top: savedScrollTop };
    shelf.value = automatic ? '' : id;
    category.value = automatic ? id : '';
    kind.value = '';
    search.value = '';
    scrollTo(0);
    await load();
    await nextTick();
    if (isActive.value && props.focused && shelfReturn.value) currentView.value?.querySelector<HTMLElement>('[data-shop-results] h3')?.focus({ preventScroll: true });
}
async function backToShop(): Promise<void> {
    const place = shelfReturn.value;
    shelfReturn.value = null;
    shelf.value = '';
    category.value = '';
    await load();
    await nextTick();
    if (!place || draftPending.value || !isActive.value || !props.focused) return;
    scrollTo(place.top);
    currentView.value?.querySelector<HTMLElement>(`[data-shop-section="${CSS.escape(place.section)}"] [data-shop-all]`)?.focus({ preventScroll: true });
}
function clearFilters(): void {
    shelfReturn.value = null;
    shelf.value = '';
    search.value = '';
    kind.value = '';
    void chooseCategory('');
    currentView.value?.querySelector<HTMLElement>('[data-testid="shop-search"] input, input[data-testid="shop-search"]')?.focus();
}

function fetchDetails(id: string, signal: AbortSignal, listing = false, media = false) {
    return pluginApi($fetch)<ShopPluginDetails, `/api/shop/plugins/${string}`>(`/api/shop/plugins/${encodeURIComponent(id)}`, {
        signal, query: { listing: listing ? '1' : undefined, media: media ? '1' : undefined },
    });
}

async function loadFeaturedDetails(id: string): Promise<void> {
    try { await mediaCache.media(id); } catch { /* The hero has bundled artwork. */ }
}

function applyDetails(answer: ShopPluginDetails): void {
    if (selectedMutated && details.value?.plugin.pluginId === answer.plugin.pluginId) {
        details.value = { ...answer, plugin: details.value.plugin };
    } else {
        details.value = answer;
        replace(answer.plugin);
    }
}

async function loadDetails(force = false): Promise<void> {
    const plugin = selected.value;
    if (!plugin) return;
    detailRequest?.abort();
    detailsFailed.value = false;
    detailsUnavailable.value = false;
    const cached = !force ? mediaCache.get(plugin.pluginId) : undefined;
    if (cached) details.value = cached;

    const controller = new AbortController();
    detailRequest = controller;
    loadingDetails.value = true;
    try {
        const data = await fetchDetails(plugin.pluginId, controller.signal);
        if (controller.signal.aborted) return;
        const answer = cached && sameListing(cached.plugin, data.plugin) && data.mediaPending
            ? { ...cached, plugin: data.plugin } : data;
        if (!selectedMutated) mediaCache.remember(answer);
        const focusedHeading = !details.value && currentView.value?.querySelector('[data-shop-heading]') === document.activeElement;
        applyDetails(answer);
        if (focusedHeading) await focusHeading();
    } catch (error) {
        if (controller.signal.aborted) return;
        detailsFailed.value = true;
        detailsUnavailable.value = (error as { statusCode?: number } | null)?.statusCode === 404;
        if (detailsUnavailable.value) {
            mediaCache.forget(plugin.pluginId);
            details.value = null;
        }
    } finally {
        if (detailRequest === controller) {
            detailRequest = undefined;
            loadingDetails.value = false;
        }
    }
}

function refreshDetails(): void {
    if (!selected.value) return;
    selectedMutated = false;
    mediaCache.forget(selected.value.pluginId);
    void loadDetails(true);
}

function markLibraryDirty(): void {
    libraryRevision++;
    libraryDirty.value = true;
}

const changes = useShopChanges();
if (import.meta.client) changes.on((plugin) => {
    if (paneSessionVersion !== sessionVersion.value) return;
    markLibraryDirty();
    if (view.value === 'library' && !selected.value) {
        if (isActive.value) void load();
        else listRequest?.abort();
    }
    if (!plugin) { clearDetailsCache(); return; }
    mediaCache.forget(plugin.pluginId);
    if (selected.value?.pluginId === plugin.pluginId) {
        selectedMutated = true;
        if (details.value) details.value = { ...details.value, plugin };
    }
    replace(plugin);
});

function refreshSitePlugins(): void {
    requestWorkspacePluginReconcile('local-admin-change');
    refreshLibrary();
}

function refreshLibrary(): void {
    markLibraryDirty();
    clearDetailsCache();
    void load();
}

/** One answer updates every place this plugin is shown. */
function replace(plugin: ShopItem): void {
    const swap = (items: ShopCardItem[]) => items.map(item => item.pluginId === plugin.pluginId ? plugin : item);
    if (selected.value?.pluginId === plugin.pluginId) selected.value = plugin;
    if (catalog.value) {
        const { items, featured: picks, storefront } = catalog.value;
        catalog.value = {
            ...catalog.value,
            items: swap(items),
            featured: swap(picks),
            storefront: storefront && {
                sections: storefront.sections.map((section) =>
                    section.kind === 'shelf' ? { ...section, items: swap(section.items) } : section),
            },
        };
    }
    if (library.value && plugin.kind === 'plugin') {
        library.value = { ...library.value, items: library.value.items.map(item => item.pluginId === plugin.pluginId ? plugin : item) };
    }
    rows.value = rows.value.map((row) => ({ ...row, items: swap(row.items) }));
}

let returnTo: { pluginId: string; top: number; section?: string } | null = null;
let clickedTrigger: HTMLElement | null = null;

function rememberTrigger(event: MouseEvent): void {
    clickedTrigger = (event.target as Element | null)?.closest<HTMLElement>('[data-shop-plugin]') ?? null;
}
function focusPlugin(pluginId: string, within = '', preventScroll = true): boolean {
    if (!isActive.value || !props.focused) return false;
    const target = currentView.value?.querySelector<HTMLElement>(`${within}[data-shop-plugin="${CSS.escape(pluginId)}"]`);
    target?.focus({ preventScroll });
    return Boolean(target);
}
async function focusHeading(): Promise<void> {
    await nextTick();
    if (!isActive.value || !props.focused) return;
    currentView.value?.querySelector<HTMLElement>('[data-shop-heading], input[type="search"], [data-testid="shop-open-library"]')?.focus({ preventScroll: true });
}

function rememberScroll(): void {
    if (root.value?.isConnected) savedScrollTop = root.value.scrollTop;
}

function scrollTo(top: number): void {
    savedScrollTop = top;
    if (root.value?.isConnected) root.value.scrollTop = top;
}
async function openPlugin(plugin: ShopCardItem): Promise<void> {
    const section = clickedTrigger?.dataset.shopPlugin === plugin.pluginId
        ? clickedTrigger?.closest<HTMLElement>('[data-shop-section]')?.dataset.shopSection
        : undefined;
    clickedTrigger = null;
    rememberScroll();
    returnTo = { pluginId: plugin.pluginId, section, top: savedScrollTop };
    selectedMutated = false;
    selected.value = plugin;
    details.value = null;
    void loadDetails();
    await focusHeading();
    scrollTo(0);
}
function cancelDetails(): void {
    detailRequest?.abort();
    detailRequest = undefined;
    loadingDetails.value = false;
    loadingLinked.value = false;
    failedLinkedId.value = null;
    selected.value = null;
    details.value = null;
}
async function closePlugin(): Promise<void> {
    if (failedLinkedId.value) failure.value = '';
    cancelDetails();
    if ((view.value === 'library' && libraryDirty.value) || (view.value === 'home' && !catalog.value)) void load();
    const place = returnTo;
    returnTo = null;
    await nextTick();
    if (place) {
        scrollTo(place.top);
        if (place.section && focusPlugin(place.pluginId, `[data-shop-section="${CSS.escape(place.section)}"] `)) return;
        if (focusPlugin(place.pluginId)) return;
    }
    await focusHeading();
}
async function show(next: ShopView): Promise<void> {
    clearTimeout(searchTimer);
    listRequest?.abort();
    listRequest = undefined;
    loading.value = false;
    loadingMore.value = false;
    cancelDetails();
    returnTo = null;
    view.value = next;
    if (failure.value || (next === 'home' ? !catalog.value || draftPending.value : !library.value || libraryDirty.value)) void load();
    await focusHeading();
    scrollTo(0);
}

async function navigateView(next: ShopView): Promise<void> {
    // Let the click's pane focus settle before activating a different split.
    await nextTick();
    const appId = next === 'library' ? MY_PLUGINS_PANE_ID : SHOP_PANE_ID;
    const otherTab = findOpenShopTab(appId);
    if (otherTab && otherTab.id !== props.tabId) {
        await openShopPane(appId, true);
        return;
    }
    await show(next);
}

async function openLinkedPlugin(id: string): Promise<void> {
    clearTimeout(searchTimer);
    listRequest?.abort();
    listRequest = undefined;
    loading.value = false;
    loadingMore.value = false;
    cancelDetails();
    const request = detailRequest = new AbortController();
    view.value = 'home';
    const previousTop = returnTo?.top;
    rememberScroll();
    returnTo = { pluginId: id, top: previousTop ?? savedScrollTop };
    loadingLinked.value = true;
    failure.value = '';
    try {
        const answer = await fetchDetails(id, request.signal, true);
        if (request.signal.aborted) return;
        selectedMutated = false;
        detailsFailed.value = false;
        detailsUnavailable.value = false;
        mediaCache.remember(answer);
        details.value = answer;
        selected.value = answer.plugin;
        await focusHeading();
        if (!request.signal.aborted) scrollTo(0);
    } catch (error) {
        if (request.signal.aborted) return;
        failedLinkedId.value = id;
        failure.value = shopError(error).message;
        await focusHeading();
    } finally {
        if (detailRequest === request) {
            detailRequest = undefined;
            loadingLinked.value = false;
        }
    }
}

function retry(): void {
    if (failedLinkedId.value) void openLinkedPlugin(failedLinkedId.value);
    else void load();
}

let mounted = false;
function syncTabView(): void {
    if (!props.tabId || paneSessionVersion !== sessionVersion.value) return;
    tabView.view = view.value;
    tabViews.value.set(props.tabId, tabView);
    emit('tab-title', view.value === 'home' ? 'Shop' : 'My plugins', props.tabId);
}

function consumeIntents(): boolean {
    if (!mounted || !isActive.value || !props.focused || paneSessionVersion !== sessionVersion.value) return false;
    const listing = listingIntent.value;
    const command = viewIntent.value;
    const targetsThisTab = command && command.tabId === props.tabId;
    if (listing && shopOpen.value && props.initialView !== 'library' &&
        (typeof listing === 'string' || listing.targetTabId === props.tabId)) {
        listingIntent.value = null;
        if (targetsThisTab) viewIntent.value = null;
        void openLinkedPlugin(typeof listing === 'string' ? listing : listing.id);
        return true;
    }
    if (targetsThisTab) {
        viewIntent.value = null;
        if (view.value !== command.view) {
            void show(command.view);
            return true;
        }
        if (command.focus) void focusHeading();
    }
    return false;
}

watch(view, syncTabView);
watch(() => session.data.value?.shopEnabled, (enabled) => {
    shopOpen.value = enabled === true;
    clearDetailsCache();
    if (enabled && mounted && !consumeIntents() && view.value === 'home' && !catalog.value
        && !listRequest && !loadingLinked.value && !selected.value && !failedLinkedId.value) void load();
});
function clearDetailsCache(): void {
    mediaCache.clear();
}
function resetPaneData(): void {
    clearTimeout(searchTimer);
    listRequest?.abort();
    listRequest = undefined;
    loading.value = false;
    loadingMore.value = false;
    failure.value = '';
    loadMoreFailure.value = '';
    catalog.value = null;
    library.value = null;
    markLibraryDirty();
    featuredId.value = '';
    shelfReturn.value = null;
    shelf.value = '';
    rows.value = [];
    returnTo = null;
    clickedTrigger = null;
    cancelDetails();
    clearDetailsCache();
}
watch([() => session.data.value?.session?.user?.id, sessionVersion], () => {
    resetPaneData();
    scrollTo(0);
}, { flush: 'sync' });
watch(() => {
    const current = session.data.value?.session;
    return JSON.stringify([current?.role, current?.authorizationRevision, [...(current?.entitlements ?? [])].sort()]);
}, () => {
    clearDetailsCache();
    if (!mounted || paneSessionVersion !== sessionVersion.value) return;
    if (selected.value) {
        details.value = null;
        void loadDetails(true);
    }
    void load();
}, { flush: 'sync' });
watch(workspaceId, (next, previous) => {
    clearTimeout(searchTimer);
    if (paneSessionVersion !== sessionVersion.value) return;
    // Keep the initial load while the session hydrates, unless a search was queued.
    if (!previous) {
        if (draftPending.value) void load();
        return;
    }
    resetPaneData();
    void load();
});
function refreshPendingUpdates() {
    if (isActive.value && document.visibilityState === 'visible' && view.value === 'library' && !selected.value &&
        !listRequest && library.value?.items.some(plugin => plugin.action === 'update-pending')) refreshSitePlugins();
}
onMounted(() => {
    document.addEventListener('visibilitychange', refreshPendingUpdates);
    mounted = true;
    syncTabView();
    if (!consumeIntents()) void load();
});
onDeactivated(() => {
    isActive.value = false;
    // KeepAlive can detach the scroll container before this hook runs.
    rememberScroll();
});
onActivated(async () => {
    isActive.value = true;
    await nextTick();
    if (!isActive.value) return;
    scrollTo(savedScrollTop);
    refreshPendingUpdates();
    if (!consumeIntents() && view.value === 'library' && libraryDirty.value && !selected.value && (!listRequest || listRequest.signal.aborted)) void load();
});
watch([listingIntent, viewIntent, () => props.focused], consumeIntents, { flush: 'post' });
onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', refreshPendingUpdates);
    mounted = false;
    isActive.value = false;
    if (props.tabId && tabViews.value.get(props.tabId) === tabView) tabViews.value.delete(props.tabId);
    clearTimeout(searchTimer);
    listRequest?.abort();
    listRequest = undefined;
    cancelDetails();
    clearDetailsCache();
});
</script>

<template>
    <section ref="root" class="shop-pane scrollbars" aria-label="Shop" data-testid="shop-pane" @click.capture="rememberTrigger" @scroll.passive="rememberScroll">
        <div class="shop-content" :class="{ 'shop-library-content': view === 'library' && !selected }">
            <div class="or3-view-stack flex-1">
                <Transition name="or3-reveal" @before-leave="holdLeavingView">
                    <div :key="selected ? `listing:${selected.pluginId}` : view" ref="current-view" class="flex flex-col gap-5">
                        <template v-if="selected">
                        <UButton class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left" @click="closePlugin">
                            {{ view === 'library' ? 'My plugins' : 'Shop' }}
                        </UButton>
                        <ShopPluginPage v-if="details" :plugin="details.plugin" :details="details" :load-media="mediaCache.media" :failed="detailsFailed" :unavailable="detailsUnavailable" :checking="loadingDetails" :shareable="view === 'home' && shopOpen && !detailsFailed" @refresh="refreshDetails" />
                        <div v-else class="shop-message">
                            <h2 tabindex="-1" class="text-2xl font-semibold outline-none" data-shop-heading>{{ selected.name }}</h2>
                            <p>{{ selected.summary }}</p>
                            <p v-if="detailsUnavailable" role="alert" data-testid="shop-details-unavailable">This listing is no longer available.</p>
                            <template v-else-if="detailsFailed">
                                <p role="alert">Couldn’t load the listing.</p>
                                <UButton @click="refreshDetails">Try again</UButton>
                            </template>
                            <USkeleton v-else class="or3-loading-delay h-40 w-full" />
                        </div>
                        </template>

                        <template v-else-if="loadingLinked || failedLinkedId">
                            <UButton class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left" @click="closePlugin">Shop</UButton>
                            <div v-if="failedLinkedId" class="shop-message" role="alert" data-testid="shop-error">
                                <h3 class="text-lg font-semibold" tabindex="-1" data-shop-heading>Couldn’t load the listing</h3>
                                <p class="text-(--ui-text-muted)">{{ failure }}</p>
                                <UButton @click="retry">Try again</UButton>
                            </div>
                            <p v-else role="status" class="or3-loading-delay text-(--ui-text-muted)">Loading listing…</p>
                        </template>

                        <template v-else>
                        <header class="flex flex-wrap items-center justify-between gap-3">
                            <h2 class="text-2xl font-semibold outline-none" tabindex="-1" data-shop-heading>{{ view === 'library' ? 'My plugins' : 'Shop' }}</h2>
                            <UButton v-if="view === 'home'" color="neutral" variant="soft" icon="i-lucide-library" data-testid="shop-open-library" @click="navigateView('library')">My plugins</UButton>
                            <div v-else class="flex flex-wrap items-center gap-2">
                                <UButton v-if="site.canInstall.value" color="neutral" variant="outline"
                                    icon="i-lucide-download" to="/admin/plugin-updates">
                                    Check for updates
                                </UButton>
                                <UButton v-else color="neutral" variant="ghost" icon="i-lucide-refresh-cw"
                                    aria-label="Refresh my plugins" title="Refresh my plugins" :loading="loading"
                                    @click="refreshSitePlugins" />
                                <UButton v-if="hiddenCount" color="neutral" variant="ghost" icon="i-lucide-eye-off" :aria-expanded="showHidden" @click="showHidden = !showHidden">
                                    {{ showHidden ? 'Collapse' : 'Show hidden' }} ({{ hiddenCount }})
                                </UButton>
                                <UButton v-if="shopOpen" color="neutral" variant="soft" icon="i-lucide-store" data-testid="shop-open-home" @click="navigateView('home')">Shop</UButton>
                            </div>
                        </header>

                        <UButton v-if="view === 'home' && shelfReturn" class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left" @click="backToShop">Back to Shop</UButton>
                        <div v-else-if="view === 'home' && shopOpen && (catalog?.categories.length || catalog?.total || catalog?.items.length || filtering)" class="or3-new-content flex flex-col gap-5">
                            <UInput
                                v-model="search"
                                type="search"
                                icon="i-lucide-search"
                                size="lg"
                                :placeholder="searchLabel"
                                :aria-label="searchLabel"
                                maxlength="80"
                                data-testid="shop-search"
                                @update:model-value="onSearch"
                            />
                            <ShopFilters v-if="catalog" :kinds="catalog.kinds" :categories="catalog.categories" :kind="kind" :category="category" @kind="chooseKind" @category="chooseCategory" />
                        </div>

                        <p role="status" class="sr-only">{{ view === 'home' && filtering && !loading ? resultCount : '' }}</p>
                        <div v-if="failure" class="shop-message" role="alert" data-testid="shop-error">
                            <h3 class="text-lg font-semibold">{{ view === 'library' ? 'Couldn’t load your plugins' : 'Couldn’t load the Shop' }}</h3>
                            <p class="text-(--ui-text-muted)">{{ failure }}</p>
                            <UButton :loading="loading" @click="retry">Try again</UButton>
                        </div>

                        <ShopLibrary
                            v-if="view === 'library' && library"
                            :items="library.items"
                            :hidden-items="library.hiddenItems ?? []"
                            :show-hidden="showHidden"
                            :complete="library.complete"
                            :shop-open="shopOpen"
                            data-shop-section="library"
                            @open="openPlugin"
                            @dirty="markLibraryDirty"
                            @refresh="refreshLibrary"
                            @browse="navigateView('home')"
                        />

                        <div v-else-if="view === 'home' && !shopOpen && !loading && !failure" class="shop-message" data-testid="shop-closed">
                            <h3 class="text-lg font-semibold">The Shop is closed</h3>
                            <p class="text-(--ui-text-muted)">Plugins you already have are still in My plugins.</p>
                        </div>

                        <div v-else-if="view === 'home' && catalog" class="transition-opacity duration-150 motion-reduce:transition-none" :class="{ 'opacity-60': loading }" :aria-busy="loading || loadingMore">
                            <div :key="resultsKey" class="or3-new-content flex flex-col gap-8">
                                <template v-if="filtering">
                                    <div v-if="!catalog.total && !loading && !failure" class="shop-message" data-testid="shop-no-results" data-shop-results>
                                        <h3 class="text-lg font-semibold" tabindex="-1">No {{ noun() }} match</h3>
                                        <p class="text-(--ui-text-muted)">Try another word, type, or category.</p>
                                        <UButton color="neutral" variant="soft" @click="clearFilters">Show everything</UButton>
                                    </div>
                                </template>
                                <ShopStorefront v-else-if="catalog.storefront?.sections.length" :front="catalog.storefront" @open="openPlugin" @all="seeAll($event, false)" />
                                <div v-else-if="!catalog.total && !catalog.items.length" class="shop-message" data-testid="shop-empty">
                                    <h3 class="text-lg font-semibold">Nothing in the Shop yet</h3>
                                    <p class="text-(--ui-text-muted)">Things appear here when an administrator adds them.</p>
                                </div>
                                <ShopFeatured v-else-if="!catalog.storefront && featured.length" v-model:selected-id="featuredId" :plugins="featured" :fallback="!catalog.featured.length" :details-cache="mediaCache.ready" :load-details="loadFeaturedDetails" @open="openPlugin" />

                                <ShopStorefront v-if="!filtering && rows.length" :front="automatic" automatic @open="openPlugin" @all="seeAll($event, true)" />
                                <section v-else-if="catalog.items.length && (filtering || catalog.storefront || catalog.total > 1)" :aria-label="filtering ? 'Results' : `All ${noun()}`" data-shop-results data-shop-section="results">
                                    <h3 class="mb-3 text-lg font-semibold" tabindex="-1">{{ resultsTitle }} <span v-if="filtering" aria-hidden="true" class="ms-1 font-normal text-(--ui-text-muted)">{{ catalog.total }}</span></h3>
                                    <ul class="shop-grid">
                                        <li v-for="plugin in catalog.items" :key="plugin.pluginId"><ShopCard :plugin="plugin" @open="openPlugin(plugin)" /></li>
                                    </ul>
                                    <div v-if="catalog.page * catalog.pageSize < catalog.total" class="mt-6">
                                        <div v-if="loadMoreFailure" class="flex flex-wrap items-center gap-3">
                                            <p role="alert" class="text-sm">{{ loadMoreFailure }}</p>
                                            <UButton color="neutral" variant="soft" :loading="loadingMore" :disabled="loading || draftPending" @click="loadMore">Try again</UButton>
                                        </div>
                                        <UButton v-else color="neutral" variant="soft" :loading="loadingMore" :disabled="loading || draftPending" @click="loadMore">Show more</UButton>
                                    </div>
                                </section>
                            </div>
                        </div>

                        <div v-else-if="!failure" class="or3-loading-delay flex flex-col gap-6" role="status" data-testid="shop-loading">
                            <span class="sr-only">Loading…</span>
                            <template v-if="view === 'home'">
                                <USkeleton aria-hidden="true" class="h-10 w-full" />
                                <USkeleton aria-hidden="true" class="h-64 w-full" />
                                <div class="shop-grid" aria-hidden="true"><USkeleton v-for="index in 4" :key="index" class="h-44 w-full" /></div>
                            </template>
                            <USkeleton v-for="index in 3" v-else :key="index" aria-hidden="true" class="h-20 w-full" />
                        </div>
                        </template>
                    </div>
                </Transition>
            </div>
        </div>
    </section>
</template>

<style scoped>
.shop-pane {
    container: shop / inline-size;
    width: 100%;
    height: 100%;
    min-width: 0;
    overflow-y: auto;
    padding-top: var(--or3-pane-chrome-top-clearance, 0px);
    background: var(--md-surface);
    color: var(--md-on-surface);
}

.shop-content {
    display: flex;
    flex-direction: column;
    min-height: 100%;
    max-width: 76rem;
    margin-inline: auto;
    padding: 1rem 1rem 3rem;
}

/* A leaving view fades out to the bottom edge, not to the start of the padding. */
.shop-content > .or3-view-stack > .or3-reveal-leave-active {
    bottom: -3rem;
}

.shop-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr));
    gap: 1rem;
}

.shop-message {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.75rem;
    padding-block: 1.5rem;
}

@container shop (min-width: 640px) {
    .shop-content {
        padding: 1.5rem 2rem 4rem;
    }
}
.shop-content.shop-library-content { max-width: 58rem; }
</style>
