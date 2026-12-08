<script setup lang="ts">
/** The Shop and My plugins. My plugins also works while the Shop is closed. Prompts and connectors live in their own places. */
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { PanePluginApi } from '~/plugins/pane-plugin-api.client';
import { SHOP_SHELF_PREVIEW_SIZE, type ShopGroup } from '~~/shared/shop/storefront';
import { SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { ShopCatalogPage, ShopItem, ShopPlugin, ShopPluginDetails } from '~~/shared/shop/view';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useShopListingIntent } from '~/composables/shop/useShopNavigation';
import { holdLeavingView } from '~/utils/motion';
import ShopCard from './ShopCard.vue';
import ShopFeatured from './ShopFeatured.vue';
import ShopLibrary from './ShopLibrary.vue';
import ShopPluginPage from './ShopPluginPage.vue';
import ShopStorefront from './ShopStorefront.vue';
import { shopError, shopNoun } from './shop-ui';

const props = withDefaults(defineProps<{
    initialView?: 'home' | 'library';
    paneId?: string;
    tabId?: string;
    recordId?: string | null;
    postType?: string;
    postApi?: PanePluginApi['posts'] | null;
}>(), { initialView: 'home' });

/** Below this, category rows would hold a card or two each, so one grid reads better. */
const ROWS_FROM = 9;
const session = useSessionContext();
const listingIntent = useShopListingIntent();
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);
const root = useTemplateRef<HTMLElement>('root');
/** The open view. The one it replaces stays in the page while it fades out. */
const currentView = useTemplateRef<HTMLElement>('current-view');

const view = ref<'home' | 'library'>(props.initialView);
const shopOpen = ref(session.data.value?.shopEnabled === true);
const catalog = shallowRef<ShopCatalogPage | null>(null);
const rows = shallowRef<(ShopGroup & { items: ShopItem[] })[]>([]);
const library = shallowRef<{ items: ShopPlugin[]; complete: boolean } | null>(null);
const search = ref('');
const category = ref('');
const kind = ref<ShopItemKind | ''>('');
const loading = ref(true);
const loadingMore = ref(false);
const failure = ref('');

const selected = shallowRef<ShopItem | null>(null);
const details = shallowRef<ShopPluginDetails | null>(null);
const detailsFailed = ref(false);

// Commit filters with their results so pending requests cannot relabel the previous grid.
const displayedFilters = shallowRef<{ search: string; category: string; kind: ShopItemKind | '' }>({ search: '', category: '', kind: '' });
const filtering = computed(() => Object.values(displayedFilters.value).some(Boolean));
const featured = computed(() => {
    const page = catalog.value;
    return page?.featured.length ? page.featured : page?.items.slice(0, 1) ?? [];
});
const resultCount = computed(() => {
    const total = catalog.value?.total ?? 0;
    return `${total} ${noun(total)}`;
});
/** Choosing a filter fades the new results in. Typing does not, so the cards stay steady. */
const resultsKey = computed(() => `${filtering.value}:${displayedFilters.value.kind}:${displayedFilters.value.category}`);
const noun = (count?: number) => shopNoun(displayedFilters.value.kind ? [displayedFilters.value.kind] : catalog.value?.kinds ?? [], count);
const searchLabel = computed(() => `Search ${(catalog.value?.kinds.length ?? 1) > 1 ? 'the Shop' : shopNoun(catalog.value?.kinds ?? ['plugin'])}`);
/** The type filter appears once there is more than one type to choose from. */
const kindFilters = computed<{ id: ShopItemKind | ''; name: string }[]>(() => (catalog.value?.kinds.length ?? 0) > 1
    ? [{ id: '', name: 'Everything' }, ...catalog.value!.kinds.map((id) => ({ id, name: SHOP_KIND_LABELS[id].many }))]
    : []);

let generation = 0;
let detailGeneration = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

const filters = () => ({ search: search.value.trim() || undefined, category: category.value || undefined, kind: kind.value || undefined });
const fetchCatalog = (query: Partial<ReturnType<typeof filters>> & { page?: number }) =>
    $fetch<ShopCatalogPage, '/api/shop/catalog'>('/api/shop/catalog', { query });

/** Every plugin when they fit on one page, otherwise the first page of each category. */
async function categoryRows(page: ShopCatalogPage) {
    if (page.storefront || page.total < ROWS_FROM) return [];
    if (page.total <= page.items.length) {
        return page.categories.map((group) => ({ ...group, items: page.items.filter((plugin) => plugin.category === group.id) }));
    }
    const pages = await Promise.all(page.categories.map(({ id }) => fetchCatalog({ category: id })));
    return page.categories.map((group, index) => ({ ...group, items: pages[index]!.items }));
}

