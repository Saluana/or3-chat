<script setup lang="ts">
/** One problem, one sentence, one button at most. */
import { useIcon } from '~/composables/useIcon';

defineProps<{ text: string; preview?: string; action?: string; tone?: 'warning'; busy?: boolean }>();
const emit = defineEmits<{ act: [] }>();
const icons = { info: useIcon('ui.info'), warning: useIcon('ui.warning') };
</script>

<template>
    <div class="linked-notice agent-notice" :data-tone="tone" role="status">
        <UIcon :name="icons[tone ?? 'info'].value" class="linked-notice__icon" aria-hidden="true" />
        <p class="linked-notice__text"><strong v-if="preview" class="block truncate">{{ preview }}</strong>{{ text }}</p>
        <UButton v-if="action" size="sm" variant="soft" color="neutral" class="linked-notice__action"
            :loading="busy" :disabled="busy" @click.stop="emit('act')">{{ action }}</UButton>
    </div>
</template>

<style scoped>
.linked-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.625rem; font-size: 0.8125rem; }
.linked-notice__icon { flex: none; width: 1rem; height: 1rem; color: var(--md-on-surface-variant); }
.linked-notice[data-tone='warning'] .linked-notice__icon { color: var(--md-warning); }
.linked-notice__text { flex: 1 1 11rem; min-width: 0; overflow-wrap: anywhere; margin: 0; text-align: start; }
.linked-notice__action { margin-inline-start: auto; min-height: 2rem; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-notice__action { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
