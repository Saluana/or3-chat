<template>
    <section class="flex h-full min-h-0 flex-col" aria-label="Activity runs">
        <header class="flex shrink-0 items-start gap-2 border-b border-[color:var(--md-border-color)] px-3 py-2.5">
            <div
                class="flex min-w-0 flex-1 flex-wrap gap-1"
                role="group"
                aria-label="Activity filters"
            >
                <UButton
                    v-for="option in filterOptions"
                    :key="option.id"
                    size="xs"
                    class="shrink-0 whitespace-nowrap"
                    :color="filter === option.id ? 'primary' : 'neutral'"
                    :variant="filter === option.id ? 'soft' : 'ghost'"
                    :aria-pressed="filter === option.id"
                    @click="selectFilter(option.id)"
                >
                    {{ option.label }}
                </UButton>
            </div>
            <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                :icon="iconRefresh"
                aria-label="Refresh activity"
                class="shrink-0"
                :loading="loading"
                @click="load"
            />
        </header>

        <div v-if="degradedSources.length" class="shrink-0 px-3 pt-3">
            <UAlert
                color="warning"
                variant="soft"
                :title="runs.length ? 'Some activity is unavailable' : 'Activity unavailable'"
                :description="degradedDescription"
            />
        </div>

        <div class="or3-view-stack flex min-h-0 flex-1 flex-col">
        <Transition name="or3-reveal" @before-leave="makeLeavingInert">
        <div
            v-if="loading && !runs.length"
            class="or3-loading-delay flex-1 space-y-3 overflow-hidden px-3 py-4"
            aria-label="Loading activity"
        >
            <USkeleton v-for="index in 5" :key="index" class="h-20 w-full" />
        </div>

        <div v-else-if="!runs.length && degradedSources.length" class="flex justify-center p-4">
            <UButton color="neutral" variant="soft" @click="load">Retry</UButton>
        </div>

        <div
            v-else-if="!registry.listSources().length"
            class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
        >
            <UIcon :name="iconSources" class="size-8 text-[var(--md-on-surface-variant)]" />
            <p class="text-sm font-medium text-[var(--md-on-surface)]">Activity sources disconnected</p>
            <p class="text-xs text-[var(--md-on-surface-variant)]">
                Enable workflows or background processing to see activity.
            </p>
        </div>

        <div
            v-else-if="!runs.length"
            class="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
        >
            <UIcon :name="iconActivity" class="size-8 text-[var(--md-on-surface-variant)]" />
            <p class="text-sm font-medium text-[var(--md-on-surface)]">No {{ filterLabel.toLowerCase() }} activity</p>
            <p class="text-xs text-[var(--md-on-surface-variant)]">
                {{ filter === 'failed' ? 'Choose another filter to see completed or running work.' : 'New work will appear here automatically.' }}
            </p>
        </div>

        <TransitionGroup v-else tag="div" name="or3-reveal" class="relative min-h-0 flex-1 space-y-1 overflow-y-auto p-2" @before-leave="holdLeavingPosition">
            <button
                v-for="run in runs"
                :key="`${run.sourceId}:${run.id}`"
                type="button"
                :class="[
                    'block w-full rounded-[var(--md-border-radius)] border px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--md-primary)]',
                    selectedRecordId === runRecordId(run)
                        ? 'border-[var(--md-outline-variant)] bg-[var(--md-surface-active,var(--md-surface-container-high))]'
                        : 'border-transparent hover:bg-[var(--md-surface-hover,var(--md-surface-container))]',
                ]"
                :aria-pressed="selectedRecordId === runRecordId(run)"
                @click="openRun(run.sourceId, run.id)"
            >
                <div class="flex items-start justify-between gap-2">
                    <span class="line-clamp-2 min-w-0 break-words text-sm font-medium text-[var(--md-on-surface)]">
                        {{ run.title }}
                    </span>
                    <UBadge
                        class="shrink-0 whitespace-nowrap"
                        size="xs"
                        :color="statusColor(run.status)"
                        variant="soft"
                    >
                        {{ statusLabel(run.status) }}
                    </UBadge>
                </div>
                <p v-if="run.summary" class="mt-1 line-clamp-2 text-xs text-[var(--md-on-surface-variant)]">
                    {{ run.summary }}
                </p>
                <div class="mt-2 flex items-center justify-between gap-2 text-[11px] text-[var(--md-on-surface-variant)]">
                    <span class="min-w-0 truncate">{{ sourceLabel(run.sourceId) }}</span>
                    <time class="shrink-0 tabular-nums" :datetime="run.updatedAt">
                        {{ relativeTime(run.updatedAt) }}
                        <template v-if="run.status === 'running'">
                            · {{ elapsed(run.startedAt) }} elapsed
                        </template>
                    </time>
                </div>
            </button>
        </TransitionGroup>
        </Transition>
        </div>
    </section>
