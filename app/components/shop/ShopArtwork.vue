<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ShopItem } from '~~/shared/shop/view';
import MarketplaceCatalogIcon from '~/components/marketplace/MarketplaceCatalogIcon.vue';

/** A screenshot, or the plugin's icon on a theme-colored panel. The caller sets the size. */
const props = defineProps<{ plugin: Pick<ShopItem, 'pluginId' | 'category' | 'icon'>; image?: string; tile?: boolean }>();
const failed = ref(false);
const loaded = ref(false);
watch(() => props.image, () => {
    failed.value = false;
    loaded.value = false;
});

const listing = computed(() => ({
    iconName: props.plugin.icon.name,
    iconUrl: props.plugin.icon.url,
    icon: { glyph: props.plugin.icon.glyph, image: props.plugin.icon.image },
}));
const TONES = ['primary', 'secondary', 'tertiary'];
const tileColors = ['#0d9488', '#f27660', '#4381bf', '#c99023', '#a855a4', '#768f37', '#358daa', '#7166d8'];
const tone = computed(() => {
    if (props.tile) {
        const seed = Array.from(props.plugin.pluginId).reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
        return { '--shop-tile': tileColors[seed % tileColors.length] };
    }
    const name = TONES[Array.from(props.plugin.category).reduce((sum, char) => sum + char.charCodeAt(0), 0) % TONES.length];
    return { background: `var(--md-${name}-container)`, color: `var(--md-on-${name}-container)` };
});
</script>

<template>
    <div class="shop-artwork" :style="tone" :class="{ 'shop-icon-tile': tile }" aria-hidden="true">
        <MarketplaceCatalogIcon :listing="listing" class="shop-artwork-icon" :class="{ 'shop-artwork-logo': plugin.icon.image }" />
        <img v-if="image && !failed" :key="image" :src="image" :class="{ 'is-loaded': loaded }" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" @load="loaded = true" @error="failed = true">
    </div>
</template>

<style scoped>
.shop-artwork {
    position: relative;
    display: grid;
    place-items: center;
    overflow: hidden;
    container-type: size;
}

.shop-icon-tile {
    background: linear-gradient(145deg, color-mix(in srgb, var(--shop-tile) 12%, var(--ui-bg)), color-mix(in srgb, var(--shop-tile) 34%, var(--ui-bg)));
    color: color-mix(in srgb, var(--shop-tile) 54%, var(--ui-text-highlighted));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--shop-tile) 26%, transparent);
}

.shop-artwork img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity 150ms ease;
}

.shop-artwork img.is-loaded {
    opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
    .shop-artwork img {
        transition: none;
    }
}

.shop-artwork-icon {
    width: 46cqmin;
    height: 46cqmin;
    font-size: 38cqmin;
    line-height: 1;
}

.shop-artwork-logo {
    width: 64cqmin;
    height: 64cqmin;
    border-radius: 12cqmin;
}
</style>
