<template>
    <div
        class="or3-palette-results flex-1 min-h-0 overflow-y-auto overscroll-contain py-1"
        @mousemove.capture="emit('pointer-move')"
    >
        <!-- Sources still building -->
        <!-- Shown only once indexing outlasts the quick-load delay, so a fast
             index never pushes the results down for a moment. -->
        <div
            v-if="showPendingSources"
            class="or3-new-content px-3 sm:px-4 pt-2 pb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[color:var(--md-on-surface-variant)]"
            aria-hidden="true"
        >
            <UIcon :name="loadingIcon" class="h-3 w-3 animate-spin" />
            <span
                >Indexing {{ pendingSources.join(', ') }}…
            </span>
        </div>

        <!-- Failed sources: compact, retryable, never blocks healthy sources -->
        <div
            v-for="status in failedStatuses"
            :key="`palette-failed-${status.sourceId}`"
            class="mx-3 sm:mx-4 my-1.5 flex items-center gap-2 rounded-[var(--md-border-radius)] border border-[color:var(--md-error)]/35 bg-[color-mix(in_srgb,var(--md-error)_8%,transparent)] px-2.5 py-1.5 text-[12px] text-[color:var(--md-on-surface)]"
        >
            <UIcon
                :name="alertIcon"
                class="h-3.5 w-3.5 shrink-0 text-[color:var(--md-error)]"
            />
            <span class="min-w-0 flex-1 truncate">
                {{ sourceLabel(status.sourceId) }} search is unavailable
            </span>
            <button
                type="button"
                class="shrink-0 rounded-full border border-[color:var(--md-border-color)] px-2 py-0.5 text-[11px] hover:bg-[color:var(--md-surface-hover)] focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]"
                @click="emit('retry', status.sourceId)"
            >
                Retry
            </button>
        </div>

        <!-- Results update instantly. Each keystroke briefly empties the list,
             so animating rows would flash it blank between queries. -->
        <ul
            :id="listboxId"
            class="or3-palette-listbox"
            role="listbox"
            aria-label="Search results"
        >
            <template v-for="row in resultRows()" :key="row.key">
                <li
                    v-if="row.kind === 'heading'"
                    :id="`${listboxId}-group-${row.categoryId}`"
                    role="presentation"
                    class="px-3 sm:px-4 pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.09em] text-[color:var(--md-on-surface-variant)]/85"
                >
                    {{ row.label }}
                </li>
                <li
                    v-else
                    :id="optionId(row.result.key)"
                    role="option"
                    tabindex="-1"
                    :aria-selected="row.result.key === activeKey"
                    :aria-disabled="row.result.primaryAction.disabled || undefined"
                    class="or3-palette-option mx-1.5 sm:mx-2 flex cursor-pointer items-center gap-2.5 rounded-[var(--md-border-radius)] border-l-2 px-2 py-1.5 transition-colors"
                    :class="
                        row.result.key === activeKey
                            ? 'border-l-[color:var(--md-primary)] bg-[color-mix(in_srgb,var(--md-primary)_11%,transparent)]'
                            : 'border-l-transparent hover:bg-[color:var(--md-surface-hover)]'
                    "
                    @mouseenter="emit('hover', row.result.key)"
                    @mousemove="emit('hover', row.result.key)"
                    @touchstart.passive="mobileTouch && resultTouch.onTouchstart($event)"
                    @touchmove.passive="resultTouch.onTouchmove"
                    @touchcancel="resultTouch.onTouchcancel"
                    @touchend="mobileTouch && resultTouch.onTouchend($event, row.result.key)"
                    @click="onRowClick(row.result.key)"
                    @keydown.enter.prevent="onRowClick(row.result.key)"
                    @keydown.space.prevent="onRowClick(row.result.key)"
                >
                    <PaletteImageThumb
                        v-if="row.result.categoryId === 'image'"
                        :hash="row.result.recordId"
                        :alt="row.result.title"
                        :fallback-icon="iconForResult(row.result)"
                        :size-bytes="imageBytes(row.result)"
                    />
                    <span
                        v-else
                        class="or3-palette-option-icon flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--md-border-radius)] border border-[color:var(--md-border-color)] bg-[color:var(--md-surface-variant)]/40 text-[color:var(--md-on-surface-variant)]"
                    >
                        <AppIcon
                            :image="row.result.image"
                            :icon="iconForResult(row.result)"
                            class="h-3.5 w-3.5"
                        />
                    </span>

                    <span class="min-w-0 flex-1">
                        <span
                            class="or3-palette-option-title block truncate text-[13.5px] font-medium leading-tight text-[color:var(--md-on-surface)]"
                        >
                            {{ row.result.title }}
                        </span>
                        <span
                            v-if="rowDetail(row.result)"
                            class="or3-palette-option-detail mt-0.5 block truncate text-[11.5px] leading-tight text-[color:var(--md-on-surface-variant)]"
                        >
                            {{ rowDetail(row.result) }}
                        </span>
                        <span v-if="row.timeLabel" class="mt-1 block text-[11px] text-[color:var(--md-on-surface-variant)] sm:hidden">{{ row.timeLabel }}</span>
                    </span>

                    <span
                        v-if="row.result.primaryAction.disabled"
                        class="shrink-0 rounded-full border border-[color:var(--md-border-color)] px-1.5 py-0.5 text-[10px] text-[color:var(--md-on-surface-variant)]"
                        :title="row.result.primaryAction.disabledReason"
                    >
                        Unavailable
                    </span>
                    <template v-else>
                        <span class="hidden shrink-0 grid-cols-1 items-center justify-items-end sm:grid">
                            <span
                                v-if="row.timeLabel"
                                class="col-start-1 row-start-1 text-[10.5px] tabular-nums text-[color:var(--md-on-surface-variant)]/80 transition-opacity"
                                :class="{ 'opacity-0': row.result.key === activeKey }"
                                :aria-hidden="row.result.key === activeKey"
                            >{{ row.timeLabel }}</span>
                            <span
                                class="col-start-1 row-start-1 rounded border border-[color:var(--md-border-color)] bg-[color:var(--md-surface)] px-1.5 py-0.5 text-[10px] leading-none text-[color:var(--md-on-surface-variant)] transition-opacity"
                                :class="{ 'opacity-0': row.result.key !== activeKey }"
                                aria-hidden="true"
                            >↵</span>
                        </span>
                    </template>
                    <UIcon v-if="!['command', 'tab', 'setting', 'dashboard', 'plugin'].includes(row.result.categoryId)" :name="chevronIcon" class="h-4 w-4 shrink-0 text-[color:var(--md-on-surface-variant)] sm:hidden" aria-hidden="true" />
                </li>
            </template>
        </ul>

        <!-- Skeleton while the first index warms -->
        <div v-if="showSkeleton" class="space-y-1.5 px-2 py-2 or3-loading-delay">
            <div
                v-for="row in 4"
                :key="`palette-skeleton-${row}`"
                class="flex items-center gap-2.5 rounded-[var(--md-border-radius)] px-2 py-1.5"
            >
                <span
                    class="h-7 w-7 shrink-0 animate-pulse rounded-[var(--md-border-radius)] bg-[color:var(--md-surface-variant)]/60"
                />
                <span class="min-w-0 flex-1 space-y-1.5">
                    <span
                        class="block h-2.5 animate-pulse rounded-full bg-[color:var(--md-surface-variant)]/60"
                        :style="{ width: `${68 - row * 6}%` }"
                    />
                    <span
                        class="block h-2 animate-pulse rounded-full bg-[color:var(--md-surface-variant)]/40"
                        :style="{ width: `${46 - row * 4}%` }"
                    />
                </span>
            </div>
        </div>

        <!-- Empty state -->
        <div
            v-else-if="showEmpty"
            class="flex flex-col items-center justify-center gap-1.5 px-6 py-10 text-center"
        >
            <UIcon
                :name="searchIcon"
                class="h-6 w-6 text-[color:var(--md-on-surface-variant)]/70"
            />
            <p class="text-[13px] font-medium text-[color:var(--md-on-surface)]">
                No results{{ trimmedQuery ? ` for “${trimmedQuery}”` : '' }}
            </p>
            <p class="text-[11.5px] text-[color:var(--md-on-surface-variant)]">
                {{ emptyHint }}
            </p>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { createTimeDisplayFormatter } from '~/utils/sidebar/sidebarTimeUtils';
