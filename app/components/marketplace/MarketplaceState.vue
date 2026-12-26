<script setup lang="ts">
defineProps<{ icon: string; title: string; description: string }>();
</script>

<template>
    <div class="market-state">
        <span class="market-symbol" aria-hidden="true"><UIcon :name="icon" class="size-7" /></span>
        <h3 class="state-title">{{ title }}</h3>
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
    gap: 8px;
    padding: clamp(36px, 8cqi, 72px) 16px;
    border-radius: 24px;
    background: radial-gradient(ellipse at center top, light-dark(#c4e7f950, #1576bb20), transparent 72%);
}
.market-state h3.state-title {
    font-size: 20px;
    font-weight: 650;
    line-height: 1.25;
    letter-spacing: -.03em;
}
.market-symbol {
    display: grid;
    place-items: center;
    width: 68px;
    height: 68px;
    border-radius: 22px;
    color: light-dark(#086db8, #94d7ff);
    background: linear-gradient(160deg, light-dark(#c4e7f9, #143b62), light-dark(#dcf3f6, #113348) 55%, light-dark(#eaf8f2, #16433c));
    box-shadow: 0 6px 18px #087cc41a, inset 0 0 0 1px #138ec222;
    margin-bottom: 14px;
}
.market-state :deep(button) { border-radius: 999px; padding-inline: 20px; }
</style>
