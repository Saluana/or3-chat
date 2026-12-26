<script setup lang="ts">
import { useRoute } from '#imports';
import { inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { findOpenShopTab, openShopPane, MY_PLUGINS_PANE_ID, SHOP_PANE_ID, useShopListingIntent, useShopSessionVersion } from '~/composables/shop/useShopNavigation';

const props = defineProps<{ library?: boolean }>();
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
    if ((await openShopPane(props.library ? MY_PLUGINS_PANE_ID : SHOP_PANE_ID))?.ok) {
        if (current !== attempt || sessionVersion.value !== version) return;
        if (props.library) return close?.();
        const tab = findOpenShopTab(SHOP_PANE_ID);
        listingIntent.value = id ? (tab ? { id, targetTabId: tab.id } : id) : null;
        close?.();
    } else if (current === attempt) failed.value = true;
}
onBeforeUnmount(() => { attempt++; });
onMounted(openStore);
</script>

<template>
    <div v-if="failed">
        <p role="status">Couldn’t open {{ library ? 'My plugins' : 'Shop' }}.</p>
        <UButton @click="openStore">Try again</UButton>
    </div>
    <div v-else class="grid min-h-32 place-items-center" role="status">
        <UIcon name="i-lucide-loader-circle" class="size-6 text-(--ui-text-muted) motion-safe:animate-spin" aria-hidden="true" />
        <span class="sr-only">Opening {{ library ? 'My plugins' : 'Shop' }}…</span>
    </div>
</template>
