<template>
    <div
        id="nav-collapsed-container"
        ref="railRef"
        @dragstart.prevent
        :class="{ 'rail-is-dragging': drag.isDragging() }"
        class="flex min-w-[63.8px] max-w-[63.8px] flex-col h-full min-h-0 relative bg-[color:var(--md-surface)]/5 dark:bg-transparent backdrop-blur-xs"
    >
        <div id="nav-top-section" class="px-1 py-2 flex flex-1 min-h-0 flex-col space-y-2">
            <div
                ref="createAnchor"
                class="new-chat-wrapper shrink-0 flex items-center justify-center w-full pr-0.5"
            >
                <UPopover
                    v-model:open="createOpen"
                    :content="{ side: 'right', align: 'start', sideOffset: 8 }"
                >
                    <UTooltip
                        :delay-duration="0"
                        :disabled="createOpen"
                        :content="{
                            side: 'right',
                        }"
                        text="New"
                    >
                        <UButton
                            v-bind="newChatButtonProps"
                            id="btn-create"
                            aria-label="New"
                            class="flex items-center justify-center"
                        ></UButton>
                    </UTooltip>
                    <template #content>
                        <div
                            id="rail-create-menu"
                            class="or3-action-menu flex flex-col gap-0.5 p-1.5 min-w-[200px] max-w-[18rem]"
                        >
                            <template v-for="item in createItems" :key="item.kind">
                            <button
                                :id="`rail-create-${item.kind}`"
                                type="button"
                                :aria-label="`New ${item.kind}`"
                                :class="[CREATE_ITEM_CLASS, `page-link-accent-${item.accent}`]"
                                @click="onCreate(item.kind)"
                            >
                                <span
                                    class="page-link-icon-container shrink-0 w-9 h-9 rounded-full flex items-center justify-center"
                                    :class="item.tone"
                                >
                                    <UIcon
                                        :name="item.icon"
                                        class="w-[18px] h-[18px]"
                                    />
                                </span>
                                <span>{{ item.label }}</span>
                            </button>
                            <AgentCreateItem
                                v-if="item.kind === 'chat'"
                                :item-props="createAgentProps"
                                @select="onCreateAgent"
                                @choose="chooseAgent"
                            />
                            </template>
                        </div>
                    </template>
                </UPopover>
                <AgentPicker v-model:open="agentsOpen" :reference="createAnchor" @select="onCreateAgent" />
            </div>

            <ClientOnly>
                <ul
                    v-if="railItemsEnabled"
                    id="nav-pages-section"
                    ref="topScrollRef"
                    class="rail-list flex-1 min-h-0 w-full overflow-y-auto overscroll-contain pt-2 border-t-[length:var(--md-border-width-subtle,var(--md-border-width,1px))] border-t-[color:var(--md-border-color)]"
                    aria-label="Side rail"
                >
                    <li
                        v-for="item in topItems"
                        :key="item.key"
                        class="rail-item"
                        :data-rail-key="item.key"
                        :data-profile-navigation-group="item.kind === 'page' ? item.group : undefined"
                        :style="drag.itemStyle(item.key)"
                        @pointerdown="drag.onItemPointerDown($event, item.key)"
                        @keydown="onItemKeydown($event, item)"
                        @contextmenu="onItemContextMenu"
                    >
                        <UTooltip
                            v-if="item.kind === 'home' || item.kind === 'dashboard' || item.kind === 'page'"
                            :delay-duration="0"
                            :content="{ side: 'right' }"
                            :text="item.label"
                            :class="item.kind === 'page' ? 'page-nav-item' : undefined"
                        >
                            <UButton
                                v-bind="isActive(item) ? pageButtonActiveProps : pageButtonProps"
                                :id="item.kind === 'page' ? `btn-page-${item.page.id}` : `btn-${item.kind}`"
                                class="flex items-center justify-center"
                                :icon="item.kind === 'home' ? iconPageHome : item.kind === 'dashboard' ? iconDashboard : undefined"
                                :aria-pressed="isActive(item)"
                                :aria-label="item.label"
                                aria-describedby="rail-reorder-hint"
                                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                                @pointerenter="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @focus="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @pointerdown="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @click="() => activateItem(item)"
                            >
                                <AppIcon
                                    v-if="item.kind === 'page'"
                                    :image="item.page.image"
                                    :icon="item.page.id === 'sidebar-files' ? iconPageFiles : item.page.icon || iconPageDefault"
                                    :class="item.page.image ? 'h-7 w-7' : 'h-5 w-5'"
                                />
                            </UButton>
                        </UTooltip>
                        <UTooltip
                            v-else-if="item.kind === 'footer-action'"
                            :delay-duration="0"
                            :text="item.label"
                            class="footer-action-item"
                        >
                            <UButton
                                :id="`btn-footer-${item.entry.action.id}`"
                                size="md"
                                variant="ghost"
                                :color="(item.entry.action.color || 'neutral') as any"
                                square
                                :disabled="item.entry.disabled"
                                class="theme-btn pointer-events-auto flex items-center justify-center gap-1"
                                :ui="{ base: 'theme-btn' }"
                                :aria-label="item.label"
                                aria-describedby="rail-reorder-hint"
                                @click="() => handleSidebarFooterAction(item.entry)"
                            >
                                <UIcon :name="item.entry.action.icon" class="footer-icon w-5 h-5" />
                                <span v-if="item.entry.action.label" class="footer-label sr-only">
                                    {{ item.entry.action.label }}
                                </span>
                            </UButton>
                        </UTooltip>
                        <SideBottomNav v-else :id="`bottom-nav-${item.kind}`" :only="item.kind" />
                    </li>
                </ul>
                <template #fallback>
                    <div
                        class="pt-2 flex flex-col space-y-2 border-t-[length:var(--md-border-width-subtle,var(--md-border-width,1px))] border-t-[color:var(--md-border-color)]"
                        aria-hidden="true"
                        inert
                    >
                        <UButton
                            v-if="showHomePage"
                            v-bind="pageButtonProps"
                            class="flex items-center justify-center"
                            :icon="iconPageHome"
                            tabindex="-1"
                        />
                        <UButton
                            v-if="dashboardEnabled"
                            v-bind="pageButtonProps"
                            class="flex items-center justify-center"
                            :icon="iconDashboard"
                            tabindex="-1"
                        />
                    </div>
                </template>
            </ClientOnly>
        </div>
        <div ref="footerScrollRef" class="sidebar-bottom-section">
            <ClientOnly>
                <!-- Themes style the footer through .bottomnav-root and .sb-bottom-border. -->
                <div v-if="railItemsEnabled" id="bottom-nav" class="bottomnav-root rail-bottom">
                <div
                    class="w-[40px] my-1 h-[var(--md-border-width-subtle,var(--md-border-width,1px))] bg-[var(--md-border-color)]/50 sb-bottom-border"
                />
                <ul id="nav-footer-section" class="rail-list" aria-label="Side rail footer">
                    <li
                        v-for="item in bottomItems"
                        :key="item.key"
                        class="rail-item"
                        :data-rail-key="item.key"
                        :data-profile-navigation-group="item.kind === 'page' ? item.group : undefined"
                        :style="drag.itemStyle(item.key)"
                        @pointerdown="drag.onItemPointerDown($event, item.key)"
                        @keydown="onItemKeydown($event, item)"
                        @contextmenu="onItemContextMenu"
                    >
                        <UTooltip
                            v-if="item.kind === 'home' || item.kind === 'dashboard' || item.kind === 'page'"
                            :delay-duration="0"
                            :content="{ side: 'right' }"
                            :text="item.label"
                            :class="item.kind === 'page' ? 'page-nav-item' : undefined"
                        >
                            <UButton
                                v-bind="isActive(item) ? pageButtonActiveProps : pageButtonProps"
                                :id="item.kind === 'page' ? `btn-page-${item.page.id}` : `btn-${item.kind}`"
                                class="flex items-center justify-center"
                                :icon="item.kind === 'home' ? iconPageHome : item.kind === 'dashboard' ? iconDashboard : undefined"
                                :aria-pressed="isActive(item)"
                                :aria-label="item.label"
                                aria-describedby="rail-reorder-hint"
                                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                                @pointerenter="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @focus="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @pointerdown="item.kind === 'page' && prefetchSidebarPage(item.page.id)"
                                @click="() => activateItem(item)"
                            >
                                <AppIcon
                                    v-if="item.kind === 'page'"
                                    :image="item.page.image"
                                    :icon="item.page.id === 'sidebar-files' ? iconPageFiles : item.page.icon || iconPageDefault"
                                    :class="item.page.image ? 'h-7 w-7' : 'h-5 w-5'"
                                />
                            </UButton>
                        </UTooltip>
                        <UTooltip
                            v-else-if="item.kind === 'footer-action'"
                            :delay-duration="0"
                            :text="item.label"
                            class="footer-action-item"
                        >
                            <UButton
                                :id="`btn-footer-${item.entry.action.id}`"
                                size="md"
                                variant="ghost"
                                :color="(item.entry.action.color || 'neutral') as any"
                                square
                                :disabled="item.entry.disabled"
                                class="theme-btn pointer-events-auto flex items-center justify-center gap-1"
                                :ui="{ base: 'theme-btn' }"
                                :aria-label="item.label"
                                aria-describedby="rail-reorder-hint"
                                @click="() => handleSidebarFooterAction(item.entry)"
                            >
                                <UIcon :name="item.entry.action.icon" class="footer-icon w-5 h-5" />
                                <span v-if="item.entry.action.label" class="footer-label sr-only">
                                    {{ item.entry.action.label }}
                                </span>
                            </UButton>
                        </UTooltip>
                        <SideBottomNav v-else :id="`bottom-nav-${item.kind}`" :only="item.kind" />
                    </li>
                </ul>
                </div>
            </ClientOnly>
        </div>
        <div
            v-if="dropSlot"
            class="rail-drop-slot"
            :style="{
                top: `${dropSlot.top}px`,
                left: `${dropSlot.left}px`,
                width: `${dropSlot.size}px`,
                height: `${dropSlot.size}px`,
                borderRadius: dropSlot.radius,
            }"
            aria-hidden="true"
        />
        <span id="rail-reorder-hint" class="sr-only">Drag, or press Alt and an arrow key, to move.</span>
        <span class="sr-only" aria-live="polite">{{ announcement }}</span>
    </div>
