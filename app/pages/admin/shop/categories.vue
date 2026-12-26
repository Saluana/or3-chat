<template>
    <UAlert v-if="loadError" role="alert" color="error" variant="soft" title="Could not load categories and tags" :description="loadError">
        <template #actions><UButton color="neutral" variant="outline" :loading="loading" @click="load">Try again</UButton></template>
    </UAlert>
    <div v-else-if="!draft" role="status" aria-label="Loading Shop settings" class="or3-loading-delay grid min-w-0 items-start gap-8 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div class="space-y-4"><USkeleton v-for="i in 4" :key="i" class="h-16" /></div>
        <USkeleton class="h-96" />
    </div>
    <form v-else class="or3-new-content grid min-w-0 items-start gap-8 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]" @submit.prevent="submit">
        <section class="min-w-0 space-y-4" :aria-label="kind === 'categories' ? 'Categories' : 'Tags'">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex gap-2" role="group" aria-label="Show">
                    <UButton v-for="option in KINDS" :key="option.value" color="neutral" :variant="kind === option.value ? 'solid' : 'soft'" :aria-pressed="kind === option.value" @click="showKind(option.value)">{{ option.label }}</UButton>
                </div>
                <UButton color="neutral" variant="outline" icon="i-lucide-plus" @click="add">{{ kind === 'categories' ? 'Add category' : 'Add tag' }}</UButton>
            </div>
            <SortableList
                v-if="draft[kind].length"
                :key="kind"
                v-model="draft[kind]"
                :key-of="(group) => group.id"
                :label-of="(group) => group.name || 'Untitled'"
                class="divide-y divide-[var(--md-outline-variant)] overflow-hidden rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]"
                item-class="items-center"
            >
                <template #default="{ item }">
                    <button type="button" class="group-row" :aria-current="item.id === selected?.id ? 'true' : undefined" :data-group="item.id" @click="selectedId = item.id">
                        <span class="min-w-0 flex-1 wrap-anywhere">{{ item.name || 'Untitled' }}</span>
                        <span class="text-sm text-[var(--md-on-surface-variant)]">{{ members(item.id).length }}<span class="sr-only"> {{ members(item.id).length === 1 ? 'item' : 'items' }}</span></span>
                    </button>
                </template>
            </SortableList>

        </section>

        <div class="min-w-0 space-y-6 md:border-s md:border-[var(--md-outline-variant)] md:ps-8">
            <div v-if="selected" :key="selected.id" class="or3-new-content space-y-6">
                <UFormField label="Name"><UInput ref="nameInput" v-model="selected.name" maxlength="40" class="w-full" /></UFormField>

                <section class="space-y-3 border-t border-[var(--md-outline-variant)] pt-5" aria-labelledby="group-plugins">
                    <h3 id="group-plugins" class="text-lg font-semibold">{{ kind === 'categories' ? 'In this category' : 'With this tag' }}</h3>
                    <ul v-if="members(selected.id).length" class="divide-y divide-[var(--md-outline-variant)] rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]">
                        <li v-for="plugin in members(selected.id)" :key="plugin.pluginId" :data-shop-plugin="plugin.pluginId" class="space-y-3 p-4">
                            <div class="plugin-row">
                                <div class="flex min-w-0 items-center gap-3">
                                    <MarketplaceCatalogIcon :listing="{ manifestIcon: plugin.icon, icon: plugin.icon }" class="size-7 shrink-0 text-2xl" />
                                    <span class="min-w-0 font-medium wrap-anywhere">{{ plugin.name }}</span>
                                </div>
                                <div class="min-w-0 text-sm">
                                    <p class="text-[var(--md-on-surface-variant)]">Type</p>
                                    <p class="mt-1.5">{{ SHOP_KIND_LABELS['kind' in plugin ? plugin.kind : 'plugin'].one }}</p>
                                </div>
                                <UFormField label="Category">
                                    <USelect :model-value="categoryOf(plugin)" :items="categoryItems" class="w-full" @update:model-value="setCategory(plugin, $event)" />
                                </UFormField>
                            </div>
                            <div v-if="draft.tags.length" class="flex flex-wrap items-center gap-2" role="group" :aria-label="`Tags for ${plugin.name}`">
                                <span class="text-sm text-[var(--md-on-surface-variant)]">Tags</span>
                                <UButton
                                    v-for="tag in tagsOf(plugin)"
                                    :key="tag.id"
                                    size="sm"
                                    color="neutral"
                                    variant="soft"
                                    trailing-icon="i-lucide-x"
                                    :aria-label="`Remove tag ${tag.name} from ${plugin.name}`"
                                    @click="setTag(plugin, tag.id, false)"
                                >
                                    {{ tag.name }}
                                </UButton>
                                <USelectMenu
                                    v-if="otherTags(plugin).length"
                                    model-value=""
                                    :items="otherTags(plugin)"
                                    value-key="value"
                                    size="sm"
                                    placeholder="Add tag"
                                    :aria-label="`Add a tag to ${plugin.name}`"
                                    class="w-32 ring-default"
                                    @update:model-value="(id?: string) => id && setTag(plugin, id, true)"
                                />
                            </div>
                        </li>
                    </ul>
                    <p v-else class="text-sm text-[var(--md-on-surface-variant)]">Nothing here yet. People don’t see {{ kind === 'categories' ? 'an empty category' : 'an empty tag' }}.</p>
                    <USelectMenu
                        v-if="outsiders.length"
                        model-value=""
                        :items="outsiders"
                        value-key="value"
                        placeholder="Add an item"
                        :aria-label="`Add an item to ${selected.name}`"
                        class="w-full ring-default sm:w-72"
                        @update:model-value="addPlugin"
                    />
                </section>
            </div>
            <div v-else class="or3-new-content">
                <h2 class="font-medium">No tags yet</h2>
                <p class="mt-1 text-sm text-[var(--md-on-surface-variant)]">Use a tag to put items from different categories on one shelf.</p>
            </div>

            <div v-if="selected || dirty || result" class="space-y-3 border-t border-[var(--md-outline-variant)] pt-5">
                <UAlert v-if="problem || failure" role="alert" color="error" variant="soft" title="Not saved" :description="problem || failure?.message">
                    <template v-if="!problem && failure?.conflict" #actions><UButton color="neutral" variant="outline" @click="reload">Load the latest version</UButton></template>
                </UAlert>
                <div class="flex flex-wrap items-center gap-2">
                    <UButton type="submit" color="neutral" :loading="saving" :disabled="saving || !dirty">Save changes</UButton>
                    <UButton type="button" color="neutral" variant="ghost" :disabled="saving || !dirty" @click="discardEdits">Discard changes</UButton>
                    <p role="status" class="min-w-0 flex-1 text-sm font-medium"><span v-if="result" :key="result" class="or3-new-content block">{{ result }}</span></p>
                </div>
            </div>
        </div>
    </form>
