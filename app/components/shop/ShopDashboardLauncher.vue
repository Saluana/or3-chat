<script setup lang="ts">
import { inject, onMounted, ref } from 'vue';
import { findOpenShopTab, openShopPane, SHOP_PANE_ID, useShopListingIntent, useShopSessionVersion } from '~/composables/shop/useShopNavigation';

const close = inject<() => void>('or3:dashboard:close');
const failed = ref(false);
const route = useRoute();
const listingIntent = useShopListingIntent();
const sessionVersion = useShopSessionVersion();
let attempt = 0;

async function openStore() {
    const current = ++attempt;
    const version = sessionVersion.value;
    failed.value = false;
    const id = typeof route.query.plugin === 'string' ? route.query.plugin : null;
    if ((await openShopPane(SHOP_PANE_ID))?.ok) {
        if (current !== attempt || sessionVersion.value !== version) return;
        const tab = findOpenShopTab(SHOP_PANE_ID);
        listingIntent.value = id ? (tab ? { id, targetTabId: tab.id } : id) : null;
        close?.();
    } else if (current === attempt) failed.value = true;
}
onMounted(openStore);
</script>

<template>
    <div v-if="failed">
        <p role="status">The Shop pane could not open.</p>
        <UButton @click="openStore">Try again</UButton>
    </div>
    <div v-else class="grid min-h-32 place-items-center" role="status">
        <UIcon name="i-lucide-loader-circle" class="size-6 text-(--ui-text-muted) motion-safe:animate-spin" aria-hidden="true" />
        <span class="sr-only">Opening Shop…</span>
    </div>
</template>