</template>
<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watchEffect, type Ref } from 'vue';
import { useToast, navigateTo, useRuntimeConfig } from '#imports';
import {
    useSidebarFooterActions,
    type SidebarFooterActionEntry,
} from '~/composables/sidebar/useSidebarSections';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useProjectSidebar } from '~/composables/sidebar/useProjectSidebar';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import SideBottomNav from './SideBottomNav.vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useOr3Config } from '~/composables/useOr3Config';
import {
    projectProfileItems,
    resolvedWorkspaceProfile,
} from '~/core/workspace-profiles/projection';
import { isMobile } from '~/state/global';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import type { RegisteredSidebarPage } from '~/composables/sidebar/useSidebarPages';
import {
    LIBRARY_PAGE_ID,
    RAIL_SPACER,
    railPageKey,
    railVisibleKeys,
    useRailLayout,
} from '~/composables/sidebar/useRailLayout';
import { useRailDrag } from '~/composables/sidebar/useRailDrag';

// The shared mobile state stays desktop-shaped during hydration. Only the
// ClientOnly slots can safely use the actual viewport this early.
const client = !import.meta.server && typeof window !== 'undefined';
const compactViewport = client ? window.matchMedia?.('(max-width: 767.98px)') : undefined;
const railItemsEnabled = ref(client && !compactViewport?.matches);
if (compactViewport) {
    const update = () => { railItemsEnabled.value = !compactViewport.matches; };
    if (compactViewport.addEventListener) {
        compactViewport.addEventListener('change', update);
        onBeforeUnmount(() => compactViewport.removeEventListener('change', update));
    } else {
        compactViewport.addListener?.(update);
        onBeforeUnmount(() => compactViewport.removeListener?.(update));
    }
}

