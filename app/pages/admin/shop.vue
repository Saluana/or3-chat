<template>
    <div class="mx-auto max-w-7xl space-y-6">
        <header class="space-y-4 border-b border-[var(--md-outline-variant)] pb-5">
            <div>
                <h1 class="text-2xl font-semibold">Shop</h1>
                <p class="mt-1 text-sm opacity-70">Choose what people can find and add, and how the Shop looks.</p>
            </div>
            <nav class="flex flex-wrap gap-2" aria-label="Shop">
                <UButton
                    v-for="page in pages"
                    :key="page.to"
                    :to="page.to"
                    color="neutral"
                    :variant="page === current ? 'solid' : 'soft'"
                    :aria-current="page === current ? 'page' : undefined"
                >
                    {{ page.label }}
                </UButton>
            </nav>
        </header>
        <div class="or3-view-stack min-h-[calc(100dvh-20rem)]">
            <NuxtPage :transition="{ name: 'or3-reveal', onBeforeLeave: holdLeavingView }" />
        </div>
    </div>
</template>

<script setup lang="ts">
import { holdLeavingView } from '~/utils/motion';

definePageMeta({ layout: 'admin', middleware: ['admin-auth'] });

const route = useRoute();
const pages = [
    { label: 'Storefront', to: '/admin/shop' },
    { label: 'Plugins', to: '/admin/shop/plugins' },
    { label: 'Connectors', to: '/admin/shop/connectors' },
    { label: 'Prompts', to: '/admin/shop/prompts' },
    { label: 'Categories and tags', to: '/admin/shop/categories' },
    { label: 'OR3 Pro', to: '/admin/shop/pro' },
];
const current = computed(() => pages.find((page) => page.to === route.path.replace(/\/$/, '')) ?? pages[0]!);
useHead({ title: () => `${current.value.label} · Shop` });
</script>
