<script setup lang="ts">
/** Everything on one Shop shelf. The Shop itself shows only the first few. */
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { shopPluginPath } from '~~/shared/shop/storefront';
import type { ShopItem, ShopShelfPage } from '~~/shared/shop/view';
import ShopCard from '~/components/shop/ShopCard.vue';
import { shopError, shopNoun } from '~/components/shop/shop-ui';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useShopMutationVersion, useShopShelfReturn } from '~/composables/shop/useShopNavigation';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true, key: (route) => route.path });

const shelfId = String(useRoute().params.id);
const session = useSessionContext();
const shelfReturn = useShopShelfReturn();
const mutationVersion = useShopMutationVersion();
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);
const { promptSignIn } = useSignInGate();
const root = useTemplateRef<HTMLElement>('root');

type Failure = { title: string; message: string; action: 'retry' | 'sign-in' | 'my-plugins' | null };
const shelf = shallowRef<ShopShelfPage | null>(null);
const failure = shallowRef<Failure | null>(null);
const loading = ref(true);
const moreFailure = ref('');
const loadingMore = ref(false);
let request: AbortController | undefined;
let loadedMutationVersion = mutationVersion.value;

// Pages that are not loaded yet may hold another type.
const noun = computed(() => shopNoun(shelf.value && shelf.value.items.length === shelf.value.total ? shelf.value.items.map(({ kind }) => kind) : [], shelf.value?.total));
useHead({ title: () => shelf.value ? `${shelf.value.title} · Shop` : 'Shop' });

const fetchPage = (page: number, signal: AbortSignal) =>
    $fetch<ShopShelfPage, `/api/shop/shelves/${string}`>(`/api/shop/shelves/${encodeURIComponent(shelfId)}`, { query: { page }, signal });

function explain(error: unknown): Failure {
    const { code, message } = shopError(error);
    const status = (error as { statusCode?: number } | null)?.statusCode;
    if (code === 'shop_closed') return { title: 'The Shop is closed', message: 'Your plugins are still available under My plugins in the chat sidebar.', action: 'my-plugins' };
    if (status === 401) return { title: 'Sign in to see this shelf', message: 'The Shop is for people with an account on this site.', action: 'sign-in' };
    if (status === 404) return { title: 'This shelf isn’t in the Shop', message: 'It may have been removed or be empty right now.', action: null };
    return { title: 'Couldn’t load this shelf', message, action: 'retry' };
}

async function load(): Promise<void> {
    request?.abort();
    const current = request = new AbortController();
    const { signal } = current;
    loading.value = true;
    loadingMore.value = false;
    moreFailure.value = '';
    try {
        const page = await fetchPage(1, signal);
        if (signal.aborted) return;
        loadedMutationVersion = mutationVersion.value;
        shelf.value = page;
        failure.value = null;
    } catch (error) {
        if (signal.aborted) return;
        shelf.value = null;
        failure.value = explain(error);
    } finally {
        if (request === current) {
            request = undefined;
            loading.value = false;
        }
    }
}

async function loadMore(): Promise<void> {
    const before = shelf.value;
    if (!before || loading.value || loadingMore.value) return;
    request?.abort();
    const current = request = new AbortController();
    const { signal } = current;
    loadingMore.value = true;
    moreFailure.value = '';
    try {
        const next = await fetchPage(before.page + 1, signal);
        if (signal.aborted) return;
        const known = new Set(before.items.map(({ pluginId }) => pluginId));
        const added = next.items.filter(({ pluginId }) => !known.has(pluginId));
        shelf.value = { ...next, items: [...before.items, ...added] };
        await nextTick();
        if (!signal.aborted && added[0]) focusPlugin(added[0].pluginId);
    } catch (error) {
        if (!signal.aborted) moreFailure.value = shopError(error).message;
    } finally {
        if (request === current) {
            request = undefined;
            loadingMore.value = false;
        }
    }
}

function focusPlugin(pluginId: string, preventScroll = false): void {
    root.value?.querySelector<HTMLElement>(`[data-shop-plugin="${CSS.escape(pluginId)}"]`)?.focus({ preventScroll });
}

