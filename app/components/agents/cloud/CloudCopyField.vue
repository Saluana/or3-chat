<script setup lang="ts">
/** Something to paste into the agent's own app: what it is called there, the thing itself, one press to copy. */
import { onBeforeUnmount, ref } from 'vue';
import { useIcon } from '~/composables/useIcon';

const props = defineProps<{
    label: string;
    value: string;
    /** Whole sentences, on as many lines as they need. */
    prose?: boolean;
}>();
const icons = { copy: useIcon('ui.copy'), done: useIcon('ui.check') };
const text = ref<HTMLElement>();
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(timer));

async function copy() {
    try {
        await navigator.clipboard.writeText(props.value);
    } catch {
        // Not allowed here. Selected, so the person can copy it themselves.
        if (text.value) window.getSelection()?.selectAllChildren(text.value);
        return;
    }
    copied.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => { copied.value = false; }, 2000);
}
</script>

<template>
    <button type="button" class="cloud-copy" :aria-label="`Copy ${label}`" @click="copy">
        <span class="cloud-copy__label">{{ label }}</span>
        <span ref="text" class="cloud-copy__value" :class="{ 'cloud-copy__value--prose': prose }">{{ value }}</span>
        <span class="cloud-copy__action">
            <UIcon :name="(copied ? icons.done : icons.copy).value" class="size-4" aria-hidden="true" />
            <span aria-hidden="true">{{ copied ? 'Copied' : 'Copy' }}</span>
        </span>
        <span class="sr-only" role="status">{{ copied ? 'Copied' : '' }}</span>
    </button>
</template>

<style scoped>
.cloud-copy {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 0.75rem;
    width: 100%;
    min-height: 3rem;
    padding: 0.5rem 0.75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    color: var(--md-on-surface);
    text-align: start;
    cursor: pointer;
}
.cloud-copy:hover { background: var(--md-surface-hover); }
.cloud-copy:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: 1px; }
.cloud-copy__label { font-size: 0.75rem; line-height: 1.3; color: var(--md-on-surface-variant); }
.cloud-copy__value { grid-row: 2; overflow-wrap: anywhere; font-size: 0.875rem; line-height: 1.4; user-select: text; }
.cloud-copy__value:not(.cloud-copy__value--prose) { font-variant-numeric: tabular-nums; }
/* As wide as its longer word, so the text beside it never moves. */
.cloud-copy__action { display: inline-flex; grid-row: 1 / span 2; grid-column: 2; align-items: center; gap: 0.375rem; min-width: 4.5rem; font-size: 0.8125rem; font-weight: 500; }
</style>
