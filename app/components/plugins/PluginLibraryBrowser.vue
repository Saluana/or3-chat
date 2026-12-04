<template>
    <section class="plugin-library" :class="{ 'is-compact': compact }" :aria-labelledby="titleId">
        <h2 :id="titleId" class="sr-only">{{ title }}</h2>
        <slot name="search" />
        <div class="plugin-library-select">
            <USelectMenu
                :model-value="shownCategory"
                :items="categoryItems"
                value-key="value"
                :icon="categories.find((category) => category.id === shownCategory)?.icon"
                :aria-label="categoryLabel"
                data-testid="plugin-library-category-menu"
                v-bind="categorySelectProps"
                @update:model-value="choose($event)"
            />
        </div>
        <div class="plugin-library-columns">
            <nav class="plugin-library-categories" :aria-label="categoryLabel.replace(/y$/, 'ies')">
                <button
                    v-for="category in categories"
                    :key="category.id"
                    type="button"
                    class="plugin-library-category"
                    :class="{ 'is-active': shownCategory === category.id }"
                    :aria-pressed="shownCategory === category.id"
                    :data-library-category="category.id"
                    @click="choose(category.id)"
                >
                    <UIcon :name="category.icon" class="size-4 shrink-0" aria-hidden="true" />
                    <span class="truncate">{{ category.label }}</span>
                </button>
            </nav>
            <ul :id="listId" class="plugin-library-list" :aria-label="resultsLabel">
                <template v-for="item in visibleItems" :key="item.id">
                    <slot name="row" :item="item" :category="categoryOf(item)" />
                </template>
                <li v-if="!visibleItems.length" class="plugin-library-empty">
                    <template v-if="!items.length">{{ emptyText }}</template>
                    <template v-else>
                        {{ noMatchText }}
                        <button type="button" class="plugin-library-clear" @click="query = ''">Clear search</button>
                    </template>
                </li>
            </ul>
        </div>
        <slot />
    </section>
</template>

<script setup lang="ts" generic="T extends PluginLibraryItem">
/**
 * The plugin library's browsing frame: a category column (a menu in narrow
 * containers), alphabetical rows and a search query that spans every category.
 * Callers render the search field and each row's `<li>`, so the sidebar keeps
 * launch, pin and drag while other views put their own controls in a row.
 */
import { computed, useId } from 'vue';
import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORIES, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';
import type { PluginLibraryItem } from './plugin-library';

const props = withDefaults(defineProps<{
    items: readonly T[];
    title?: string;
    /** Names the category menu; the column reads as its plural. */
    categoryLabel?: string;
    /** Always choose categories from the menu, as on phones. */
    compact?: boolean;
    /** Categories beyond the plugin library's own, such as built-in tools. */
    extraCategories?: ReadonlyArray<{ id: string; label: string; icon: string }>;
    /** Props for the category menu, such as a theme's select recipe. */
    selectProps?: Record<string, unknown>;
    emptyText?: string;
    noMatchText?: string;
    listId?: string;
}>(), {
    title: 'Plugins',
    categoryLabel: 'Plugin category',
    extraCategories: () => [],
    selectProps: () => ({}),
    emptyText: 'No plugins are installed in this workspace.',
    noMatchText: 'No matching plugins.',
    listId: undefined,
});
const query = defineModel<string>('query', { default: '' });
const category = defineModel<string>('category', { default: 'all' });
const titleId = useId();
const listId = computed(() => props.listId ?? titleId + '-results');

const categoryIcons = {
    research: 'i-lucide-search',
    writing: 'i-lucide-type',
    'developer-tools': 'i-lucide-code',
    automation: 'i-lucide-workflow',
    data: 'i-lucide-database',
    design: 'i-lucide-shapes',
    utilities: 'i-lucide-wrench',
    business: 'i-lucide-briefcase',
    social: 'i-lucide-at-sign',
    images: 'i-lucide-image',
    pdf: 'i-lucide-file-text',
    other: 'i-lucide-puzzle',
};
const categoryDefs = computed(() => [
    { id: 'all', label: 'All ' + props.title.toLocaleLowerCase(), icon: 'i-lucide-layout-grid' },
    ...PLUGIN_LIBRARY_CATEGORIES.map((id) => ({ id, label: PLUGIN_LIBRARY_CATEGORY_LABELS[id], icon: categoryIcons[id] })),
    ...props.extraCategories,
]);