import { useAgentNavigation } from '~/composables/agents/useAgentNavigation';
import AgentCreateItem from '~/components/agents/AgentCreateItem.vue';
import AgentPicker from '~/components/agents/AgentPicker.vue';
const { error: agentError, connected: connectedAgents, newAgentThread } = useAgentNavigation();
const iconPlus = useIcon('ui.plus');
const iconNewChat = useIcon('sidebar.new_chat');
const iconNewNote = useIcon('sidebar.new_note');
const iconNewFolder = useIcon('sidebar.new_folder');
const iconPageHome = useIcon('sidebar.page.home');
const iconPageDefault = useIcon('sidebar.page.default');
const iconPageFiles = useIcon('sidebar.page.files');
const iconDashboard = useIcon('dashboard.home');
const or3Config = useOr3Config();
const viewOnly = useViewOnlyAccess();
const documentsEnabled = computed(() => or3Config.features.documents.enabled);
const dashboardEnabled = computed(() => or3Config.features.dashboard.enabled);

const props = defineProps<{
    activeThread?: string;
}>();

const DEFAULT_PAGE_ID = 'sidebar-home';
const DASHBOARD_RAIL_ID = 'dashboard';

type CreateKind = 'chat' | 'document' | 'project';

const CREATE_ITEM_CLASS =
    'rail-create-item flex items-center gap-3 w-full min-h-[44px] pl-1.5 pr-3 py-1 rounded-[var(--md-border-radius-small,var(--md-border-radius))] text-[14px] font-medium text-left text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] active:bg-[var(--md-surface-active)] transition-colors duration-[var(--app-motion-duration-fast,150ms)] ease-[var(--app-motion-easing-standard,ease)] cursor-pointer focus-visible:outline-[length:var(--app-focus-ring-width,2px)] focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))] focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]';
