<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import { shopPluginPath } from '~~/shared/shop/storefront';
import type { ShopPlugin, ShopPluginDetails } from '~~/shared/shop/view';
import ShopActionButton from './ShopActionButton.vue';
import ShopArtwork from './ShopArtwork.vue';
import ShopPermissions from './ShopPermissions.vue';
import { shopCostNote, shopTerms } from './shop-ui';

const props = defineProps<{ plugin: ShopPlugin; details: ShopPluginDetails | null; failed: boolean; shareable?: boolean; standalone?: boolean }>();
defineEmits<{ updated: [plugin: ShopPlugin]; refresh: [] }>();
const linkFeedback = ref('');
const manualLink = ref('');
const copyControl = useTemplateRef<HTMLInputElement>('copy-control');
const workspaceLink = computed(() => ({ path: '/chat', query: { dashboard: 'shop', plugin: props.plugin.pluginId } }));

async function copyLink(): Promise<void> {
    const link = new URL(shopPluginPath(props.plugin.pluginId), window.location.origin).href;
    try {
        await navigator.clipboard.writeText(link);
        linkFeedback.value = 'Link copied.';
        manualLink.value = '';
    } catch {
        linkFeedback.value = 'Select and copy this link.';
        manualLink.value = link;
        await nextTick();
        copyControl.value?.focus();
    }
}

const cost = computed(() => shopCostNote(props.plugin));
const facts = computed(() => [
    ['Developer', props.plugin.publisherName],
    ['Category', props.plugin.categoryName],
    ['Version', props.plugin.version],
    ['License', props.plugin.license],
    ['Offline', props.plugin.worksOffline ? 'Works offline once open' : null],
].filter((fact): fact is [string, string] => Boolean(fact[1])));
</script>

<template>
    <article class="shop-page" data-testid="shop-plugin-page">
        <header class="flex min-w-0 items-center gap-4">
            <ShopArtwork :plugin="plugin" class="size-20 shrink-0 rounded-(--md-border-radius)" />
            <div class="min-w-0">
                <component :is="standalone ? 'h1' : 'h2'" class="text-2xl font-semibold leading-tight wrap-anywhere outline-none" tabindex="-1" data-shop-heading>{{ plugin.name }}</component>
                <p class="mt-1 text-sm text-(--ui-text-muted)">{{ plugin.publisherName }}</p>
            </div>
        </header>

        <aside class="shop-buy" :aria-label="`Get ${plugin.name}`">
            <p class="text-lg font-semibold">{{ shopTerms(plugin) }}</p>
            <p v-if="cost" class="text-sm" data-testid="shop-cost-note">{{ cost }}</p>
            <UButton v-if="standalone && plugin.action === 'open'" :to="workspaceLink" size="lg" block>Continue in workspace</UButton>
            <ShopActionButton v-else :plugin="plugin" size="lg" block @updated="$emit('updated', $event)" @refresh="$emit('refresh')" />
            <div v-if="shareable && plugin.listed" class="space-y-2">
                <UButton color="neutral" variant="outline" icon="i-lucide-link" size="sm" block @click="copyLink">Copy link</UButton>
                <p role="status" class="text-sm text-(--ui-text-muted) empty:hidden">{{ linkFeedback }}</p>
                <input v-if="manualLink" ref="copy-control" :value="manualLink" aria-label="Plugin link" readonly class="w-full rounded-(--md-border-radius) border border-(--ui-border) px-2 py-1 text-sm" @focus="copyControl?.select()">
            </div>
            <ShopPermissions :permissions="plugin.permissions" class="border-t border-(--ui-border) pt-4" />
        </aside>

        <div class="shop-about">
            <p class="max-w-[65ch] text-base">{{ plugin.summary }}</p>

            <div v-if="!details && !failed" class="shop-shots" role="status" aria-label="Loading screenshots">
                <USkeleton class="or3-loading-delay aspect-video w-full" />
            </div>
            <ul v-else-if="details?.screenshots.length" class="shop-shots" aria-label="Screenshots">
                <li v-for="({ url, alt }, index) in details.screenshots" :key="url">
                    <a :href="url" target="_blank" rel="noopener noreferrer" class="block rounded-(--md-border-radius)">
                        <img
                            :src="url"
                            :alt="alt || `${plugin.name} screenshot ${index + 1}`"
                            class="aspect-video w-full rounded-(--md-border-radius) border border-(--ui-border) bg-(--ui-bg-elevated) object-contain"
                            loading="lazy"
                            decoding="async"
                            referrerpolicy="no-referrer"
                        >
                        <span class="sr-only">(opens in a new tab)</span>
                    </a>
                </li>
            </ul>

            <div v-if="failed || details?.detailsAvailable === false" class="flex flex-wrap items-center gap-3 text-sm text-(--ui-text-muted)" role="status" data-testid="shop-details-unavailable">
                <span>Screenshots and the full description are temporarily unavailable.</span>
                <UButton size="sm" color="neutral" variant="soft" @click="$emit('refresh')">Try again</UButton>
            </div>
            <section v-if="details?.description">
                <h3 class="text-base font-semibold">About</h3>
                <p class="mt-2 max-w-[65ch] whitespace-pre-wrap text-sm wrap-anywhere">{{ details.description }}</p>
            </section>

            <section>
                <h3 class="text-base font-semibold">Details</h3>
                <dl class="mt-2 grid max-w-md grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
                    <template v-for="[name, value] in facts" :key="name">
                        <dt class="text-(--ui-text-muted)">{{ name }}</dt>
                        <dd class="wrap-anywhere">{{ value }}</dd>
                    </template>
                </dl>
                <UButton v-if="details?.sourceUrl" :to="details.sourceUrl" external target="_blank" rel="noopener noreferrer" class="mt-3" size="sm" color="neutral" variant="soft" icon="i-lucide-code">
                    Source code
                </UButton>
            </section>
        </div>
    </article>
</template>

<style scoped>
.shop-page {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
}

.shop-buy {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    align-self: start;
    padding: 1rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container-low, var(--ui-bg-elevated));
}

.shop-about {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    min-width: 0;
}

.shop-shots {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: min(100%, 32rem);
    gap: 0.75rem;
    overflow-x: auto;
    padding: 4px;
    margin: -4px;
    scroll-snap-type: x proximity;
}

.shop-shots > * {
    scroll-snap-align: start;
}

@container shop (min-width: 800px) {
    .shop-page {
        grid-template-columns: minmax(0, 1fr) 20rem;
        grid-template-rows: auto 1fr;
        column-gap: 2rem;
    }

    .shop-buy {
        grid-column: 2;
        grid-row: 1 / span 2;
    }
}
</style>
