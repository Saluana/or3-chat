<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Category, Choice } from '~~/shared/workspace-templates/schema';
import { groupTemplateTools } from './template-inventory';

// Plugins and their tools are picked together: each plugin row holds its tools,
// and tools nobody owns sit in one "Built-in tools" group.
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
const expanded = ref(new Set<string>());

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
const needle = computed(() => search.value.trim().toLowerCase());
function matches(item: Choice) {
    return (item.label + ' ' + item.description).toLowerCase().includes(needle.value);
}
const visible = computed(() =>
    groups.value.flatMap((group) => {
        const key = group.plugin?.id ?? 'built-in';
        const self = group.plugin ? matches(group.plugin) : 'built-in tools'.includes(needle.value);
        const shown = needle.value && !self ? group.tools.filter(matches) : group.tools;
        if (needle.value && !self && !shown.length) return [];
        return [{ ...group, key, shown, open: (!!needle.value && !self) || expanded.value.has(key) }];
    }),
);
const missing = computed(() => props.unavailable.filter((item) => plugins.value.includes(item.id) && (!needle.value || matches(item))));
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
    return `${n} ${n === 1 ? 'plugin' : 'plugins'} · ${included} ${included === 1 ? 'tool' : 'tools'} selected`;
});
</script>
<template>
    <div class="flex flex-col gap-5">
        <UInput
            v-model="search"
            icon="i-lucide-search"
            placeholder="Search plugins and tools"
            aria-label="Search plugins and tools"
        />
        <div class="dashboard-list" role="group" aria-label="Plugins & tools">
            <div v-for="item in missing" :key="item.id" class="tool-group">
                <label class="tool-row">
                    <UCheckbox
                        :ui="{ base: 'app-modal-row-target' }"
                        model-value
                        class="mt-0.5"
                        @update:model-value="togglePlugin(item.id)"
                    />
                    <span class="dashboard-list-text">
                        <span class="dashboard-list-label">{{ item.label }}</span>
                        <span class="flex items-center gap-1.5 text-[13px] text-warning">
                            <UIcon name="i-lucide-triangle-alert" class="size-3.5 shrink-0" aria-hidden="true" />
                            No longer installed on this site
                        </span>
                    </span>
                </label>
            </div>
            <div v-for="group in visible" :key="group.key" class="tool-group">
                <div class="flex items-start">
                    <label class="tool-row min-w-0 flex-1">
                        <UCheckbox
                            :ui="{ base: 'app-modal-row-target' }"
                            v-if="group.plugin"
                            :model-value="plugins.includes(group.plugin.id)"
                            class="mt-0.5"
                            @update:model-value="togglePlugin(group.plugin.id)"
                        />
                        <UCheckbox
                            :ui="{ base: 'app-modal-row-target' }"
                            v-else
                            :model-value="groupState(group.tools)"
                            class="mt-0.5"
                            @update:model-value="toggleGroup(group.tools)"
                        />
                        <span class="dashboard-list-text">
                            <span class="dashboard-list-label">{{ group.label }}</span>
                            <span v-if="group.plugin?.description" class="dashboard-list-description tool-clamp">
                                {{ group.plugin.description }}
                            </span>
                            <span v-else-if="!group.plugin" class="dashboard-list-description">
                                Actions that come with every workspace.
                            </span>
                        </span>
                    </label>
                    <UButton
                        v-if="group.tools.length"
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        trailing-icon="i-lucide-chevron-down"
                        class="tool-disclosure"
                        :class="{ 'tool-disclosure--open': group.open }"
                        :aria-expanded="group.open"
                        :aria-controls="'tools-' + group.key"
                        :aria-label="toolCount(group.tools) + ' in ' + group.label"
                        @click="toggleOpen(group.key)"
                    >
                        {{ toolCount(group.tools) }}
                    </UButton>
                    <span
                        v-else-if="group.plugin && !plugins.includes(group.plugin.id) && owned(group.plugin.id).length"
                        class="tool-disclosure px-2.5 text-[13px] text-muted"
                    >
                        {{ owned(group.plugin.id).length }} {{ owned(group.plugin.id).length === 1 ? 'tool' : 'tools' }}
                    </span>
                </div>
                <ul v-if="group.open" :id="'tools-' + group.key" class="tool-list" :aria-label="group.label + ' tools'">
                    <li v-for="tool in group.shown" :key="tool.id">
                        <label class="tool-row tool-row--nested">
                            <UCheckbox
                                :ui="{ base: 'app-modal-row-target' }"
                                :model-value="tools.includes(tool.id)"
                                class="mt-0.5"
                                @update:model-value="toggleTool(tool.id)"
                            />
                            <span class="dashboard-list-text">
                                <span class="text-sm font-medium">{{ tool.label }}</span>
                                <span v-if="tool.description" class="tool-clamp text-[13px] text-muted">{{ tool.description }}</span>
                            </span>
                        </label>
                    </li>
                </ul>
            </div>
            <div v-if="!visible.length && !missing.length" class="flex flex-col items-center gap-1 px-6 py-10 text-center">
                <UIcon name="i-lucide-search-x" class="size-6 text-muted" aria-hidden="true" />
                <p class="text-sm font-medium">{{ needle ? 'No matching items.' : 'No plugins or tools in this workspace yet.' }}</p>
                <p v-if="needle" class="text-[13px] text-muted">Try a different search term.</p>
            </div>
        </div>
        <footer
            class="sticky bottom-0 z-10 -mx-1 flex items-center justify-between gap-3 border-t border-default bg-(--md-surface) px-1 py-4"
        >
            <span class="text-sm text-muted" aria-live="polite">{{ total }}</span>
            <UButton @click="emit('done')">Done</UButton>
        </footer>
    </div>
</template>

<style scoped>
.tool-group + .tool-group {
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.tool-row {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    min-height: 60px;
    padding: 14px 18px;
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.tool-row:hover {
    background: var(--md-surface-hover);
}

.tool-disclosure {
    flex-shrink: 0;
    align-self: center;
    margin-inline-end: 10px;
    white-space: nowrap;
}

.tool-disclosure :deep([data-slot='trailingIcon']) {
    transition: transform var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.tool-disclosure--open :deep([data-slot='trailingIcon']) {
    transform: rotate(180deg);
}

/* Nested tools sit under the plugin's text, on a quieter surface. */
.tool-list {
    padding-block: 4px;
    background: var(--md-surface-container-low, var(--ui-bg-muted));
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.tool-row--nested {
    gap: 12px;
    min-height: 0;
    padding: 10px 18px 10px 52px;
}

/* Tool descriptions are long and machine-written; two lines is enough to tell them apart. */
.tool-clamp {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
}

@media (max-width: 639px) {
    .tool-row {
        gap: 12px;
        padding-inline: 14px;
    }

    .tool-row--nested {
        min-height: 44px;
        padding-inline: 44px 14px;
    }

    .tool-disclosure {
        margin-inline-end: 6px;
    }
}
</style>