async function load(): Promise<void> {
    const current = ++generation;
    loadingMore.value = false;
    loading.value = true;
    failure.value = '';
    try {
        if (view.value === 'library') {
            const answer = await $fetch<{ items: ShopPlugin[]; complete: boolean }, '/api/shop/library'>('/api/shop/library');
            if (current === generation) library.value = answer;
        } else {
            const query = filters();
            const page = await fetchCatalog(query);
            const grouped = query.search || query.category || query.kind ? [] : await categoryRows(page);
            if (current !== generation) return;
            displayedFilters.value = { search: query.search ?? '', category: query.category ?? '', kind: query.kind ?? '' };
            catalog.value = page;
            rows.value = grouped;
            shopOpen.value = true;
        }
    } catch (error) {
        if (current !== generation) return;
        const { code, message } = shopError(error);
        if (code === 'shop_closed') {
            shopOpen.value = false;
            catalog.value = null;
        } else failure.value = message;
    } finally {
        if (current === generation) loading.value = false;
    }
}

async function loadMore(): Promise<void> {
    const before = catalog.value;
    if (!before || loadingMore.value) return;
    const current = generation;
    loadingMore.value = true;
    failure.value = '';
    try {
        const next = await fetchCatalog({ ...filters(), page: before.page + 1 });
        if (current !== generation) return;
        const known = new Set(before.items.map((plugin) => plugin.pluginId));
        const added = next.items.filter((plugin) => !known.has(plugin.pluginId));
        catalog.value = { ...next, items: [...before.items, ...added] };
        await nextTick();
        if (added[0]) focusPlugin(added[0].pluginId, '[data-shop-results] ');
    } catch (error) {
        if (current === generation) failure.value = shopError(error).message;
    } finally {
        if (current === generation) loadingMore.value = false;
    }
}

function onSearch(): void {
    clearTimeout(searchTimer);
    // An answer for the previous words must not replace the new ones.
    generation++;
    loading.value = true;
    searchTimer = setTimeout(load, 250);
}
function chooseCategory(id: string): void {
    clearTimeout(searchTimer);
    category.value = id;
    void load();
}
function chooseKind(id: ShopItemKind | ''): void {
    kind.value = id;
    // The chosen category may hold nothing of this type.
    chooseCategory('');
}
function clearFilters(): void {
    search.value = '';
    chooseKind('');
    currentView.value?.querySelector<HTMLElement>('[data-testid="shop-search"] input, input[data-testid="shop-search"]')?.focus();
}

async function loadDetails(): Promise<void> {
    const plugin = selected.value;
    if (!plugin) return;
    const current = ++detailGeneration;
    detailsFailed.value = false;
    try {
        const answer = await $fetch<ShopPluginDetails, `/api/shop/plugins/${string}`>(`/api/shop/plugins/${encodeURIComponent(plugin.pluginId)}`);
        if (current !== detailGeneration) return;
        details.value = answer;
        replace(answer.plugin);
    } catch (error) {
        if (current !== detailGeneration) return;
        detailsFailed.value = true;
        // Unlisted since the list was loaded, so its action no longer applies.
        if ((error as { statusCode?: number }).statusCode !== 404) return;
        if (plugin.kind === 'plugin') selected.value = { ...plugin, action: 'unavailable' };
        else {
            selected.value = { ...plugin, listed: false };
            details.value = null;
        }
    }
}

/** One answer updates every place this plugin is shown. */
function replace(plugin: ShopItem): void {
    const swap = <T extends ShopItem>(items: T[]) => items.map((item) => item.pluginId === plugin.pluginId ? plugin as T : item);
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
    if (library.value) library.value = { ...library.value, items: swap(library.value.items) };
    rows.value = rows.value.map((row) => ({ ...row, items: swap(row.items) }));
}

let returnTo: { pluginId: string; top: number } | null = null;
function focusPlugin(pluginId: string, within = ''): boolean {
    const target = currentView.value?.querySelector<HTMLElement>(`${within}[data-shop-plugin="${CSS.escape(pluginId)}"]`);
    target?.focus({ preventScroll: !within });
    return Boolean(target);
}
async function focusHeading(): Promise<void> {
    await nextTick();
    currentView.value?.querySelector<HTMLElement>('[data-shop-heading], input[type="search"], [data-testid="shop-open-library"]')?.focus({ preventScroll: true });
}
async function openPlugin(plugin: ShopItem): Promise<void> {
    returnTo = { pluginId: plugin.pluginId, top: root.value?.scrollTop ?? 0 };
    selected.value = plugin;
    details.value = null;
    void loadDetails();
    await focusHeading();
    if (root.value) root.value.scrollTop = 0;
}
async function closePlugin(): Promise<void> {
    detailGeneration++;
    selected.value = null;
    // A plugin added on its page belongs in My plugins now.
    if (view.value === 'library') void load();
    await nextTick();
    if (!root.value || !returnTo) return;
    root.value.scrollTop = returnTo.top;
    if (!focusPlugin(returnTo.pluginId)) await focusHeading();
}
async function show(next: 'home' | 'library'): Promise<void> {
    clearTimeout(searchTimer);
    detailGeneration++;
    selected.value = null;
    view.value = next;
    void load();
    await focusHeading();
    if (root.value) root.value.scrollTop = 0;
}

