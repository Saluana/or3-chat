<script setup lang="ts">
import './connect-row.css';

/** The shape of a list of agents while it loads. A quick answer never shows it. */
withDefaults(defineProps<{
    label: string;
    rows?: number;
    /** The sidebar's rows: closer together, with no button. */
    compact?: boolean;
    app?: boolean;
}>(), { rows: 3 });
</script>

<template>
    <div class="agent-skeleton or3-loading-delay">
        <p class="sr-only" role="status">{{ label }}</p>
        <div v-if="compact" aria-hidden="true">
            <div v-for="row in rows" :key="row" class="agent-skeleton__sidebar">
                <span /><i /><i />
            </div>
        </div>
        <!-- Use the actual row grid, including its narrow layout and button widths. -->
        <div v-else aria-hidden="true" :class="{ 'dashboard-list': app }">
            <div v-for="row in rows" :key="row" class="connect-row" :class="{ 'dashboard-list-row': app }">
                <div class="connect-row__header">
                    <span class="connect-row__avatar" />
                    <i class="connect-row__title" />
                    <i class="connect-row__summary" />
                    <b class="connect-row__action" />
                    <b class="connect-row__details" />
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.agent-skeleton :is(span, i, b) { background: color-mix(in srgb, var(--md-on-surface) 7%, transparent); }
.agent-skeleton span { width: 40px; height: 40px; border-radius: 50%; }
.agent-skeleton i { align-self: center; width: min(6rem, 100%); height: 0.625rem; border-radius: var(--md-border-radius-small); }
.agent-skeleton i + i { width: min(11rem, 100%); }
.agent-skeleton b { border-radius: var(--md-border-radius); }
.agent-skeleton .connect-row__details { grid-area: details; align-self: center; width: 2rem; height: 2rem; visibility: hidden; }
.agent-skeleton .connect-row__summary { margin-block: calc((1.4em - 0.625rem) / 2); }
.agent-skeleton__sidebar { display: grid; grid-template: 20px 20px / 40px minmax(0, 1fr); column-gap: 10px; margin-bottom: 4px; padding: 9px 8px; }
.agent-skeleton__sidebar span { grid-row: 1 / 3; }
</style>
