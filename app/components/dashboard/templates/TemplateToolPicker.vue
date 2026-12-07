<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Category, Choice } from '~~/shared/workspace-templates/schema';
import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORIES, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';
import AppIcon from '~/components/ui/AppIcon.vue';
import { sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import type { TemplatePluginOptions } from './template-drafts';
import { groupTemplateTools } from './template-inventory';
import TemplatePickerSearch from './TemplatePickerSearch.vue';

const props = defineProps<{
    catalogs: Record<Category, Choice[]>;
    plugins: string[];
    tools: string[];
    toolOwners: ReadonlyMap<string, string | undefined>;
    unavailable: Choice[];
    details: Array<{ id: string; canBeOptional: boolean }>;
}>();
const options = defineModel<TemplatePluginOptions>('options', { required: true });
const emit = defineEmits<{ change: [category: 'plugins' | 'tools', ids: string[]]; done: [] }>();
const initialPlugins = [...props.plugins];
const initialTools = [...props.tools];
const initialOptions = options.value;
const plugins = ref(initialPlugins);
const tools = ref(initialTools);
watch(plugins, (ids) => emit('change', 'plugins', ids), { flush: 'sync' });
watch(tools, (ids) => emit('change', 'tools', ids), { flush: 'sync' });

const search = ref('');
const order = ref('az');
const category = ref('all');
const expanded = ref(new Set<string>());
const searchExpansion = ref(new Map<string, boolean>());
const pluginPages = computed(() => new Map(sidebarPluginPages.value.map((page) => [page.pluginId, page])));
const selectedPlugins = computed(() => new Set(plugins.value));
const selectedTools = computed(() => new Set(tools.value));

const groups = computed(() =>
    groupTemplateTools(
        props.catalogs,
        { appearance: [], connectors: [], prompts: [], tools: [], plugins: props.catalogs.plugins.map(({ id }) => id) },
        props.toolOwners,
    ),
);
const builtInId = 'built-in';
const items = computed(() => [
    ...groups.value.map((group) => {
        const plugin = group.plugin;
        const page = plugin && pluginPages.value.get(plugin.id);
        return {
            id: plugin?.id ?? builtInId,
            label: group.label,
            description: plugin ? plugin.description : 'Appearance, document editing, and workspace navigation',
            category: plugin ? normalizePluginLibraryCategory(page?.libraryCategory) ?? 'other' : builtInId,
            icon: page?.icon || (plugin ? 'i-lucide-puzzle' : 'i-lucide-box'),
            image: page?.image,
            plugin,
            tools: group.tools,
            missing: false,
        };
    }),
    ...props.unavailable.filter((item) => selectedPlugins.value.has(item.id)).map((item) => ({
        id: item.id,
        label: item.label,
        description: 'No longer available in this workspace',
        category: 'other',
        icon: 'i-lucide-triangle-alert',
        image: undefined,
        plugin: item,
        tools: [],
        missing: true,
    })),
]);
type Item = (typeof items.value)[number];

const filters = computed(() => {
    const categories = new Set(items.value.map((item) => item.category));
    return [
        { id: 'all', label: 'All' },
        ...(categories.has(builtInId) ? [{ id: builtInId, label: 'Built-in' }] : []),
        ...PLUGIN_LIBRARY_CATEGORIES.filter((id) => categories.has(id)).map((id) => ({
            id,
            label: PLUGIN_LIBRARY_CATEGORY_LABELS[id],
        })),
    ];
});
const activeCategory = computed(() => filters.value.some(({ id }) => id === category.value) ? category.value : 'all');
const needle = computed(() => search.value.trim().toLocaleLowerCase());
const filtered = computed(() => !!needle.value || activeCategory.value !== 'all');
watch(needle, () => searchExpansion.value.clear());
function matches(item: { label: string; description?: string }) {
    return `${item.label} ${item.description ?? ''}`.toLocaleLowerCase().includes(needle.value);
}
function compare(a: Pick<Choice, 'id' | 'label'>, b: Pick<Choice, 'id' | 'label'>, selected: Set<string>) {
    const priority = order.value === 'selected' ? Number(selected.has(b.id)) - Number(selected.has(a.id)) : 0;
    return priority || (order.value === 'za' ? -1 : 1) * a.label.localeCompare(b.label);
}
const sections = computed(() => {
    const visible = items.value.filter((item) =>
        (activeCategory.value === 'all' || activeCategory.value === item.category)
        && (matches(item) || item.tools.some(matches)),
    ).sort((a, b) => compare(a, b, selectedPlugins.value));
    return [
        { id: builtInId, label: 'Built-in', items: visible.filter((item) => !item.plugin) },
        { id: 'plugins', label: 'Plugins', items: visible.filter((item) => item.plugin) },
    ].filter((section) => section.items.length);
});

function shownTools(item: Item) {
    return needle.value && !matches(item) ? item.tools.filter(matches) : item.tools;
}
function selectVisible(on: boolean) {
    if (!on && !filtered.value) {
        plugins.value = [];
        tools.value = [];
        return;
    }

    const nextPlugins = new Set(plugins.value);
    const nextTools = new Set(tools.value);
    for (const { items } of sections.value) {
        for (const item of items) {
            if (on && item.missing) continue;
            const matchingTools = shownTools(item);
            if (item.plugin) {
                if (on) nextPlugins.add(item.id);
                else if (matchingTools.length === item.tools.length) nextPlugins.delete(item.id);
            }
            for (const { id } of matchingTools) {
                if (on) nextTools.add(id);
                else nextTools.delete(id);
            }
        }
    }
    plugins.value = [...nextPlugins];
    tools.value = [...nextTools];
}
function isOpen(item: Item) {
    if (needle.value) return searchExpansion.value.get(item.id) ?? (!matches(item) || expanded.value.has(item.id));
    return expanded.value.has(item.id);
}
function toggleOpen(item: Item) {
    if (needle.value) searchExpansion.value.set(item.id, !isOpen(item));
    else if (!expanded.value.delete(item.id)) expanded.value.add(item.id);
}

function togglePlugin(item: Item) {
    if (selectedPlugins.value.has(item.id)) {
        plugins.value = plugins.value.filter((id) => id !== item.id);
        return;
    }
    plugins.value = [...plugins.value, item.id];
    if (!item.tools.some((tool) => selectedTools.value.has(tool.id)))
        tools.value = [...tools.value, ...item.tools.map(({ id }) => id)];
}
const optionalPlugins = computed(() => new Set(props.details.filter(({ canBeOptional }) => canBeOptional).map(({ id }) => id)));
const levels = [{ label: 'Required', value: 'required' }, { label: 'Optional', value: 'optional' }];
function setOptional(id: string, optional: boolean) {
    const others = options.value.optional.filter((key) => key !== id);
    options.value = { ...options.value, optional: optional ? [...others, id] : others };
}
function setDescription(id: string, text: string) {
    const { [id]: _, ...others } = options.value.descriptions;
    options.value = { ...options.value, descriptions: text ? { ...others, [id]: text } : others };
}
function toggleTool(id: string) {
    tools.value = selectedTools.value.has(id) ? tools.value.filter((key) => key !== id) : [...tools.value, id];
}
function activeToolCount(item: Item) {
    if (item.plugin && !selectedPlugins.value.has(item.id)) return 0;
    return item.tools.filter(({ id }) => selectedTools.value.has(id)).length;
}
function groupState(item: Item) {
    const count = activeToolCount(item);
    return count === item.tools.length ? true : count ? 'indeterminate' : false;
}
function toggleGroup(item: Item) {
    const ids = new Set(item.tools.map(({ id }) => id));
    tools.value = groupState(item) === true
        ? tools.value.filter((id) => !ids.has(id))
        : [...new Set([...tools.value, ...ids])];
}
function changed(initial: string[], current: Set<string>) {
    return initial.length !== current.size || initial.some((id) => !current.has(id));
}
const hasChanges = computed(() => changed(initialPlugins, selectedPlugins.value) || changed(initialTools, selectedTools.value)
    || options.value !== initialOptions && JSON.stringify(options.value) !== JSON.stringify(initialOptions));
function reset() {
    plugins.value = initialPlugins;
    tools.value = initialTools;
    options.value = initialOptions;
}
const total = computed(() => {
    const pluginCount = plugins.value.length;
    const toolCount = items.value.reduce((sum, item) => sum + activeToolCount(item), 0);
    const counts = [
        pluginCount ? `${pluginCount} ${pluginCount === 1 ? 'plugin' : 'plugins'}` : '',
        toolCount ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : '',
    ].filter(Boolean);
    return counts.length ? counts.join(' · ') + ' selected' : 'Nothing selected';
});
</script>

<template>
    <div class="tool-picker flex min-h-0 flex-1 flex-col">
        <div class="shrink-0 space-y-3 pb-5">
            <p v-if="optionalPlugins.size" class="text-sm text-pretty text-muted">
                Required plugins are turned on when someone can use them. Optional plugins wait for them to choose. Your descriptions appear on the template page.
            </p>
            <TemplatePickerSearch
                v-model:search="search"
                v-model:order="order"
                label="Search plugins and tools"
            />
            <div class="flex flex-wrap items-center justify-end gap-2">
                <nav v-if="catalogs.plugins.length" aria-label="Plugin and tool categories" class="picker-filters min-w-0 flex-1 basis-full sm:basis-0">
                    <UButton
                        v-for="filter in filters"
                        :key="filter.id"
                        :label="filter.label"
                        :aria-pressed="activeCategory === filter.id"
                        color="neutral"
                        :variant="activeCategory === filter.id ? 'soft' : 'ghost'"
                        size="sm"
                        class="shrink-0 whitespace-nowrap rounded-full"
                        @click="category = filter.id"
                    />
                </nav>
                <div v-if="sections.length" class="flex shrink-0 items-center gap-1">
                    <USeparator
                        v-if="catalogs.plugins.length"
                        orientation="vertical"
                        aria-hidden="true"
                        class="mx-1 hidden h-4 sm:block"
                    />
                    <UButton size="xs" color="neutral" variant="ghost" @click="selectVisible(true)">
                        {{ filtered ? 'Select results' : 'Select all' }}
                    </UButton>
                    <UButton size="xs" color="neutral" variant="ghost" @click="selectVisible(false)">
                        {{ filtered ? 'Clear results' : 'Clear all' }}
                    </UButton>
                </div>
            </div>
        </div>

        <div class="picker-body min-h-0 flex-1 overflow-y-auto overscroll-contain pb-5">
            <section v-for="section in sections" :key="section.id" class="mb-5 last:mb-0" :aria-label="section.label">
                <h3 class="mb-2 text-xs font-medium tracking-wide text-muted uppercase">{{ section.label }}</h3>
                <ul class="picker-card divide-y divide-default overflow-hidden rounded-xl border border-default">
                    <li v-for="item in section.items" :key="item.id">
                        <div class="picker-row">
                            <span class="picker-icon" aria-hidden="true">
                                <AppIcon :icon="item.icon" :image="item.image" class="size-4" />
                            </span>
                            <div class="min-w-0 flex-1">
                                <div class="text-sm font-medium text-highlighted">{{ item.label }}</div>
                                <div v-if="item.description" class="truncate text-xs text-muted" :title="item.description">{{ item.description }}</div>
                            </div>
                            <span v-if="item.tools.length > 1" class="picker-count">
                                {{ activeToolCount(item) }} of {{ item.tools.length }}
                            </span>
                            <USwitch
                                v-if="item.plugin && !item.missing"
                                :ui="{ base: 'picker-switch' }"
                                size="sm"
                                :model-value="selectedPlugins.has(item.id)"
                                :aria-label="item.label"
                                @update:model-value="togglePlugin(item)"
                            />
                            <UButton
                                v-else-if="item.missing"
                                color="neutral"
                                size="xs"
                                variant="ghost"
                                :aria-label="'Remove ' + item.label"
                                @click="togglePlugin(item)"
                            >Remove</UButton>
                            <UCheckbox
                                v-else
                                :ui="{ base: 'app-modal-row-target', indicator: 'picker-checkbox-fill' }"
                                :model-value="groupState(item)"
                                :aria-label="item.label"
                                @update:model-value="toggleGroup(item)"
                            />
                            <UButton
                                v-if="item.tools.length > 1"
                                color="neutral"
                                variant="ghost"
                                size="sm"
                                square
                                icon="i-lucide-chevron-down"
                                class="picker-disclosure"
                                :class="{ 'picker-disclosure-open': isOpen(item) }"
                                :aria-label="'Tools in ' + item.label"
                                :aria-expanded="isOpen(item)"
                                :aria-controls="isOpen(item) ? 'tools-' + item.id : undefined"
                                @click="toggleOpen(item)"
                            />
                        </div>
                        <div v-if="item.plugin && !item.missing && selectedPlugins.has(item.id)" class="picker-options">
                            <USelect
                                v-if="optionalPlugins.has(item.id)"
                                :model-value="options.optional.includes(item.id) ? 'optional' : 'required'"
                                :items="levels"
                                size="sm"
                                class="w-28 shrink-0"
                                :aria-label="item.label + ' is required or optional'"
                                @update:model-value="setOptional(item.id, $event === 'optional')"
                            />
                            <UInput
                                :model-value="options.descriptions[item.id] ?? ''"
                                :placeholder="item.description || 'What it adds to this workspace'"
                                :maxlength="160"
                                size="sm"
                                class="min-w-0 flex-1 basis-48"
                                :aria-label="'What ' + item.label + ' adds'"
                                @update:model-value="setDescription(item.id, String($event))"
                            />
                        </div>
                        <ul
                            v-if="item.tools.length > 1 && isOpen(item)"
                            :id="'tools-' + item.id"
                            :aria-label="item.label + ' contents'"
                            class="picker-tray"
                        >
                            <li v-for="tool in [...shownTools(item)].sort((a, b) => compare(a, b, selectedTools))" :key="tool.id">
                                <label class="picker-tool-row" :title="tool.description">
                                    <span class="min-w-0 text-sm">{{ tool.label }}</span>
                                    <UCheckbox
                                        :ui="{ base: 'app-modal-row-target', indicator: 'picker-checkbox-fill' }"
                                        :model-value="selectedTools.has(tool.id)"
                                        :disabled="!!item.plugin && !selectedPlugins.has(item.id)"
                                        :aria-label="tool.label"
                                        @update:model-value="toggleTool(tool.id)"
                                    />
                                </label>
                            </li>
                        </ul>
                    </li>
                </ul>
            </section>
            <div v-if="!sections.length" class="rounded-xl border border-default px-4 py-5 text-sm text-muted">
                {{ needle ? 'No matching plugins or tools.' : 'No plugins or tools in this workspace yet.' }}
                <UButton v-if="needle" color="neutral" variant="link" size="sm" @click="search = ''">Clear search</UButton>
            </div>
        </div>

        <footer class="picker-footer flex shrink-0 items-center justify-between gap-3 border-t border-default py-3">
            <div class="flex flex-wrap items-center gap-x-2">
                <span class="text-sm text-muted" aria-live="polite">{{ total }}</span>
                <UButton v-if="hasChanges" color="neutral" variant="ghost" size="xs" @click="reset">Reset</UButton>
            </div>
            <UButton class="shrink-0" @click="emit('done')">Done</UButton>
        </footer>
    </div>
</template>

<style scoped>
.tool-picker {
    --picker-control-active: color-mix(in srgb, var(--md-on-surface) 86%, var(--md-surface));
}

:deep(.picker-switch[data-state='checked']),
:deep(.picker-checkbox-fill) {
    background: var(--picker-control-active);
    color: var(--md-surface);
}

:deep(.picker-switch[data-state='unchecked']) {
    background: var(--md-surface-container-high);
    box-shadow: inset 0 0 0 1px var(--md-border-color);
}

.picker-filters {
    display: flex;
    gap: 4px;
    overflow-x: auto;
    scrollbar-width: thin;
    padding: 3px 2px 5px;
}

.picker-body {
    scrollbar-gutter: stable;
}

.picker-card,
.picker-footer {
    background: var(--md-surface);
}

.picker-row,
.picker-tool-row {
    display: flex;
    align-items: center;
    gap: 10px;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.picker-row {
    min-height: 56px;
    padding: 8px 12px;
}

.picker-row:hover,
.picker-tool-row:hover {
    background: var(--md-surface-hover);
}

.picker-options {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 0 12px 12px 54px;
}

@container (max-width: 519px) {
    .picker-options {
        padding-inline-start: 12px;
    }
}

.picker-icon {
    display: grid;
    flex: none;
    width: 32px;
    height: 32px;
    place-items: center;
    border: 1px solid var(--md-border-color);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: var(--md-surface-container-low);
    color: var(--md-on-surface-variant);
}

.picker-count {
    flex: none;
    min-width: 8ch;
    border-radius: 999px;
    padding: 2px 6px;
    background: var(--md-surface-container-low);
    color: var(--md-on-surface-variant);
    font-size: 12px;
    text-align: center;
    font-variant-numeric: tabular-nums;
}

.picker-disclosure {
    flex: none;
}

.picker-disclosure :deep([data-slot='leadingIcon']) {
    transition: transform var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.picker-disclosure-open :deep([data-slot='leadingIcon']) {
    transform: rotate(180deg);
}

.picker-tray {
    display: grid;
    gap: 2px 10px;
    border-top: 1px solid var(--md-border-color);
    background: var(--md-surface-container-low);
    padding: 8px;
}

.picker-tool-row {
    justify-content: space-between;
    min-height: 44px;
    padding: 6px 8px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    cursor: pointer;
}

@container (min-width: 520px) {
    .picker-tray {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}
</style>
