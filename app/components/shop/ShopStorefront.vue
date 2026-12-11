<script setup lang="ts" generic="T extends ShopCardItem">
import { computed } from 'vue';
import { SHOP_SHELF_PREVIEW_SIZE, shopPluginPath, shopShelfPath, type ShopBannerDestination, type ShopFront } from '~~/shared/shop/storefront';
import ShopCard from './ShopCard.vue';
import ShopBanner from './ShopBanner.vue';
import type { ShopCardItem } from './shop-ui';

/** The banner and shelves an administrator chose. The admin preview draws the same thing without links. */
const props = defineProps<{ front: ShopFront<T>; preview?: boolean; highlightedId?: string }>();
const firstBannerId = computed(() => props.front.sections.find(({ kind }) => kind === 'banner')?.id);
defineEmits<{ open: [plugin: T] }>();

const bannerLink = (destination: ShopBannerDestination, headline: string) => destination.kind === 'plugin'
    ? { to: shopPluginPath(destination.pluginId), 'aria-label': headline }
    : { to: destination.url, external: true, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `${headline} (opens in a new tab)` };
</script>

<template>
    <div class="flex flex-col gap-8" data-testid="shop-storefront">
        <template v-for="section in front.sections" :key="section.id">
            <section v-if="section.kind === 'banner'" :aria-label="section.headline || 'Banner'" data-testid="shop-banner" class="relative" :class="{ 'preview-highlight': preview && highlightedId === section.id, 'shop-banner-clickable': section.destination && !preview }">
                <p v-if="preview && !section.visible" class="mb-2 text-sm font-medium text-(--ui-text-muted)">Hidden from the Shop</p>
                <ShopBanner :artwork="section.artwork" :headline="section.headline" :image="section.image" :admin-preview="preview" :eager="section.id === firstBannerId" />
                <!-- Covers the whole banner, so there is one link to click or focus. -->
                <NuxtLink v-if="section.destination && !preview" v-bind="bannerLink(section.destination, section.headline)" class="shop-banner-link">
                    <UIcon :name="section.destination.kind === 'url' ? 'i-lucide-arrow-up-right' : 'i-lucide-arrow-right'" class="shop-banner-arrow" aria-hidden="true" />
                </NuxtLink>
            </section>
            <section v-else :aria-label="section.title || 'Shelf'" data-testid="shop-shelf" :data-shop-section="'shelf:' + section.id" :class="{ 'preview-highlight': preview && highlightedId === section.id }">
                <div class="flex items-start justify-between gap-3">
                    <h3 class="min-w-0 text-xl font-semibold wrap-anywhere">{{ section.title }}</h3>
                    <template v-if="section.total > SHOP_SHELF_PREVIEW_SIZE">
                        <span v-if="preview" class="shrink-0 px-2.5 py-1.5 text-sm font-medium">See all ({{ section.total }})</span>
                        <UButton v-else :to="shopShelfPath(section.id)" class="shrink-0" size="sm" color="neutral" variant="ghost" :aria-label="`See all (${section.total}) in ${section.title}`">See all ({{ section.total }})</UButton>
                    </template>
                </div>
                <p v-if="section.subtitle" class="text-(--ui-text-muted) wrap-anywhere">{{ section.subtitle }}</p>
                <p v-if="preview && !section.visible" class="mt-2 text-sm font-medium text-(--ui-text-muted)">Hidden from the Shop</p>
                <p v-if="preview && !section.items.length" class="mt-2 rounded-(--md-border-radius) border border-dashed border-(--ui-border) p-4 text-sm text-(--ui-text-muted)">Nothing in the Shop matches this shelf.</p>
                <ul v-if="section.items.length" class="shop-shelf">
                    <li v-for="plugin in section.items.slice(0, SHOP_SHELF_PREVIEW_SIZE)" :key="plugin.pluginId">
                        <ShopCard :plugin="plugin" :preview="preview" @open="$emit('open', plugin)" />
                    </li>
                </ul>
            </section>
        </template>
    </div>
</template>

<style scoped>
.preview-highlight {
    outline: 2px solid var(--md-primary, var(--ui-primary));
    outline-offset: 3px;
    border-radius: var(--md-border-radius);
}

.shop-banner-clickable {
    transition: translate var(--app-motion-duration-fast, 100ms);
}

@media (prefers-reduced-motion: no-preference) {
    .shop-banner-clickable:hover { translate: 0 -2px; }
}

.shop-banner-link {
    position: absolute;
    inset: 0;
    border-radius: var(--md-border-radius);
    cursor: pointer;
}

.shop-banner-link:hover {
    box-shadow: inset 0 0 0 2px var(--ui-primary);
}

.shop-banner-arrow {
    position: absolute;
    inset-block-start: 0.75rem;
    inset-inline-end: 0.75rem;
    box-sizing: content-box;
    padding: 0.375rem;
    border-radius: 999px;
    background: var(--ui-bg);
    color: var(--ui-text-highlighted);
}

.shop-banner-link:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}

.shop-shelf {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 17rem), 1fr));
    gap: 0.875rem;
    margin-top: 0.75rem;
}

</style>
