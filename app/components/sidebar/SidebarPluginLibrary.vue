<template>
    <section class="plugin-library" :class="{ 'is-compact': isMobile }" aria-labelledby="plugin-library-title">
        <h2 id="plugin-library-title" class="sr-only">Plugins</h2>
        <!-- Same frame and field as Home's title filter, so every theme spaces it alike. -->
        <div id="nav-header" class="side-nav-content-header pt-2 pb-2">
            <SidebarSearchField
                v-model="query"
                input-id="plugin-library-search"
                placeholder="Search plugins…"
                aria-label="Search all plugins"
                aria-controls="plugin-library-results"
                autocomplete="off"
                @escape="blurSearch"
            />
        </div>
        <div class="plugin-library-select">
            <USelectMenu
                :model-value="shownCategory"
                :items="categoryItems"
                value-key="value"
                :icon="categories.find((category) => category.id === shownCategory)?.icon"
                aria-label="Plugin category"
                data-testid="plugin-library-category-menu"
                v-bind="categorySelectProps"
                @update:model-value="choose($event)"
            />
        </div>
        <div class="plugin-library-columns">
            <nav class="plugin-library-categories" aria-label="Plugin categories">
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
            <ul id="plugin-library-results" class="plugin-library-list" :aria-label="resultsLabel">
                <li
                    v-for="page in visibleItems"
                    :key="page.id"
                    class="plugin-library-row"
                    :class="{ 'is-current': activePageId === page.id }"
                    :data-plugin-page="page.id"
                    :data-library-category="categoryOf(page)"
                    @pointerdown="onRowPointerDown($event, page)"
                    @dragstart.prevent
                >
                    <button
                        type="button"
                        class="plugin-library-launch"
                        :title="page.description"
                        @click="launch(page)"
                    >
                        <span class="plugin-library-art" data-library-art>
                            <AppIcon :image="page.image" :icon="page.icon || 'i-lucide-puzzle'" :class="page.image ? 'size-6' : 'size-5'" />
                        </span>
                        <span class="plugin-library-name">{{ page.label }}</span>
                        <span v-if="sectionCount(page) > 1" class="plugin-library-sections">
                            <span class="sr-only">, opens {{ sectionCount(page) }} sections in the sidebar</span>
                            <UIcon name="i-lucide-chevron-right" class="size-4" aria-hidden="true" />
                        </span>
                    </button>
                    <button
                        type="button"
                        class="plugin-library-pin"
                        :aria-pressed="isPinned(page)"
                        :aria-label="isPinned(page) ? `Unpin ${page.label} from the side rail` : `Pin ${page.label} to the side rail`"
                        :title="isPinned(page) ? 'Unpin from side rail' : 'Pin to side rail (or drag onto the rail)'"
                        :data-pin="page.id"
                        @click="togglePin(page)"
                    >
                        <UIcon :name="isPinned(page) ? 'i-lucide-pin-off' : 'i-lucide-pin'" class="size-4" />
                    </button>
                </li>
                <li v-if="!visibleItems.length" class="plugin-library-empty">
                    <template v-if="!items.length">No plugins are installed in this workspace.</template>
                    <template v-else>
                        No matching plugins.
                        <button type="button" class="plugin-library-clear" @click="query = ''">Clear search</button>
                    </template>
                </li>
            </ul>
        </div>
        <span class="sr-only" aria-live="polite">{{ announcement }}</span>
    </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useToast } from '#imports';
