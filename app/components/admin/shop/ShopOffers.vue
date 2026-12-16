<template>
    <section class="space-y-4" aria-label="Plugins in the Shop">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <UInput v-model="search" type="search" icon="i-lucide-search" placeholder="Search plugins" aria-label="Search plugins" maxlength="80" class="w-full sm:w-80" />
            <p role="status" class="order-last w-full min-w-0 text-sm font-medium empty:hidden sm:order-none sm:w-auto sm:flex-1"><span v-if="result" :key="result" class="or3-new-content block">{{ result }}</span></p>
            <UButton v-if="shop?.plugins.length" color="neutral" variant="outline"
                icon="i-lucide-download" to="/admin/plugin-updates">
                Check for updates
            </UButton>
            <UButton ref="addButton" color="neutral" icon="i-lucide-plus" :disabled="!shop" @click="openAdd()">Add plugin</UButton>
        </div>

        <UAlert v-if="loadError" role="alert" color="error" variant="soft" title="Could not load the Shop plugins" :description="loadError">
            <template #actions><UButton color="neutral" variant="outline" :loading="loading" @click="load">Try again</UButton></template>
        </UAlert>
        <UAlert v-if="changeError" role="alert" color="error" variant="soft" title="The listing was not changed" :description="changeError" />

        <p v-if="!shop && loading" role="status" class="or3-loading-delay text-sm text-[var(--md-on-surface-variant)]">Loading…</p>
        <div v-if="shop" class="or3-new-content space-y-4">
            <p v-if="!shop.shopOpen" class="text-sm text-[var(--md-on-surface-variant)]">The Shop is closed. You can prepare it now and open it in <ULink to="/admin/features" class="underline">Features</ULink>. Anyone who already has a plugin keeps it.</p>
            <p v-if="!shop.planAvailable" class="text-sm text-[var(--md-on-surface-variant)]">Plugins can only be Free here. In plan needs OR3 Cloud billing.</p>

            <div v-if="!shop.plugins.length" class="rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-6 text-center">
                <p class="font-medium">No plugins yet</p>
                <p class="mt-1 text-sm text-[var(--md-on-surface-variant)]">Select Add plugin to choose one from the marketplace.</p>
            </div>
            <p v-else-if="!shown.length" role="status" class="py-6 text-sm">No plugins match “{{ search }}”.</p>
            <template v-else>
                <div class="offer-row mb-0 border-b border-[var(--md-outline-variant)] pb-3 text-sm font-medium max-md:hidden!" aria-hidden="true">
                    <span>Plugin</span><span>Access</span><span>Visibility</span>
                </div>
                <ul>
                    <li v-for="plugin in shown" :key="plugin.pluginId" :data-shop-plugin="plugin.pluginId" class="border-b border-[var(--md-outline-variant)] py-4">
                        <div class="offer-row">
                            <div class="flex min-w-0 items-center gap-3">
                                <ShopArtwork :plugin="plugin" tile class="size-12 shrink-0 rounded-[var(--md-border-radius)]" />
                                <div class="min-w-0">
                                    <h2 :id="headingId(plugin.pluginId)" tabindex="-1" class="font-medium wrap-anywhere">{{ plugin.name }}</h2>
                                    <p class="text-sm text-[var(--md-on-surface-variant)] wrap-anywhere">{{ plugin.publisherName || plugin.pluginId }}</p>
                                </div>
                            </div>
                            <template v-if="plugin.offer && plugin.problem !== 'damaged'">
                                <USelect
                                    :model-value="plugin.offer.terms.kind"
                                    :items="accessItems(plugin)"
                                    :aria-label="`Access for ${plugin.name}`"
                                    :disabled="Boolean(busy) || !plugin.release"
                                    :loading="busy === plugin.pluginId"
                                    class="w-full"
                                    @update:model-value="changeAccess(plugin, $event)"
                                />
                                <USelect
                                    :model-value="plugin.offer.listed"
                                    :items="[{ label: 'Shown', value: true, disabled: !plugin.release }, { label: 'Hidden', value: false }]"
                                    :aria-label="`Visibility of ${plugin.name}`"
                                    :disabled="Boolean(busy)"
                                    class="w-full"
                                    @update:model-value="changeVisibility(plugin, $event)"
                                />
                                <UDropdownMenu :items="menu(plugin)" :content="{ align: 'end' }">
                                    <UButton class="offer-menu" icon="i-lucide-ellipsis" color="neutral" variant="ghost" :aria-label="`More actions for ${plugin.name}`" :disabled="Boolean(busy)" />
                                </UDropdownMenu>
                            </template>
                            <div v-else-if="plugin.problem !== 'damaged'" class="offer-start">
                                <UButton v-if="plugin.problem === 'not-installed'" color="neutral" variant="soft" :aria-describedby="headingId(plugin.pluginId)" @click="openAdd(plugin.pluginId)">Finish adding</UButton>
                                <UButton v-else-if="plugin.release" color="neutral" variant="soft" :aria-describedby="headingId(plugin.pluginId)" @click="openReview(plugin)">Add to Shop</UButton>
                            </div>
                        </div>
                        <p v-if="notice(plugin)" class="mt-3 max-w-[75ch] text-sm wrap-anywhere">
                            {{ notice(plugin) }}
                            <UButton v-if="plugin.offer?.review && plugin.release" color="neutral" variant="link" class="p-0 underline" @click="openReview(plugin)">Review changes</UButton>
                            <UButton v-else-if="plugin.problem === 'not-installed' && plugin.offer" size="sm" to="/admin/plugin-updates">Finish update</UButton>
                            <ULink v-else-if="plugin.problem === 'not-approved'" to="/admin/plugins" class="underline">Open Plugins</ULink>
                        </p>
                        <p v-for="warning in dependencyWarnings(plugin, plugin.offer?.listed ? plugin.offer.terms.kind : undefined, shop.plugins)" :key="warning" class="mt-3 max-w-[75ch] text-sm wrap-anywhere">{{ warning }}</p>
                    </li>
                </ul>
            </template>
        </div>

        <ShopOfferReview
            v-if="shop && reviewing"
            :key="reviewKey"
            v-model:open="reviewOpen"
            :plugin="reviewing.plugin"
            :initial-terms="reviewing.terms"
            :show="reviewing.show"
            :plugins="shop.plugins"
            :plan-available="shop.planAvailable"
            @saved="saved"
            @stale="reloadReview"
            @closed="reviewing = null"
        />
        <AddPluginDialog v-if="shop && adding" v-model:open="addOpen" :plugin-id="adding.pluginId" :plugins="shop.plugins" @added="added" @closed="closeAdd" />
    </section>
