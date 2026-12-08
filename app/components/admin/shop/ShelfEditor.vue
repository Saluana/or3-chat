<template>
    <div class="min-w-0 pb-1 pe-1">
        <!-- The end padding leaves room for the reorder menu of SortableList. -->
        <button type="button" class="flex min-h-11 w-full items-center gap-3 rounded ps-1 pe-12 text-start" :aria-expanded="open" @click="open = !open">
            <span class="min-w-0 flex-1">
                <span class="block leading-6 font-semibold wrap-anywhere">{{ shelf.title || 'Untitled shelf' }}</span>
                <span class="flex flex-wrap items-center gap-x-2 text-sm leading-5 text-[var(--md-on-surface-variant)]">
                    <span class="min-w-0 wrap-anywhere">{{ sourceLabel }}</span>
                    <UBadge v-if="!shelf.visible" size="sm" color="neutral" variant="soft">Hidden</UBadge>
                </span>
            </span>
            <UIcon :name="open ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="size-5 shrink-0 text-[var(--md-on-surface-variant)]" aria-hidden="true" />
        </button>

        <div v-if="open" data-sort-body class="mt-3 space-y-4 pe-2 pb-2">
            <UFormField label="Title"><UInput v-model="shelf.title" maxlength="60" class="w-full" /></UFormField>
            <UFormField label="Subtitle" hint="Optional"><UInput v-model="shelf.subtitle" maxlength="140" class="w-full" /></UFormField>
            <UFormField label="Items on this shelf">
                <USelect :model-value="shelf.source.kind" :items="kinds" class="w-full" @update:model-value="changeSource" />
            </UFormField>
            <UFormField v-if="shelf.source.kind === 'type'" label="Type">
                <USelect v-model="shelf.source.type" :items="typeItems" class="w-full" />
            </UFormField>
            <UFormField v-if="shelf.source.kind === 'category' || shelf.source.kind === 'tag'" :label="shelf.source.kind === 'category' ? 'Category' : 'Tag'">
                <USelect v-model="shelf.source.id" :items="groupItems" class="w-full" />
            </UFormField>

            <template v-if="shelf.source.kind === 'manual'">
                <SortableList
                    v-if="shelf.source.pluginIds.length"
                    v-model="shelf.source.pluginIds"
                    :key-of="(id) => id"
                    :label-of="nameOf"
                    class="space-y-2"
                    item-class="items-center rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]"
                >
                    <template #default="{ item: id }">
                        <div class="flex items-center gap-2 py-1 pe-1">
                            <MarketplaceCatalogIcon :listing="{ manifestIcon: pluginOf(id)?.icon, icon: pluginOf(id)?.icon }" class="size-6 shrink-0 text-xl" />
                            <span class="min-w-0 flex-1 wrap-anywhere">{{ nameOf(id) }}<span v-if="pluginOf(id)" class="block text-xs text-[var(--md-on-surface-variant)]">{{ SHOP_KIND_LABELS[pluginOf(id)!.kind].one }}</span></span>
                            <UBadge v-if="!pluginOf(id)?.ready" size="sm" color="neutral" variant="soft">Not shown</UBadge>
                            <UButton icon="i-lucide-x" color="neutral" variant="ghost" :aria-label="`Remove ${nameOf(id)} from ${shelf.title}`" @click="remove(id)" />
                        </div>
                    </template>
                </SortableList>
                <p v-else class="text-sm text-[var(--md-on-surface-variant)]">Add plugins, connectors or prompts to fill this shelf.</p>
                <USelectMenu
                    v-if="available.length"
                    model-value=""
                    :items="available"
                    value-key="value"
                    placeholder="Add an item"
                    :aria-label="`Add an item to ${shelf.title}`"
                    class="w-full ring-0"
                    @update:model-value="add"
                />
                <p v-if="shelf.source.pluginIds.some((id) => !pluginOf(id)?.ready)" class="text-sm text-[var(--md-on-surface-variant)]">“Not shown” items are hidden, removed or need a review. They appear here once they are shown in the Shop.</p>
            </template>

            <div class="flex flex-wrap items-center justify-between gap-3">
                <USwitch v-model="shelf.visible" label="Show this shelf" />
                <UButton color="error" variant="ghost" @click="$emit('remove')">Remove shelf</UButton>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { SHOP_ITEM_KINDS, SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import type { ShopShelf, ShopTaxonomy } from '~~/shared/shop/storefront';
import MarketplaceCatalogIcon from '~/components/marketplace/MarketplaceCatalogIcon.vue';
import type { PreviewPlugin } from '~/utils/admin/shop-offers';
import SortableList from './SortableList.vue';

const shelf = defineModel<ShopShelf>({ required: true });
const open = defineModel<boolean>('open', { required: true });
const props = defineProps<{ plugins: readonly PreviewPlugin[]; taxonomy: ShopTaxonomy }>();
defineEmits<{ remove: [] }>();

const pluginOf = (id: string) => props.plugins.find(({ pluginId }) => pluginId === id);
const nameOf = (id: string) => pluginOf(id)?.name ?? id;
const groupItems = computed(() => props.taxonomy[shelf.value.source.kind === 'tag' ? 'tags' : 'categories'].map(({ id, name }) => ({ value: id, label: name })));
const kinds = computed<{ value: ShopShelf['source']['kind']; label: string; disabled?: boolean }[]>(() => [
    { value: 'manual', label: 'Choose items' },
    { value: 'type', label: 'Everything of one type' },
    { value: 'category', label: 'Everything in a category' },
    { value: 'tag', label: 'Everything with a tag', disabled: !props.taxonomy.tags.length },
    { value: 'newest', label: 'Newest in the Shop' },
]);
const typeItems = SHOP_ITEM_KINDS.map((value) => ({ value, label: SHOP_KIND_LABELS[value].many }));
const sourceLabel = computed(() => {
    const { source } = shelf.value;
    if (source.kind === 'manual') return 'Manual shelf';
    if (source.kind === 'newest') return 'Newest shelf';
    if (source.kind === 'type') return `Type shelf: ${SHOP_KIND_LABELS[source.type].many}`;
    const name = groupItems.value.find(({ value }) => value === source.id)?.label ?? 'None';
    return `${source.kind === 'tag' ? 'Tag' : 'Category'} shelf: ${name}`;
});
const available = computed(() => {
    const { source } = shelf.value;
    return source.kind === 'manual' && source.pluginIds.length < 50
        ? props.plugins.filter(({ pluginId }) => !source.pluginIds.includes(pluginId)).map(({ pluginId, name, kind, ready }) => ({ value: pluginId, label: ready ? name : `${name} (not shown)`, description: SHOP_KIND_LABELS[kind].one }))
        : [];
});

function changeSource(kind: ShopShelf['source']['kind']) {
    shelf.value.source = kind === 'manual' ? { kind, pluginIds: [] }
        : kind === 'newest' ? { kind }
        : kind === 'type' ? { kind, type: 'connector' }
        : { kind, id: props.taxonomy[kind === 'tag' ? 'tags' : 'categories'][0]!.id };
}
function add(id?: string) {
    if (id && shelf.value.source.kind === 'manual') shelf.value.source.pluginIds.push(id);
}
function remove(id: string) {
    const { source } = shelf.value;
    if (source.kind === 'manual') source.pluginIds = source.pluginIds.filter((other) => other !== id);
}
</script>