import AppIcon from '~/components/ui/AppIcon.vue';
import SidebarSearchField from '~/components/sidebar/SidebarSearchField.vue';
import type { RegisteredSidebarPage } from '~/composables/sidebar/useSidebarPages';
import { openSidebarPlugin, sidebarPluginPages, useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { railPageKey, useRailLayout } from '~/composables/sidebar/useRailLayout';
import { startLibraryRailDrag } from '~/composables/sidebar/useRailDrag';
import { useSidebarThemeProps } from '~/composables/sidebar/useSidebarThemeProps';
import { isMobile } from '~/state/global';
import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORIES, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';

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
const CATEGORY_DEFS = [
    { id: 'all', label: 'All plugins', icon: 'i-lucide-layout-grid' },
    ...PLUGIN_LIBRARY_CATEGORIES.map((id) => ({ id, label: PLUGIN_LIBRARY_CATEGORY_LABELS[id], icon: categoryIcons[id] })),
] as const;

const { activePageId } = useActiveSidebarPage();
const rail = useRailLayout();
const toast = useToast();

const query = ref('');
type Category = (typeof CATEGORY_DEFS)[number]['id'];
const category = ref<Category>('all');
const announcement = ref('');

/** Installed plugin pages the workspace allows, by name. */
const items = computed(() => [...sidebarPluginPages.value].sort((a, b) => a.label.localeCompare(b.label)));

function categoryOf(page: RegisteredSidebarPage) {
    return normalizePluginLibraryCategory(page.libraryCategory) ?? 'other';
}

const { projectSelect } = useSidebarThemeProps();
/**
 * The sidebar's themed select, without a search field: there are only a few
 * categories. The menu starts at the trigger's left edge and matches its width.
 */
const categorySelectProps = computed(() => {
    const theme = projectSelect.value as { ui?: Record<string, string> };
    return {
        ...theme,
        searchInput: false,
        content: { align: 'start' as const, side: 'bottom' as const, sideOffset: 4 },
        ui: { ...theme.ui, content: [theme.ui?.content, 'plugin-library-category-menu'].filter(Boolean).join(' ') },
    };
});
const categoryItems = computed(() => categories.value.map((category) => ({ label: category.label, value: category.id, icon: category.icon })));

/** All plugins, then each category that has installed plugins. */
const categories = computed(() => {
    const used = new Set(items.value.map(categoryOf));
    return CATEGORY_DEFS.filter((def) => def.id === 'all' || used.has(def.id));
});

const needle = computed(() => query.value.trim().toLocaleLowerCase());
const shownCategory = computed(() => (needle.value ? 'all' : category.value));

const visibleItems = computed(() => {
    if (needle.value) {
        return items.value.filter((page) => {
            const label = CATEGORY_DEFS.find((def) => def.id === categoryOf(page))?.label ?? '';
            return `${page.label} ${page.description ?? ''} ${label}`.toLocaleLowerCase().includes(needle.value);
        });
    }
    return category.value === 'all' ? items.value : items.value.filter((page) => categoryOf(page) === category.value);
});

const resultsLabel = computed(() => needle.value
    ? 'Search results'
    : CATEGORY_DEFS.find((def) => def.id === shownCategory.value)?.label ?? 'All plugins');

function choose(id: Category): void {
    category.value = id;
    query.value = '';
}

function blurSearch(): void {
    (document.activeElement as HTMLElement | null)?.blur();
}


const isPinned = (page: RegisteredSidebarPage) => rail.pins.value.includes(page.id);

function togglePin(page: RegisteredSidebarPage): void {
    if (isPinned(page)) {
        rail.unpin(page.id);
        announcement.value = `${page.label} unpinned from the side rail`;
        return;
    }
    rail.pin(page.id);
    announcement.value = `${page.label} pinned to the side rail`;
}

async function launch(page: RegisteredSidebarPage): Promise<void> {
    try {
        // Shared with the command palette: opens or refocuses the tab, or the plugin's sidebar.
        if (!await openSidebarPlugin(page.id)) {
            toast.add({ title: 'Cannot open plugin', description: `Unable to open “${page.label}”.`, color: 'neutral' });
        }
    } catch (error) {
        console.error(`[PluginLibrary] failed to open "${page.id}"`, error);
        toast.add({ title: 'Error', description: 'The plugin could not be opened.', color: 'error' });
    }
}

function onRowPointerDown(event: PointerEvent, page: RegisteredSidebarPage): void {
    if (isMobile.value || (event.target instanceof Element && event.target.closest('.plugin-library-pin'))) return;
    const row = event.currentTarget as HTMLElement;
    const art = row.querySelector<HTMLElement>('[data-library-art]');
    if (art) startLibraryRailDrag(event, railPageKey(page.id), art);
}

/** Navigation entry counts of running portable plugins, for the multi-section hint. */
const activations = shallowRef<ReadonlyMap<string, { view?: { navigation?: readonly unknown[] } | null }> | null>(null);
onMounted(async () => {
    const { usePortableActivations } = await import('~/composables/plugins/portable-client-runtime');
    activations.value = usePortableActivations();
});
function sectionCount(page: RegisteredSidebarPage): number {
    return page.pluginId ? activations.value?.get(page.pluginId)?.view?.navigation?.length ?? 0 : 0;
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
.side-nav-content-header {
    min-height: 56px;
    flex-shrink: 0;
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
.plugin-library-row {
    display: flex;
    align-items: center;
    min-height: 44px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    user-select: none;
}
.plugin-library-row:hover,
.plugin-library-row:focus-within {
    background: var(--md-surface-hover);
}
.plugin-library-row.is-current {
    background: var(--md-surface-variant);
}
.plugin-library-launch {
    display: flex;
    flex: 1;
    align-self: stretch;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 6px 4px 6px 7px;
    border-radius: inherit;
    font-size: 13px;
    font-weight: 400;
    line-height: 1.3;
    text-align: left;
}
.plugin-library-art {
    display: inline-grid;
    flex: none;
    place-items: center;
    width: 28px;
    height: 28px;
    color: var(--md-on-surface);
}
.plugin-library-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
}
.plugin-library-sections {
    display: inline-flex;
    margin-left: auto;
    color: var(--md-on-surface-variant);
}
/* A square button: the hit area and the hover/focus surface are the same box. */
.plugin-library-pin {
    --plugin-library-pin-size: 32px;
    display: grid;
    flex: 0 0 var(--plugin-library-pin-size);
    place-items: center;
    align-self: center;
    box-sizing: border-box;
    width: var(--plugin-library-pin-size);
    height: var(--plugin-library-pin-size);
    min-width: 0;
    min-height: 0;
    margin: 0 4px 0 0;
    padding: 0;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-on-surface-variant);
    opacity: 0;
}
.plugin-library-pin:hover {
    background: var(--md-surface-active, var(--md-surface-hover));
}
.plugin-library-pin[aria-pressed='true'] {
    color: var(--md-primary);
}
.plugin-library-pin[aria-pressed='true'],
.plugin-library-row:hover .plugin-library-pin,
.plugin-library-row:focus-within .plugin-library-pin {
    opacity: 1;
}
.plugin-library-launch:focus-visible,
.plugin-library-pin:focus-visible,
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
@media (pointer: coarse) {
    /* 44px on screen, after the interface zoom from main.css. */
    .plugin-library-pin {
        --plugin-library-pin-size: calc(44px / var(--app-ui-zoom, 1));
        opacity: 1;
    }
}
</style>
