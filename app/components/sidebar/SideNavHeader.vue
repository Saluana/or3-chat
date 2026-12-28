<template>
    <div id="side-nav-content-header" class="side-nav-content-header pt-2 pb-2">
        <div class="flex w-full items-center gap-2">
            <div class="relative flex-1">
                <SidebarSearchField
                    ref="searchField"
                    v-model="sidebarQuery"
                    input-id="sidebar-search"
                    :placeholder="agentSearch ? 'Agents and chats…' : 'Filter by title…'"
                    :aria-label="agentSearch ? 'Search agents and chats' : 'Filter sidebar by title'"
                    @keydown.enter.prevent="searchEverything"
                />
            </div>
        </div>
        <!-- Enter always opens the workspace palette, beyond this page’s results. -->
        <button
            v-if="sidebarQuery.trim()"
            id="sidebar-search-everything"
            type="button"
            class="mt-1.5 flex w-full items-center gap-2 h-8 px-2.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] text-[13px] text-left text-[color:var(--md-on-surface-variant)] transition-colors duration-[var(--app-motion-duration-fast,150ms)] hover:bg-[color:var(--md-surface-hover)] hover:text-[color:var(--md-on-surface)] focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] cursor-pointer"
            @click="searchEverything"
        >
            <UIcon :name="iconSearch" class="size-3.5 shrink-0" />
            <span class="min-w-0 flex-1 truncate">Search all content for “{{ sidebarQuery.trim() }}”</span>
            <kbd class="shrink-0 text-[11px] font-medium opacity-70 font-[system-ui,ui-sans-serif,sans-serif]">↵</kbd>
        </button>
    </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import { useIcon } from '~/composables/useIcon';
import SidebarSearchField from './SidebarSearchField.vue';

defineProps<{ agentSearch?: boolean }>();
const sidebarQuery = defineModel<string>('sidebarQuery', { required: true });
const searchField = ref<InstanceType<typeof SidebarSearchField> | null>(null);
const iconSearch = useIcon('sidebar.search');
const commandPalette = useCommandPalette();

function searchEverything() {
    const text = sidebarQuery.value.trim();
    commandPalette.open();
    if (text) commandPalette.query.value = text;
}

function focusSearchInput() {
    return searchField.value?.focus() ?? false;
}

defineExpose({ focusSearchInput });
</script>

<style scoped>
/* Match the initial header fallback without constraining taller theme controls. */
.side-nav-content-header {
    min-height: 56px;
    flex-shrink: 0;
}
</style>
