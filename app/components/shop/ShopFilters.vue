<script setup lang="ts">
import { SHOP_KIND_LABELS, type ShopItemKind } from '~~/shared/shop/listings';
import type { ShopGroup } from '~~/shared/shop/storefront';

defineProps<{ kinds: ShopItemKind[]; categories: ShopGroup[]; kind: ShopItemKind | ''; category: string }>();
defineEmits<{ kind: [kind: ShopItemKind | '']; category: [category: string] }>();
</script>

<template>
    <div v-if="kinds.length > 1 || categories.length" class="flex min-w-0 items-center gap-2">
        <USelect
            v-if="categories.length"
            aria-label="Category"
            class="min-w-0 max-w-[48%]"
            :model-value="category || '*'"
            :items="[{ id: '*', name: 'All categories' }, ...categories]"
            label-key="name"
            value-key="id"
            @update:model-value="$emit('category', $event === '*' ? '' : $event)"
        />
        <div v-if="kinds.length > 1" class="scrollbars flex min-w-0 gap-1 overflow-x-auto p-1" role="group" aria-label="Type">
            <UButton v-for="id in kinds" :key="id" class="shrink-0" size="sm" color="neutral" :variant="kind === id ? 'solid' : 'soft'" :aria-pressed="kind === id" @click="$emit('kind', kind === id ? '' : id)">{{ SHOP_KIND_LABELS[id].many }}</UButton>
        </div>
    </div>
</template>