</template>

<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { AdminShop, AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { ShopTerms } from '~~/shared/shop/contracts';
import ShopArtwork from '~/components/shop/ShopArtwork.vue';
import ShopOfferReview from '~/components/admin/shop/ShopOfferReview.vue';
import AddPluginDialog from '~/components/admin/shop/AddPluginDialog.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useConfirmDialog } from '~/composables/admin/useConfirmDialog';
import { dependencyWarnings, shopOfferError } from '~/utils/admin/shop-offers';

const shop = ref<AdminShop | null>(null);
const search = ref('');
const loading = ref(false);
const loadError = ref('');
const changeError = ref('');
const result = ref('');
const busy = ref<string | null>(null);
const reviewing = ref<{ plugin: AdminShopPlugin; terms?: ShopTerms['kind']; show: boolean } | null>(null);
const reviewOpen = ref(false);
const reviewKey = ref(0);
const adding = ref<{ pluginId?: string } | null>(null);
const addOpen = ref(false);
const addButton = useTemplateRef<{ $el: HTMLElement }>('addButton');
const { confirm } = useConfirmDialog();
const headingId = (pluginId: string) => `shop-plugin-${pluginId}`;
const shown = computed(() => {
    const words = search.value.trim().toLocaleLowerCase();
    return (shop.value?.plugins ?? [])
        .filter(({ name, publisherName, pluginId }) => [name, publisherName, pluginId].some((text) => text.toLocaleLowerCase().includes(words)))
        .sort((a, b) => a.name.localeCompare(b.name));
});

async function load() {
    loading.value = true;
    loadError.value = '';
    try {
        shop.value = await $fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers');
    } catch (error) {
        loadError.value = shopOfferError(error).message;
    } finally {
        loading.value = false;
    }
}
onMounted(load);

function notice(plugin: AdminShopPlugin): string | null {
    switch (plugin.problem) {
        case 'damaged': return `The saved listing is damaged, so nobody can use this plugin. Other plugins are unaffected. Restore shop/offers/${plugin.pluginId}.json in the admin data folder from a backup.`;
        case 'not-approved': return 'This plugin is no longer approved for the site, so new people cannot add it.';
        case 'not-installed': return plugin.offer ? 'The approved release is not installed, so new people cannot add it.' : 'Approved for the site, but not installed or in the Shop yet.';
        case 'license-missing': return 'This release has no readable LICENSE file, so it cannot be listed. Ask the developer for a release that includes one.';
    }
    const { offer } = plugin;
    if (!offer) return null;
    if (!offer.approved) return 'Approval withdrawn. Nobody can newly turn this plugin on until you review it again. Workspaces already using it are unaffected.';
    if (offer.review === 'permissions') return 'The installed release asks for different permissions. People cannot add it or turn it on in another workspace until you review it.';
    if (offer.review === 'license') return 'The license changed. New people cannot add this plugin until you review it.';
    return null;
}

function accessItems(plugin: AdminShopPlugin) {
    const blocked = !shop.value!.planAvailable || plugin.release?.license.rule === 'must-be-free';
    return [
        { label: 'Free', value: 'free' as const },
        { label: 'In plan', value: 'plan' as const, disabled: blocked, description: plugin.release?.license.rule === 'must-be-free' ? 'The license does not allow charging.' : undefined },
    ];
}

function menu(plugin: AdminShopPlugin): DropdownMenuItem[][] {
    const { offer, release } = plugin;
    return [
        release ? [{ label: 'Edit listing', onSelect: () => openReview(plugin) }] : [],
        [
            ...(offer?.listed ? [{ label: 'Unlist', onSelect: () => void remove(plugin, 'unlist') }] : []),
            ...(offer?.approved ? [{ label: 'Withdraw approval', color: 'error' as const, onSelect: () => void remove(plugin, 'withdraw') }] : []),
        ],
    ].filter((group) => group.length);
}

function openReview(plugin: AdminShopPlugin, choice: { terms?: ShopTerms['kind']; show?: boolean } = {}) {
    result.value = '';
    changeError.value = '';
    reviewKey.value++;
    reviewing.value = { plugin, terms: choice.terms, show: choice.show ?? (!plugin.offer?.approved || plugin.offer.listed) };
    reviewOpen.value = true;
}

/** Something moved since the dialog opened, so the review starts again from current facts. */
async function reloadReview() {
    const before = reviewing.value;
    await load();
    if (loadError.value || !before) return;
    const current = shop.value?.plugins.find(({ pluginId }) => pluginId === before.plugin.pluginId);
    if (current?.release && current.problem !== 'damaged') openReview(current);
    else reviewOpen.value = false;
}

async function saved(message: string) {
    result.value = message;
    reviewOpen.value = false;
    await load();
}

/** The list reloads either way, so it always shows what is saved. */
async function send(plugin: AdminShopPlugin, body: object, success: string) {
    busy.value = plugin.pluginId;
    result.value = '';
    changeError.value = '';
    try {
        await $fetch<void, '/api/admin/shop/offers'>('/api/admin/shop/offers', {
            method: 'POST', headers: ADMIN_HEADERS, body: { pluginId: plugin.pluginId, expectedRevision: plugin.offer!.revision, ...body },
        });
        result.value = success;
    } catch (error) {
        changeError.value = shopOfferError(error).message;
    }
    await load();
    busy.value = null;
}

async function changeAccess(plugin: AdminShopPlugin, kind: ShopTerms['kind']) {
    const { offer, release } = plugin;
    if (!offer || !release || offer.terms.kind === kind) return;
    // Charging, and anything that changed since the last review, is decided in the review.
    if (kind === 'plan' || offer.review) return openReview(plugin, { terms: kind });
    await send(plugin, {
        action: 'list', terms: { kind }, featured: offer.featured, listed: offer.listed, licenseConfirmed: false,
        releaseId: release.releaseId, packageTreeSha256: release.packageTreeSha256,
        authoritySha256: release.authoritySha256, licenseExpression: release.license.expression, licenseTextSha256: release.license.textSha256,
    }, `${plugin.name} is now free.`);
}

async function changeVisibility(plugin: AdminShopPlugin, listed: boolean) {
    const { offer } = plugin;
    if (!offer || offer.listed === listed) return;
    if (listed && offer.review) return openReview(plugin, { show: true });
    await send(plugin, { action: listed ? 'show' : 'unlist' }, listed
        ? `${plugin.name} is shown in the Shop.`
        : `${plugin.name} is hidden. People who already have it keep it.`);
}

async function remove(plugin: AdminShopPlugin, action: 'unlist' | 'withdraw') {
    if (!plugin.offer || busy.value) return;
    const accepted = await confirm(action === 'unlist' ? {
        title: `Unlist ${plugin.name}?`,
        message: 'It disappears from the Shop and new people cannot add it. People who already have it keep it, and can still turn it on in other workspaces they manage.',
        confirmText: 'Unlist',
    } : {
        title: `Withdraw approval for ${plugin.name}?`,
        message: 'It is also unlisted. Nobody can turn it on in another workspace, including people who already have it. Workspaces already using it are unaffected.',
        importantNote: plugin.offer.listed ? 'To only stop new people from adding it, choose Unlist instead.' : undefined,
        confirmText: 'Withdraw approval',
        danger: true,
    });
    if (!accepted) return;
    await send(plugin, { action }, action === 'unlist' ? `${plugin.name} is no longer listed.` : `Approval for ${plugin.name} was withdrawn.`);
    await nextTick();
    document.getElementById(headingId(plugin.pluginId))?.focus();
}

function openAdd(pluginId?: string) {
    result.value = '';
    changeError.value = '';
    adding.value = { pluginId };
    addOpen.value = true;
}
function added(message: string) {
    result.value = message;
    addOpen.value = false;
}
/** An unfinished add may have approved or installed the plugin, so the list is read again either way. */
async function closeAdd() {
    adding.value = null;
    await load();
    addButton.value?.$el.focus();
}
</script>

<style scoped>
.offer-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 9rem 9rem 2.5rem;
    align-items: center;
    gap: 0.75rem 1.5rem;
}

.offer-start {
    grid-column: 2 / 4;
}

@media (max-width: 47.99rem) {
    .offer-row {
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 2.5rem;
        gap: 0.75rem;
    }

    .offer-row > :first-child {
        grid-column: 1 / -1;
    }

    .offer-start {
        grid-column: 1 / -1;
    }
}
</style>
