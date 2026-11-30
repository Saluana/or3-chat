<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import { computed, ref, reactive } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { isStructuredConnectorText, readConnectorResult } from '~/utils/connectors/connector-result';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { useConnectors } from '~/composables/connectors/useConnectors';
const icons = reactive({
    chevronDown: useIcon('ui.chevron.down'),
    externalLink: useIcon('ui.open-external'),
    fileText: useIcon('connectors.file'),
    fileX: useIcon('connectors.file.missing'),
    plug: useIcon('connectors.connector'),
    search: useIcon('ui.search'),
});

/** Shows a connector reply's saved source. Reading and expanding use only this device's saved data. */
const props = defineProps<{ card: ToolCardContext; saved: unknown; unavailable: boolean }>();

const result = computed(() => readConnectorResult(props.saved));
const source = computed(() => result.value?.source);
const actionLabel = computed(() => useToolRegistry().getTool(props.card.tool)?.definition.ui?.label);
const connectorName = computed(() => useConnectors().connectors.value
    .find(connector => connector.actions.some(action => action.toolName === props.card.tool))?.name);
const searched = computed(() => /search|find|look/i.test(actionLabel.value ?? ''));
// Reads like other tool calls: what happened, then the source inside.
// A removed connector still leaves the action's name, then the source's title.
const summary = computed(() => connectorName.value
    ? `${searched.value ? 'Searched' : 'Used'} ${connectorName.value}`
    : actionLabel.value ?? source.value?.title ?? 'Saved answer');
const comparable = (text: string) => text.toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim();
// An excerpt that only repeats the answer adds nothing; the title and link still identify the source.
const excerpt = computed(() => {
    if (!result.value) return '';
    if (!source.value) return isStructuredConnectorText(result.value.text) ? '' : result.value.text;
    return comparable(source.value.excerpt) === comparable(result.value.text) ? '' : source.value.excerpt;
});

/** A short, readable preview: markdown symbols and a repeated title removed, cut at a word. */
function preview(text: string, title?: string) {
    let plain = text
        .replace(/```[^\n]*\n?/g, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
        .replace(/(\*\*|__|`)/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (title && plain.toLowerCase().startsWith(title.trim().toLowerCase())) plain = plain.slice(title.trim().length).trim();
    if (plain.length <= 320) return plain;
    const cut = plain.slice(0, 320);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 200)).trimEnd()}…`;
}
const shown = computed(() => excerpt.value ? preview(excerpt.value, source.value?.title) : '');
const site = computed(() => {
    try { return source.value ? new URL(source.value.url).hostname.replace(/^www\./, '') : ''; } catch { return ''; }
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
    <p v-if="result?.isError" class="connector-source connector-source-unavailable text-sm text-[var(--md-on-surface-variant)]">
        This connector couldn’t complete the request.
    </p>
    <details v-else-if="source || excerpt" class="connector-source text-sm text-[var(--md-on-surface-variant)]">
        <summary class="connector-source-summary">
            <UIcon :name="searched ? icons.search : icons.plug" class="size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0 truncate leading-5" :title="summary">{{ summary }}</span>
            <UIcon :name="icons.chevronDown" class="connector-source-chevron size-4 shrink-0" aria-hidden="true" />
        </summary>
        <div class="connector-source-body">
            <div v-if="source" class="connector-source-heading">
                <UIcon :name="icons.fileText" class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="sr-only">Source: </span>
                <span class="connector-source-title" :title="source.title">{{ source.title }}</span>
                <span v-if="site" class="connector-source-site">{{ site }}</span>
            </div>
            <p v-if="shown" class="connector-source-excerpt">{{ shown }}</p>
            <a
                v-if="source"
                :href="source.url"
                target="_blank"
                rel="noopener noreferrer"
                class="connector-source-link"
                :aria-label="`Open ${source.title} in a new tab`"
                @click.prevent="openSource"
            >Open in a new tab<UIcon :name="icons.externalLink" class="size-3.5 shrink-0" aria-hidden="true" /></a>
            <p v-if="linkError" role="alert" class="text-xs text-[var(--md-error)]">{{ linkError }}</p>
        </div>
    </details>
    <p v-else-if="unavailable" class="connector-source connector-source-unavailable text-sm text-[var(--md-on-surface-variant)]">
        <UIcon :name="icons.fileX" class="size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 leading-5">This source isn’t available on this device</span>
    </p>
</template>

<style scoped>
/* Matches ToolCallIndicator: a quiet activity row that opens into a ruled detail area. */
.connector-source {
    margin-block: 12px;
    max-width: 100%;
    container-type: inline-size;
}

/* Narrow replies keep the source title whole; the link opens the site. */
@container (max-width: 400px) {
    .connector-source-site {
        display: none;
    }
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

.connector-source-unavailable {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block: 4px;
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
    gap: 6px;
    min-width: 0;
    max-width: 42rem;
    margin: 4px 0 0 8px;
    padding: 4px 0 4px 20px;
    border-left: var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-outline-variant);
}

.connector-source-heading {
    display: flex;
    max-width: 100%;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    line-height: 20px;
}

.connector-source-title {
    min-width: 0;
    overflow: hidden;
    color: var(--md-on-surface);
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* The site gives way before the title does. */
.connector-source-site {
    flex-shrink: 50;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.connector-source-site::before {
    content: '·';
    margin-inline-end: 6px;
}

.connector-source-excerpt {
    display: -webkit-box;
    margin: 0;
    overflow: hidden;
    font-size: 12px;
    line-height: 20px;
    overflow-wrap: anywhere;
    -webkit-line-clamp: 4;
    -webkit-box-orient: vertical;
}

.connector-source-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--md-primary);
    font-size: 12px;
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
