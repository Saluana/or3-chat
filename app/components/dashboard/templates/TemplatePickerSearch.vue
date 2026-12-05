<script setup lang="ts">
defineProps<{ label: string }>();
const search = defineModel<string>('search', { required: true });
const order = defineModel<string>('order', { required: true });
const orders = [
    { label: 'A–Z', value: 'az' },
    { label: 'Z–A', value: 'za' },
    { label: 'Selected first', value: 'selected' },
];
</script>

<template>
    <div class="flex gap-2">
        <UInput
            v-model="search"
            class="min-w-0 flex-1"
            icon="i-lucide-search"
            :placeholder="label"
            :aria-label="label"
        />
        <USelect
            v-model="order"
            :items="orders"
            icon="i-lucide-arrow-up-down"
            class="w-44 shrink-0"
            aria-label="Sort items"
        />
    </div>
</template>
