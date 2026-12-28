<script setup lang="ts">
/** One problem, one sentence, one button at most. */

defineProps<{ text: string; preview?: string; action?: string; busy?: boolean }>();
const emit = defineEmits<{ act: [] }>();
</script>

<template>
    <div class="linked-notice" role="status">
        <p class="linked-notice__text"><strong v-if="preview" class="block truncate">{{ preview }}</strong>{{ text }}</p>
        <UButton v-if="action" size="sm" variant="ghost" color="neutral" class="linked-notice__action"
            :loading="busy" :disabled="busy" @click.stop="emit('act')">{{ action }}</UButton>
    </div>
</template>

<style scoped>
.linked-notice {
    display: flex; flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    max-width: 100%;
    padding-inline: 0.5rem;
    font-size: 0.8125rem;
    line-height: 1.4;
    color: var(--md-on-surface);
}
/* The dock can overlap the transcript. Keep the words legible there. */
.agent-dock .linked-notice { background: var(--md-surface); border-radius: var(--md-border-radius); padding-block: 0.25rem; }
.linked-notice__text { min-width: 0; overflow-wrap: anywhere; margin: 0; text-align: start; }
.linked-notice__action { flex: none; margin-inline-start: auto; min-height: 2rem; max-width: 50%; white-space: normal; justify-content: center; text-align: center; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-notice__action { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
