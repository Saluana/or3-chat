<template>
    <UAlert v-if="loadError" role="alert" color="error" variant="soft" title="Could not load the storefront" :description="loadError">
        <template #actions><UButton color="neutral" variant="outline" :loading="loading" @click="load">Try again</UButton></template>
    </UAlert>
    <p v-else-if="!draft || !taxonomy" role="status" class="or3-loading-delay text-sm text-[var(--md-on-surface-variant)]">Loading…</p>
    <div v-else class="or3-new-content grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <form class="min-w-0 space-y-4" @submit.prevent="submit">
            <p v-if="!shopOpen" class="text-sm text-[var(--md-on-surface-variant)]">The Shop is closed, so nobody sees this yet. Open it in <ULink to="/admin/features" class="underline">Features</ULink>.</p>
            <p v-else-if="!saved" class="text-sm text-[var(--md-on-surface-variant)]">Here is a layout to start from. People see the standard Shop until you save.</p>

            <SortableList
                v-if="draft.sections.length"
                v-model="draft.sections"
                :key-of="(section) => section.id"
                :label-of="sectionLabel"
                move-buttons
                @moved="highlightSection"
                class="space-y-2"
                item-class="rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] pt-1 ps-1"
            >
                <!-- Both editors change the section in place. -->
                <template #default="{ item }">
                    <BannerEditor
                        v-if="item.kind === 'banner'"
                        :model-value="item"
                        :open="openSection === item.id"
                        :plugins="plugins"
                        :data-banner="item.id"
                        @update:open="openSection = $event ? item.id : null"
                        @remove="removeSection(item.id)"
                    />
                    <ShelfEditor
                        v-else
                        :model-value="item"
                        :open="openSection === item.id"
                        :plugins="plugins"
                        :taxonomy="taxonomy"
                        :data-shelf="item.id"
                        @update:open="openSection = $event ? item.id : null"
                        @remove="removeSection(item.id)"
                    />
                </template>
            </SortableList>
            <p v-else class="text-sm text-[var(--md-on-surface-variant)]">No shelves or banners yet. People still find everything by search and category.</p>
            <div class="flex flex-wrap gap-3">
                <UButton color="neutral" variant="soft" icon="i-lucide-plus" :disabled="count('shelf') >= SHOP_MAX_SHELVES" @click="addSection('shelf')">Add shelf</UButton>
                <UButton color="neutral" variant="soft" icon="i-lucide-plus" :disabled="count('banner') >= SHOP_MAX_BANNERS" @click="addSection('banner')">Add banner</UButton>
            </div>

            <UAlert v-if="failure" role="alert" color="error" variant="soft" title="Not saved" :description="failure.message">
                <template v-if="failure.conflict" #actions><UButton color="neutral" variant="outline" @click="reload">Load the latest version</UButton></template>
            </UAlert>
            <div class="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--md-outline-variant)] pt-4">
                <p ref="status" role="status" tabindex="-1" class="me-auto min-w-0 flex-1 text-sm font-medium outline-none"><span v-if="result" :key="result" class="or3-new-content block">{{ result }}</span></p>
                <UButton v-if="dirty" color="neutral" variant="outline" :disabled="saving" @click="discardChanges">Discard changes</UButton>
                <UButton type="submit" color="neutral" :loading="saving" :disabled="saving || (saved && !dirty)">Save changes</UButton>
            </div>
        </form>

        <section class="flex min-w-0 flex-col overflow-hidden rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)] lg:sticky lg:top-4 lg:max-h-[calc(100dvh-6rem)]" aria-label="Shop preview">
            <h2 class="shrink-0 bg-[var(--md-surface-container)] px-4 py-3 font-semibold">Preview</h2>
            <div class="preview scrollbars min-h-0 overflow-y-auto p-4">
                <div class="flex flex-col gap-5">
                    <template v-if="shown.length">
                        <UInput v-model="search" type="search" icon="i-lucide-search" size="lg" :placeholder="searchLabel" :aria-label="searchLabel" maxlength="80" />
                        <div v-if="kinds.length > 1" class="flex flex-wrap gap-2" role="group" aria-label="Type">
                            <UButton v-for="id in ['' as const, ...kinds]" :key="id" color="neutral" :variant="kind === id ? 'solid' : 'outline'" :aria-pressed="kind === id" @click="chooseKind(id)">{{ id ? SHOP_KIND_LABELS[id].many : 'Everything' }}</UButton>
                        </div>
                        <div v-if="categories.length" class="flex flex-wrap items-center gap-2" role="group" aria-label="Categories">
                            <UButton
                                v-for="{ id, name } in [{ id: '', name: 'All' }, ...categories]"
                                :key="id"
                                size="sm"
                                color="neutral"
                                :variant="category === id ? 'solid' : 'soft'"
                                :aria-pressed="category === id"
                                @click="category = id"
                            >
                                {{ name }}
                            </UButton>
                        </div>
                    </template>
                    <div v-if="filtering && front.sections.length" class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-(--ui-text-muted)">
                        <p>Storefront layout is hidden while preview filters are active.</p>
                        <UButton size="sm" color="neutral" variant="soft" @click="clearFilters">Show storefront</UButton>
                    </div>
                    <ShopStorefront v-else-if="front.sections.length" :front="front" :highlighted-id="highlightedId" preview class="or3-new-content" />
                    <section v-if="matches.length" :key="`${kind}:${category}:${filtering}`" class="or3-new-content" :aria-label="filtering ? 'Results' : `All ${noun}`" :class="{ 'mt-3': !filtering }">
                        <h3 class="mb-3 text-lg font-semibold">{{ category ? categories.find(({ id }) => id === category)?.name : filtering ? kind && !search.trim() ? SHOP_KIND_LABELS[kind].many : 'Results' : `All ${noun}` }}</h3>
                        <ul class="preview-grid">
                            <li v-for="plugin in matches.slice(0, limit)" :key="plugin.pluginId">
                                <ShopCard :plugin="plugin" preview />
                            </li>
                        </ul>
                        <UButton v-if="matches.length > limit" class="mt-6" color="neutral" variant="soft" @click="limit += PAGE_SIZE">Show more</UButton>
                    </section>
                    <div v-else-if="filtering || !front.sections.length">
                        <h3 class="text-lg font-semibold">{{ filtering ? `No ${noun} match` : 'Nothing in the Shop yet' }}</h3>
                        <p class="text-(--ui-text-muted)">{{ filtering ? 'Try another word or category.' : 'Add plugins, connectors or prompts, and they appear here.' }}</p>
                    </div>
                </div>
            </div>
        </section>
    </div>
