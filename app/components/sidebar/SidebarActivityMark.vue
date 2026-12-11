<template>
    <span :title="description" aria-hidden="true" class="grid size-4 shrink-0 place-items-center text-[var(--md-primary)]">
        <UIcon v-if="status === 'open'" :name="tabIcon" class="size-3 opacity-50 text-[var(--md-on-surface-variant)]" />
        <UIcon v-else-if="status === 'error'" name="lucide:circle-alert" class="size-3.5 text-[var(--md-error)]" />
        <span v-else-if="status === 'streaming'" class="size-3 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />
        <span v-else-if="status === 'attention'" class="size-2 rotate-45 rounded-[1px] bg-[var(--md-warning,#d97706)]" />
        <span v-else class="size-[7px] rounded-full bg-current" />
    </span>
</template>

<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
defineProps<{ status: string; description: string }>();
const tabIcon = useIcon('ui.open_tab');
</script>
