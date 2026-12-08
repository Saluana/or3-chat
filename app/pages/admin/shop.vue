<template>
    <div class="space-y-6">
        <header class="space-y-4 border-b border-[var(--md-outline-variant)] pb-5">
            <div>
                <p class="flex items-center gap-1.5 text-sm text-[var(--md-on-surface-variant)]">
                    Shop <UIcon name="i-lucide-chevron-right" class="size-3.5" aria-hidden="true" /> <span class="text-[var(--md-on-surface)]">{{ current.label }}</span>
                </p>
                <h1 class="mt-1 text-2xl font-bold">{{ current.label }}</h1>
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
        <NuxtPage />
    </div>
</template>

<script setup lang="ts">
definePageMeta({ layout: 'admin', middleware: ['admin-auth'] });

const route = useRoute();
const pages = [
    { label: 'Storefront', to: '/admin/shop' },
    { label: 'Plugins', to: '/admin/shop/plugins' },
    { label: 'Connectors', to: '/admin/shop/connectors' },
    { label: 'Prompts', to: '/admin/shop/prompts' },
    { label: 'Categories and tags', to: '/admin/shop/categories' },
];
const current = computed(() => pages.find((page) => page.to === route.path.replace(/\/$/, '')) ?? pages[0]!);
useHead({ title: () => `${current.value.label} · Shop` });
</script>