</template>

<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import { holdLeavingPosition, makeLeavingInert } from '~/utils/motion';
import { activityStatusLabel } from "~/core/activity/display";
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
    getActivityRegistry,
    type ActivitySubscription,
} from '~/core/activity/registry';
import type {
    ActivityRunStatus,
    ActivityRunSummary,
} from '~/core/activity/contract';
import {
    encodeActivityRunRef,
} from '~/core/activity/run-ref';
import { getKvByName, setKvByName } from '~/db/kv';

defineOptions({ name: 'or3-activity-run-list' });

defineProps<{
    selectedRecordId?: string | null;
}>();

const emit = defineEmits<{
    select: [recordId: string];
    'update:empty': [empty: boolean];
}>();

type ActivityFilter =
    | 'running'
    | 'approvals'
    | 'failed'
    | 'completed';

const FILTER_KV_KEY = 'activity.center.filter';
const filterOptions: Array<{ id: ActivityFilter; label: string }> = [
    { id: 'running', label: 'Running' },
    { id: 'approvals', label: 'Approvals' },
    { id: 'failed', label: 'Failed' },
    { id: 'completed', label: 'Completed' },
];
const iconRefresh = useIcon('ui.refresh');
const iconSources = useIcon('connectors.connector');
const iconActivity = useIcon('sidebar.activity');
const registry = getActivityRegistry();
const filter = ref<ActivityFilter>('running');
const runs = ref<ActivityRunSummary[]>([]);
const degradedSources = ref<
    Awaited<ReturnType<typeof registry.listRuns>>['degradedSources']
>([]);
const loading = ref(true);
let subscription: ActivitySubscription | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let loadRevision = 0;

const filterLabel = computed(
    () =>
        filterOptions.find((option) => option.id === filter.value)?.label ??
        'Current'
);
const degradedDescription = computed(() =>
    degradedSources.value
        .map((error) => registry.get(error.sourceId ?? '')?.label ?? error.sourceId)
        .filter(Boolean)
        .join(', ')
);

function statusesForFilter(value: ActivityFilter): ActivityRunStatus[] {
    if (value === 'running') return ['queued', 'running'];
    if (value === 'approvals') return ['waiting_approval'];
    if (value === 'failed') return ['failed'];
    return ['succeeded', 'cancelled'];
}

async function load() {
    if (disposed) return;
    const revision = ++loadRevision;
    loading.value = true;
    const result = await registry.listRuns({
        statuses: statusesForFilter(filter.value),
        limit: 100,
    });
    if (disposed || revision !== loadRevision) return;
    runs.value = [...result.runs];
    degradedSources.value = result.degradedSources;
    loading.value = false;
    emit('update:empty', !runs.value.length);
}

function scheduleLoad() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void load(), 120);
}

async function selectFilter(value: ActivityFilter) {
    if (filter.value === value) return;
    filter.value = value;
    void setKvByName(FILTER_KV_KEY, value).catch(() => undefined);
    await load();
}

function openRun(sourceId: string, runId: string) {
    emit('select', encodeActivityRunRef({ sourceId, runId }));
}

function runRecordId(run: ActivityRunSummary): string {
    return encodeActivityRunRef({
        sourceId: run.sourceId,
        runId: run.id,
    });
}

function sourceLabel(sourceId: string): string {
    return registry.get(sourceId)?.label ?? sourceId;
}

function statusLabel(status: ActivityRunStatus): string {
    return activityStatusLabel(status);
}

function statusColor(status: ActivityRunStatus) {
    if (status === 'failed') return 'error';
    if (status === 'waiting_approval') return 'warning';
    if (status === 'succeeded') return 'success';
    return 'neutral';
}

function relativeTime(value: string): string {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86_400)}d ago`;
}

function elapsed(value: string): string {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

onMounted(async () => {
    const saved = await getKvByName(FILTER_KV_KEY).catch(() => undefined);
    if (disposed) return;
    if (
        loadRevision === 0 && saved?.value &&
        filterOptions.some((option) => option.id === saved.value)
    ) {
        filter.value = saved.value as ActivityFilter;
    }
    await load();
    if (disposed) return;
    subscription = registry.subscribe({
        onEvent: scheduleLoad,
        onError: scheduleLoad,
    });
});

onBeforeUnmount(() => {
    disposed = true;
    if (refreshTimer) clearTimeout(refreshTimer);
    subscription?.dispose();
});
</script>
