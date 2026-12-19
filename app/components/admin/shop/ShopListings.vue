<template>
    <section class="space-y-4" :aria-label="`${labels.many} in the Shop`">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <UInput v-model="search" type="search" icon="i-lucide-search" :placeholder="`Search ${many}`" :aria-label="`Search ${many}`" maxlength="80" class="w-full sm:w-80" />
            <p role="status" class="order-last w-full min-w-0 text-sm font-medium empty:hidden sm:order-none sm:w-auto sm:flex-1">
                <span v-if="result" :key="result" class="or3-new-content block">{{ result }} <ULink v-if="offerShelf" to="/admin/shop" class="underline">Put it on a shelf</ULink></span>
            </p>
            <UButton ref="addButton" color="neutral" icon="i-lucide-plus" :disabled="!taxonomy" @click="edit(null)">Add {{ one }}</UButton>
        </div>

        <UAlert v-if="loadError" role="alert" color="error" variant="soft" :title="`Could not load the ${many}`" :description="loadError">
            <template #actions><UButton color="neutral" variant="outline" :loading="loading" @click="load">Try again</UButton></template>
        </UAlert>
        <UAlert v-if="changeError" role="alert" color="error" variant="soft" title="Nothing was changed" :description="changeError" />
        <UAlert v-for="id in damaged" :key="id" role="alert" color="warning" variant="soft" :title="`A saved ${one} is damaged`" :description="`It is not shown in the Shop. Restore shop/listings/${id}.json in the admin data folder from a backup.`" />

        <div v-if="!shop && !loadError" role="status" aria-label="Loading listings" class="or3-loading-delay">
            <div v-for="i in 4" :key="i" class="flex items-center gap-4 border-t border-[var(--md-outline-variant)] py-4">
                <div class="flex-1 space-y-2"><USkeleton class="h-5 w-1/3" /><USkeleton class="h-4 w-2/3" /></div>
                <USkeleton class="h-8 w-20" />
            </div>
        </div>
        <div v-if="shop" class="or3-new-content space-y-4">
            <p v-if="!shop.shopOpen" class="text-sm text-[var(--md-on-surface-variant)]">The Shop is closed. You can prepare it now and open it in <ULink to="/admin/features" class="underline">Features</ULink>.</p>
            <div v-if="!items.length" class="rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-6 text-center">
                <p class="font-medium">No {{ many }} yet</p>
                <p class="mt-1 text-sm text-[var(--md-on-surface-variant)]">{{ kind === 'prompt' ? 'Write a system prompt people can add to their workspace and edit.' : 'Paste a service’s MCP address, and people can connect it to their chats.' }}</p>
            </div>
            <p v-else-if="!shown.length" role="status" class="py-6 text-sm">No {{ many }} match “{{ search }}”.</p>
            <ul v-else class="border-t border-[var(--md-outline-variant)]">
                <li v-for="item in shown" :key="item.pluginId" :data-shop-plugin="item.pluginId" class="listing-row border-b border-[var(--md-outline-variant)] py-4">
                    <div class="flex min-w-0 items-center gap-3">
                        <ShopArtwork :plugin="item" tile class="size-12 shrink-0 rounded-[var(--md-border-radius)]" />
                        <div class="min-w-0">
                            <h2 class="font-medium wrap-anywhere">
                                <button type="button" class="text-start hover:underline" :data-edit="item.pluginId" @click="edit(item)">{{ item.name }}</button>
                            </h2>
                            <p class="line-clamp-2 text-sm text-[var(--md-on-surface-variant)] wrap-anywhere">{{ item.summary }}</p>
                        </div>
                    </div>
                    <span class="text-sm text-[var(--md-on-surface-variant)] max-md:hidden">{{ item.categoryName }}</span>
                    <USelect
                        :model-value="item.listed"
                        :items="[{ label: 'Shown', value: true }, { label: 'Hidden', value: false }]"
                        :aria-label="`Visibility of ${item.name}`"
                        :disabled="Boolean(busy)"
                        :loading="busy === item.pluginId"
                        class="w-full"
                        @update:model-value="changeVisibility(item, $event)"
                    />
                    <UDropdownMenu :items="[[{ label: 'Edit', onSelect: () => edit(item) }], [{ label: 'Delete', color: 'error', onSelect: () => void remove(item) }]]" :content="{ align: 'end' }">
                        <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" :aria-label="`More actions for ${item.name}`" :disabled="Boolean(busy)" />
                    </UDropdownMenu>
                </li>
            </ul>
        </div>

        <ShopListingEditor
            v-if="editing && taxonomy"
            :key="editing.key"
            v-model:open="editorOpen"
            :kind="kind"
            :listing="editing.listing"
            :taxonomy="taxonomy"
            @saved="saved"
            @stale="reloadEditor"
            @closed="closed"
        />
    </section>
</template>