</template>

<script setup lang="ts">
import { SHOP_ITEM_KINDS, SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { AdminShop } from '~~/server/api/admin/shop/offers/index.get';
import { ShopBannerDestinationSchema, shopFront, SHOP_MAX_BANNERS, SHOP_MAX_SHELVES, type ShopSection, type ShopStorefront as Storefront, type ShopTaxonomy } from '~~/shared/shop/storefront';
import BannerEditor from '~/components/admin/shop/BannerEditor.vue';
import ShelfEditor from '~/components/admin/shop/ShelfEditor.vue';
import SortableList from '~/components/admin/shop/SortableList.vue';
import ShopCard from '~/components/shop/ShopCard.vue';
import ShopStorefront from '~/components/shop/ShopStorefront.vue';
import { shopNoun } from '~/components/shop/shop-ui';
import { useShopDraft } from '~/composables/admin/useShopDraft';
import { newId } from '~/db/util';
import { previewPlugins, shopAdminError, type PreviewPlugin } from '~/utils/admin/shop-offers';

/** The public Shop's page size. */
const PAGE_SIZE = 24;
const { draft, saving, failure, dirty, reset, save, discard } = useShopDraft<Storefront>('/api/admin/shop/storefront');
const plugins = shallowRef<PreviewPlugin[]>([]);
const taxonomy = shallowRef<ShopTaxonomy | null>(null);
const shopOpen = ref(true);
const saved = ref(false);
const loading = ref(false);
const loadError = ref('');
const result = ref('');
const status = useTemplateRef<HTMLElement>('status');
const openSection = ref<string | null>(null);
const highlightedId = ref('');
let highlightTimer: ReturnType<typeof setTimeout>;
function highlightSection(id: string) {
    clearFilters();
    highlightedId.value = id;
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => { highlightedId.value = ''; }, 1100);
}
onBeforeUnmount(() => clearTimeout(highlightTimer));
const search = ref('');
const category = ref('');
const kind = ref<ShopItemKind | ''>('');
const limit = ref(PAGE_SIZE);

