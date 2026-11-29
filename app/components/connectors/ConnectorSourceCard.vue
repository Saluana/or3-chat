<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { liveQuery } from 'dexie';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { readConnectorResult, type ConnectorResult } from '~/utils/connectors/connector-result';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { captureChatMediaScope } from '~/utils/chat/media-scope';
import { parseToolResultArtifact, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';

/** Shows a connector reply's saved source. Reading and expanding use only this device's saved data. */
const props = defineProps<{ card: ToolCardContext<unknown, unknown, unknown> }>();

const result = shallowRef<ConnectorResult | null>(null);
const unavailable = ref(false);
// Completed results are saved as local chunks; the call keeps only their reference.
watch(() => props.card.result, (value, _previous, onCleanup) => {
    unavailable.value = false;
    if (typeof value !== 'string' || !parseToolResultArtifact(value)) {
        result.value = readConnectorResult(value);
        return;
    }
    result.value = null;
    const scope = captureChatMediaScope(undefined, props.card.signal);
    // Watching the local chunks re-reads them when they arrive (e.g. after sync); it never asks the service.
    const subscription = liveQuery(() => readToolResultStorage(value, id => scope.db.kv.get(id)).catch(() => null))
        .subscribe({
            next: saved => {
                try { scope.assertCurrent(); } catch { return; }
                unavailable.value = saved === null;
                result.value = saved === null ? null : readConnectorResult(saved);
            },
            error: () => { unavailable.value = true; },
        });
    onCleanup(() => subscription.unsubscribe());
}, { immediate: true });

const source = computed(() => result.value?.source);
// Without a source, the saved answer stays readable under the action's name.
const summary = computed(() => source.value?.title
    ?? useToolRegistry().getTool(props.card.tool)?.definition.ui?.label ?? 'Saved answer');
const comparable = (text: string) => text.toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim();
// An excerpt that only repeats the answer adds nothing; the title and link still identify the source.
const excerpt = computed(() => {
    if (!result.value) return '';
    if (!source.value) return result.value.text;
    return comparable(source.value.excerpt) === comparable(result.value.text) ? '' : source.value.excerpt;
});
const linkError = ref('');

async function openSource() {
    if (!source.value) return;
    linkError.value = '';
    const opened = await props.card.openLink(source.value.url);
    if (!opened.ok) linkError.value = 'Couldn’t open this source. Try again.';
}
</script>

<template>
    <details v-if="result" class="connector-source text-sm text-[var(--md-on-surface-variant)]">
        <summary class="connector-source-summary">
            <UIcon :name="source ? 'i-lucide-file-text' : 'i-lucide-message-square-text'" class="size-4 shrink-0" aria-hidden="true" />
            <span v-if="source" class="sr-only">Source: </span>
            <span class="min-w-0 truncate leading-5" :title="summary">{{ summary }}</span>
            <UIcon name="i-lucide-chevron-down" class="connector-source-chevron size-4 shrink-0" aria-hidden="true" />
        </summary>
        <div class="connector-source-body">
            <p v-if="excerpt" class="connector-source-excerpt">{{ excerpt }}</p>
            <a
                v-if="source"
                :href="source.url"
                target="_blank"
                rel="noopener noreferrer"
                class="connector-source-link"
                :aria-label="`Open ${source.title} in a new tab`"
                @click.prevent="openSource"
            >Open in a new tab<UIcon name="i-lucide-external-link" class="size-3.5 shrink-0" aria-hidden="true" /></a>
            <p v-if="linkError" role="alert" class="text-xs text-[var(--md-error)]">{{ linkError }}</p>
        </div>
    </details>
    <p v-else-if="unavailable" class="connector-source connector-source-unavailable text-sm text-[var(--md-on-surface-variant)]">
        <UIcon name="i-lucide-file-x" class="size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 leading-5">This source isn’t available on this device</span>
    </p>
</template>

<style scoped>
.connector-source {
    margin-block: 4px 8px;
}

.connector-source-summary {
    display: inline-flex;
    max-width: 100%;
    align-items: center;
    gap: 8px;
    padding-block: 4px;
    cursor: pointer;
    list-style: none;
    user-select: none;
}

.connector-source-unavailable {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block: 4px;
}

.connector-source-summary::-webkit-details-marker {
    display: none;
}

.connector-source-summary:hover {
    color: var(--md-on-surface);
}

.connector-source-summary:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}

.connector-source-chevron {
    transition: transform var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.connector-source[open] .connector-source-chevron {
    transform: rotate(180deg);
}

.connector-source-body {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    margin: 4px 0 0 8px;
    padding: 4px 0 4px 20px;
    border-left: var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-outline-variant);
}

.connector-source-excerpt {
    margin: 0;
    color: var(--md-on-surface);
    white-space: pre-line;
    overflow-wrap: anywhere;
}

.connector-source-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--md-primary);
    font-weight: 500;
    text-decoration: underline;
    text-underline-offset: 2px;
}

.connector-source-link:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
    .connector-source-chevron {
        transition: none;
    }
}
</style>
