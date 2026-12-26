<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import { useIcon } from '~/composables/useIcon';
import type { PassageQuote } from './types';
const quotes = defineModel<PassageQuote[]>({ required: true });
const props = defineProps<{ addedId: string }>();
const closeIcon = useIcon('ui.close');
const viewport = ref<HTMLElement>();
const content = ref<HTMLElement>();
const moreAbove = ref(false);
const moreBelow = ref(false);
function measureEdges() {
    const el = viewport.value;
    moreAbove.value = !!el && el.scrollTop > 1;
    moreBelow.value = !!el && el.scrollHeight - el.clientHeight - el.scrollTop > 1;
}
function revealReply(field: HTMLTextAreaElement) {
    const el = viewport.value;
    if (!el?.contains(field)) return;
    const bounds = el.getBoundingClientRect();
    const reply = field.getBoundingClientRect();
    // Match the faded edges, but leave as much room as possible on short screens.
    const padding = Math.min(16, Math.max(0, (bounds.height - reply.height) / 2));
    if (reply.top < bounds.top + padding) el.scrollTop += reply.top - bounds.top - padding;
    else if (reply.bottom > bounds.bottom - padding) el.scrollTop += reply.bottom - bounds.bottom + padding;
}
useResizeObserver([viewport, content], entries => {
    // iOS can shrink the list after focus as its keyboard animates in. Keep
    // this scoped to list resize, so the user can still scroll a long quote.
    const field = document.activeElement;
    if (field instanceof HTMLTextAreaElement && entries.some(entry => entry.target === viewport.value)) {
        revealReply(field);
    }
    measureEdges();
});
watch(() => props.addedId, id => {
    const el = viewport.value;
    if (!id || !el) return;
    el.scrollTop = el.scrollHeight;
    measureEdges();
}, { flush: 'post' });
const open = ref('');
async function toggleReply(id: string, event: MouseEvent) {
    if (open.value === id) {
        open.value = '';
        return;
    }
    const card = (event.currentTarget as HTMLElement).closest('.quote-card');
    open.value = id;
    await nextTick();
    const field = card?.querySelector('textarea');
    if (!field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    revealReply(field);
}
function edit(id: string, comment: string) {
    quotes.value = quotes.value.map(q => q.id === id ? { ...q, comment } : q);
}
</script>
<template>
    <section v-if="quotes.length" ref="viewport" class="quote-list" aria-label="Queued passages"
        :data-more-above="moreAbove || undefined" :data-more-below="moreBelow || undefined"
        :tabindex="moreAbove || moreBelow ? 0 : undefined" @scroll.passive="measureEdges" @click.stop>
        <div ref="content" class="grid grid-cols-1 gap-1">
            <div v-for="(q, i) in quotes" :key="q.id" class="quote-card" :class="{ 'quote-card--added': addedId === q.id }">
                <!-- Blurring the composer brings back mobile navigation and moves
                     the button between pointerdown and click. Keep focus until activation. -->
                <div class="quote-row" data-quote-control @mousedown.prevent>
                    <button type="button" class="quote-summary" :aria-expanded="open === q.id" @click="open = open === q.id ? '' : q.id">
                        <span :class="open === q.id ? 'whitespace-pre-wrap wrap-anywhere' : 'truncate'">{{ q.text }}</span>
                    </button>
                    <button type="button" class="quote-edit"
                        :aria-expanded="open === q.id" @click="toggleReply(q.id, $event)">
                        <span>{{ open === q.id ? 'Done' : q.comment ? 'Edit' : 'Reply' }}</span>
                    </button>
                    <button type="button" class="quote-remove" :aria-label="'Remove quote ' + (i + 1)"
                        @click="quotes = quotes.filter(item => item.id !== q.id)">
                        <span><UIcon :name="closeIcon" class="size-4" aria-hidden="true" /></span>
                    </button>
                </div>
                <UTextarea v-if="open === q.id" :model-value="q.comment" autoresize :rows="1" variant="none"
                    class="quote-field or3-new-content" :ui="{ base: 'resize-none px-0 py-1 text-sm leading-relaxed text-(--md-on-surface)' }"
                    aria-label="Comment on this passage" placeholder="Add a reply…" @update:model-value="edit(q.id, String($event))" />
            </div>
        </div>
    </section>
</template>
<style scoped>
.quote-list {
    margin: .5rem .6rem;
    max-height: min(25dvh, 10rem);
    min-inline-size: 0;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior-y: contain;
    scroll-padding-block: 1rem;
}
.quote-list[data-more-above] { --quote-top-alpha: transparent; }
.quote-list[data-more-below] { --quote-bottom-alpha: transparent; }
.quote-list:is([data-more-above], [data-more-below]) {
    mask-image: linear-gradient(to bottom, var(--quote-top-alpha, black), black 1rem,
        black calc(100% - 1rem), var(--quote-bottom-alpha, black));
}
.quote-card {
    padding: .05rem .25rem .05rem .6rem;
    border-radius: var(--md-border-radius-small);
    background: var(--md-surface-container-high);
    color: var(--md-on-surface-variant);
    font-size: .875rem;
}
.quote-row { display: flex; align-items: flex-start; --quote-action-size: 2rem; }
.quote-summary {
    display: flex; align-items: center; gap: .5rem; flex: 1; min-width: 0;
    min-height: var(--quote-action-size); padding-block: calc((var(--quote-action-size) - 1.25rem) / 2); line-height: 1.25rem; text-align: start;
}
.quote-summary::before {
    content: ''; flex: 0 0 2px; height: 1rem; border-radius: 1px;
    background: color-mix(in srgb, var(--md-on-surface-variant) 50%, transparent);
}
.quote-edit, .quote-remove {
    display: grid; place-items: center; flex: none; height: var(--quote-action-size); padding: 0;
}
.quote-edit {
    min-width: var(--quote-action-size); color: var(--md-on-surface-variant); font-size: .75rem;
}
.quote-edit > span {
    display: grid; place-items: center; height: 1.5rem; padding-inline: .45rem;
    border-radius: var(--md-border-radius-small);
}
.quote-edit > span, .quote-remove > span {
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}
.quote-edit:hover > span, .quote-edit:focus-visible > span { color: var(--md-on-surface); background: var(--md-surface-hover); }
.quote-remove {
    width: var(--quote-action-size);
}
.quote-remove > span {
    display: grid; place-items: center; width: 1.5rem; height: 1.5rem; border-radius: var(--md-border-radius-small);
}
.quote-remove:hover > span, .quote-remove:focus-visible > span { background: var(--md-surface-hover); }
@media (pointer: coarse) {
    .quote-row { --quote-action-size: 44px; }
}
.quote-field { display: block; margin: 0 .4rem .35rem calc(2px + .5rem); }
.quote-field :deep(textarea) {
    border: 0 !important; box-shadow: none !important; background: transparent;
    outline: 0 !important; border-radius: 0; resize: none;
}
.quote-field:focus-within {
    box-shadow: 0 1px var(--md-focus-ring);
}
.quote-card--added { animation: quote-added var(--app-motion-duration-slow, 200ms) var(--app-motion-easing-standard, ease); }
@keyframes quote-added {
    from { background: color-mix(in srgb, var(--md-primary) 18%, var(--md-surface)); }
}
:global(html[data-motion-resolved='reduced']) .quote-card--added { animation: none; box-shadow: inset 0 0 0 1px var(--md-outline); }
@media (prefers-reduced-motion: reduce) {
    .quote-card--added { animation: none; box-shadow: inset 0 0 0 1px var(--md-outline); }
}
</style>
