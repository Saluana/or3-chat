<template>
    <PluginLibraryBrowser
        class="sidebar-plugin-library"
        v-model:query="query"
        v-model:category="category"
        :items="items"
        :compact="isMobile"
        :select-props="projectSelect"
        :list-id="resultsId"
    >
        <template #search>
            <!-- Same frame and field as Home's title filter, so every theme spaces it alike. -->
            <div :id="inPane ? undefined : 'nav-header'" class="side-nav-content-header pt-2 pb-2">
                <SidebarSearchField
                    v-model="query"
                    :input-id="inPane ? paneId : 'plugin-library-search'"
                    placeholder="Search plugins…"
                    aria-label="Search all plugins"
                    :aria-controls="resultsId"
                    autocomplete="off"
                    @escape="blurSearch"
                />
            </div>
            <UButton
                v-if="session?.session?.authenticated && session.shopEnabled"
                class="mx-2 mt-2"
                color="neutral"
                variant="ghost"
                icon="i-lucide-shopping-bag"
                @pointerenter="prefetchPaneApp(SHOP_PANE_ID)"
                @focus="prefetchPaneApp(SHOP_PANE_ID)"
                @pointerdown="prefetchPaneApp(SHOP_PANE_ID)"
                @click="openShopPane(SHOP_PANE_ID)"
            >
                Shop
            </UButton>
            <UButton
                v-if="session?.session?.authenticated"
                class="mx-2 mt-2"
                color="neutral"
                variant="ghost"
                icon="i-lucide-blocks"
                @pointerenter="prefetchPaneApp(MY_PLUGINS_PANE_ID)"
                @focus="prefetchPaneApp(MY_PLUGINS_PANE_ID)"
                @pointerdown="prefetchPaneApp(MY_PLUGINS_PANE_ID)"
                @click="openShopPane(MY_PLUGINS_PANE_ID)"
            >
                My plugins
            </UButton>
            <hr v-if="session?.session?.authenticated" class="plugin-divider mx-3 my-2 shrink-0 border-0 border-t border-(--ui-border)" />
        </template>
        <template #row="{ item: page, category: pageCategory }">
            <li
                class="plugin-library-row"
                :class="{ 'is-current': activePageId === page.id }"
                :data-plugin-page="page.id"
                :data-library-category="pageCategory"
                @pointerenter="prefetchSidebarPage(page.id)"
                @focusin="prefetchSidebarPage(page.id)"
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
                    <span v-if="hasSidebarNavigation(page)" class="plugin-library-sections">
                        <span class="sr-only">, opens in the sidebar</span>
                        <UIcon name="i-lucide-chevron-right" class="size-4" aria-hidden="true" />
                    </span>
                </button>
                <button
                    type="button"
                    v-if="!isMobile"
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
        </template>
        <span class="sr-only" aria-live="polite">{{ announcement }}</span>
    </PluginLibraryBrowser>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useToast } from '#imports';
import AppIcon from '~/components/ui/AppIcon.vue';
import PluginLibraryBrowser from '~/components/plugins/PluginLibraryBrowser.vue';
import { isPaneShortcut } from '~/composables/plugins/portable-navigation';
import type { PortableUiNode } from '~~/shared/plugins/isolation/ui-primitives';
import SidebarSearchField from '~/components/sidebar/SidebarSearchField.vue';
import { usePaneApps } from '~/composables/core/usePaneApps';
import { useSidebarPages, type RegisteredSidebarPage } from '~/composables/sidebar/useSidebarPages';
import { openSidebarPlugin, sidebarPluginPages, useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { railPageKey, useRailLayout } from '~/composables/sidebar/useRailLayout';
import { startLibraryRailDrag } from '~/composables/sidebar/useRailDrag';
import { useSidebarThemeProps } from '~/composables/sidebar/useSidebarThemeProps';
import { isMobile } from '~/state/global';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { MY_PLUGINS_PANE_ID, openShopPane, SHOP_PANE_ID } from '~/composables/shop/useShopNavigation';

const props = defineProps<{ inPane?: boolean }>();
const paneId = useId();
const resultsId = computed(() => props.inPane ? paneId + '-results' : 'plugin-library-results');

const session = useRuntimeConfig().public.ssrAuthEnabled
    ? useSessionContext({ autoLoad: false }).data
    : null;

const { prefetchSidebarPage } = useSidebarPages();
const { prefetchPaneApp } = usePaneApps();
const { activePageId } = useActiveSidebarPage();
const rail = useRailLayout();
const toast = useToast();
const { projectSelect } = useSidebarThemeProps();

const query = ref('');
const category = ref('all');
const announcement = ref('');

/** Installed plugin pages the workspace allows; the browser sorts them by name. */
const items = computed(() => sidebarPluginPages.value.map((page) => ({ ...page, category: page.libraryCategory })));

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
    void prefetchSidebarPage(page.id);
    if (isMobile.value || (event.target instanceof Element && event.target.closest('.plugin-library-pin'))) return;
    const row = event.currentTarget as HTMLElement;
    const art = row.querySelector<HTMLElement>('[data-library-art]');
    if (art) startLibraryRailDrag(event, railPageKey(page.id), art);
}

/** Match the launch behavior for plugins that have rendered their navigation. */
const activations = shallowRef<ReadonlyMap<string, { view?: { navigation?: readonly PortableUiNode[] } | null }> | null>(null);
onMounted(async () => {
    const { usePortableActivations } = await import('~/composables/plugins/portable-client-runtime');
    activations.value = usePortableActivations();
});
function hasSidebarNavigation(page: RegisteredSidebarPage): boolean {
    const navigation = page.pluginId ? activations.value?.get(page.pluginId)?.view?.navigation : undefined;
    return !!navigation?.length && !isPaneShortcut(navigation);
}
</script>

<style scoped>
/* The two-column library already draws a full-width rule. */
@container (width > 365px) {
    .sidebar-plugin-library:not(.is-compact) > .plugin-divider { display: none; }
}
.side-nav-content-header {
    min-height: 56px;
    flex-shrink: 0;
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
.plugin-library-pin:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: -2px;
}
@media (pointer: coarse) {
    /* 44px on screen, after the interface zoom from main.css. */
    .plugin-library-pin {
        --plugin-library-pin-size: calc(44px / var(--app-ui-zoom, 1));
        opacity: 1;
    }
}
</style>
