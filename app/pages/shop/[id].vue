<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import { SHOP_KIND_LABELS, ShopListingIdSchema, type ShopListingKind } from '~~/shared/shop/listings';
import { shopShelfPath } from '~~/shared/shop/storefront';
import type { ShopItem, ShopPluginDetails } from '~~/shared/shop/view';
import ShopPluginPage from '~/components/shop/ShopPluginPage.vue';
import { shopError } from '~/components/shop/shop-ui';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useShopShelfReturn } from '~/composables/shop/useShopNavigation';

definePageMeta({ lockPageProtected: true, lockPageSignInRequired: true, keepalive: false, key: (route) => route.path });

const route = useRoute();
const pluginId = String(route.params.id ?? '');
const kind = ShopListingIdSchema.safeParse(pluginId).success ? pluginId.split('.')[0] as ShopListingKind : 'plugin';
const kindName = SHOP_KIND_LABELS[kind].one;
const request = useRequestFetch();
const session = useSessionContext();
const shelfReturn = useShopShelfReturn();
if (import.meta.server) {
    const cacheControl = useResponseHeader('Cache-Control');
    cacheControl.value = 'private, no-store';
}
const { data, error, status, refresh } = await useAsyncData(`shop-listing:${pluginId}`, () =>
    request<ShopPluginDetails>(`/api/shop/plugins/${encodeURIComponent(pluginId)}`, { query: { listing: '1' } }),
    { lazy: true, getCachedData: (key, app) => app.isHydrating ? app.payload.data[key] : undefined },
);

const actionUpdate = shallowRef<ShopItem | null>(null);
const plugin = computed(() => error.value ? null : actionUpdate.value ?? data.value?.plugin ?? null);
const failure = computed(() => shopError(error.value));
const closed = computed(() => failure.value.code === 'shop_closed');
const missing = computed(() => error.value?.statusCode === 404);
const fromShelf = computed(() => {
    const saved = shelfReturn.value;
    if (saved?.pluginId === pluginId && /^[a-z0-9][a-z0-9-]{0,63}$/.test(saved.shelfId)) return shopShelfPath(saved.shelfId);
    return null;
});
function onUpdated(next: ShopItem) {
    actionUpdate.value = next;
}
useHead({ title: computed(() => plugin.value ? `${plugin.value.name} · Shop` : 'Shop') });

watch(data, () => { actionUpdate.value = null; });
watch(() => session.data.value?.session?.workspace?.id, (next, previous) => {
    if (!previous || next === previous) return;
    actionUpdate.value = null;
    data.value = undefined;
    void refresh();
});
</script>

<template>
    <main class="shop-listing scrollbars" aria-label="Shop listing">
        <div class="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-8 sm:py-10">
            <UButton :to="closed ? '/chat?dashboard=my-plugins' : fromShelf ?? '/chat?dashboard=shop'" class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left">{{ closed ? 'My plugins' : fromShelf ? 'Back to shelf' : 'Shop' }}</UButton>
            <ShopPluginPage
                v-if="plugin"
                :plugin="plugin"
                :details="data ?? null"
                :failed="false"
                shareable
                standalone
                @updated="onUpdated"
                @refresh="refresh()"
            />
            <div v-else-if="status === 'pending' || status === 'idle'" role="status" aria-label="Loading listing"
                class="or3-loading-delay grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
                <div class="space-y-6">
                    <div class="flex items-center gap-4">
                        <USkeleton class="size-20 shrink-0 rounded-2xl" />
                        <div class="flex-1 space-y-3"><USkeleton class="h-8 w-2/3" /><USkeleton class="h-4 w-1/2" /></div>
                    </div>
                    <USkeleton class="aspect-video w-full max-w-lg" />
                </div>
                <USkeleton class="h-60" />
            </div>
            <div v-else-if="closed" class="space-y-3" role="status">
                <h1 class="text-2xl font-semibold">The Shop is closed</h1>
                <p>Your plugins are still available. <NuxtLink to="/chat?dashboard=my-plugins" class="underline">Open My plugins</NuxtLink>.</p>
            </div>
            <div v-else class="space-y-3" role="status">
                <h1 class="text-2xl font-semibold">{{ missing ? `${kindName} unavailable` : 'Could not load the listing' }}</h1>
                <p>{{ missing ? `This ${kindName.toLowerCase()} is no longer available in this Shop.` : failure.message }}</p>
                <UButton v-if="!missing" color="neutral" variant="soft" @click="refresh()">Try again</UButton>
            </div>
        </div>
    </main>
</template>

<style scoped>
/* The document itself never scrolls. */
.shop-listing {
    height: 100dvh;
    overflow-y: auto;
    padding-top: env(safe-area-inset-top, 0px);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    container: shop / inline-size;
}
</style>
