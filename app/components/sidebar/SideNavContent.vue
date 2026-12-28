<template>
    <div
        id="nav-content-container"
        class="flex flex-col w-full h-full relative overflow-hidden"
    >
        <!-- Header only shown for pages that use default header -->
        <ClientOnly>
            <SideNavHeader
                id="nav-header"
                v-if="activePageDef?.usesDefaultHeader && pageActivated"
                ref="sideNavHeaderRef"
                :agent-search="activePageId === 'sidebar-agents'"
                :sidebar-query="sidebarQuery"
                @update:sidebar-query="emit('update:sidebar-query', $event)"
            />
            <template #fallback>
                <div class="h-14 px-2 py-2" aria-hidden="true">
                    <div class="h-10 w-full rounded-[var(--md-border-radius-small,var(--md-border-radius))] bg-[var(--md-surface-variant)] animate-pulse" />
                </div>
            </template>
        </ClientOnly>

        <!-- Dynamic page content with suspense and keepalive -->
        <ClientOnly>
            <div
                v-if="pageActivated"
                id="nav-scroll-area"
                class="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
                <div v-if="readError" role="status" class="px-3 py-2 text-sm">
                    {{ readError }}
                    <UButton variant="ghost" size="sm" @click="retryReads?.()">Try again</UButton>
                </div>
                <!-- Dynamic page renderer -->
                <Suspense>
                    <template #default>
                        <div class="flex-1 min-h-0 flex flex-col">
                            <KeepAlive :include="keepAliveInclude">
                                <component
                                    id="page-keepalive"
                                    :is="activePageComponent"
                                    :key="activePageId"
                                    v-bind="activePageProps"
                                    v-on="forwardedEvents"
                                />
                            </KeepAlive>
                        </div>
                    </template>
                    <template #fallback>
                        <SidebarListSkeleton id="page-loading-fallback" class="flex-1" />
                    </template>
                </Suspense>
            </div>
            <template #fallback>
                <SidebarListSkeleton id="nav-scroll-area" class="flex-1 min-h-0" />
            </template>
        </ClientOnly>

        <div
            id="nav-bottom-section"
            class="shrink-0 flex flex-col gap-2"
        >
            <div
                v-if="sidebarFooterActions.length"
                class="footer-actions-wrapper flex flex-wrap gap-2"
            >
                <UTooltip
                    v-for="entry in sidebarFooterActions"
                    :key="`sidebar-footer-${entry.action.id}`"
                    :delay-duration="0"
                    :text="entry.action.tooltip || entry.action.label"
                    class="footer-action-item"
                >
                    <UButton
                        :id="`btn-footer-${entry.action.id}`"
                        v-bind="footerActionButtonProps"
                        :color="entry.action.color || 'neutral'"
                        :square="!entry.action.label"
                        :disabled="entry.disabled"
                        @click="emit('sidebar-footer-action', entry)"
                    >
                        <UIcon
                            :name="entry.action.icon"
                            class="footer-icon w-4 h-4"
                        />
                        <span
                            v-if="entry.action.label"
                            class="footer-label ml-1 text-xs font-medium"
                        >
                            {{ entry.action.label }}
                        </span>
                    </UButton>
                </UTooltip>
            </div>
        </div>
    </div>
</template>

<script lang="ts">
const pageEvents = [
    'update:sidebar-query',
    'new-chat',
    'new-document',
    'new-project',
    'update:expandedProjects',
    'add-to-project',
    'add-chat-to-project',
    'create-in-project-folder',
    'add-document-to-project',
    'rename-project',
    'delete-project',
    'rename-entry',
    'remove-from-project',
    'chat-selected-from-project',
    'document-selected-from-project',
    'select-thread',
    'rename-thread',
    'delete-thread',
    'add-thread-to-project',
    'select-document',
    'rename-document',
    'delete-document',
    'add-document-to-project-from-list',
    'add-document-to-project-root',
    'sidebar-footer-action',
] as const;
</script>

