<script setup lang="ts">
import { computed } from 'vue';
import MarketplaceCatalogIcon from './MarketplaceCatalogIcon.vue';

const props = defineProps<{ pluginId: string; listing?: Record<string, unknown> }>();
// The same plugin keeps its artwork when results move or the workspace changes.
const colors = ['#7949cd', '#b95737', '#6e4c83', '#008375', '#5262c6', '#415792', '#1e7d96', '#086db8'];
const color = computed(() => {
    let hash = 0;
    for (const character of props.pluginId) hash = (31 * hash + character.charCodeAt(0)) >>> 0;
    return colors[hash % colors.length];
});
</script>

<template>
    <span class="market-tile" :style="{ '--tile-color': color }" aria-hidden="true">
        <MarketplaceCatalogIcon :listing="listing" class="market-glyph" />
    </span>
</template>

<style scoped>
.market-tile {
    flex: none;
    display: grid;
    place-items: center;
    position: relative;
    width: var(--market-tile-size, clamp(48px, 12cqi, 58px));
    aspect-ratio: 1;
    border-radius: 27%;
    overflow: hidden;
    color: white;
    background: linear-gradient(145deg, color-mix(in srgb, var(--tile-color), white 32%),
        var(--tile-color) 65%, color-mix(in srgb, var(--tile-color), #041743 24%));
    box-shadow: inset 0 1px 1px #fff5, 0 3px 7px color-mix(in srgb, var(--tile-color) 19%, transparent);
}
.market-tile::before {
    content: '';
    position: absolute;
    inset: 0;
    background: conic-gradient(from 32deg at 74% 61%, #fff1 0 23%, transparent 23% 36%, #fff2 36% 56%, transparent 56% 78%, #fff1 78%);
}
.market-glyph {
    position: relative;
    width: 56%;
    height: 56%;
    font-size: 26px;
    line-height: 1;
}
.market-glyph:has(img) { width: 100%; height: 100%; background: var(--ui-bg); }
</style>
