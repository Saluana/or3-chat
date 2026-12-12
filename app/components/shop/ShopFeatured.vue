<script setup lang="ts">
import { computed, watch } from 'vue';
import { SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import type { ShopCardItem, ShopPluginDetails } from '~~/shared/shop/view';
import ShopArtwork from './ShopArtwork.vue';
import { shopCardLabel, shopCostNote } from './shop-ui';

const props = defineProps<{
    plugins: readonly ShopCardItem[];
    fallback?: boolean;
    detailsCache: ReadonlyMap<string, ShopPluginDetails>;
    loadDetails: (id: string) => void;
}>();
defineEmits<{ open: [plugin: ShopCardItem] }>();
const selectedId = defineModel<string>('selectedId', { required: true });
const selected = computed(() => props.plugins.find((plugin) => plugin.pluginId === selectedId.value) ?? props.plugins[0]!);
const cost = computed(() => shopCostNote(selected.value));

const image = computed(() => props.detailsCache.get(selected.value.pluginId)?.screenshots[0]?.url);
watch(selected, (plugin, previous) => {
    if (plugin.kind === 'plugin' && plugin.pluginId !== previous?.pluginId) props.loadDetails(plugin.pluginId);
}, { immediate: true });
</script>

<template>
    <section :aria-label="fallback ? 'Highlighted' : 'Featured'" data-testid="shop-featured" data-shop-section="featured">
        <article class="shop-hero">
            <ShopArtwork :key="selected.pluginId" :plugin="selected" :image="image" class="or3-new-content shop-hero-art" />
            <div :key="selected.pluginId" class="or3-new-content shop-hero-copy">
                <h3 class="text-2xl font-semibold leading-tight wrap-anywhere">{{ selected.name }}</h3>
                <p class="text-sm text-(--ui-text-muted)">{{ selected.publisherName }}</p>
                <p class="mt-2 line-clamp-3 max-w-[45ch]">{{ selected.summary }}</p>
                <p class="mt-3 text-sm font-medium">{{ shopCardLabel(selected) }}</p>
                <p v-if="cost" class="text-sm text-(--ui-text-muted)">{{ cost }}</p>
                <UButton class="mt-4 self-start" size="lg" :data-shop-plugin="selected.pluginId" :aria-label="`View ${selected.name}`" @click="$emit('open', selected)">View {{ SHOP_KIND_LABELS[selected.kind].one.toLowerCase() }}</UButton>
            </div>
        </article>
        <ul v-if="plugins.length > 1" class="shop-hero-picks" aria-label="Choose a featured plugin">
            <li v-for="plugin in plugins" :key="plugin.pluginId">
                <button type="button" class="shop-hero-pick" :aria-pressed="plugin.pluginId === selected.pluginId" @click="selectedId = plugin.pluginId">
                    <ShopArtwork :plugin="plugin" class="size-9 shrink-0 rounded-(--md-border-radius-small,var(--md-border-radius))" />
                    <span class="truncate text-sm">{{ plugin.name }}</span>
                </button>
            </li>
        </ul>
    </section>
</template>

<style scoped>
.shop-hero {
    display: grid;
    overflow: hidden;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
    background: var(--md-surface-container-low, var(--ui-bg-elevated));
}

.shop-hero-art {
    aspect-ratio: 16 / 9;
    width: 100%;
}

.shop-hero-copy {
    display: flex;
    flex-direction: column;
    justify-content: center;
    min-width: 0;
    padding: 1.25rem;
}

.shop-hero-picks {
    display: flex;
    gap: 0.5rem;
    overflow-x: auto;
    padding: 4px;
    margin: 0.5rem -4px 0;
}

.shop-hero-pick {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    max-width: 14rem;
    min-height: 44px;
    padding: 0.25rem 0.75rem 0.25rem 0.25rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    cursor: pointer;
    transition: border-color var(--app-motion-duration-fast, 100ms), box-shadow var(--app-motion-duration-fast, 100ms);
}

.shop-hero-pick:hover {
    border-color: var(--ui-primary);
    background: var(--ui-bg-elevated);
}

.shop-hero-pick[aria-pressed='true'] {
    border-color: var(--ui-primary);
    box-shadow: inset 0 0 0 1px var(--ui-primary);
}

.shop-hero-pick:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}

@container shop (min-width: 720px) {
    .shop-hero {
        grid-template-columns: minmax(18rem, 2fr) 3fr;
        min-height: 20rem;
    }

    .shop-hero-art {
        aspect-ratio: auto;
        height: 100%;
        order: 1;
    }

    .shop-hero-copy {
        padding: 2rem;
    }
}
</style>
