<template>
    <span :title="description" aria-hidden="true" class="grid size-4 shrink-0 place-items-center text-[var(--md-primary)]">
        <span
            v-if="status === 'open'"
            class="size-2 rounded-full"
            :class="active
                ? 'bg-[var(--md-on-surface)] opacity-80'
                : 'border-[1.5px] border-[var(--md-on-surface-variant)] opacity-60'"
        />
        <UIcon v-else-if="status === 'error'" name="lucide:circle-alert" class="size-3.5 text-[var(--md-error)]" />
        <span v-else-if="status === 'streaming'" class="size-3 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />
        <span v-else-if="status === 'attention'" class="size-2 rotate-45 rounded-[1px] bg-[var(--md-warning,#d97706)]" />
        <span v-else class="size-2 rounded-full bg-blue-500" />
    </span>
</template>

<script setup lang="ts">
defineProps<{ active?: boolean; status: string; description: string }>();
</script>
