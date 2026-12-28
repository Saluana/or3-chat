<script setup lang="ts">
/** The shape of a list of agents while it loads. A quick answer never shows it. */
withDefaults(defineProps<{
    label: string;
    rows?: number;
    /** The sidebar's rows: closer together, with no button. */
    compact?: boolean;
}>(), { rows: 3 });
</script>

<template>
    <div class="agent-skeleton or3-loading-delay" :class="{ 'agent-skeleton--compact': compact }">
        <p class="sr-only" role="status">{{ label }}</p>
        <div v-for="row in rows" :key="row" class="agent-skeleton__row" aria-hidden="true">
            <span /><i /><i /><b v-if="!compact" />
        </div>
    </div>
</template>

<style scoped>
/* Mirrors the connect row, including the summary below the button on narrow screens. */
.agent-skeleton { container-type: inline-size; }
.agent-skeleton__row {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) 7.5rem;
    grid-template-rows: 1.5rem 1.5rem;
    align-items: center;
    column-gap: 0.75rem;
    padding: 0.875rem 0;
}
.agent-skeleton__row:first-of-type { padding-top: 0; }
.agent-skeleton__row + .agent-skeleton__row { border-top: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.agent-skeleton__row > * { background: color-mix(in srgb, var(--md-on-surface) 7%, transparent); }
.agent-skeleton__row span { grid-row: 1 / 3; height: 40px; border-radius: 50%; }
.agent-skeleton__row i { grid-column: 2; width: min(6rem, 100%); height: 0.625rem; border-radius: var(--app-radius-pill, 9999px); }
.agent-skeleton__row i + i { width: min(11rem, 100%); }
.agent-skeleton__row b { grid-area: 1 / 3 / 3; height: 2.25rem; border-radius: var(--md-border-radius); }
@container (max-width: 24rem) {
    .agent-skeleton__row { grid-template: 40px 1lh / 40px minmax(0, 1fr) 6.5rem; row-gap: 0.125rem; font-size: 0.8125rem; line-height: 1.4; }
    .agent-skeleton__row span, .agent-skeleton__row b { grid-row: 1; height: 40px; }
    .agent-skeleton__row i + i { grid-column: 2 / -1; }
}
@container (max-width: 18.5rem) {
    .agent-skeleton__row b { grid-area: 3 / 2 / 4 / -1; margin-block-start: 0.375rem; }
}
/* Mirrors a sidebar row: the bird, its name and one line below. */
.agent-skeleton--compact .agent-skeleton__row { grid-template: 20px 20px / 40px minmax(0, 1fr); gap: 0 10px; margin-bottom: 4px; padding: 9px 8px; border: 0; }
.agent-skeleton--compact .agent-skeleton__row span { grid-row: 1 / 3; }
.agent-skeleton--compact .agent-skeleton__row i { grid-column: 2; }
</style>
