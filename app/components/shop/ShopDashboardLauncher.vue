<script setup lang="ts">
import { inject, onMounted, ref } from 'vue';
import { openShopPane, SHOP_PANE_ID, useShopListingIntent } from '~/composables/shop/useShopNavigation';

const close = inject<() => void>('or3:dashboard:close');
const failed = ref(false);
const route = useRoute();
const listingIntent = useShopListingIntent();

async function openStore() {
    failed.value = false;
    const id = typeof route.query.plugin === 'string' ? route.query.plugin : null;
    if ((await openShopPane(SHOP_PANE_ID))?.ok) {
        listingIntent.value = id;
        close?.();
    } else failed.value = true;
}
onMounted(openStore);
</script>

<template>
    <div v-if="failed">
        <p role="status">The Shop pane could not open.</p>
        <UButton @click="openStore">Try again</UButton>
    </div>
</template>