<script setup lang="ts">
import type { AdminShop, AdminShopListing } from '~~/server/api/admin/shop/offers/index.get';
import { SHOP_KIND_LABELS, type ShopListingChange, type ShopListingKind } from '~~/shared/shop/listings';
import type { ShopTaxonomy } from '~~/shared/shop/storefront';
import ShopListingEditor from '~/components/admin/shop/ShopListingEditor.vue';
import ShopArtwork from '~/components/shop/ShopArtwork.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useConfirmDialog } from '~/composables/admin/useConfirmDialog';
import { shopAdminError } from '~/utils/admin/shop-offers';

/** The connectors or the prompts an administrator wrote for the Shop. */
const props = defineProps<{ kind: ShopListingKind }>();
const labels = SHOP_KIND_LABELS[props.kind];
const one = labels.one.toLowerCase();
const many = labels.many.toLowerCase();

const shop = shallowRef<AdminShop | null>(null);
const taxonomy = shallowRef<ShopTaxonomy | null>(null);
const search = ref('');
const loading = ref(false);
const loadError = ref('');
const changeError = ref('');
const result = ref('');
const offerShelf = ref(false);
const busy = ref<string | null>(null);
const editing = shallowRef<{ key: number; listing: AdminShopListing | null } | null>(null);
const editorOpen = ref(false);
const addButton = useTemplateRef<{ $el: HTMLElement }>('addButton');
const { confirm } = useConfirmDialog();

const items = computed(() => shop.value?.listings.filter((item) => item.kind === props.kind) ?? []);
const damaged = computed(() => shop.value?.damagedListings.filter((id) => id.startsWith(`${props.kind}.`)) ?? []);
const shown = computed(() => {
    const words = search.value.trim().toLocaleLowerCase();
    return items.value.filter(({ name, summary, publisherName }) => [name, summary, publisherName].some((text) => text.toLocaleLowerCase().includes(words)));
});

async function load(): Promise<boolean> {
    loading.value = true;
    loadError.value = '';
    try {
        const [answer, settings] = await Promise.all([$fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers', { query: { view: 'listings' } }), $fetch<unknown, '/api/admin/shop/storefront'>('/api/admin/shop/storefront')]);
        shop.value = answer;
        taxonomy.value = settings.taxonomy.value;
        return true;
    } catch (error) {
        loadError.value = shopAdminError(error, 'Check your connection and try again.').message;
        return false;
    } finally {
        loading.value = false;
    }
}
onMounted(load);

function clearMessages() {
    changeError.value = '';
    result.value = '';
    offerShelf.value = false;
}
let returnTo: string | null = null;
function edit(listing: AdminShopListing | null) {
    clearMessages();
    returnTo = listing?.pluginId ?? null;
    editing.value = { key: (editing.value?.key ?? 0) + 1, listing };
    editorOpen.value = true;
}
async function saved(message: string, isNew: boolean) {
    editorOpen.value = false;
    await load();
    result.value = message;
    offerShelf.value = isNew;
}
/** Someone else saved first, so the editor starts again from what is saved now. */
async function reloadEditor() {
    const id = editing.value?.listing?.pluginId;
    // The editor keeps the unsaved text until there is something newer to show.
    if (!await load()) return;
    const current = items.value.find(({ pluginId }) => pluginId === id);
    if (current) return edit(current);
    editorOpen.value = false;
    changeError.value = `This ${one} was deleted.`;
}
function closed() {
    editing.value = null;
    const row = returnTo && document.querySelector<HTMLElement>(`[data-edit="${CSS.escape(returnTo)}"]`);
    (row || addButton.value?.$el)?.focus();
}

/** The list reloads either way, so it always shows what is saved. */
async function send(item: AdminShopListing, body: ShopListingChange, success: string) {
    clearMessages();
    busy.value = item.pluginId;
    try {
        await $fetch<unknown, '/api/admin/shop/listings'>('/api/admin/shop/listings', { method: 'POST', headers: ADMIN_HEADERS, body });
        result.value = success;
    } catch (error) {
        changeError.value = shopAdminError(error, 'Try again.').message;
    }
    await load();
    busy.value = null;
}
async function changeVisibility(item: AdminShopListing, listed: boolean) {
    if (item.listed === listed) return;
    await send(item, { action: 'visibility', id: item.pluginId, expectedRevision: item.revision, listed },
        listed ? `${item.name} is shown in the Shop.` : `${item.name} is hidden. People who already added it keep it.`);
}
async function remove(item: AdminShopListing) {
    const accepted = await confirm({
        title: `Delete ${item.name}?`,
        message: `It leaves the Shop and its shelves. People who already added it keep it.`,
        confirmText: 'Delete',
        danger: true,
    });
    if (!accepted) return;
    await send(item, { action: 'delete', id: item.pluginId, expectedRevision: item.revision }, `${item.name} was deleted.`);
    await nextTick();
    addButton.value?.$el.focus();
}
</script>

<style scoped>
.listing-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 9rem 9rem 2.5rem;
    align-items: center;
    gap: 0.75rem 1.5rem;
}

@media (max-width: 47.99rem) {
    .listing-row {
        grid-template-columns: minmax(0, 1fr) 2.5rem;
    }

    .listing-row > :first-child {
        grid-column: 1 / -1;
    }
}
</style>