import { useTouchActivation } from '~/composables/ui/useTouchActivation';
import { useIcon } from '~/composables/useIcon';
import type { PaletteResultGroup } from '~/composables/search/useCommandPalette';
import type {
    PaletteResult,
    PaletteSourceStatus,
} from '~/core/search/command-palette/types';
import {
    PALETTE_LISTBOX_ID,
    paletteOptionDomId,
    paletteTimeLabel,
} from './palette-dom';
import PaletteImageThumb from './PaletteImageThumb.vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { usePaletteIcons } from './usePaletteIcons';

const props = defineProps<{
    groups: readonly PaletteResultGroup[];
    statuses: readonly PaletteSourceStatus[];
    sourceLabels: Readonly<Record<string, string>>;
    activeKey: string | null;
    loading: boolean;
    query: string;
    activeCategoryLabel?: string;
    mobileTouch?: boolean;
}>();

const emit = defineEmits<{
    (e: 'hover', key: string): void;
    (e: 'activate', key: string): void;
    (e: 'pointer-move'): void;
    (e: 'retry', sourceId: string): void;
}>();

const listboxId = PALETTE_LISTBOX_ID;
const loadingIcon = useIcon('ui.loading');
const alertIcon = useIcon('ui.warning');
const searchIcon = useIcon('palette.search');
const chevronIcon = useIcon('ui.chevron.right');
const { iconForResult } = usePaletteIcons();