let returnTo: { pluginId: string; top: number } | null = null;
function rememberPosition({ pluginId }: ShopItem) {
    returnTo = { pluginId, top: root.value?.scrollTop ?? 0 };
    shelfReturn.value = { shelfId, pluginId };
}

watch(workspaceId, (next, previous) => {
    // The first session answer arrives beside the first load, unless that load needed a sign-in.
    if (!previous && failure.value?.action !== 'sign-in') return;
    if (!next || next === previous) return;
    // Every label depends on the workspace, so nothing from the last one may stay.
    shelf.value = null;
    failure.value = null;
    void load();
});
let mounted = false;
onMounted(load);
// The app keeps this page alive. The first activation is the mount itself.
onActivated(async () => {
    if (!mounted) {
        mounted = true;
        return;
    }
    if ((!shelf.value && !request) || loadedMutationVersion !== mutationVersion.value) void load();
    const place = returnTo;
    returnTo = null;
    await nextTick();
    if (!root.value || !place) return;
    root.value.scrollTop = place.top;
    focusPlugin(place.pluginId, true);
});
onBeforeUnmount(() => request?.abort());
</script>

<template>
    <main ref="root" class="shelf-page scrollbars" data-testid="shop-shelf-page">
        <div class="shelf-content">
            <UButton :to="failure?.action === 'my-plugins' ? '/chat' : '/chat?dashboard=shop'" class="self-start" color="neutral" variant="ghost" icon="i-lucide-arrow-left">{{ failure?.action === 'my-plugins' ? 'Back to chat' : 'Shop' }}</UButton>

            <div v-if="failure" class="flex flex-col items-start gap-3 py-6" role="alert" data-testid="shop-shelf-error">
                <h1 class="text-2xl font-semibold">{{ failure.title }}</h1>
                <p class="text-(--ui-text-muted)">{{ failure.message }}</p>
                <UButton v-if="failure.action === 'retry'" :loading="loading" @click="load">Try again</UButton>
                <UButton v-else-if="failure.action === 'sign-in'" @click="promptSignIn">Sign in</UButton>
            </div>

            <div v-else-if="shelf" class="or3-new-content flex flex-col gap-5">
                <header>
                    <h1 class="text-2xl font-semibold wrap-anywhere">{{ shelf.title }}</h1>
                    <p v-if="shelf.subtitle" class="mt-1 text-(--ui-text-muted) wrap-anywhere">{{ shelf.subtitle }}</p>
                    <p class="mt-1 text-sm text-(--ui-text-muted)">{{ shelf.total }} {{ noun }}</p>
                </header>
                <ul class="shelf-grid" :aria-label="shelf.title" :aria-busy="loading || loadingMore">
                    <li v-for="plugin in shelf.items" :key="plugin.pluginId"><ShopCard :plugin="plugin" :to="shopPluginPath(plugin.pluginId)" @open="rememberPosition(plugin)" /></li>
                </ul>
                <p v-if="moreFailure" role="alert" class="text-sm">{{ moreFailure }}</p>
                <UButton v-if="shelf.page * shelf.pageSize < shelf.total" class="self-start" color="neutral" variant="soft" :loading="loadingMore" :disabled="loading" @click="loadMore">Show more</UButton>
            </div>

            <div v-else class="or3-loading-delay flex flex-col gap-5" role="status">
                <span class="sr-only">Loading…</span>
                <USkeleton aria-hidden="true" class="h-9 w-56 max-w-full" />
                <div class="shelf-grid" aria-hidden="true"><USkeleton v-for="index in 8" :key="index" class="h-44 w-full" /></div>
            </div>
        </div>
    </main>
</template>

<style scoped>
/* The document itself never scrolls. */
.shelf-page {
    height: 100dvh;
    overflow-y: auto;
    padding-top: env(safe-area-inset-top, 0px);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    background: var(--md-surface);
    color: var(--md-on-surface);
}

.shelf-content {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    max-width: 76rem;
    margin-inline: auto;
    padding: 1rem 1rem 3rem;
}

.shelf-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr));
    gap: 1rem;
}

@media (min-width: 640px) {
    .shelf-content {
        padding: 1.5rem 2rem 4rem;
    }
}
</style>