/** The same plugins, order and matching as the public Shop, with the draft in place of the saved layout. */
const shown = computed(() => plugins.value.filter(({ ready }) => ready).sort((a, b) => a.name.localeCompare(b.name)));
const front = computed(() => shopFront(draft.value!, shown.value, true));
const kinds = computed(() => SHOP_ITEM_KINDS.filter((id) => shown.value.some((plugin) => plugin.kind === id)));
const ofKind = computed(() => kind.value ? shown.value.filter((plugin) => plugin.kind === kind.value) : shown.value);
const categories = computed(() => taxonomy.value?.categories.filter(({ id }) => ofKind.value.some((plugin) => plugin.category === id)) ?? []);
const filtering = computed(() => Boolean(search.value.trim() || category.value || kind.value));
const noun = computed(() => shopNoun(kind.value ? [kind.value] : kinds.value));
const searchLabel = computed(() => `Search ${kinds.value.length > 1 ? 'the Shop' : shopNoun(kinds.value)}`);
function chooseKind(id: ShopItemKind | '') {
    kind.value = id;
    category.value = '';
}
function clearFilters() {
    search.value = '';
    chooseKind('');
}
const matches = computed(() => {
    const words = search.value.trim().toLocaleLowerCase();
    return ofKind.value.filter((plugin) =>
        (!category.value || plugin.category === category.value) &&
        (!words || [plugin.name, plugin.summary, plugin.publisherName, ...plugin.tags.map(({ name }) => name)].some((text) => text.toLocaleLowerCase().includes(words))));
});
watch([search, category, kind], () => { limit.value = PAGE_SIZE; });

const sectionLabel = (section: ShopSection) => section.kind === 'banner' ? section.headline || 'Untitled banner' : section.title || 'Untitled shelf';
const count = (kind: ShopSection['kind']) => draft.value!.sections.filter((section) => section.kind === kind).length;

/** What someone who has never saved starts from: plugins already featured, then new ones. */
function startingPoint(shop: AdminShop): Storefront {
    const featured = shop.plugins.filter(({ offer }) => offer?.featured).map(({ pluginId }) => pluginId);
    return {
        sections: [
            { kind: 'banner', id: 'banner', visible: true, headline: 'Make room for a good idea', artwork: 'shapes' },
            ...(featured.length ? [{ kind: 'shelf' as const, id: 'featured', title: 'Featured', subtitle: '', visible: true, source: { kind: 'manual' as const, pluginIds: featured.slice(0, 50) } }] : []),
            { kind: 'shelf', id: 'new-arrivals', title: 'New arrivals', subtitle: '', visible: true, source: { kind: 'newest' } },
        ],
    };
}

async function load() {
    loading.value = true;
    loadError.value = '';
    try {
        const [shop, settings] = await Promise.all([$fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers', { query: { view: 'storefront' } }), $fetch<unknown, '/api/admin/shop/storefront'>('/api/admin/shop/storefront')]);
        plugins.value = previewPlugins(shop);
        shopOpen.value = shop.shopOpen;
        taxonomy.value = settings.taxonomy.value;
        saved.value = settings.storefront.value !== null;
        reset(settings.storefront.value ?? startingPoint(shop), settings.storefront.revision);
    } catch (error) {
        loadError.value = shopAdminError(error, 'Check your connection and try again.').message;
    } finally {
        loading.value = false;
    }
}
onMounted(load);

async function reload() {
    if (!dirty.value || await discard()) await load();
}
async function submit() {
    result.value = '';
    const unfinished = draft.value!.sections.find((section) =>
        section.kind === 'banner' && section.destination && !ShopBannerDestinationSchema.safeParse(section.destination).success);
    if (unfinished) {
        failure.value = { message: `Finish the link for “${sectionLabel(unfinished)}”, or set it to open nothing.`, conflict: false };
        openSection.value = unfinished.id;
        return focusSection(unfinished.id, '[data-banner-destination] :is(input, button)');
    }
    if (!(await save())) return;
    saved.value = true;
    result.value = shopOpen.value ? 'Saved. People see it now.' : 'Saved. People see it when the Shop opens.';
}
async function discardChanges() {
    if (!(await discard())) return;
    result.value = 'Changes discarded.';
    await nextTick();
    // The button that had focus is gone.
    status.value?.focus();
}
async function focusSection(id: string | undefined, target: string) {
    await nextTick();
    document.querySelector<HTMLElement>(id ? `[data-shelf="${id}"] ${target}, [data-banner="${id}"] ${target}` : 'form button[type="submit"]')?.focus();
}
function addSection(kind: ShopSection['kind']) {
    const id = newId().toLowerCase();
    draft.value!.sections.push(kind === 'banner'
        ? { kind, id, visible: false, headline: 'New banner', artwork: 'shapes' }
        : { kind, id, title: 'New shelf', subtitle: '', visible: false, source: { kind: 'manual', pluginIds: [] } });
    openSection.value = id;
    void focusSection(id, 'input');
}
function removeSection(id: string) {
    const { sections } = draft.value!;
    const index = sections.findIndex((section) => section.id === id);
    sections.splice(index, 1);
    void focusSection(sections[Math.min(index, sections.length - 1)]?.id, 'button');
}
watch(dirty, (changed) => { if (changed) result.value = ''; });
</script>

<style scoped>
.preview {
    container: shop / inline-size;
    overflow-anchor: none;
}

.preview-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr));
    gap: 1rem;
}

</style>
