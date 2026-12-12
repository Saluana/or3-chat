<template>
    <div v-if="!hideActivity" @mouseenter="hovering = true" @mouseleave="hovering = false" class="flex-1 flex flex-col min-h-0 relative px-2">
        <ClientOnly>
            <Or3Scroll
                ref="scroller"
                :items="visibleRows"
                :item-key="(item) => item.key"
                :estimate-height="40"
                :overscan="512"
                mutation-mode="arbitrary"
                :maintain-bottom="false"
                class="flex-1 min-h-0 sidebar-scroll"
                @reach-bottom="!hideActivity && loadMore()"
            >
                <template #default="{ item }">
                    <div v-if="item.type === 'status'" class="px-2 py-4 text-xs text-[var(--md-on-surface-variant)]">
                        <p v-if="loading" class="or3-loading-delay" role="status">Loading activity…</p>
                        <template v-else>
                            <p class="font-medium">{{ emptyMessage || 'Nothing here yet' }}</p>
                            <p class="mt-1 leading-relaxed">{{ resolvedEmptyDescription }}</p>
                        </template>
                    </div>
                    <!-- Time Group Header -->
                    <SidebarGroupHeader
                        v-else-if="item.type === 'time-group-header'"
                        class="time-group-header"
                        :label="item.label"
                        :collapsed="isGroupCollapsed(item.groupKey)"
                        @toggle="toggleGroup(item.groupKey)"
                    />

                    <!-- Unified Item -->
                    <SidebarFamilyItem
                        v-else-if="item.type === 'time-group-item'"
                        :item="item.item"
                        :active="item.item.family?.kind === 'group-header'
                            ? activeFamilyIds.has(item.item.family.rootId)
                            : activeIds.includes(item.item.id)"
                        :time-display="item.timeDisplay"
                        :class="[
                            'mb-0.5',
                            (leaving.has(item.key) || groupMotion.get(item.groupKey) === 'leaving') && 'or3-list-leave',
                            (entering.has(item.key) || groupMotion.get(item.groupKey) === 'entering') && 'or3-list-enter'
                        ]"
                        :inert="leaving.has(item.key) || groupMotion.get(item.groupKey) === 'leaving'"
                        @select="() => emit('select', item.item)"
                        @rename="emit('rename', $event)"
                        @delete="emit('delete', $event)"
                        @add-to-project="() => emit('add-to-project', item.item)"
                        @toggle-family="toggleFamily"
                        @load-more-members="loadMoreMembers"
                        @latest-compaction="goToLatestCompaction"
                        @navigate="navigateThread"
                    />
                </template>
            </Or3Scroll>
            
            <!-- Loading state (absolute overlay) -->
            <div v-if="loading && !projectId" class="absolute inset-0 p-4 space-y-4 animate-pulse bg-[var(--md-surface)]">
                <div v-for="i in 3" :key="i" class="flex items-center gap-3">
                    <div class="w-8 h-8 rounded-[var(--md-border-radius)] bg-[var(--md-surface-variant)]" />
                    <div class="flex-1 space-y-2">
                        <div class="h-4 w-3/4 rounded bg-[var(--md-surface-variant)]" />
                        <div class="h-3 w-1/4 rounded bg-[var(--md-surface-variant)]" />
                    </div>
                </div>
            </div>
            
            <!-- Empty state (absolute overlay) -->
            <div v-if="!loading && items.length === 0 && !projectId" class="absolute inset-0">
                <SidebarEmptyState
                    :icon="emptyIcon ?? 'lucide:layout-list'"
                    :title="emptyMessage || 'Nothing here yet'"
                    :description="resolvedEmptyDescription"
                >
                    <template v-if="ctaLabel" #actions>
                        <UButton
                            size="sm"
                            variant="ghost"
                                class="w-fit justify-center whitespace-nowrap truncate text-[14px] leading-tight bg-[color:var(--md-primary)]/10 text-[color:var(--md-on-surface)]/80 hover:bg-[color:var(--md-primary)]/15 backdrop-blur theme-btn"
                            @click="emit('cta')"
                        >
                            {{ ctaLabel }}
                        </UButton>
                    </template>
                </SidebarEmptyState>
            </div>
        </ClientOnly>
    </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { Or3Scroll } from 'or3-scroll';