function categoryOf(item: T): string {
    if (props.extraCategories.some((extra) => extra.id === item.category)) return item.category!;
    return normalizePluginLibraryCategory(item.category) ?? 'other';
}

const sorted = computed(() => [...props.items].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.label.localeCompare(b.label)));

/** All, then each category that has items. */
const categories = computed(() => {
    const used = new Set(props.items.map(categoryOf));
    return categoryDefs.value.filter((def) => def.id === 'all' || used.has(def.id));
});
const categoryItems = computed(() => categories.value.map((def) => ({ label: def.label, value: def.id, icon: def.icon })));
/** The menu starts at the trigger's left edge and matches its width; there are only a few categories. */
const categorySelectProps = computed(() => {
    const theme = props.selectProps as { ui?: Record<string, string> };
    return {
        ...theme,
        searchInput: false,
        content: { align: 'start' as const, side: 'bottom' as const, sideOffset: 4 },
        ui: { ...theme.ui, content: [theme.ui?.content, 'plugin-library-category-menu'].filter(Boolean).join(' ') },
    };
});

const needle = computed(() => query.value.trim().toLocaleLowerCase());
const shownCategory = computed(() => (needle.value ? 'all' : category.value));

const visibleItems = computed(() => {
    if (needle.value) {
        return sorted.value.filter((item) => {
            const label = categoryDefs.value.find((def) => def.id === categoryOf(item))?.label ?? '';
            return `${item.label} ${item.description ?? ''} ${label} ${item.keywords ?? ''}`.toLocaleLowerCase().includes(needle.value);
        });
    }
    return shownCategory.value === 'all' ? sorted.value : sorted.value.filter((item) => categoryOf(item) === shownCategory.value);
});

const resultsLabel = computed(() => needle.value
    ? 'Search results'
    : categoryDefs.value.find((def) => def.id === shownCategory.value)?.label ?? categoryDefs.value[0]!.label);

function choose(id: string): void {
    category.value = id;
    query.value = '';
}
</script>

<style scoped>
.plugin-library {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
    color: var(--md-on-surface);
}
.plugin-library-select {
    display: none;
    padding: 0 8px 8px;
}
.plugin-library-columns {
    display: flex;
    flex: 1;
    min-height: 0;
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}
.plugin-library-categories {
    width: 36%;
    min-width: 124px;
    max-width: 190px;
    padding: 6px;
    overflow: auto;
    border-right: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}
.plugin-library-category {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 40px;
    margin-bottom: 2px;
    padding: 6px 8px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-on-surface-variant);
    font-size: 13px;
    font-weight: 400;
    text-align: left;
}
.plugin-library-category:hover {
    background: var(--md-surface-hover);
}
.plugin-library-category.is-active {
    background: var(--md-surface-variant);
    color: var(--md-on-surface);
}
.plugin-library-list {
    flex: 1;
    min-width: 0;
    margin: 0;
    padding: 6px;
    list-style: none;
    overflow: auto;
    overscroll-behavior: contain;
}
.plugin-library-category:focus-visible,
.plugin-library-clear:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: -2px;
}
.plugin-library-empty {
    padding: 12px;
    color: var(--md-on-surface-variant);
}
.plugin-library-clear {
    margin-left: 4px;
    color: var(--md-primary);
    text-decoration: underline;
}
/*
 * Reka sizes menus from the trigger's on-screen width, but menu content carries
 * the interface zoom (see main.css), so that width is divided by the zoom here.
 */
:global(.plugin-library-category-menu) {
    width: calc(var(--reka-popper-anchor-width) / var(--app-ui-zoom, 1)) !important;
    min-width: 0 !important;
    max-width: none !important;
}
/* Narrow sidebars and phones choose a category from a menu. */
@container (max-width: 365px) {
    .plugin-library-categories {
        display: none;
    }
    .plugin-library-select {
        display: block;
    }
    .plugin-library-columns {
        border-top: 0;
    }
}
.plugin-library.is-compact .plugin-library-categories {
    display: none;
}
.plugin-library.is-compact .plugin-library-select {
    display: block;
}
.plugin-library.is-compact .plugin-library-columns {
    border-top: 0;
}
</style>