async function openLinkedPlugin(id: string): Promise<void> {
    const current = ++detailGeneration;
    try {
        const answer = await $fetch<ShopPluginDetails, `/api/shop/plugins/${string}`>(`/api/shop/plugins/${encodeURIComponent(id)}`, { query: { listing: '1' } });
        if (current !== detailGeneration) return;
        returnTo = { pluginId: id, top: root.value?.scrollTop ?? 0 };
        detailsFailed.value = false;
        details.value = answer;
        selected.value = answer.plugin;
        await focusHeading();
        if (root.value) root.value.scrollTop = 0;
    } catch (error) {
        if (current === detailGeneration) failure.value = shopError(error).message;
    }
}

function refresh(): void {
    if (selected.value) void loadDetails();
    else void load();
}

watch(() => props.initialView, (next) => void show(next));
watch(() => session.data.value?.shopEnabled, (enabled) => {
    shopOpen.value = enabled === true;
    if (enabled && view.value === 'home' && !catalog.value) void load();
});
watch(workspaceId, (next, previous) => {
    if (!previous || next === previous) return;
    // Every action depends on the workspace, so nothing from the last one may stay.
    catalog.value = null;
    library.value = null;
    rows.value = [];
    detailGeneration++;
    selected.value = null;
    details.value = null;
    void load();
});
let mounted = false;
onMounted(load);
watch([listingIntent, shopOpen], ([id, enabled]) => {
    if (!id || !enabled || props.initialView === 'library') return;
    listingIntent.value = null;
    if (view.value !== 'home') void show('home');
    void openLinkedPlugin(id);
}, { immediate: true });
// The first activation is the mount itself. Keep the place in a list that was extended.
onActivated(() => {
    if (mounted && (selected.value || view.value === 'library' || (catalog.value?.page ?? 1) === 1)) refresh();
    mounted = true;
});
onBeforeUnmount(() => {
    generation++;
    detailGeneration++;
    clearTimeout(searchTimer);
});
</script>