import 'or3-scroll/style.css';
import { usePaginatedSidebarItems } from '~/composables/sidebar/usePaginatedSidebarItems';
import { useSidebarEnvironment } from '~/composables/sidebar/useSidebarEnvironment';
import { computeTimeGroup, getTimeGroupLabel, formatTimeDisplay } from '~/utils/sidebar/sidebarTimeUtils';
import { useSidebarRowMotion } from '~/composables/sidebar/useSidebarRowMotion';
import { getWorkspaceGeneration } from '~/db/client';
import { useSidebarGroupDisclosure } from '~/composables/sidebar/useSidebarGroupDisclosure';
import type { TimeGroup } from '~/utils/sidebar/sidebarTimeUtils';
import type { UnifiedSidebarItem } from '~/types/sidebar';
import SidebarGroupHeader from './SidebarGroupHeader.vue';
import SidebarFamilyItem from './SidebarFamilyItem.vue';
import SidebarEmptyState from './SidebarEmptyState.vue';

const props = defineProps<{
    activeIds: string[];
    type?: 'all' | 'thread' | 'document';
    projectId?: string;
    query?: string;
    hideActivity?: boolean;
    pinned?: boolean;
    emptyMessage?: string;
    emptyDescription?: string;
    emptyIcon?: string;
    ctaLabel?: string;
}>();

const emit = defineEmits<{
    (e: 'select', item: UnifiedSidebarItem): void;
    (e: 'rename', item: UnifiedSidebarItem): void;
    (e: 'delete', item: UnifiedSidebarItem): void;
    (e: 'add-to-project', item: UnifiedSidebarItem): void;
    (e: 'cta'): void;
}>();

const query = props.query === undefined
    ? useSidebarEnvironment().getSidebarQuery()
    : computed(() => props.query ?? '');

const { items, activeFamilyIds, loading, loadMore, reset, toggleFamily, loadMoreMembers, latestCompaction } = usePaginatedSidebarItems({
    type: props.type || 'all',
    enabled: computed(() => !props.hideActivity),
    query,
    projectId: computed(() => props.projectId),
    pinned: computed(() => props.pinned),
    activeIds: computed(() => props.activeIds),
});
function navigateThread(id: string) {
    emit('select', { id, type: 'thread', title: '', updatedAt: 0 });
}
const familyToast = useToast();
async function goToLatestCompaction(rootId: string) {
    const id = await latestCompaction(rootId);
    if (id) navigateThread(id);
    else familyToast.add({ title: 'No available compaction', description: 'This family has no available compacted conversation in this view.', color: 'neutral' });
}

const resolvedEmptyDescription = computed(() => {
    if (props.emptyDescription) return props.emptyDescription;
    if (props.type === 'thread') {
        return 'Start a new chat to see it show up here.';
    }
    if (props.type === 'document') {
        return 'Create a document to start organizing your work.';
    }
    return 'Start something new to populate this list.';
});

const { collapsedGroups, groupMotion, isGroupCollapsed, toggleGroup } = useSidebarGroupDisclosure<TimeGroup>();

// Flattened items list for true per-item virtualization
const groupedItemsList = computed(() => {
    const result: Array<
        | { key: string; type: 'status' }
        | { key: string; type: 'time-group-header'; label: string; groupKey: TimeGroup }
        | { key: string; type: 'time-group-item'; item: UnifiedSidebarItem; groupKey: TimeGroup; timeDisplay: string }
    > = [];
    if (props.hideActivity) return result;
    if (props.projectId && !items.value.length) result.push({ key: 'status', type: 'status' });
    const groups = new Map<TimeGroup, UnifiedSidebarItem[]>();

    for (const item of items.value) {
        const group = computeTimeGroup(item.family?.groupUpdatedAt ?? item.updatedAt);
        if (!groups.has(group)) {
            groups.set(group, []);
        }
        groups.get(group)!.push(item);
    }

    for (const [groupKey, groupItems] of groups.entries()) {
        result.push({
            key: `time-group-header-${groupKey}`,
            type: 'time-group-header' as const,
            label: getTimeGroupLabel(groupKey),
            groupKey,
        });

        if (!collapsedGroups.has(groupKey)) {
            for (const item of groupItems) {
                result.push({
                    key: item.family?.key ?? `time-group-item-${item.id}`,
                    type: 'time-group-item' as const,
                    item,
                    groupKey,
                    // Formatting belongs to data changes, not each scroll render.
                    timeDisplay: formatTimeDisplay(item.updatedAt, groupKey),
                });
            }
        }
    }

    return result;
});

const { visibleRows, entering, leaving, hovering } = useSidebarRowMotion(
    groupedItemsList,
    () => !loading.value && !props.hideActivity && `${getWorkspaceGeneration()}:${props.projectId ?? ''}:${query.value}`,
    row => row.type === 'time-group-item' ? row.groupKey : undefined,
    isGroupCollapsed
);

// Expose reset for parent (e.g. search changes or switch page)
defineExpose({ reset });

</script>
