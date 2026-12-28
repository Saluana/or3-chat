<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { replaceToolFilters, toolFilters } from '~/composables/agents/cloud/toolFilters';
import { clientSpec, toolLabel } from '~/composables/agents/cloud/agentTools';
import { toolRegistryState } from '~/utils/chat/tool-registry-store';
import { sameSpec, type ToolSpec, type ToolGrant } from '~~/shared/mcp/agent-tools';

const props = defineProps<{ agentId: string; open: boolean }>();
const emit = defineEmits<{ count: [count: number | undefined] }>();
const cloud = useCloudAgents();
const grants = shallowRef<ToolGrant[]>([]);
const server = shallowRef<ToolSpec[]>([]);
const initial = props.open ? toolFilters(location.hash) : undefined;
const query = ref(initial?.id === props.agentId ? initial.query : '');
const enabledOnly = ref(initial?.id === props.agentId && initial.enabledOnly);
const searchIcon = useIcon('ui.search');
const clearIcon = useIcon('ui.close');
const ready = ref(false);
const list = ref<HTMLElement>();
const pageSize = 12;
const limit = ref(pageSize);
// Keep the initial ordering as permissions change, even when the list is filtered.
const pinned = shallowRef(new Set<string>());
const off = { label: 'Off', value: 'off' };
const choices = [off, { label: 'Ask first', value: 'ask' }, { label: 'Always allow', value: 'allow' }];
const busy = ref(false);
const failed = ref(false);
const rows = computed(() => {
    const tools = new Map(server.value.map(tool => [tool.name, tool]));
    for (const tool of toolRegistryState.tools.values()) {
        const spec = clientSpec(tool);
        if (spec && !tools.has(spec.name)) tools.set(spec.name, spec);
    }
    const approved = new Map(grants.value.map(g => [g.spec.name, g]));
    const names = new Set([...tools.keys(), ...approved.keys()]);
    return [...names].map(name => {
        const grant = approved.get(name);
        const current = tools.get(name);
        const spec = current ?? grant!.spec;
        const ui = toolRegistryState.tools.get(name)?.definition.ui;
        const source = ui?.category || spec.plugin || 'OR3';
        const unavailable = !current || (!!grant && !sameSpec(current, grant.spec));
        return { name, label: toolLabel(name), hint: ui?.descriptionHint || spec.description, spec, source, grant, unavailable };
    }).sort((a, b) => Number(pinned.value.has(b.name)) - Number(pinned.value.has(a.name)) ||
        a.source.localeCompare(b.source) || a.label.localeCompare(b.label));
});
const groups = computed(() => {
    const result = new Map<string, typeof rows.value>();
    const term = query.value.trim().toLowerCase();
    for (const row of rows.value) {
        if (enabledOnly.value && !row.grant) continue;
        if (term && ![row.name, row.label, row.source, row.spec.plugin].join(' ').toLowerCase().includes(term)) continue;
        const group = result.get(row.source) ?? [];
        group.push(row);
        result.set(row.source, group);
    }
    return result;
});
// Keep each source together when exposing more of the list.
const visible = computed(() => {
    let remaining = limit.value;
    const sections = [];
    for (const [source, tools] of groups.value) {
        if (remaining > 0) sections.push({ source, tools: tools.slice(0, remaining) });
        remaining -= tools.length;
    }
    return { sections, more: remaining < 0 };
});

async function load() {
    busy.value = true;
    try {
        const result = await cloud.tools(props.agentId);
        if (!ready.value) pinned.value = new Set(result.grants.map(g => g.spec.name));
        ready.value = true;
        grants.value = result.grants;
        emit('count', result.grants.length);
        server.value = result.server;
        failed.value = false;
    } catch { failed.value = true; emit('count', undefined); }
    finally { busy.value = false; }
}

async function change(mode: string | undefined, row: typeof rows.value[number]) {
    if (mode === (row.grant?.mode ?? 'off') || busy.value || (mode !== 'off' && mode !== 'allow' && mode !== 'ask')) return;
    busy.value = true;
    try {
        await cloud.changeTool(props.agentId, { action: 'set', spec: row.spec, previous: row.grant?.version ?? null, mode });
        await load();
    } catch { failed.value = true; emit('count', undefined); }
    finally { busy.value = false; }
}

watch(() => props.open, open => {
    if (!open) return;
    query.value = '';
    enabledOnly.value = false;
    pinned.value = new Set(grants.value.map(g => g.spec.name));
});
watch([enabledOnly, query, () => props.open], () => {
    limit.value = pageSize;
    list.value?.scrollTo?.(0, 0);
    if (props.open) replaceToolFilters(props.agentId, query.value, enabledOnly.value);
});
onMounted(load);
</script>

