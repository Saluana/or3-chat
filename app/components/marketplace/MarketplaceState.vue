<script setup lang="ts">
defineProps<{ icon: string; title: string; description: string }>();
</script>

<template>
    <div class="market-state">
        <span class="market-symbol" aria-hidden="true"><UIcon :name="icon" class="size-7" /></span>
        <h3 class="text-lg font-semibold tracking-tight">{{ title }}</h3>
        <p class="max-w-sm text-sm leading-relaxed text-(--ui-text-muted)">{{ description }}</p>
        <div v-if="$slots.default" class="mt-3 flex flex-wrap justify-center gap-3"><slot /></div>
    </div>
</template>

<style scoped>
.market-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 6px;
    padding: clamp(28px, 6vw, 52px) 16px;
    border: 1px solid var(--ui-border);
    border-radius: 20px;
    background: radial-gradient(ellipse at 20% 0%, #37b1ff14, transparent 65%),
        radial-gradient(ellipse at 90% 0%, #44debf14, transparent 60%);
}
.market-symbol {
    display: grid;
    place-items: center;
    width: 60px;
    height: 60px;
    border-radius: 18px;
    color: #086db8;
    background: linear-gradient(135deg, #d1ebff, #e1fcf7);
    margin-bottom: 10px;
}
</style>
