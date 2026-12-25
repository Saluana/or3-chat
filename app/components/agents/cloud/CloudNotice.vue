<script setup lang="ts">
/** One quiet sentence above the message box, and at most two things to do about it. */
import { useIcon } from '~/composables/useIcon';

export interface CloudNoticeAction { id: string; label: string; busy?: boolean }
defineProps<{ text: string; tone?: 'warning'; actions?: CloudNoticeAction[] }>();
const emit = defineEmits<{ act: [id: string] }>();
const icons = { info: useIcon('ui.info'), warning: useIcon('ui.warning') };
</script>

<template>
    <div class="cloud-notice agent-notice" role="status">
        <UIcon :name="icons[tone ?? 'info'].value" class="cloud-notice__icon" :data-tone="tone" aria-hidden="true" />
        <p class="cloud-notice__text">{{ text }}</p>
        <div v-if="actions?.length" class="cloud-notice__actions">
            <UButton v-for="action in actions" :key="action.id" type="button" size="sm" variant="soft" color="neutral"
                class="cloud-notice__action" :data-act="action.id" :loading="action.busy" :disabled="action.busy"
                @click="emit('act', action.id)">{{ action.label }}</UButton>
        </div>
    </div>
</template>

<style scoped>
.cloud-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.625rem;
    padding: 0.625rem 0.75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    color: var(--md-on-surface);
    font-size: 0.8125rem;
}
.cloud-notice__icon { flex: none; width: 1rem; height: 1rem; color: var(--md-on-surface-variant); }
.cloud-notice__icon[data-tone='warning'] { color: var(--md-warning); }
.cloud-notice__text { flex: 1; min-width: 11rem; margin: 0; }
.cloud-notice__actions { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-inline-start: auto; }
.cloud-notice__action { min-height: 2rem; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .cloud-notice__action { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