<template>
    <section class="cloud-tools flex min-h-0 flex-col gap-4" :aria-busy="busy">
        <div class="flex items-center gap-2">
            <UInput v-model="query" :icon="searchIcon" placeholder="Find a tool" aria-label="Find a tool"
                variant="soft" color="neutral" size="lg" class="min-w-0 flex-1">
                <template v-if="query" #trailing>
                    <UButton :icon="clearIcon" aria-label="Clear search" color="neutral" variant="ghost" @click="query = ''" />
                </template>
            </UInput>
            <UCheckbox v-model="enabledOnly" :ui="{ base: 'app-modal-row-target' }" class="ms-2 mb-0! min-h-11 shrink-0 items-center! py-0!" :disabled="!ready" label="Enabled only" />
        </div>
        <div v-if="open" ref="list" class="scrollbar-hidden -mx-2 min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-2">
            <p v-if="failed" role="alert">Couldn’t confirm tool access. <UButton variant="link" @click="load">Reload tools</UButton></p>
            <div v-else-if="!ready" role="status" aria-label="Loading tools">
                <div class="my-1 h-3 w-16 rounded bg-muted" />
                <div v-for="n in 6" :key="n" class="flex min-h-11 items-center justify-between" aria-hidden="true">
                    <div class="h-3 w-2/5 rounded bg-muted" />
                    <div class="h-3 w-14 rounded bg-muted" />
                </div>
            </div>
            <p v-else-if="!groups.size" role="status" class="py-6 text-center text-sm text-muted">
                {{ query.trim() ? 'No matching tools' : enabledOnly ? 'No tools enabled' : 'No tools available' }}
            </p>
            <template v-else>
                <section v-for="{ source, tools } in visible.sections" :key="source" class="mb-4 last:mb-0">
                    <h3 class="mb-1 text-sm font-semibold wrap-anywhere">{{ source }}</h3>
                    <div class="-mx-2">
                        <USelect v-for="row in tools" :key="row.name" :data-tool="row.name"
                            :aria-label="'Access for ' + row.label" :model-value="row.grant?.mode ?? 'off'" :disabled="busy"
                            :items="row.unavailable ? [off, { label: 'Unavailable', value: row.grant?.mode ?? 'off', disabled: true }] : choices"
                            color="neutral" variant="ghost" class="dashboard-list-row cloud-tools__row"
                            :ui="{
                                value: 'flex min-w-0 flex-1 items-center justify-between gap-3',
                                trailingIcon: 'size-4 text-muted opacity-75 group-hover:opacity-100 group-focus-visible:opacity-100 group-aria-expanded:opacity-100 group-aria-expanded:rotate-180 motion-safe:transition-transform',
                                item: 'min-h-11 px-3',
                                content: 'min-w-0 max-h-[min(28rem,var(--reka-select-content-available-height,75dvh))] w-[calc(var(--reka-select-trigger-width)/var(--app-ui-zoom,1))]',
                            }"
                            :content="{ align: 'end', side: 'top' }" @update:model-value="change($event, row)">
                            <template #default="{ item }">
                                <span class="dashboard-list-label min-w-0 whitespace-normal">{{ row.label }}</span>
                                <span class="dashboard-list-value shrink-0! max-w-none!"
                                    :class="{ 'cloud-tools__enabled': row.grant && !row.unavailable }">{{ item?.label }}</span>
                            </template>
                            <template #content-top>
                                <div class="scrollbars max-h-[30dvh] overflow-auto border-b border-default px-3 py-2 text-sm wrap-anywhere whitespace-normal">
                                    <p v-if="row.unavailable">This tool changed or is unavailable. Choose Off to remove access.</p>
                                    <template v-else>
                                        <p v-if="row.hint && row.hint !== row.label">{{ row.hint }}</p>
                                        <p v-if="row.spec.runtime !== 'server'" class="text-muted">Keep this chat open.</p>
                                        <p class="mt-1 text-muted">Anyone using this connection can run this tool and see results.</p>
                                    </template>
                                </div>
                            </template>
                        </USelect>
                    </div>
                </section>
                <UButton v-if="visible.more" block color="neutral" variant="ghost" @click="limit += pageSize">
                    Show more tools
                </UButton>
            </template>
        </div>
    </section>
</template>

<style scoped>
.cloud-tools { height: clamp(12rem, 100dvh - 14rem, 34rem); }
.cloud-tools :deep(.cloud-tools__row) {
    --dashboard-row-inset: 0.5rem;
    min-height: 2.75rem;
    padding-block: 0.5rem;
    padding-inline-start: var(--dashboard-row-inset);
    padding-inline-end: 2.25rem;
    border-radius: var(--md-border-radius);
    border: 0 !important;
    box-shadow: none !important;
    height: auto;
}
.cloud-tools :deep(.cloud-tools__row + .cloud-tools__row::before) {
    right: var(--dashboard-row-inset);
    border-color: color-mix(in srgb, var(--md-border-color) 45%, transparent);
}
.cloud-tools :deep(.cloud-tools__row[aria-expanded='true']) {
    background: var(--md-surface-hover);
}
.cloud-tools .cloud-tools__enabled {
    color: color-mix(in srgb, var(--md-on-surface-variant) 70%, var(--md-on-surface));
}
</style>
