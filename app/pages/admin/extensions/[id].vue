<template>
    <div v-if="pageDef" class="space-y-6">
        <header><h1 class="text-2xl font-semibold">{{ pageDef.label }}</h1></header>
        <component :is="resolvedComponent" v-if="resolvedComponent" />
        <p v-else role="status" class="or3-loading-delay text-sm opacity-70">Loading…</p>
    </div>
    <p v-else class="text-sm opacity-70">This page is not available.</p>
</template>

<script setup lang="ts">
import {
    useAdminPages,
    resolveAdminComponent,
} from '~/composables/admin/useAdminPlugins';

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});

const route = useRoute();
const pages = useAdminPages();

const pageDef = computed(() => {
    const slug = route.params.id as string;
    return pages.value.find((page) => page.path === slug || page.id === slug);
});

const resolvedComponent = computed(() => {
    if (!pageDef.value) return null;
    return resolveAdminComponent(pageDef.value);
});
</script>
