<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { defaultToolSelections, readTemplateToolExclusions } from '~/utils/chat/tool-preferences';
import { isChatToolSelected, useToolRegistryRead } from '~/utils/chat/tool-registry-store';
import DashboardListRow from './DashboardListRow.vue';

const { settings, ensureLoaded, setToolDefaults, set } = useAiSettings();
const { listTools } = useToolRegistryRead();
const excluded = ref<string[]>([]);
const search = ref('');
const ready = ref(false);
const saving = ref(false);
const error = ref('');
const hasChanges = computed(() => Object.keys(settings.value.defaultToolOverrides).length > 0);

async function load() {
    const generation = getWorkspaceGeneration();
    ready.value = saving.value = false;
    search.value = error.value = '';
    try {
        const [names] = await Promise.all([readTemplateToolExclusions(getDb()), ensureLoaded(), ensureDeferredBootGroup('tools')]);
        if (generation !== getWorkspaceGeneration()) return;
        excluded.value = names;
        ready.value = true;
    } catch {
        if (generation === getWorkspaceGeneration()) error.value = 'Couldn’t load tools. Reopen Default tools to try again.';
    }
}
onScopeDispose(subscribeActiveWorkspaceDb(() => void load()));
if (import.meta.client) void load();

const groups = computed(() => {
    const preferences = { enabled: true, tools: defaultToolSelections(excluded.value, settings.value.defaultToolOverrides) };
    const byCategory = new Map<string, { name: string; label: string; icon?: string; selected: boolean }[]>();
    const query = search.value.trim().toLowerCase();
    for (const tool of listTools.value) {
        if (tool.chatOptInKey) continue;
        const { ui, function: { name } } = tool.definition;
        const category = ui?.category || 'Other';
        const label = ui?.label || name.replace(/[_-]+/g, ' ');
        if (query && !(category + ' ' + label + ' ' + name).toLowerCase().includes(query)) continue;
        const items = byCategory.get(category) ?? [];
        items.push({ name, label, icon: ui?.icon, selected: isChatToolSelected(tool, preferences) });
        byCategory.set(category, items);
    }
    return [...byCategory].sort(([a], [b]) => a.localeCompare(b)).map(([category, items]) => ({
        category, items, count: items.filter(item => item.selected).length,
    }));
});

async function save(changes?: Record<string, boolean>) {
    if (!ready.value || saving.value) return;
    const generation = getWorkspaceGeneration();
    saving.value = true;
    error.value = '';
    try {
        if (changes) await setToolDefaults(changes);
        else await set({ defaultToolOverrides: {} });
    } catch {
        if (generation === getWorkspaceGeneration()) error.value = 'Couldn’t save your tool choices. Try again.';
    } finally {
        if (generation === getWorkspaceGeneration()) saving.value = false;
    }
}
</script>

<template>
    <div class="flex min-w-0 flex-col gap-4">
        <p class="text-muted">
            New chats start with these tools. Existing chats keep their choices.
        </p>
        <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        <p v-if="!ready && !error" role="status" class="or3-loading-delay text-muted">Loading tools…</p>
        <template v-if="ready">
            <p v-if="!settings.defaultToolsEnabled" class="text-muted">
                Plugins are off for new chats. Turn on Plugins in AI Settings to use these choices.
            </p>
            <div class="flex flex-wrap items-center gap-2">
                <UInput v-model="search" class="min-w-36 flex-1" placeholder="Search tools" aria-label="Search tools" />
                <UButton v-if="hasChanges" color="neutral" variant="ghost" :disabled="saving" @click="save()">
                    Reset tool choices
                </UButton>
            </div>
            <p v-if="!groups.length" class="text-muted" role="status">
                {{ search.trim() ? 'No matching tools.' : 'No tools available.' }}
            </p>
            <details v-for="group in groups" :key="group.category" class="dashboard-list"
                :open="search.trim() ? true : undefined">
                <summary class="cursor-pointer px-4 py-3 font-medium">
                    {{ group.category }}
                    <span class="float-right text-sm font-normal text-muted">{{ group.count }} of {{ group.items.length }} on</span>
                </summary>
                <p v-if="group.category === 'Media'" class="px-4 pb-3 text-xs text-muted">
                    Generating images and videos can use paid credits.
                </p>
                <DashboardListRow v-if="group.items.length > 1 && !search.trim()" static label="Select all">
                    <template #trailing>
                        <USwitch :aria-label="'Select all in ' + group.category" :disabled="saving"
                            :model-value="group.count === group.items.length"
                            @update:model-value="save(Object.fromEntries(group.items.map(item => [item.name, $event])))" />
                    </template>
                </DashboardListRow>
                <DashboardListRow v-for="tool in group.items" :key="tool.name" static
                    :icon="tool.icon" :icon-token="tool.icon ? undefined : 'chat.tool.wrench'" :label="tool.label">
                    <template #trailing>
                        <USwitch :aria-label="tool.label" :disabled="saving" :model-value="tool.selected"
                            @update:model-value="save({ [tool.name]: $event })" />
                    </template>
                </DashboardListRow>
            </details>
        </template>
    </div>
</template>