const createAgentProps = {
    id: 'rail-create-agent',
    class: `${CREATE_ITEM_CLASS} max-w-full page-link-accent-agents`,
};

const createOpen = ref(false);
// Tones match the Chats/Documents/Projects page links in the expanded sidebar.
const createItems = computed(() => [
    {
        kind: 'chat' as const,
        label: connectedAgents.value.length ? 'Chat' : 'New chat',
        icon: iconNewChat.value,
        accent: 'chats',
        tone: 'bg-[color:var(--md-primary)]/10 text-[color:var(--md-primary)]',
    },
    ...(documentsEnabled.value && !viewOnly.value
        ? [
              {
                  kind: 'document' as const,
                  label: connectedAgents.value.length ? 'Document' : 'New document',
                  icon: iconNewNote.value,
                  accent: 'docs',
                  tone: 'bg-[color:var(--md-success)]/12 text-[color:var(--md-success)]',
              },
          ]
        : []),
    ...(!viewOnly.value ? [{
        kind: 'project' as const,
        label: connectedAgents.value.length ? 'Project' : 'New project',
        icon: iconNewFolder.value,
        accent: 'projects',
        tone: 'bg-[color:var(--md-secondary)]/15 text-[color:var(--md-on-surface-variant)]',
    }] : []),
]);

function onCreate(kind: CreateKind) {
    createOpen.value = false;
    if (kind === 'chat') emit('new-chat');
    else if (kind === 'document') emit('new-document');
    else emit('new-project');
}

