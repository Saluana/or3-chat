<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Category, Choice, Appearance } from '~~/shared/workspace-templates/schema';
import { labels } from '~~/shared/workspace-templates/schema';
import type { ThemePlugin } from '~/theme/_shared/types';
import ColorPalettePreview from '../theme/ColorPalettePreview.vue';
import DashboardListRow from '../DashboardListRow.vue';
import { appearanceStyle } from './template-inventory';

const props = defineProps<{
    category: Category;
    items: Choice[];
    selected: string[];
    appearances: Record<string, Appearance>;
}>();
const emit = defineEmits<{ change: [ids: string[]]; done: [] }>();
const draft = ref([...props.selected]),
    search = ref(''),
    order = ref('az'),
    filter = ref('all');
const mode = ref<'light' | 'dark'>('light');
watch(draft, (ids) => emit('change', ids), { flush: 'sync' });
const orders = [
    { label: 'A–Z', value: 'az' },
    { label: 'Z–A', value: 'za' },
    { label: 'Selected first', value: 'selected' },
];
const visible = computed(() => {
    const needle = search.value.trim().toLowerCase();
    return props.items
        .filter(
            (item) =>
                (filter.value === 'all' || draft.value.includes(item.id)) &&
                (item.label + ' ' + item.description).toLowerCase().includes(needle),
        )
        .sort((a, b) => {
            const priority =
                order.value === 'selected'
                    ? Number(draft.value.includes(b.id)) - Number(draft.value.includes(a.id))
                    : 0;
            return priority || (order.value === 'za' ? -1 : 1) * a.label.localeCompare(b.label);
        });
});
const single = computed({
    get: () => draft.value[0],
    set: (id: string | undefined) => {
        draft.value = id ? [id] : [];
    },
});
const previewStyle = ref<Record<string, string>>({});
const theme = useNuxtApp().$theme as ThemePlugin;
watch(
    [single, mode],
    async ([id, m], _, onCleanup) => {
        const palette = id && props.appearances[id];
        if (!palette) return;
        let current = true;
        onCleanup(() => {
            current = false;
        });
        const style = await appearanceStyle(theme, palette, m);
        if (!current) return;
        previewStyle.value = style;
    },
    { immediate: true },
);
function toggle(id: string) {
    draft.value = draft.value.includes(id) ? draft.value.filter((key) => key !== id) : [...draft.value, id];
}
function selectVisible(on: boolean) {
    const ids = new Set(visible.value.map((item) => item.id));
    draft.value = on
        ? [...new Set([...draft.value, ...ids])]
        : draft.value.filter((id) => !ids.has(id));
}
const noun = computed(() => labels[props.category].toLowerCase());
const filtered = computed(() => search.value.trim() !== '' || filter.value !== 'all');
</script>
<template>
    <div class="template-picker flex flex-col gap-5">
        <div
            v-if="category === 'appearance'"
            class="grid gap-5 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]"
        >
            <section class="dashboard-list-group" aria-labelledby="template-theme-heading">
                <h3 id="template-theme-heading" class="dashboard-list-heading">Theme</h3>
                <div class="dashboard-list" role="group" aria-labelledby="template-theme-heading">
                    <DashboardListRow
                        v-for="item in items"
                        :key="item.id"
                        :label="item.label"
                        :description="item.description ? 'Based on ' + item.description : undefined"
                        :selected="single === item.id"
                        @click="single = item.id"
                    />
                </div>
            </section>
            <section class="dashboard-list-group min-w-0" aria-label="Appearance preview">
                <div class="flex justify-end">
                    <UTabs
                        v-model="mode"
                        :content="false"
                        size="xs"
                        :items="[
                            { label: 'Light', value: 'light', icon: 'i-lucide-sun' },
                            { label: 'Dark', value: 'dark', icon: 'i-lucide-moon' },
                        ]"
                        aria-label="Preview color mode"
                    />
                </div>
                <div :class="mode" :style="previewStyle"><ColorPalettePreview /></div>
            </section>
        </div>
        <template v-else>
            <div class="flex flex-col gap-3">
                <div class="flex gap-2">
                    <UInput
                        v-model="search"
                        class="min-w-0 flex-1"
                        icon="i-lucide-search"
                        :placeholder="'Search ' + noun"
                        :aria-label="'Search ' + noun"
                    />
                    <USelect
                        v-model="order"
                        :items="orders"
                        icon="i-lucide-arrow-up-down"
                        class="w-44 shrink-0"
                        aria-label="Sort items"
                    />
                </div>
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <UTabs
                        v-model="filter"
                        :content="false"
                        size="xs"
                        :items="[
                            { label: 'All', value: 'all' },
                            { label: 'Selected', value: 'selected' },
                        ]"
                        aria-label="Filter items"
                    />
                    <div v-if="visible.length" class="flex gap-1">
                        <UButton v-if="filter === 'all'" size="xs" color="neutral" variant="ghost" @click="selectVisible(true)"
                            >{{ filtered ? 'Select results' : 'Select all' }}</UButton
                        >
                        <UButton size="xs" color="neutral" variant="ghost" @click="selectVisible(false)"
                            >{{ filtered ? 'Clear results' : 'Clear all' }}</UButton
                        >
                    </div>
                </div>
            </div>
            <div class="dashboard-list" role="group" :aria-label="labels[category]">
                <label
                    v-for="item in visible"
                    :key="item.id"
                    class="dashboard-list-row template-option"
                    :class="{ 'template-option--checked': draft.includes(item.id) }"
                >
                    <UCheckbox
                        :ui="{ base: 'app-modal-row-target' }"
                        :model-value="draft.includes(item.id)"
                        class="mt-0.5 self-start"
                        @update:model-value="toggle(item.id)"
                    />
                    <span class="dashboard-list-text">
                        <span class="dashboard-list-label">{{ item.label }}</span>
                        <span v-if="item.description" class="dashboard-list-description">{{
                            item.description
                        }}</span>
                    </span>
                </label>
                <div v-if="!visible.length" class="flex flex-col items-center gap-1 px-6 py-10 text-center">
                    <UIcon name="i-lucide-search-x" class="size-6 text-muted" aria-hidden="true" />
                    <p class="text-sm font-medium">
                        {{
                            search
                                ? 'No matching items.'
                                : filter === 'selected'
                                  ? 'Nothing selected.'
                                  : 'No ' + noun + ' in this workspace yet.'
                        }}
                    </p>
                    <p v-if="search" class="text-[13px] text-muted">Try a different search term.</p>
                </div>
            </div>
        </template>
        <footer
            class="sticky bottom-0 z-10 -mx-1 flex items-center justify-between gap-3 border-t border-default bg-(--md-surface) px-1 py-4"
        >
            <span class="text-sm text-muted" aria-live="polite">{{
                category === 'appearance' ? '' : draft.length + ' of ' + items.length + ' selected'
            }}</span>
            <UButton @click="emit('done')">Done</UButton>
        </footer>
    </div>
</template>

<style scoped>
/* Long tool and prompt descriptions stay scannable. */
.template-picker :deep(.dashboard-list-description) {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
}

.template-option {
    align-items: flex-start;
    cursor: pointer;
}

.template-option:hover {
    background: var(--md-surface-hover);
}

.template-option--checked {
    background: color-mix(in srgb, var(--md-primary) 4%, transparent);
}

/* Dividers start at the text, past the checkbox. */
.template-option + .template-option::before {
    left: 52px;
}
</style>