<template>
    <section ref="root" class="shop-pane scrollbars" aria-label="Shop" data-testid="shop-pane">
        <div class="shop-content">
            <div class="or3-view-stack flex-1">
                <Transition name="or3-reveal" @before-leave="holdLeavingView">
                    <div :key="selected ? `listing:${selected.pluginId}` : view" ref="current-view" class="flex flex-col gap-5">
                        <template v-if="selected">
                        <UButton class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left" @click="closePlugin">
                            {{ view === 'library' ? 'My plugins' : 'Shop' }}
                        </UButton>
                        <ShopPluginPage :plugin="selected" :details="details" :failed="detailsFailed" :shareable="view === 'home' && shopOpen && !detailsFailed" @updated="replace" @refresh="loadDetails" />
                        </template>

                        <template v-else>
                        <header class="flex flex-wrap items-center justify-between gap-3">
                            <h2 class="text-2xl font-semibold outline-none" tabindex="-1" data-shop-heading>{{ view === 'library' ? 'My plugins' : 'Shop' }}</h2>
                            <UButton v-if="view === 'home'" color="neutral" variant="soft" icon="i-lucide-library" data-testid="shop-open-library" @click="show('library')">My plugins</UButton>
                            <UButton v-else-if="shopOpen" color="neutral" variant="soft" icon="i-lucide-store" data-testid="shop-open-home" @click="show('home')">Shop</UButton>
                        </header>

                        <div v-if="view === 'home' && shopOpen && (catalog?.categories.length || filtering)" class="or3-new-content flex flex-col gap-5">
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
                            <div v-if="kindFilters.length" class="flex flex-wrap gap-2" role="group" aria-label="Type">
                                <UButton v-for="{ id, name } in kindFilters" :key="id" color="neutral" :variant="kind === id ? 'solid' : 'outline'" :aria-pressed="kind === id" @click="chooseKind(id)">{{ name }}</UButton>
                            </div>
                            <div v-if="catalog?.categories.length" class="flex flex-wrap items-center gap-2" role="group" aria-label="Categories">
                                <UButton
                                    v-for="{ id, name } in [{ id: '', name: 'All' }, ...catalog.categories]"
                                    :key="id"
                                    size="sm"
                                    color="neutral"
                                    :variant="category === id ? 'solid' : 'soft'"
                                    :aria-pressed="category === id"
                                    @click="chooseCategory(id)"
                                >
                                    {{ name }}
                                </UButton>
                            </div>
                        </div>

                        <p role="status" class="sr-only">{{ view === 'home' && filtering && !loading ? resultCount : '' }}</p>
                        <div v-if="failure" class="shop-message" role="alert" data-testid="shop-error">
                            <h3 class="text-lg font-semibold">{{ view === 'library' ? 'Couldn’t load your plugins' : 'Couldn’t load the Shop' }}</h3>
                            <p class="text-(--ui-text-muted)">{{ failure }}</p>
                            <UButton :loading="loading" @click="load">Try again</UButton>
                        </div>

                        <ShopLibrary
                            v-if="view === 'library' && library"
                            :items="library.items"
                            :complete="library.complete"
                            :shop-open="shopOpen"
                            @open="openPlugin"
                            @updated="replace"
                            @refresh="load"
                            @browse="show('home')"
                        />

                        <div v-else-if="view === 'home' && !shopOpen && !loading && !failure" class="shop-message" data-testid="shop-closed">
                            <h3 class="text-lg font-semibold">The Shop is closed</h3>
                            <p class="text-(--ui-text-muted)">Plugins you already have are still in My plugins.</p>
                        </div>

                        <div v-else-if="view === 'home' && catalog" :key="resultsKey" class="or3-new-content flex flex-col gap-8" :aria-busy="loading">
                            <template v-if="filtering">
                                <div v-if="!catalog.total && !loading && !failure" class="shop-message" data-testid="shop-no-results">
                                    <h3 class="text-lg font-semibold">No {{ noun() }} match</h3>
                                    <p class="text-(--ui-text-muted)">Try another word or category.</p>
                                    <UButton color="neutral" variant="soft" @click="clearFilters">Show everything</UButton>
                                </div>
                            </template>
                            <ShopStorefront v-else-if="catalog.storefront?.sections.length" :front="catalog.storefront" @open="openPlugin" />
                            <div v-else-if="!catalog.categories.length" class="shop-message" data-testid="shop-empty">
                                <h3 class="text-lg font-semibold">Nothing in the Shop yet</h3>
                                <p class="text-(--ui-text-muted)">Things appear here when an administrator adds them.</p>
                            </div>
                            <ShopFeatured v-else-if="!catalog.storefront && featured.length" :plugins="featured" @open="openPlugin" />

                            <template v-if="!filtering && rows.length">
                                <section v-for="row in rows" :key="row.id" :aria-label="row.name" data-testid="shop-row">
                                    <div class="mb-3 flex items-center justify-between gap-3">
                                        <h3 class="text-lg font-semibold">{{ row.name }}</h3>
                                        <UButton v-if="row.items.length > SHOP_SHELF_PREVIEW_SIZE" size="sm" color="neutral" variant="ghost" :aria-label="`See all ${row.name}`" @click="chooseCategory(row.id)">See all</UButton>
                                    </div>
                                    <ul class="shop-row">
                                        <li v-for="plugin in row.items.slice(0, SHOP_SHELF_PREVIEW_SIZE)" :key="plugin.pluginId"><ShopCard :plugin="plugin" @open="openPlugin(plugin)" /></li>
                                    </ul>
                                </section>
                            </template>
                            <section v-else-if="catalog.items.length && (filtering || catalog.storefront || catalog.total > 1)" :aria-label="filtering ? 'Results' : `All ${noun()}`" data-shop-results>
                                <h3 class="mb-3 text-lg font-semibold">{{ displayedFilters.category ? catalog.categories.find(({ id }) => id === displayedFilters.category)?.name : filtering ? displayedFilters.kind && !displayedFilters.search ? SHOP_KIND_LABELS[displayedFilters.kind].many : 'Results' : `All ${noun()}` }} <span v-if="filtering" aria-hidden="true" class="ms-1 font-normal text-(--ui-text-muted)">{{ catalog.total }}</span></h3>
                                <ul class="shop-grid">
                                    <li v-for="plugin in catalog.items" :key="plugin.pluginId"><ShopCard :plugin="plugin" @open="openPlugin(plugin)" /></li>
                                </ul>
                                <UButton v-if="catalog.page * catalog.pageSize < catalog.total" class="mt-6" color="neutral" variant="soft" :loading="loadingMore" :disabled="loading" @click="loadMore">Show more</UButton>
                            </section>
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

/* Padding keeps the focus ring and card edge inside the scroll area. */
.shop-row {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: min(78cqw, 15rem);
    gap: 1rem;
    overflow-x: auto;
    padding: 4px 4px 0.75rem;
    margin-inline: -4px;
    scroll-snap-type: x proximity;
    scroll-padding-inline: 4px;
}

.shop-row > li {
    scroll-snap-align: start;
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
</style>