const agentsOpen = ref(false);
const createAnchor = ref<HTMLElement>();
function chooseAgent() {
    createOpen.value = false;
    agentsOpen.value = true;
}

async function onCreateAgent(bindingId: string) {
    createOpen.value = false;
    await newAgentThread(bindingId);
    // The Agents page explains what went wrong, but only in an open sidebar.
    if (agentError.value) emit('expand-sidebar');
}

// The dashboard opens as a modal over the current page, so it takes the
// selected state while open.
const dashboardOpen = inject<Ref<boolean>>(
    'or3:dashboard-modal-open',
    ref(false)
);

// Theme overrides for collapsed sidebar buttons
const newChatButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'sidebar',
        identifier: 'sidebar.new-chat',
        isNuxtUI: true,
    });

    const themeUi = (overrides.value as any)?.ui || {};

    const mergedUi = { ...themeUi };

    return {
        size: 'sb-square' as const,
        icon: iconPlus.value,
        ...(overrides.value as any),
        ui: mergedUi,
    };
});

const collapsedPageButtonUiDefaults = {
    default: {
        base: 'bg-transparent hover:bg-[var(--md-surface-hover)] hover:ring-1 hover:ring-[var(--md-surface-active)] active:bg-[var(--md-surface-active)] text-[var(--md-on-surface)]',
        leadingIcon: 'w-6 h-6',
    },
    active: {
        base: 'bg-[var(--md-surface-variant)] hover:bg-[var(--md-surface-variant)]  text-[var(--md-on-surface)]',
        leadingIcon: 'w-6 h-6',
    },
} as const;

function createCollapsedPageButtonProps(state?: 'active') {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'sidebar',
        identifier: 'sidebar.collapsed-page',
        state,
        isNuxtUI: true,
    });

    const stateKey = state === 'active' ? 'active' : 'default';

    return computed(() => {
        const overrideValue = (overrides.value as any) || {};
        const { ui: themeUi = {}, ...restOverrides } = overrideValue;
        const mergedUi = {
            ...collapsedPageButtonUiDefaults[stateKey],
            ...(themeUi as Record<string, unknown>),
        };

        return {
            size: 'sb-base' as const,
            color: 'on-surface' as const,
            ...restOverrides,
            ui: mergedUi,
        };
    });
}

const pageButtonProps = createCollapsedPageButtonProps();
const pageButtonActiveProps = createCollapsedPageButtonProps('active');

const { listSidebarPages, prefetchSidebarPage } = useSidebarPages();
const { activePageId, setActivePage } = useActiveSidebarPage();
const activeRailItem = computed(() =>
    dashboardOpen.value ? DASHBOARD_RAIL_ID : activePageId.value
);

const projectedPages = computed(() => {
    void resolvedWorkspaceProfile.value;
    return projectProfileItems(
        isMobile.value ? 'mobile-bottom-navigation' : 'navigation',
        listSidebarPages.value
    );
});
const showHomePage = computed(() => {
    const pageIds = isMobile.value
        ? resolvedWorkspaceProfile.value.mobile.bottomNavigation
        : resolvedWorkspaceProfile.value.navigation.items;
    return pageIds.includes(DEFAULT_PAGE_ID);
});
const orderedPages = computed(() => {
    if (!projectedPages.value.length) return [];

    // Filter out the default and inline pages as they are rendered in the home scroll
    const hiddenPages = new Set([
        DEFAULT_PAGE_ID,
        'sidebar-chats',
        'sidebar-docs',
        'sidebar-projects-home',
        'sidebar-agents',
    ]);
    // Plugin pages live in the plugin library until pinned.
    const filtered = projectedPages.value.filter(
        (page) => !hiddenPages.has(page.id) && !page.pluginId
    );

    // The profile projector has already applied explicit order and append rules.
    return filtered;
});
const orderedPageGroups = computed(() => {
    const pages = new Map(orderedPages.value.map((page) => [page.id, page]));
    const groups = resolvedWorkspaceProfile.value.navigation.groups
        .map((group) => ({
            id: group.id,
            label: group.label,
            pages: group.items.flatMap((id) => {
                const page = pages.get(id);
                return page ? [page] : [];
            }),
        }))
        .filter((group) => group.pages.length > 0);
    const grouped = new Set(
        groups.flatMap((group) => group.pages.map((page) => page.id))
    );
    const remaining = orderedPages.value.filter(
        (page) => !grouped.has(page.id)
    );
    if (remaining.length) {
        groups.push({ id: 'other', label: 'Other', pages: remaining });
    }
    return groups;
});

