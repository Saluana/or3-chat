<template>
    <section
        :class="[
            'grid h-full min-h-[22rem] grid-cols-[minmax(0,1fr)]',
            showDetailPane && 'md:grid-cols-[20rem_minmax(0,1fr)] lg:grid-cols-[22rem_minmax(0,1fr)]',
        ]"
        aria-label="Activity Center"
    >
        <aside
            :class="[
                'min-h-0',
                showDetailPane && 'md:border-r md:border-[color:var(--md-border-color)]',
                selectedRecordId ? 'hidden md:block' : 'block',
            ]"
        >
            <ActivityRunList
                :selected-record-id="selectedRecordId"
                @select="selectedRecordId = $event"
                @update:empty="listEmpty = $event"
            />
        </aside>

        <main
            v-if="showDetailPane"
            :class="[
                'min-h-0 bg-[var(--md-surface)]',
                selectedRecordId ? 'flex flex-col' : 'hidden md:flex md:flex-col',
            ]"
        >
            <div
                v-if="listEmpty === null && !selectedRecordId"
                class="or3-loading-delay flex flex-1 flex-col items-center justify-center gap-3 px-8 py-12"
                aria-hidden="true"
            >
                <USkeleton class="size-14 rounded-full" />
                <USkeleton class="h-5 w-40" />
                <USkeleton class="h-4 w-full max-w-xs" />
            </div>
            <div
                v-else-if="!selectedRecordId"
                class="flex flex-1 flex-col items-center justify-center gap-3 px-8 py-12 text-center"
            >
                <span
                    class="flex size-14 items-center justify-center rounded-full bg-[var(--md-surface-container)]"
                    aria-hidden="true"
                >
                    <UIcon
                        :name="iconActivity"
                        class="size-6 text-[var(--md-on-surface-variant)]"
                    />
                </span>
                <div>
                    <h2 class="font-semibold text-[var(--md-on-surface)]">Choose an activity</h2>
                    <p class="mt-1 max-w-xs text-sm text-[var(--md-on-surface-variant)]">
                        Select an activity to view its results and approvals.
                    </p>
                </div>
            </div>

            <template v-else>
                <div
                    class="shrink-0 border-b border-[color:var(--md-border-color)] px-2 py-2 md:hidden"
                >
                    <UButton
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        :icon="iconBack"
                        @click="selectedRecordId = null"
                    >
                        All activity
                    </UButton>
                </div>
                <ActivityDetailPane
                    class="min-h-0 flex-1"
                    pane-id="dashboard-activity"
                    :record-id="selectedRecordId"
                    embedded
                />
            </template>
        </main>
    </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useIcon } from '~/composables/useIcon';
import ActivityDetailPane from './ActivityDetailPane.vue';
import ActivityRunList from './ActivityRunList.vue';

defineOptions({ name: 'or3-activity-dashboard-page' });

const iconActivity = useIcon('sidebar.activity');
const iconBack = useIcon('ui.arrow.left');
const selectedRecordId = ref<string | null>(null);
// With nothing listed the run list's own empty state spans the page; the
// detail pane only appears once there is something to select.
// null reserves the detail column until the first source response.
const listEmpty = ref<boolean | null>(null);
const showDetailPane = computed(() => !listEmpty.value || selectedRecordId.value !== null);
</script>
