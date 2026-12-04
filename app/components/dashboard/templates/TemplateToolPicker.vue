<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Category, Choice } from '~~/shared/workspace-templates/schema';
import PluginLibraryBrowser from '~/components/plugins/PluginLibraryBrowser.vue';
import { sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import { isMobile } from '~/state/global';
import { groupTemplateTools } from './template-inventory';

// The plugin library, with a checkbox per plugin and its tools nested under it.
// Rows come from the template catalog, so plugins without a sidebar page, tools
// nobody owns ("Built-in tools") and selections no longer installed appear too.
const props = defineProps<{
    catalogs: Record<Category, Choice[]>;
    plugins: string[];
    tools: string[];
    toolOwners: ReadonlyMap<string, string | undefined>;
    /** Selected plugins that are no longer installed, with their last known names. */
    unavailable: Choice[];
}>();
const emit = defineEmits<{ change: [category: 'plugins' | 'tools', ids: string[]]; done: [] }>();
const plugins = ref([...props.plugins]);
const tools = ref([...props.tools]);
watch(plugins, (ids) => emit('change', 'plugins', ids), { flush: 'sync' });
watch(tools, (ids) => emit('change', 'tools', ids), { flush: 'sync' });
const search = ref('');
const category = ref('all');
const expanded = ref(new Set<string>());
const builtIn = [{ id: 'built-in', label: 'Built-in tools', icon: 'i-lucide-box' }];

const groups = computed(() =>
    groupTemplateTools(
        props.catalogs,
        { ...Object.fromEntries(Object.keys(props.catalogs).map((key) => [key, []])), plugins: plugins.value, tools: tools.value } as Record<Category, string[]>,
        props.toolOwners,
    ),
);
function owned(pluginId: string) {
    return props.catalogs.tools.filter((tool) => props.toolOwners.get(tool.id) === pluginId);
}
/** Library categories come from the plugins' sidebar pages; others sort under Other. */
const libraryCategories = computed(() => new Map(sidebarPluginPages.value.map((page) => [page.pluginId, page.libraryCategory])));
const items = computed(() => [
    ...props.unavailable.filter((item) => plugins.value.includes(item.id)).map((item) => ({
        id: 'missing:' + item.id, label: item.label, description: '', rank: -1, plugin: item, tools: [] as Choice[], missing: true,
    })),
    ...groups.value.map((group) => ({
        id: group.plugin?.id ?? 'built-in',
        label: group.label,
        description: group.plugin ? group.plugin.description : 'Actions that come with every workspace.',
        category: group.plugin ? libraryCategories.value.get(group.plugin.id) : 'built-in',
        rank: group.plugin ? 0 : 1,
        keywords: [...group.tools, ...(group.plugin ? owned(group.plugin.id) : [])].map((tool) => tool.label + ' ' + tool.description).join(' '),
        plugin: group.plugin,
        tools: group.tools,
        missing: false,
    })),
]);
type Item = (typeof items.value)[number];
const needle = computed(() => search.value.trim().toLowerCase());
function matches(item: { label: string; description?: string }) {
    return (item.label + ' ' + (item.description ?? '')).toLowerCase().includes(needle.value);
}
/** A search that matches only some tools opens the group to just those tools. */
function shown(item: Item) {
    return needle.value && !matches(item) ? item.tools.filter(matches) : item.tools;
}
function isOpen(item: Item) {
    return (!!needle.value && !matches(item)) || expanded.value.has(item.id);
}
function toggleOpen(key: string) {
    const next = new Set(expanded.value);
    if (!next.delete(key)) next.add(key);
    expanded.value = next;
}
function togglePlugin(id: string) {
    if (plugins.value.includes(id)) {
        plugins.value = plugins.value.filter((key) => key !== id);
        return;
    }
    plugins.value = [...plugins.value, id];
    // Turning a plugin on with none of its tools picked brings its tools along.
    const ids = owned(id).map((tool) => tool.id);
    if (!ids.some((tool) => tools.value.includes(tool))) tools.value = [...tools.value, ...ids];
}
function toggleTool(id: string) {
    tools.value = tools.value.includes(id) ? tools.value.filter((key) => key !== id) : [...tools.value, id];
}
function chosenCount(list: Choice[]) {
    return list.filter((tool) => tools.value.includes(tool.id)).length;
}
function groupState(list: Choice[]) {
    const n = chosenCount(list);
    return n === list.length ? true : n ? 'indeterminate' : false;
}
function toggleGroup(list: Choice[]) {
    const ids = new Set(list.map((tool) => tool.id));
    tools.value = groupState(list) === true
        ? tools.value.filter((id) => !ids.has(id))
        : [...new Set([...tools.value, ...ids])];
}
function toolCount(list: Choice[]) {
    const n = chosenCount(list);
    const word = list.length === 1 ? 'tool' : 'tools';
    return n === list.length ? `${n} ${word}` : `${n} of ${list.length} ${word}`;
}
const total = computed(() => {
    const n = plugins.value.length;
    const included = groups.value.reduce((sum, group) => sum + chosenCount(group.tools), 0);
    return `${n} ${n === 1 ? 'plugin' : 'plugins'} · ${included} ${included === 1 ? 'tool' : 'tools'}`;
});
</script>
<template>
    <div class="tool-picker flex flex-col">
        <PluginLibraryBrowser
            v-model:query="search"
            v-model:category="category"
            :items="items"
            title="Plugins & tools"
            category-label="Plugin and tool category"
            :compact="isMobile"
            :extra-categories="builtIn"
            empty-text="No plugins or tools in this workspace yet."
            no-match-text="No matching items."
        >
            <template #search>
                <UInput
                    v-model="search"
                    icon="i-lucide-search"
                    placeholder="Search plugins and tools"
                    aria-label="Search plugins and tools"
                    class="mb-3 w-full"
                />
            </template>
            <template #row="{ item }">
                <li class="tool-group">
                    <label v-if="item.missing" class="tool-row">
                        <UCheckbox
                            :ui="{ base: 'app-modal-row-target' }"
                            class="mt-0.5"
                            model-value
                            :aria-label="item.label"
                            @update:model-value="togglePlugin(item.plugin!.id)"
                        />
                        <span class="dashboard-list-text">
                            <span class="tool-name">{{ item.label }}</span>
                            <span class="flex items-center gap-1.5 text-[13px] text-muted">
                                <UIcon name="i-lucide-triangle-alert" class="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                                Not installed here · Uncheck to remove
                            </span>
                        </span>
                    </label>
                    <div v-else class="flex items-center">
                        <label class="tool-row min-w-0 flex-1" :title="item.description">
                            <UCheckbox
                                v-if="item.plugin"
                                :ui="{ base: 'app-modal-row-target' }"
                                class="mt-0.5"
                                :model-value="plugins.includes(item.plugin.id)"
                                @update:model-value="togglePlugin(item.plugin.id)"
                            />
                            <UCheckbox
                                v-else
                                :ui="{ base: 'app-modal-row-target' }"
                                class="mt-0.5"
                                :model-value="groupState(item.tools)"
                                @update:model-value="toggleGroup(item.tools)"
                            />
                            <span class="tool-name">{{ item.label }}</span>
                        </label>
                        <UButton
                            v-if="item.tools.length"
                            size="sm"
                            color="neutral"
                            variant="ghost"
                            trailing-icon="i-lucide-chevron-down"
                            class="tool-disclosure"
                            :class="{ 'tool-disclosure--open': isOpen(item) }"
                            :aria-expanded="isOpen(item)"
                            :aria-controls="'tools-' + item.id"
                            :aria-label="toolCount(item.tools) + ' in ' + item.label"
                            @click="toggleOpen(item.id)"
                        >
                            {{ toolCount(item.tools) }}
                        </UButton>
                        <span
                            v-else-if="item.plugin && owned(item.plugin.id).length"
                            class="tool-disclosure px-2.5 text-[13px] text-muted"
                        >
                            {{ owned(item.plugin.id).length }} {{ owned(item.plugin.id).length === 1 ? 'tool' : 'tools' }}
                        </span>
                    </div>
                    <ul v-if="isOpen(item)" :id="'tools-' + item.id" class="tool-list" :aria-label="item.label + ' tools'">
                        <li v-for="tool in shown(item)" :key="tool.id">
                            <label class="tool-row tool-row--nested" :title="tool.description">
                                <UCheckbox
                                    :ui="{ base: 'app-modal-row-target' }"
                                    class="mt-0.5"
                                    :model-value="tools.includes(tool.id)"
                                    @update:model-value="toggleTool(tool.id)"
                                />
                                <span class="min-w-0 text-sm">{{ tool.label }}</span>
                            </label>
                        </li>
                    </ul>
                </li>
            </template>
        </PluginLibraryBrowser>
        <footer
            class="sticky bottom-0 z-10 -mx-1 mt-4 flex items-center justify-between gap-3 border-t border-default bg-(--md-surface) px-1 py-4"
        >
            <span class="text-sm text-muted" aria-live="polite">{{ total }}</span>
            <UButton @click="emit('done')">Done</UButton>
        </footer>
    </div>
</template>

<style scoped>
/* The dashboard aligns the menu with the search field instead of the sidebar's inset. */
.tool-picker :deep(.plugin-library-select) {
    padding-inline: 0;
}

.tool-picker :deep(.plugin-library-select > button) {
    width: 100%;
}

.tool-picker :deep(.plugin-library-list) {
    padding-block: 0;
}

.tool-group + .tool-group {
    border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-border-color);
}

.tool-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-height: 48px;
    padding: 8px 10px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.tool-row:hover {
    background: var(--md-surface-hover);
}

.tool-name {
    min-width: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--md-on-surface);
}

.tool-disclosure {
    flex-shrink: 0;
    white-space: nowrap;
    color: var(--md-on-surface-variant);
}

.tool-disclosure :deep([data-slot='trailingIcon']) {
    transition: transform var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.tool-disclosure--open :deep([data-slot='trailingIcon']) {
    transform: rotate(180deg);
}

.tool-list {
    padding-bottom: 6px;
}

/* Tools sit under their plugin's name. */
.tool-row--nested {
    min-height: 40px;
    padding: 6px 10px 6px 38px;
}

@media (pointer: coarse) {
    .tool-row--nested {
        min-height: 44px;
    }
}
</style>