const activeDocumentIds = computed<string[]>(() => {
    const api = getGlobalMultiPaneApi();
    if (api && api.panes && Array.isArray(api.panes.value)) {
        return api.panes.value
            .filter((p) => p.mode === 'doc' && p.documentId)
            .map((p) => p.documentId as string);
    }
    return [];
});

const activeThreadIds = computed<string[]>(() => {
    const api = getGlobalMultiPaneApi();
    if (api && api.panes && Array.isArray(api.panes.value)) {
        const ids = api.panes.value
            .filter((p) => p.mode === 'chat' && p.threadId)
            .map((p) => p.threadId as string)
            .filter(Boolean);
        if (ids.length) return ids;
    }
    return props.activeThread ? [props.activeThread] : [];
});

const collapsedFooterContext = () => ({
    activeThreadId: activeThreadIds.value[0] ?? null,
    activeDocumentId: activeDocumentIds.value[0] ?? null,
    isCollapsed: true,
});

const sidebarFooterActions = useSidebarFooterActions(collapsedFooterContext);

async function handleSidebarFooterAction(entry: SidebarFooterActionEntry) {
    if (entry.disabled) return;
    try {
        await entry.action.handler(collapsedFooterContext());
    } catch (error) {
        console.error(
            `[SidebarCollapsed] footer action "${entry.action.id}" failed`,
            error
        );
    }
}

const toast = useToast();
const { openProjectsSidebar } = useProjectSidebar();

type RailItem =
    | { key: string; kind: 'home' | 'dashboard'; label: string }
    | { key: string; kind: 'page'; label: string; page: RegisteredSidebarPage; group: string }
    | { key: string; kind: 'footer-action'; label: string; entry: SidebarFooterActionEntry }
    | { key: string; kind: 'connections' | 'account' | 'info'; label: string };

const config = useRuntimeConfig();
const ssrAuth = computed(() => config.public?.ssrAuthEnabled === true);
const rail = useRailLayout();

/** Every reorderable rail item; the "+" menu and the sidebar toggle stay fixed. */
const railItems = computed(() => {
    const items = new Map<string, RailItem>();
    const add = (item: RailItem) => items.set(item.key, item);
    if (showHomePage.value) add({ key: 'builtin:home', kind: 'home', label: 'Home' });
    if (dashboardEnabled.value) add({ key: 'builtin:dashboard', kind: 'dashboard', label: 'Dashboard' });
    for (const group of orderedPageGroups.value) {
        for (const page of group.pages) add({ key: railPageKey(page.id), kind: 'page', label: page.label, page, group: group.id });
    }
    const pages = new Map(projectedPages.value.map((page) => [page.id, page]));
    for (const id of rail.pins.value) {
        const page = pages.get(id);
        if (page?.pluginId) add({ key: railPageKey(id), kind: 'page', label: page.label, page, group: 'pinned' });
    }
    const top = [...items.keys()];
    for (const entry of sidebarFooterActions.value) {
        add({
            key: `footer:action:${entry.action.id}`,
            kind: 'footer-action',
            label: entry.action.tooltip || entry.action.label || entry.action.id,
            entry,
        });
    }
    add({ key: 'footer:connections', kind: 'connections', label: 'Connections' });
    if (ssrAuth.value) add({ key: 'footer:account', kind: 'account', label: 'Account' });
    else add({ key: 'footer:info', kind: 'info', label: 'Account' });
    const bottom = [...items.keys()].slice(top.length);
    return { items, defaults: [...top, RAIL_SPACER, ...bottom] };
});

