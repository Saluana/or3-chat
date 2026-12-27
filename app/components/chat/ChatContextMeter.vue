<script setup lang="ts">
defineProps<{ label: string; percent: number; description: string }>();
</script>

<template>
    <div role="meter" :aria-label="label" :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="percent"
        :aria-valuetext="description" class="h-1.5 overflow-hidden rounded-full bg-(--md-surface-container)">
        <div class="h-full rounded-full transition-[width]"
            :class="percent >= 90 ? 'bg-error' : percent >= 70 ? 'bg-warning' : 'bg-(--md-primary)'"
            :style="{ width: percent + '%' }" />
    </div>
</template>