</template>

<script setup lang="ts">
import type { AdminShop } from '~~/server/api/admin/shop/offers/index.get';
import { SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import { pluginGroups, type ShopTaxonomy } from '~~/shared/shop/storefront';
import SortableList from '~/components/admin/shop/SortableList.vue';
import MarketplaceCatalogIcon from '~/components/marketplace/MarketplaceCatalogIcon.vue';
import { useShopDraft } from '~/composables/admin/useShopDraft';
import { newId } from '~/db/util';
import { shopAdminError } from '~/utils/admin/shop-offers';

const KINDS = [{ value: 'categories', label: 'Categories' }, { value: 'tags', label: 'Tags' }] as const;
type Kind = (typeof KINDS)[number]['value'];

const { draft, saving, failure, dirty, reset, save, discard } = useShopDraft<ShopTaxonomy>('/api/admin/shop/categories');
type Item = AdminShop['plugins'][number] | AdminShop['listings'][number];
const plugins = shallowRef<Item[]>([]);
const loading = ref(false);
const loadError = ref('');
const problem = ref('');
const result = ref('');
const kind = ref<Kind>('categories');
const selectedId = ref<string | null>(null);
const nameInput = useTemplateRef<{ inputRef?: HTMLInputElement }>('nameInput');
const selected = computed(() => draft.value?.[kind.value].find(({ id }) => id === selectedId.value) ?? draft.value?.[kind.value][0] ?? null);

async function load() {
    loading.value = true;
    loadError.value = '';
    problem.value = '';
    try {
        const [shop, settings] = await Promise.all([$fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers', { query: { view: 'categories' } }), $fetch<unknown, '/api/admin/shop/storefront'>('/api/admin/shop/storefront')]);
        plugins.value = [...shop.plugins, ...shop.listings].sort((a, b) => a.name.localeCompare(b.name));
        reset(settings.taxonomy.value, settings.taxonomy.revision);
    } catch (error) {
        loadError.value = shopAdminError(error, 'Check your connection and try again.').message;
    } finally {
        loading.value = false;
    }
}
onMounted(load);
async function reload() {
    if (await discard()) await load();
}
async function discardEdits() {
    if (!(await discard())) return;
    problem.value = '';
    result.value = 'Changes discarded.';
}

const groupsOf = (plugin: Item) => pluginGroups(draft.value!, plugin.pluginId, plugin.developerCategory.id);
const categoryOf = (plugin: Item) => groupsOf(plugin).category;
const tagsOf = (plugin: Item) => groupsOf(plugin).tags;
const members = (id: string) => plugins.value.filter((plugin) => kind.value === 'categories' ? categoryOf(plugin) === id : tagsOf(plugin).some((tag) => tag.id === id));
const categoryItems = computed(() => draft.value!.categories.map(({ id, name }) => ({ value: id, label: name || 'Untitled' })));
const otherTags = (plugin: Item) => draft.value!.tags.filter(({ id }) => !tagsOf(plugin).some((tag) => tag.id === id)).map(({ id, name }) => ({ value: id, label: name || 'Untitled' }));
const outsiders = computed(() => {
    const inside = new Set(selected.value ? members(selected.value.id) : []);
    return plugins.value.filter((plugin) => !inside.has(plugin)).map(({ pluginId, name }) => ({ value: pluginId, label: name }));
});

const choiceFor = (plugin: Item) => (draft.value!.plugins[plugin.pluginId] ??= { tagIds: [] });
function setCategory(plugin: Item, id: string) {
    choiceFor(plugin).categoryId = id;
}
function setTag(plugin: Item, id: string, on: boolean) {
    const choice = choiceFor(plugin);
    choice.tagIds = on ? [...choice.tagIds, id] : choice.tagIds.filter((tag) => tag !== id);
}
function addPlugin(pluginId?: string) {
    const plugin = plugins.value.find((item) => item.pluginId === pluginId);
    if (!plugin || !selected.value) return;
    if (kind.value === 'categories') setCategory(plugin, selected.value.id);
    else setTag(plugin, selected.value.id, true);
}

function showKind(next: Kind) {
    kind.value = next;
    selectedId.value = null;
}
async function add() {
    const id = newId().toLowerCase();
    draft.value![kind.value].push({ id, name: '' });
    selectedId.value = id;
    await nextTick();
    nameInput.value?.inputRef?.focus();
}
async function submit() {
    result.value = '';
    for (const { value, label } of KINDS) {
        const names = draft.value![value].map(({ name }) => name.trim().toLocaleLowerCase());
        problem.value = names.includes('') ? `${label}: every one needs a name.` : new Set(names).size < names.length ? `${label}: use each name once.` : '';
        if (problem.value) return;
    }
    if (await save()) result.value = 'Saved.';
}
watch(dirty, (changed) => { if (changed) result.value = ''; });
</script>

<style scoped>
.group-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 2.75rem;
    padding-inline: 0.5rem 1rem;
    text-align: start;
}

.group-row[aria-current] {
    font-weight: 600;
}

:deep(li:has(> div > .group-row[aria-current])) {
    background: var(--md-surface-container-high);
}

.group-row:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: -2px;
}

.plugin-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
    gap: 0.75rem 1.25rem;
}
</style>