const arrangement = computed(() => rail.arrange(railItems.value.defaults));
watchEffect(() => {
    railVisibleKeys.value = arrangement.value;
});
const itemsFor = (keys: string[]) => keys.flatMap((key) => {
    const item = railItems.value.items.get(key);
    return item ? [item] : [];
});
const topItems = computed(() => itemsFor(arrangement.value.slice(0, arrangement.value.indexOf(RAIL_SPACER))));
const bottomItems = computed(() => itemsFor(arrangement.value.slice(arrangement.value.indexOf(RAIL_SPACER) + 1)));

const railRef = ref<HTMLElement | null>(null);
const topScrollRef = ref<HTMLElement | null>(null);
const footerScrollRef = ref<HTMLElement | null>(null);
const announcement = ref('');
const itemElement = (key: string) =>
    railRef.value?.querySelector<HTMLElement>(`[data-rail-key="${CSS.escape(key)}"]`) ?? undefined;

const drag = useRailDrag({
    keys: () => arrangement.value,
    element: itemElement,
    rail: () => railRef.value,
    topScroll: () => topScrollRef.value,
    footerScroll: () => footerScrollRef.value,
    commit(key, index, newPin) {
        const label = railItems.value.items.get(key)?.label;
        if (newPin) {
            const pageId = key.slice('page:'.length);
            rail.pin(pageId, arrangement.value, index);
            const page = projectedPages.value.find((candidate) => candidate.id === pageId);
            announcement.value = `${page?.label ?? 'Plugin'} pinned to the side rail`;
            return;
        }
        const next = arrangement.value.filter((item) => item !== key);
        next.splice(index, 0, key);
        rail.setOrder(next);
        if (label) announcement.value = describePosition(label, key, next);
    },
});
const dropSlot = computed(() => drag.dropSlot());

function describePosition(label: string, key: string, keys: readonly string[]): string {
    const spacer = keys.indexOf(RAIL_SPACER);
    const index = keys.indexOf(key);
    const top = index < spacer;
    const group = top ? keys.slice(0, spacer) : keys.slice(spacer + 1);
    const position = top ? index + 1 : index - spacer;
    return `${label} moved to position ${position} of ${group.length} in the ${top ? 'top' : 'bottom'} group`;
}