// Re-evaluate recency on each render, even when only the active key changed.
function resultRows() {
    const format = createTimeDisplayFormatter();
    return props.groups.flatMap(group => [
        {
            kind: 'heading' as const,
            key: `group:${group.categoryId}`,
            categoryId: group.categoryId,
            label: group.label,
        },
        ...group.results.map(result => ({
            kind: 'result' as const,
            key: `result:${result.key}`,
            result,
            timeLabel: paletteTimeLabel(result.updatedAt, format),
        })),
    ]);
}

const resultCount = computed(() =>
    props.groups.reduce((total, group) => total + group.results.length, 0)
);

const trimmedQuery = computed(() => {
    const colonIndex = props.query.indexOf(':');
    const remainder =
        colonIndex > 0 ? props.query.slice(colonIndex + 1) : props.query;
    return remainder.trim();
});

const failedStatuses = computed(() =>
    props.statuses.filter((status) => status.state === 'error')
);

const pendingSources = computed(() =>
    props.statuses
        .filter((status) => status.state === 'loading')
        .map((status) => sourceLabel(status.sourceId))
);

// Mount the "Indexing…" row only once indexing outlasts the quick-load delay
// (the same ~180ms as or3-loading-delay), and remove it as soon as it ends.
const PENDING_SOURCES_DELAY_MS = 180;
const showPendingSources = ref(false);
let pendingSourcesTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => pendingSources.value.length > 0, (pending) => {
    clearTimeout(pendingSourcesTimer);
    pendingSourcesTimer = undefined;
    if (!pending) {
        showPendingSources.value = false;
        return;
    }
    if (showPendingSources.value) return;
    pendingSourcesTimer = setTimeout(() => {
        pendingSourcesTimer = undefined;
        showPendingSources.value = pendingSources.value.length > 0;
    }, PENDING_SOURCES_DELAY_MS);
}, { immediate: true });
onBeforeUnmount(() => clearTimeout(pendingSourcesTimer));

const showSkeleton = computed(
    () => resultCount.value === 0 && (props.loading || pendingSources.value.length > 0)
);

const showEmpty = computed(
    () => resultCount.value === 0 && !showSkeleton.value
);

const emptyHint = computed(() => {
    if (props.activeCategoryLabel) {
        return `Nothing in ${props.activeCategoryLabel}. Remove the filter to search everything.`;
    }
    return 'Try a shorter term, or use a filter like chat:, doc:, or command:';
});

function sourceLabel(sourceId: string): string {
    return props.sourceLabels[sourceId] ?? sourceId;
}

const resultTouch = useTouchActivation(onRowClick);

function onRowClick(key: string): void {
    emit('activate', key);
}

/** Secondary row line: the match snippet, unless it merely repeats the title. */
function rowDetail(result: PaletteResult): string | undefined {
    const snippet = result.snippet?.trim();
    if (snippet && snippet.toLowerCase() !== result.title.trim().toLowerCase()) {
        return snippet;
    }
    const subtitle = result.subtitle?.trim();
    return subtitle && subtitle.toLowerCase() !== result.title.trim().toLowerCase()
        ? subtitle
        : undefined;
}

function imageBytes(result: PaletteResult): number | null {
    const bytes = result.metadata['size_bytes'];
    return typeof bytes === 'number' ? bytes : null;
}

function optionId(key: string): string {
    return paletteOptionDomId(key);
}
</script>