<script setup lang="ts">
import { ref, computed, inject, onBeforeUnmount, onMounted, watch, type Component, type ComputedRef } from 'vue';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useSidebarPages } from '~/composables/sidebar/useSidebarPages';
import {
    provideSidebarEnvironment,
    createSidebarMultiPaneApi,
    type SidebarEnvironment,
    type SidebarPageControls,
    provideSidebarPageControls,
} from '~/composables/sidebar/useSidebarEnvironment';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import SideNavHeader from '~/components/sidebar/SideNavHeader.vue';
import SidebarHomePage from '~/components/sidebar/SidebarHomePage.vue';
import type { Post, Project } from '~/db';
import type { ProjectEntry } from '~/utils/projects/normalizeProjectData';
import type { PanePluginApi } from '~/plugins/pane-plugin-api.client';
import type { SidebarFooterActionEntry } from '~/composables/sidebar/useSidebarSections';

import type { Thread } from '~/db';

type SidebarProject = Omit<Project, 'data'> & { data: ProjectEntry[] };

const props = defineProps<{
    activeThread?: string;
    items: Thread[];
    readError?: string;
    retryReads?: () => void;
    observeSearchRows?: (kind: 'threads' | 'documents') => void;
    projects: Project[];
    expandedProjects: string[];
    docs: Post[];
    activeSections: {
        projects: boolean;
        chats: boolean;
        docs: boolean;
    };
    displayThreads: Thread[];
    displayProjects: SidebarProject[];
    displayDocuments?: Post[];
    sidebarQuery: string;
    activeDocumentIds: string[];
    activeThreadIds: string[];
    sidebarFooterActions: SidebarFooterActionEntry[];
    resolvedSidebarSections: {
        top: { id: string; component: Component }[];
        main: { id: string; component: Component }[];
        bottom: { id: string; component: Component }[];
    };
}>();

const emit = defineEmits([
    ...pageEvents,
    'update:active-sections',
    'update:active-thread-ids',
    'update:active-document-ids',
]);
const multiPaneApi = import.meta.client ? getGlobalMultiPaneApi() : undefined;

const sidebarMultiPaneApi = multiPaneApi
    ? createSidebarMultiPaneApi(multiPaneApi)
    : null;

// Get active page state
const { activePageId, activePageDef, setActivePage, resetToDefault } =
    useActiveSidebarPage();
const { listSidebarPages } = useSidebarPages();
const sidebarVisible = inject<ComputedRef<boolean>>(
    'or3:sidebar-visible', computed(() => true),
);
const pageActivated = ref(false);
watch(sidebarVisible, (visible) => {
    if (visible) pageActivated.value = true;
}, { immediate: true });

// On mobile, pre-mount the off-canvas sidebar body during post-boot idle time
// so the first drawer open slides cleanly at 60fps instead of mounting the full
// navigation tree on frame 0 of the transform animation.
if (import.meta.client) {
    let warmTimer: ReturnType<typeof setTimeout> | undefined;
    let idleHandle: number | undefined;
    const cancelWarm = () => {
        if (warmTimer !== undefined) {
            clearTimeout(warmTimer);
            warmTimer = undefined;
        }
        if (idleHandle !== undefined && typeof cancelIdleCallback === 'function') {
            cancelIdleCallback(idleHandle);
            idleHandle = undefined;
        }
    };
    onMounted(() => {
        if (pageActivated.value) return;
        warmTimer = setTimeout(() => {
            warmTimer = undefined;
            if (pageActivated.value) return;
            if (typeof requestIdleCallback === 'function') {
                idleHandle = requestIdleCallback(() => {
                    idleHandle = undefined;
                    pageActivated.value = true;
                }, { timeout: 1500 });
            } else {
                pageActivated.value = true;
            }
        }, 2500);
    });
    onBeforeUnmount(cancelWarm);
}

const projectsRef = computed(() => props.projects);
const threadsRef = computed(() => props.displayThreads);
const documentsRef = computed(() => props.docs);
const sectionsRef = computed(() => props.resolvedSidebarSections);
const sidebarQueryRef = computed(() => props.sidebarQuery);
const activeSectionsRef = computed(() => props.activeSections);
const expandedProjectsRef = computed(() => props.expandedProjects);
const activeThreadIdsRef = computed(() => props.activeThreadIds);
const activeDocumentIdsRef = computed(() => props.activeDocumentIds);
const footerActionsRef = computed(() => props.sidebarFooterActions);

// Footer action button theme props
const footerActionOverrides = useThemeOverrides({
    component: 'button',
    context: 'sidebar',
    identifier: 'sidebar.footer-action',
    isNuxtUI: true,
});