function onItemKeydown(event: KeyboardEvent, item: RailItem): void {
    if (!event.altKey || event.ctrlKey || event.metaKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const keys = arrangement.value;
    const from = keys.indexOf(item.key);
    const to = from + (event.key === 'ArrowUp' ? -1 : 1);
    if (from < 0 || to < 0 || to >= keys.length) {
        announcement.value = `${item.label} is already at the ${to < 0 ? 'top' : 'bottom'} of the rail`;
        return;
    }
    const next = [...keys];
    [next[from], next[to]] = [next[to]!, next[from]!];
    drag.settle(() => rail.setOrder(next), null);
    announcement.value = describePosition(item.label, item.key, next);
    void nextTick(() => {
        itemElement(item.key)?.querySelector<HTMLElement>('button, [tabindex]:not([tabindex="-1"])')?.focus();
    });
}

function onItemContextMenu(event: MouseEvent): void {
    // A touch long press starts a drag rather than the browser menu.
    if (drag.state.value) event.preventDefault();
}

const pluginPageIds = computed(() => new Set(projectedPages.value.filter((page) => page.pluginId).map((page) => page.id)));
/** The library is selected while it, or a plugin opened from it and not pinned, owns the sidebar. */
function isActive(item: RailItem): boolean {
    if (item.kind === 'home') return activeRailItem.value === DEFAULT_PAGE_ID;
    if (item.kind === 'dashboard') return activeRailItem.value === DASHBOARD_RAIL_ID;
    if (item.kind !== 'page') return false;
    const active = activeRailItem.value;
    if (active === item.page.id) return true;
    return !!active && item.page.id === LIBRARY_PAGE_ID && pluginPageIds.value.has(active) && !rail.pins.value.includes(active);
}

function activateItem(item: RailItem): void {
    if (item.kind === 'dashboard') emit('toggle-dashboard');
    else if (item.kind === 'home') void handlePageSelect(DEFAULT_PAGE_ID);
    else if (item.kind === 'page') void handlePageSelect(item.page.id);
}

async function handlePageSelect(pageId: string) {
    // If selecting home, ensure we navigate to root if not already there
    if (pageId === DEFAULT_PAGE_ID) {
        await navigateTo('/');
    }

    if (pageId === activePageId.value && pageId !== 'sidebar-projects-home') return;

    try {
        const ok = pageId === 'sidebar-projects-home' ? await openProjectsSidebar() : await setActivePage(pageId);
        if (!ok) {
            // Show toast if activation was vetoed
            const page = listSidebarPages.value.find((p) => p.id === pageId);
            toast.add({
                title: 'Cannot switch page',
                description: page?.label
                    ? `Unable to activate "${page.label}"`
                    : 'Page activation failed',
                color: 'neutral',
            });
        } else {
            // Expand sidebar to show the selected page content
            emit('expand-sidebar');
        }
    } catch (error) {
        console.error(
            `[SidebarCollapsed] failed to activate sidebar page "${pageId}"`,
            error
        );
        toast.add({
            title: 'Error',
            description: 'Failed to switch pages',
            color: 'error',
        });
    }
}

const emit = defineEmits<{
    (e: 'new-chat'): void;
    (e: 'new-document'): void;
    (e: 'new-project'): void;
    (e: 'toggle-dashboard'): void;
    (e: 'expand-sidebar'): void;
}>();
</script>

<style scoped>
.rail-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding-inline: 0;
    list-style: none;
}
.rail-bottom {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    width: 63.5px;
    padding: 0 4px calc(16px + env(safe-area-inset-bottom));
}
.rail-bottom > .rail-list {
    width: 100%;
}
.rail-item {
    display: flex;
    justify-content: center;
    touch-action: pan-y;
    -webkit-touch-callout: none;
    user-select: none;
}
/* A footer part with nothing to show (for example no auth adapter). */
.rail-item:not(:has(button, a, [tabindex])) {
    display: none;
}
.rail-is-dragging .rail-item {
    transition: transform var(--app-motion-duration-fast, 160ms) var(--app-motion-easing-standard, cubic-bezier(0.2, 0, 0, 1));
}
.rail-is-dragging,
.rail-is-dragging * {
    cursor: grabbing;
}
.rail-drop-slot {
    position: absolute;
    box-sizing: border-box;
    color: var(--md-on-surface);
    z-index: 2;
    border: var(--md-border-width, 1px) dashed var(--md-primary);
    border-radius: var(--md-border-radius-small, var(--md-border-radius, 10px));
    background: color-mix(in srgb, var(--md-primary) 10%, transparent);
    pointer-events: none;
}
:global(.rail-drag-ghost) {
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    background: var(--md-surface);
    color: var(--md-on-surface);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--md-on-surface) 22%, transparent);
    opacity: 0.94;
}
@media (prefers-reduced-motion: reduce) {
    .rail-is-dragging .rail-item {
        transition: none;
    }
}
/* Keep the footer anchored before client-only controls finish mounting. */
.sidebar-bottom-section {
    margin-top: auto;
    flex-shrink: 0;
    max-height: 50%;
    overflow-y: auto;
    overscroll-behavior: contain;
}
</style>