const footerActionButtonProps = computed(() => ({
    size: 'xs' as const,
    variant: 'ghost' as const,
    class: 'pointer-events-auto',
    ...footerActionOverrides.value,
}));

// Create environment for child components
const environment: SidebarEnvironment = {
    getMultiPane: () => {
        if (!sidebarMultiPaneApi) {
            throw new Error('Multi-pane API not available');
        }
        return sidebarMultiPaneApi;
    },
    getPanePluginApi: () =>
        (
            globalThis as typeof globalThis & {
                __or3PanePluginApi?: PanePluginApi | null;
            }
        ).__or3PanePluginApi || null,
    getProjects: () => projectsRef,
    getThreads: () => {
        props.observeSearchRows?.('threads');
        return threadsRef;
    },
    getDocuments: () => {
        props.observeSearchRows?.('documents');
        return documentsRef;
    },
    getSections: () => sectionsRef,
    getSidebarQuery: () => sidebarQueryRef,
    setSidebarQuery: (value: string) => emit('update:sidebar-query', value),
    getActiveSections: () => activeSectionsRef,
    setActiveSections: (sections) => emit('update:active-sections', sections),
    getExpandedProjects: () => expandedProjectsRef,
    setExpandedProjects: (projects) => emit('update:expandedProjects', projects),
    getActiveThreadIds: () => activeThreadIdsRef,
    setActiveThreadIds: (ids) => emit('update:active-thread-ids', ids),
    getActiveDocumentIds: () => activeDocumentIdsRef,
    setActiveDocumentIds: (ids) => emit('update:active-document-ids', ids),
    getSidebarFooterActions: () => footerActionsRef,
};

// Provide environment and page controls to child components
provideSidebarEnvironment(environment);

const injectedPageControls: SidebarPageControls = {
    get pageId() {
        return activePageId.value ?? null;
    },
    get isActive() {
        return activePageDef.value?.id === activePageId.value;
    },
    setActivePage,
    resetToDefault,
};

provideSidebarPageControls(injectedPageControls);

// Computed properties for dynamic rendering
const activePageComponent = computed(() => {
    return activePageDef.value?.component || SidebarHomePage;
});

// KeepAlive include must use component names defined inside each page via defineOptions({ name }).
// Since async wrappers don't expose inner component names, we rely on the convention that
// component names match page IDs (e.g., 'sidebar-home', 'sidebar-docs', 'sidebar-chats').
const keepAliveInclude = computed(() =>
    listSidebarPages.value
        .filter((page) => page.keepAlive)
        .map((page) => page.id)
);

// Props to pass to active page
const activePageProps = computed(() => {
    const pageControlProps = {
        pageId: activePageId.value,
        isActive: true,
        setActivePage,
        resetToDefault,
    };

    // The home page queries its own bounded item list. Do not feed the full
    // search/plugin entity collections into its reactive prop graph.
    if (activePageId.value === 'sidebar-home') {
        return {
            expandedProjects: props.expandedProjects,
            activeSections: props.activeSections,
            displayProjects: props.displayProjects,
            sidebarReadFailed: !!props.readError,
            sidebarQuery: props.sidebarQuery,
            activeDocumentIds: props.activeDocumentIds,
            activeThreadIds: props.activeThreadIds,
            sidebarFooterActions: props.sidebarFooterActions,
            resolvedSidebarSections: props.resolvedSidebarSections,
            ...pageControlProps,
        };
    }

    // For chats/docs pages, pass required IDs
    return {
        ...pageControlProps,
        ...(activePageId.value === 'sidebar-projects-home' || activePageId.value === 'sidebar-agents'
            ? { sidebarQuery: props.sidebarQuery }
            : {}),
        activeThreadIds: props.activeThreadIds,
        activeDocumentIds: props.activeDocumentIds,
    };
});

// Forward events from active page to parent
const forwardedEvents = Object.fromEntries(
    pageEvents.map(name => [name, (payload?: unknown) => emit(name, payload)])
);

// Refs for parent component access
const sideNavHeaderRef = ref<InstanceType<typeof SideNavHeader> | null>(null);

// Expose focusSearchInput to parent components
function focusSearchInput() {
    return sideNavHeaderRef.value?.focusSearchInput?.() ?? false;
}

defineExpose({
    focusSearchInput,
    setActivePage,
    resetToDefault,
});
</script>
