<template>
    <div
        class="flex w-full h-full max-md:flex-col flex-row"
        data-testid="sidebar-inner"
    >
        <!-- Icon rail: desktop/tablet only — mobile uses the bottom nav bar -->
        <SidebarSideNavContentCollapsed
            v-if="!isMobile"
            id="sidebar-content-collapsed"
            :active-thread="props.activeThread"
            @new-chat="onNewChat"
            @new-document="createDocument"
            @new-project="openCreateProject"
            @toggle-dashboard="emit('toggleDashboard')"
            @expand-sidebar="() => {}"
        />
        <SidebarSideNavContent
            ref="sideNavContentRef"
            id="sidebar-content-expanded"
            class="flex-1 min-w-0 min-h-0"
            :active-thread="props.activeThread"
            :items="items"
            :projects="projects"
            :expanded-projects="expandedProjects"
            :docs="docs"
            :list-height="listHeight"
            :active-sections="activeSections"
            :display-threads="displayThreads"
            :display-projects="displayProjects"
            :display-documents="displayDocuments"
            :sidebar-query="sidebarQuery"
            :active-document-ids="activeDocumentIds"
            :active-thread-ids="activeThreadIds"
            :sidebar-footer-actions="sidebarFooterActions"
            :resolved-sidebar-sections="resolvedSidebarSections"
            @update:sidebar-query="sidebarQuery = $event"
            @update:active-sections="activeSections = $event"
            @update:expanded-projects="expandedProjects = $event"
            @new-chat="onNewChat"
            @new-document="createDocument"
            @new-project="openCreateProject"
            @open-rename="openRename"
            @open-rename-project="openRenameProject"
            @add-to-project="openAddToProject"
            @add-document-to-project="openAddDocumentToProject"
            @add-chat-to-project="handleAddChatToProject"
            @add-document-to-project-root="handleAddDocumentToProject"
            @create-in-project-folder="handleCreateInProjectFolder"
            @rename-project="openRenameProject"
            @delete-project="confirmDeleteProject"
            @rename-entry="handleRenameEntry"
            @remove-from-project="handleRemoveFromProject"
            @chat-selected-from-project="onProjectChatSelected"
            @document-selected-from-project="onProjectDocumentSelected"
            @select-thread="selectChat"
            @rename-thread="openRename"
            @delete-thread="confirmDelete"
            @add-thread-to-project="openAddToProject"
            @select-document="selectDocument"
            @rename-document="openRename"
            @delete-document="confirmDeleteDocument"
            @add-document-to-project-from-list="openAddDocumentToProject"
            @sidebar-footer-action="handleSidebarFooterAction"
        />
        <!-- Mobile-only bottom navigation bar (replaces the icon rail) -->
        <SidebarSideMobileBottomNav
            v-if="isMobile"
            @new-chat="onNewChat"
            @new-document="createDocument"
            @new-project="openCreateProject"
            @focus-search="openCommandPalette"
            @toggle-dashboard="emit('toggleDashboard')"
        />
    </div>

    <SidebarEntityModals
        :rename-modal-props="renameModalProps"
        :show-rename-modal="showRenameModal"
        :rename-title="renameTitle"
        :is-renaming-doc="isRenamingDoc"
        :icon-edit="iconEdit"
        :rename-project-modal-props="renameProjectModalProps"
        :show-rename-project-modal="showRenameProjectModal"
        :rename-project-name="renameProjectName"
        :icon-folder="iconFolder"
        :delete-thread-modal-props="deleteThreadModalProps"
        :show-delete-modal="showDeleteModal"
        :thread-has-descendants="threadHasDescendants"
        :delete-document-modal-props="deleteDocumentModalProps"
        :show-delete-document-modal="showDeleteDocumentModal"
        :document-trash-enabled="documentTrashEnabled"
        :delete-project-modal-props="deleteProjectModalProps"
        :show-delete-project-modal="showDeleteProjectModal"
        :delete-target-title="deleteTargetTitle"
        @update:show-rename-modal="showRenameModal = $event"
        @update:rename-title="renameTitle = $event"
        @save-rename="saveRename"
        @update:show-rename-project-modal="showRenameProjectModal = $event"
        @update:rename-project-name="renameProjectName = $event"
        @save-rename-project="saveRenameProject"
        @update:show-delete-modal="showDeleteModal = $event"
        @delete-thread="deleteThread"
        @soft-delete-thread="softDeleteThread"
        @update:show-delete-document-modal="showDeleteDocumentModal = $event"
        @delete-document="deleteDocument"
        @update:show-delete-project-modal="showDeleteProjectModal = $event"
        @delete-project="deleteProject"
    />

    <SidebarCreateProjectModal
        v-if="createProjectModalActivated"
        :modal-props="createProjectModalProps"
        :open="showCreateProjectModal"
        title="New Project"
        :name="createProjectState.name"
        :description="createProjectState.description"
        :name-error="createProjectErrors.name"
        :icon-folder="iconFolder"
        :loading-icon="iconLoading"
        :loading="creatingProject"
        :form-field-props="sidebarFormFieldProps"
        @update:open="showCreateProjectModal = $event"
        @update:name="createProjectState.name = $event"
        @update:description="createProjectState.description = $event"
        @close="closeCreateProject"
        @submit="submitCreateProject"
    />

    <SidebarAddToProjectModal
        v-if="addToProjectModalActivated"
        :modal-props="addToProjectModalProps"
        :open="showAddToProjectModal"
        title="Add to project"
        :mode="addMode"
        :selected-project-id="selectedProjectId"
        :new-project-name="newProjectName"
        :new-project-description="newProjectDescription"
        :error-message="addToProjectError"
        :project-select-options="projectSelectOptions"
        :icon-folder="iconFolder"
        :loading-icon="iconLoading"
        :loading="addingToProject"
        :form-field-props="sidebarFormFieldProps"
        :select-props="sidebarProjectSelectProps"
        @update:open="showAddToProjectModal = $event"
        @update:mode="addMode = $event"
        @update:selected-project-id="selectedProjectId = $event"
        @update:new-project-name="newProjectName = $event"
        @update:new-project-description="newProjectDescription = $event"
        @close="closeAddToProject"
        @submit="submitAddToProject"
    />
</template>

<script setup lang="ts">
import { policyNumber } from '~~/shared/config/operator-policy';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { useSignInGate } from '~/composables/auth/useSignInGate';
import {
    onMounted,
    onUnmounted,
    ref,
    shallowRef,
    watch,
    computed,
    nextTick,
    defineAsyncComponent,
} from 'vue';
import { useHooks } from '~/core/hooks/useHooks';
import { liveQuery } from 'dexie';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { ThreadHasDescendantsError } from '~/db/threads';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { parseFileHashes } from '~/db/files-util';
import { useRuntimeConfig, useToast } from '#imports';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { captureProjectOperation } from '~/utils/projects/operation';
import { workspaceRevision } from '~/utils/chat/workspace-items';
import { getActiveWorkspaceId } from '~/db/client';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { presentError } from '~~/shared/errors';
import { PROJECT_POST_TYPES, ProjectSettingsSchema, readPersistedProjectRecord } from '~~/shared/projects/workspace';
import { projectSettingsId } from '~/db/project-workspace';
import {
    db,
    upsert,
    del as dbDel,
    type Post,
    type Project,
    type Thread,
} from '~/db'; // Dexie + barrel helpers
import { nowSec } from '~/db/util';
import { DocumentConflictError, updateDocument } from '~/db/documents';
import { loadDocument } from '~/composables/documents/useDocumentsStore';
import { useProjectSidebar } from '~/composables/sidebar/useProjectSidebar';
import { useProjectsCrud } from '~/composables/projects/useProjectsCrud';
import { useIcon } from '~/composables/useIcon';
import { useOr3Config } from '~/composables/useOr3Config';
import {
    normalizeProjectData,
    type ProjectEntry,
    type ProjectEntryKind,
} from '~/utils/projects/normalizeProjectData';
import { relatedChatsNotice } from '~/utils/projects/related-chats';
import { createSidebarModalProps } from '~/components/sidebar/modalProps';
import type { ThreadItem, DocumentItem } from '~/types/sidebar';
import { getOpenDocumentIds, getOpenThreadIds } from '~/utils/multiPaneHelpers';
const SidebarAddToProjectModal = defineAsyncComponent(() => import('./SidebarAddToProjectModal.vue'));
const SidebarCreateProjectModal = defineAsyncComponent(() => import('./SidebarCreateProjectModal.vue'));
import {
    isDocumentPost,
    type SidebarRenamePayload,
} from '~/core/sidebar/sidebar-types';
import { useResolvedSidebarSections } from '~/core/sidebar/sidebar-section-components';
import { useSidebarThemeProps } from '~/composables/sidebar/useSidebarThemeProps';
import { isMobile } from '~/state/global';

const iconEdit = useIcon('ui.edit');
const workspaceSession = useLocalWorkspaceSession();
const { promptSignIn } = useSignInGate();
const runtimeConfig = useRuntimeConfig();
function requireCreationSignIn(): boolean {
    if (workspaceSession.value?.session?.role === 'viewer') return true;
    if (runtimeConfig.public.ssrAuthEnabled === true && workspaceSession.value !== null
        && workspaceSession.value.session?.authenticated !== true) {
        promptSignIn();
        return true;
    }
    return false;
}
const documentTrashEnabled = computed(() => !useRuntimeConfig().public.ssrAuthEnabled
    || (workspaceSession.value?.appAccessAllowed === true && workspaceSession.value.workspaceItemCapability === 'v1'));
const iconFolder = useIcon('sidebar.folder');
const iconLoading = useIcon('ui.loading');

// (Temporarily removed virtualization for chats — use simple list for now)

const {
    createProject: createProjectCrud,
    renameProject: renameProjectCrud,
    deleteProject: deleteProjectCrud,
    createThreadEntry,
    createDocumentEntry,
    updateProjectEntries,
    syncProjectEntryTitle,
} = useProjectsCrud();

const or3Config = useOr3Config();
const documentsEnabled = computed(() => or3Config.features.documents.enabled);

// Section visibility (multi-select) defaults to all on
const activeSections = ref<{
    projects: boolean;
    chats: boolean;
    docs: boolean;
}>({ projects: true, chats: true, docs: documentsEnabled.value });

const props = defineProps<{
    activeThread?: string;
}>();

/**
 * Type for SideNavContent component instance with exposed methods
 */
interface SideNavContentInstance extends ComponentPublicInstance {
    focusSearchInput?: () => boolean;
    headerElement?: HTMLElement | null;
}

const sideNavContentRef = ref<SideNavContentInstance | null>(null);
const items = shallowRef<Thread[]>([]);
const projects = shallowRef<Array<Project & { pinned: boolean }>>([]);
const expandedProjects = ref<string[]>([]);
const listHeight = ref(400);
import { useSidebarSearch } from '~/composables/sidebar/useSidebarSearch';
import { useSidebarProjectDisplay } from '~/composables/sidebar/useSidebarProjectDisplay';
import {
    useSidebarSections,
    useSidebarFooterActions,
    type SidebarSection,
    type SidebarFooterActionEntry,
} from '~/composables/sidebar/useSidebarSections';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import {
    consumePaletteProjectReveal,
    subscribePaletteProjectReveal,
} from '~/core/search/command-palette/project-reveal';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import type { ComponentPublicInstance } from 'vue';
// Documents live query (docs only) to feed search
const docs = shallowRef<Post[]>([]);
let subDocs: { unsubscribe: () => void } | null = null;

const DEFAULT_PAGE_ID = 'sidebar-home';

const { activePageId, resetToDefault } = useActiveSidebarPage();

// Active item tracking (multi-pane aware). Uses global multi-pane API if present.
const activeDocumentIds = computed<string[]>(() => {
    return getOpenDocumentIds();
});
const openThreadIds = computed<string[]>(() => {
    const ids = getOpenThreadIds();
    if (ids.length) return ids;
    return props.activeThread ? [props.activeThread] : [];
});
// Opening a chat waits for its destination before the mobile drawer closes.
// Mark the tapped row at once; the open pane takes over when it resolves.
const pendingChatId = ref<string | null>(null);
let pendingChatTimer: ReturnType<typeof setTimeout> | undefined;
// Pane state churns while a chat opens; clear only when the open ids change.
watch(() => openThreadIds.value.join('\n'), () => { pendingChatId.value = null; });
const activeThreadIds = computed<string[]>(() =>
    pendingChatId.value && !openThreadIds.value.includes(pendingChatId.value)
        ? [pendingChatId.value]
        : openThreadIds.value);

const sidebarSections = useSidebarSections();
const resolvedSidebarSections =
    useResolvedSidebarSections(sidebarSections);

const getSidebarFooterContext = () => ({
    activeThreadId: activeThreadIds.value[0] ?? null,
    activeDocumentId: activeDocumentIds.value[0] ?? null,
    isCollapsed: false,
});

const sidebarFooterActions = useSidebarFooterActions(getSidebarFooterContext);

const {
    projectSelect: sidebarProjectSelectProps,
    formField: sidebarFormFieldProps,
} = useSidebarThemeProps();

async function handleSidebarFooterAction(entry: SidebarFooterActionEntry) {
    if (entry.disabled) return;
    try {
        await entry.action.handler(getSidebarFooterContext());
    } catch (error) {
        console.error(
            `[Sidebar] footer action "${entry.action.id}" failed`,
            error
        );
    }
}

const {
    query: sidebarQuery,
    threadResults,
    projectResults,
    documentResults,
} = useSidebarSearch(items, projects, docs);

const { displayThreads, displayProjects, displayDocuments } =
    useSidebarProjectDisplay({
        sidebarQuery,
        items,
        projects,
        docs,
        threadResults,
        projectResults,
        documentResults: documentResults as Ref<Post[]>,
        documentsEnabled,
    });
function onEscapeClear() {
    if (sidebarQuery.value) sidebarQuery.value = '';
}
let sub: { unsubscribe: () => void } | null = null;
let subProjects: { unsubscribe: () => void } | null = null;
let stopWorkspaceSubscription: (() => void) | null = null;
let searchBinding = 0;
let workspaceQueriesMounted = false;
let sidebarDisposed = false;

// Virtualization removed — always render the simple list for chats.

// Calculate list height using specific element IDs for accuracy
import { inject, type Ref } from 'vue';
import {
    useResizeObserver,
    useEventListener,
    useDebounceFn,
} from '@vueuse/core';

// Inject header height at setup level
const topHeaderHeightInjected = inject<Ref<number> | undefined>('topHeaderHeight', undefined);

// Debounce resize recomputation
const recomputeListHeight = useDebounceFn(() => {
    // Get the viewport height
    const viewportHeight = window.innerHeight;

    // Get specific element heights
    const topHeaderHeight = topHeaderHeightInjected?.value || 48;

    const sideNavHeaderElement = sideNavContentRef.value?.headerElement;
    const sideNavHeaderHeight = sideNavHeaderElement?.offsetHeight || 67.3;

    // Calculate available space for the list
    // Add extra padding to account for borders, margins, and visual gaps (20px total)
    const available = viewportHeight - topHeaderHeight - sideNavHeaderHeight;

    listHeight.value = available > 100 ? available : 100;
}, 50);

// Ref for observed header element
const sideNavHeaderElementRef = computed(
    () => sideNavContentRef.value?.headerElement ?? null
);

// Setup resize observer on sidebar header element (VueUse handles cleanup)
if (import.meta.client) {
    useResizeObserver(sideNavHeaderElementRef, () => {
        recomputeListHeight();
    });
}

// Listen to window resize (VueUse handles cleanup)
useEventListener(window, 'resize', recomputeListHeight);

// Watch injected height changes
if (topHeaderHeightInjected) {
    watch(topHeaderHeightInjected, recomputeListHeight);
}

function bindProjectQuery() {
    subProjects?.unsubscribe();
    const workspaceDb = getDb(); const generation = getWorkspaceGeneration();
    const fullCatalog = Boolean(sidebarQuery.value.trim() || showAddToProjectModal.value);
    subProjects = liveQuery(async () => {
        const recent = workspaceDb.projects.orderBy('updated_at').reverse().filter(project => !project.deleted);
        const [settings, projects] = await Promise.all([
            workspaceDb.posts.where('postType').equals(PROJECT_POST_TYPES.settings).toArray(),
            (fullCatalog ? recent : recent.limit(Math.max(6, policyNumber('workspaceDefaults.navigation.recentProjects', 5)))).toArray(),
        ]);
        const pinnedIds = new Set(settings.flatMap(row =>
            !row.deleted && row.id === projectSettingsId(row.title)
                && readPersistedProjectRecord(ProjectSettingsSchema, row.content)?.pinned ? [row.title] : [],
        ));
        if (!fullCatalog && pinnedIds.size) {
            const recentIds = new Set(projects.map(project => project.id));
            const missing = await workspaceDb.projects.bulkGet([...pinnedIds].filter(id => !recentIds.has(id)));
            for (const project of missing) if (project && !project.deleted) projects.push(project);
        }
        const ordered = projects.map(project => ({ ...project, pinned: pinnedIds.has(project.id) }));
        ordered.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at);
        return fullCatalog ? ordered : ordered.slice(0, Math.max(6, policyNumber('workspaceDefaults.navigation.recentProjects', 5)));
    }).subscribe({
        next: rows => { if (generation === getWorkspaceGeneration()) projects.value = rows; },
        error: err => console.error("projects liveQuery error", err),
    });
}

function bindSearchQueries() {
    const binding = ++searchBinding;
    sub?.unsubscribe();
    subDocs?.unsubscribe();
    items.value = [];
    docs.value = [];
    if (!sidebarQuery.value.trim()) return;
    const workspaceDb = getDb();
    const generation = getWorkspaceGeneration();
    // Threads subscription (sorted by last opened, excluding deleted)
    sub = liveQuery(() =>
        workspaceDb.threads
            .orderBy('updated_at')
            .reverse()
            .filter((t) => !t.deleted)
            .toArray()
    ).subscribe({
        next: (results) => {
            if (binding === searchBinding && generation === getWorkspaceGeneration()) items.value = results;
        },
        error: (err) => console.error('liveQuery error', err),
    });
    if (documentsEnabled.value) {
        // Documents subscription (docs only, excluding deleted)
        subDocs = liveQuery(() =>
            workspaceDb.posts
                .where('postType')
                .equals('doc')
                .and(isVisibleWorkspaceItem)
                .toArray()
        ).subscribe({
            next: (res) => {
                if (binding !== searchBinding || generation !== getWorkspaceGeneration()) return;
                docs.value = res.map((d: any) => ({ ...d }));
            },
            error: (err) => console.error('documents liveQuery error', err),
        });
    } else {
        docs.value = [];
    }
}

function bindWorkspaceQueries() {
    projects.value = [];
    bindSearchQueries();
    bindProjectQuery();
}

watch(() => Boolean(sidebarQuery.value.trim()), () => {
    if (workspaceQueriesMounted) bindSearchQueries();
}, { flush: 'sync' });

onMounted(async () => {
    await nextTick();
    if (sidebarDisposed) return;
    recomputeListHeight();
    workspaceQueriesMounted = true;
    bindWorkspaceQueries();
    stopWorkspaceSubscription = subscribeActiveWorkspaceDb(bindWorkspaceQueries);
});

// Re-measure bottom pad when data that can change nav size or list height updates (debounced by nextTick)
watch([projects, expandedProjects, sidebarFooterActions], () => {
    nextTick(() => {
        recomputeListHeight();
    });
});

// (Removed verbose debug watcher)

// --------------- Command palette project reveal ---------------
const { open: openCommandPalette } = useCommandPalette();

const { openProjectSidebar } = useProjectSidebar();
const projectNavigationToast = useToast();
const notifyRelatedChats = (count: number) => {
    const notice = relatedChatsNotice(count);
    if (notice) projectNavigationToast.add(notice);
};
let stopRevealSubscription: (() => void) | null = null;
async function revealProject(projectId: string) {
    if (!projectId) return;
    try {
        await openProjectSidebar(projectId);
    } catch (error) {
        projectNavigationToast.add({
            title: 'Project unavailable',
            description: error instanceof Error ? error.message : 'Could not open project.',
            color: 'error',
        });
    }
}

onMounted(() => {
    stopRevealSubscription = subscribePaletteProjectReveal((request) => {
        consumePaletteProjectReveal();
        void revealProject(request.projectId);
    });
    // A request may have landed before this sidebar mounted.
    const pending = consumePaletteProjectReveal();
    if (pending) void revealProject(pending.projectId);
});

onUnmounted(() => {
    clearTimeout(pendingChatTimer);
    sidebarDisposed = true;
    workspaceQueriesMounted = false;
    searchBinding++;
    stopWorkspaceSubscription?.();
    sub?.unsubscribe();
    subProjects?.unsubscribe();
    subDocs?.unsubscribe();
    stopRevealSubscription?.();
});

const emit = defineEmits<{
    (e: 'chatSelected', id: string, title?: string): void;
    (e: 'newChat'): void;
    (e: 'newDocument', initial?: { title?: string }): void;
    (e: 'documentSelected', id: string): void;
    (e: 'toggleDashboard'): void;
}>();

const hooks = useHooks();
const toast = useToast();

// ----- Actions: menu, rename, delete -----
const showRenameModal = ref(false);
const renameId = ref<string | null>(null);
const renameTitle = ref('');
const renameMetaKind = ref<'chat' | 'doc' | null>(null);
const isRenamingDoc = computed(() => renameMetaKind.value === 'doc');

const renameModalProps = createSidebarModalProps('sidebar.rename', {
    ui: { footer: 'justify-end' },
});

const renameProjectModalProps = createSidebarModalProps(
    'sidebar.rename-project',
    {
        ui: { footer: 'justify-end' },
    }
);

const showDeleteModal = ref(false);
const deleteId = ref<string | null>(null);
const threadHasDescendants = ref(false);
let deleteWorkspaceGeneration = getWorkspaceGeneration();
const deleteThreadModalProps = createSidebarModalProps(
    'sidebar.delete-thread',
    {
        ui: { footer: 'justify-end' },
        class: 'border-[var(--md-border-width)]',
    }
);
// Document delete state
const showDeleteDocumentModal = ref(false);
const deleteDocumentId = ref<string | null>(null);
// Name shown in the delete confirmations so the user knows what they're removing.
const deleteTargetTitle = ref('');
const deleteDocumentModalProps = createSidebarModalProps(
    'sidebar.delete-document',
    {
        ui: { footer: 'justify-end' },
        class: 'border-[var(--md-border-width)]',
    }
);

// Project delete state
const showDeleteProjectModal = ref(false);
const deleteProjectId = ref<string | null>(null);
const deleteProjectModalProps = createSidebarModalProps(
    'sidebar.delete-project',
    {
        ui: { footer: 'justify-end' },
        class: 'border-[var(--md-border-width)]',
    }
);

async function openRename(target: SidebarRenamePayload) {
    // Case 1: payload from project tree: { projectId, entryId, kind }
    if ('entryId' in target) {
        const { entryId, kind } = target;
        if (kind === 'chat') {
            const t = await db.threads.get(entryId);
            renameId.value = entryId;
            renameTitle.value = t?.title || 'New Thread';
            showRenameModal.value = true;
            renameMetaKind.value = 'chat';
        } else if (kind === 'doc') {
            const doc = await db.posts.get(entryId);
            if (isDocumentPost(doc)) {
                renameId.value = entryId;
                renameTitle.value = doc.title || 'Untitled';
                showRenameModal.value = true;
                renameMetaKind.value = 'doc';
            }
        }
        return;
    }
    // Case 1b: direct doc rename trigger { docId }
    if ('docId' in target) {
        const doc = await db.posts.get(target.docId);
        if (isDocumentPost(doc)) {
            renameId.value = target.docId;
            renameTitle.value = doc.title || 'Untitled';
            showRenameModal.value = true;
            renameMetaKind.value = 'doc';
            return;
        }
    }
    // Case 2: direct thread or document object
    if ('id' in target) {
        renameId.value = target.id;
        renameTitle.value = 'title' in target ? (target.title ?? '') : '';
        showRenameModal.value = true;
        renameMetaKind.value =
            'postType' in target && target.postType === 'doc' ? 'doc' : 'chat';
    }
}

async function saveRename() {
    if (!renameId.value) return;
    const title = renameTitle.value.trim();
    if (!title) return;
    // Determine if it's a thread or document by checking posts table first
    const maybeDoc = await db.posts.get(renameId.value);
    const now = nowSec();
    if (isDocumentPost(maybeDoc)) {
        // Update doc title via documents API (fires hooks for sidebar refresh)
        try {
            await updateDocument(renameId.value, { title });
        } catch (error) {
            if (!(error instanceof DocumentConflictError)) throw error;
            // The document changed while the rename was prepared; nothing was
            // overwritten. Keep the modal and typed title so the user can retry.
            toast.add({
                color: 'warning',
                title: 'Document: rename not saved',
                description:
                    'This document changed while you were renaming it. Nothing was overwritten; try again.',
            });
            return;
        }
        // Refresh open document state if loaded in editor
        try {
            await loadDocument(renameId.value);
        } catch {}
        // Sync inside projects
        try {
            await syncProjectEntryTitle(
                renameId.value,
                'doc',
                title
            );
        } catch (e) {
            console.error('project doc title sync failed', e);
        }
    } else {
        const t = await db.threads.get(renameId.value);
        if (!t) return;
        await upsert.thread({
            ...t,
            title_source: 'manual',
            title,
            updated_at: now,
        });
        // Sync title inside any project entries containing this thread
        try {
            await syncProjectEntryTitle(
                renameId.value,
                'chat',
                title
            );
        } catch (e) {
            console.error('project title sync failed', e);
        }
    }
    showRenameModal.value = false;
    renameId.value = null;
    renameTitle.value = '';
    renameMetaKind.value = null;
}

function confirmDelete(thread: ThreadItem) {
    threadHasDescendants.value = false;
    deleteWorkspaceGeneration = getWorkspaceGeneration();
    deleteId.value = thread.id;
    deleteTargetTitle.value = thread.title?.trim() || 'Untitled';
    showDeleteModal.value = true;
}

// Confirm deletion of a project (opens modal)
function confirmDeleteProject(projectOrId: string | Project) {
    const id =
        typeof projectOrId === 'string'
            ? projectOrId
            : projectOrId && typeof projectOrId === 'object'
              ? projectOrId.id
              : null;
    if (!id) return;
    deleteProjectId.value = id as string;
    deleteTargetTitle.value =
        (typeof projectOrId === 'object' ? projectOrId.name : null) ||
        projects.value.find((project) => project.id === id)?.name ||
        '';
    showDeleteProjectModal.value = true;
}

async function deleteThread() {
    if (!deleteId.value || deleteWorkspaceGeneration !== getWorkspaceGeneration()) return;
    const id = deleteId.value;
    try { await dbDel.hard.thread(id); }
    catch (error) {
        if (error instanceof ThreadHasDescendantsError && deleteId.value === id && deleteWorkspaceGeneration === getWorkspaceGeneration()) {
            threadHasDescendants.value = true; return;
        }
        toast.add({
            title: 'Could not delete chat',
            description: 'The delete operation could not be completed. Please try again.',
            color: 'error',
        });
        return;
    }
    if (deleteId.value !== id || deleteWorkspaceGeneration !== getWorkspaceGeneration()) return;
    showDeleteModal.value = false;
    deleteId.value = null;
}

async function softDeleteThread() {
    if (!deleteId.value || !threadHasDescendants.value || deleteWorkspaceGeneration !== getWorkspaceGeneration()) return;
    const id = deleteId.value;
    try { await dbDel.soft.thread(id); }
    catch {
        toast.add({
            title: 'Could not move chat to Trash',
            description: 'The operation could not be completed. Please try again.',
            color: 'error',
        });
        return;
    }
    if (deleteId.value !== id || deleteWorkspaceGeneration !== getWorkspaceGeneration()) return;
    showDeleteModal.value = false; deleteId.value = null; threadHasDescendants.value = false;
}

async function deleteProject() {
    if (!deleteProjectId.value) return;
    try {
        await deleteProjectCrud(deleteProjectId.value);
    } catch (e) {
        console.error('delete project failed', e);
        toast.add({
            title: 'Could not delete project',
            description: 'The delete operation could not be completed. Please try again.',
            color: 'error',
        });
    } finally {
        showDeleteProjectModal.value = false;
        deleteProjectId.value = null;
    }
}

// Document delete handling
function confirmDeleteDocument(doc: DocumentItem) {
    deleteDocumentId.value = doc.id;
    deleteTargetTitle.value = doc.title?.trim() || 'Untitled';
    showDeleteDocumentModal.value = true;
}
async function deleteDocument() {
    if (!deleteDocumentId.value) return;
    try {
        await removeDocument(deleteDocumentId.value);
    } catch (error) {
        // Keep the dialog open so the user can retry or cancel.
        toast.add({
            title: documentTrashEnabled.value ? 'Could not move document to Trash' : 'Could not delete document',
            description: presentError(error).message,
            color: 'error',
        });
        return;
    }
    showDeleteDocumentModal.value = false;
    deleteDocumentId.value = null;
}
async function removeDocument(documentId: string) {
    if (documentTrashEnabled.value) {
        const scope = captureWorkspaceOperation({ subject: null, workspaceId: getActiveWorkspaceId() ?? 'local',
            threadId: 'sidebar-documents', messageId: null, callId: createRuntimeUuid(), requestId: createRuntimeUuid(), abortSignal: new AbortController().signal });
        const { updateWorkspaceFile } = await import('~/db/workspace-files');
        const row = await scope.db.posts.get(documentId);
        scope.assertCurrent('write');
        if (!row) throw new Error('This document is unavailable.');
        await updateWorkspaceFile(scope, row.id, await workspaceRevision(row), { trashed: true });
    } else await dbDel.hard.document(documentId);
}

async function onNewChat() {
    emit('newChat');
    await hooks.doAction('ui.chat.new:action:after', {});
}

async function selectChat(id: string) {
    pendingChatId.value = id;
    clearTimeout(pendingChatTimer);
    // An abandoned or refused open must not leave a stale highlight.
    pendingChatTimer = setTimeout(() => { pendingChatId.value = null; }, 2000);
    await hooks.doAction('ui.sidebar.select:action:before', {
        kind: 'chat',
        id,
    });
    emit('chatSelected', id, items.value.find((thread) => thread.id === id)?.title ?? undefined);
    await hooks.doAction('ui.sidebar.select:action:after', {
        kind: 'chat',
        id,
    });
}
async function selectDocument(id: string) {
    await hooks.doAction('ui.sidebar.select:action:before', {
        kind: 'doc',
        id,
    });
    emit('documentSelected', id);
    await hooks.doAction('ui.sidebar.select:action:after', { kind: 'doc', id });
}
async function onProjectChatSelected(id: string) {
    await selectChat(id);
}
async function onProjectDocumentSelected(id: string) {
    await selectDocument(id);
}

// ---- Project Tree Handlers ----
async function handleAddChatToProject(projectId: string, folder?: string) {
    try {
        const origin = folder ? captureProjectOperation() : undefined;
        const created = await createThreadEntry(projectId);
        if (!created) return;
        if (origin && folder) await placeNewShortcutItem(origin, projectId, folder, { kind: 'chat', item_id: created.id });
        if (!expandedProjects.value.includes(projectId))
            expandedProjects.value.push(projectId);
        emit('chatSelected', created.id);
    } catch (e) {
        console.error('add chat to project failed', e);
    }
}

async function handleAddDocumentToProject(projectId: string, folder?: string) {
    try {
        const origin = folder ? captureProjectOperation() : undefined;
        const doc = await createDocumentEntry(projectId);
        if (!doc) return;
        if (origin && folder) await placeNewShortcutItem(origin, projectId, folder, { kind: 'document', item_id: doc.id });
        if (!expandedProjects.value.includes(projectId))
            expandedProjects.value.push(projectId);
        emit('documentSelected', doc.id);
    } catch (e) {
        console.error('add document to project failed', e);
    }
}

async function placeNewShortcutItem(origin: ReturnType<typeof captureWorkspaceOperation>, projectId: string,
    folder: string, item: import('~~/shared/explorer/records').ExplorerItemRef) {
    const { moveExplorerRows } = await import('~/db/explorer');
    try {
        await moveExplorerRows(origin, { kind: 'project', project_id: projectId }, [{ row: { kind: 'item', item }, expected: null }], folder);
    } catch {
        origin.assertCurrent();
        toast.add({ title: 'Saved to the project root', description: 'The selected folder could not be used.', color: 'warning' });
    }
}

function handleCreateInProjectFolder(payload: { kind: 'chat' | 'document'; projectId: string; folder: { id: string } }) {
    return payload.kind === 'chat' ? handleAddChatToProject(payload.projectId, payload.folder.id)
        : handleAddDocumentToProject(payload.projectId, payload.folder.id);
}

// ---- Project Rename Modal Logic ----
const showRenameProjectModal = ref(false);
const renameProjectId = ref<string | null>(null);
const renameProjectName = ref('');

async function openRenameProject(projectId: string) {
    const project =
        projects.value.find((p) => p.id === projectId) ||
        (await db.projects.get(projectId));
    if (!project) return;
    renameProjectId.value = projectId;
    renameProjectName.value = project.name || '';
    showRenameProjectModal.value = true;
}

async function saveRenameProject() {
    if (!renameProjectId.value) return;
    const name = renameProjectName.value.trim();
    if (!name) return;
    try {
        await renameProjectCrud(renameProjectId.value, name);
        showRenameProjectModal.value = false;
        renameProjectId.value = null;
        renameProjectName.value = '';
    } catch (e) {
        console.error('rename project failed', e);
    }
}

async function handleRenameEntry(payload: {
    projectId: string;
    entryId: string;
    kind?: ProjectEntryKind;
}) {
    try {
        const project = await db.projects.get(payload.projectId);
        if (!project) return;
        const entries = normalizeProjectData(project.data);
        const entry = entries.find((d) => d.id === payload.entryId);
        if (!entry) return;
        const newName = prompt('Rename entry', entry.name || '');
        if (newName == null) return;
        const name = newName.trim();
        if (!name) return;
        entry.name = name;
        if (!entry.kind && payload.kind) entry.kind = payload.kind;
        await updateProjectEntries(payload.projectId, entries);
        if (payload.kind === 'chat') {
            // sync thread title too
            const t = await db.threads.get(payload.entryId);
            if (t && t.title !== name) {
                await upsert.thread({
                    ...t,
                    title_source: 'manual',
                    title: name,
                    updated_at: nowSec(),
                });
            }
        }
    } catch (e) {
        console.error('rename entry failed', e);
    }
}

async function handleRemoveFromProject(payload: {
    projectId: string;
    entryId: string;
    kind?: ProjectEntryKind;
}) {
    try {
        const project = await db.projects.get(payload.projectId);
        if (!project) return;
        const entries = normalizeProjectData(project.data);
        const idx = entries.findIndex((d) => d.id === payload.entryId);
        if (idx === -1) return;
        const [removed] = entries.splice(idx, 1);
        notifyRelatedChats(await updateProjectEntries(payload.projectId, entries));
        // Its Knowledge would otherwise keep feeding the project's chats.
        if (removed && (removed.kind === 'doc' || removed.kind === 'file')) {
            const { captureProjectOperation } = await import('~/utils/projects/operation');
            const { removeProjectKnowledge } = await import('~/utils/projects/source-intake');
            await removeProjectKnowledge(captureProjectOperation(), payload.projectId, removed.id);
        }
    } catch (e) {
        console.error('remove from project failed', e);
    }
}

// ---- Project Creation ----
const showCreateProjectModal = ref(false);
const createProjectModalActivated = ref(false);
watch(showCreateProjectModal, open => { if (open) createProjectModalActivated.value = true; });
const creatingProject = ref(false);
const createProjectState = ref<{ name: string; description: string }>({
    name: '',
    description: '',
});
const createProjectErrors = ref<{ name?: string }>({});
const createProjectModalProps = createSidebarModalProps(
    'sidebar.create-project',
    {
        ui: { footer: 'justify-end' },
    }
);

function openCreateProject() {
    if (requireCreationSignIn()) return;
    showCreateProjectModal.value = true;
    createProjectState.value = { name: '', description: '' };
    createProjectErrors.value = {};
}
function closeCreateProject() {
    showCreateProjectModal.value = false;
}

async function submitCreateProject() {
    if (!showCreateProjectModal.value || creatingProject.value) return;
    if (requireCreationSignIn()) {
        closeCreateProject();
        return;
    }
    const name = createProjectState.value.name.trim();
    if (!name) {
        createProjectErrors.value.name = 'Title required';
        return;
    }
    creatingProject.value = true;
    try {
        const newId = await createProjectCrud({
            name,
            description:
                createProjectState.value.description?.trim() || undefined,
        });
        // Auto expand the new project
        if (!expandedProjects.value.includes(newId))
            expandedProjects.value.push(newId);
        if (activePageId.value === 'sidebar-projects-home')
            await openProjectSidebar(newId, 'projects');
        closeCreateProject();
    } catch (e) {
        console.error('Failed to create project', e);
    } finally {
        creatingProject.value = false;
    }
}


// ---- Add To Project Flow ----
const showAddToProjectModal = ref(false);
const addToProjectModalActivated = ref(false);
watch(showAddToProjectModal, open => { if (open) addToProjectModalActivated.value = true; });
const addToProjectThreadId = ref<string | null>(null);
// Support documents
const addToProjectDocumentId = ref<string | null>(null);
const addMode = ref<'select' | 'create'>('select');
const selectedProjectId = ref<string | undefined>(undefined);
const newProjectName = ref('');
const newProjectDescription = ref('');
const addingToProject = ref(false);
const addToProjectError = ref<string | null>(null);
const addToProjectModalProps = createSidebarModalProps(
    'sidebar.add-to-project',
    {
        ui: { footer: 'justify-end' },
    }
);

watch(() => Boolean(sidebarQuery.value.trim() || showAddToProjectModal.value), bindProjectQuery);

const projectSelectOptions = computed(() =>
    projects.value.map((p) => ({ label: p.name, value: p.id }))
);

function openAddToProject(thread: any) {
    addToProjectThreadId.value = thread.id;
    addToProjectDocumentId.value = null;
    addMode.value = 'select';
    selectedProjectId.value = undefined;
    newProjectName.value = '';
    newProjectDescription.value = '';
    addToProjectError.value = null;
    showAddToProjectModal.value = true;
}
function openAddDocumentToProject(doc: any) {
    addToProjectDocumentId.value = doc.id;
    addToProjectThreadId.value = null;
    addMode.value = 'select';
    selectedProjectId.value = undefined;
    newProjectName.value = '';
    newProjectDescription.value = '';
    addToProjectError.value = null;
    showAddToProjectModal.value = true;
}
function closeAddToProject() {
    showAddToProjectModal.value = false;
    addToProjectThreadId.value = null;
    addToProjectDocumentId.value = null;
}

async function submitAddToProject() {
    if (!showAddToProjectModal.value || addingToProject.value) return;
    if (!addToProjectThreadId.value && !addToProjectDocumentId.value) return;
    addToProjectError.value = null;
    addingToProject.value = true;
    try {
        let entry: ProjectEntry | null = null;
        if (addToProjectThreadId.value) {
            const thread = await db.threads.get(addToProjectThreadId.value);
            if (!thread) throw new Error('Thread not found');
            entry = {
                id: thread.id,
                name: thread.title || 'New Thread',
                kind: 'chat',
            };
        } else if (addToProjectDocumentId.value) {
            const doc = await db.posts.get(addToProjectDocumentId.value);
            if (!doc || doc.postType !== 'doc')
                throw new Error('Document not found');
            entry = {
                id: doc.id,
                name: doc.title || 'Untitled',
                kind: 'doc',
            };
        }
        if (!entry) throw new Error('Nothing to add');
        let projectId: string | null = null;
        if (addMode.value === 'create') {
            const projectName = newProjectName.value.trim();
            if (!projectName) {
                addToProjectError.value = 'Project name required';
                return;
            }
            const pid = await createProjectCrud({
                name: projectName,
                description: newProjectDescription.value.trim() || undefined,
            });
            notifyRelatedChats(await updateProjectEntries(pid, [entry]));
            projectId = pid;
            if (!expandedProjects.value.includes(pid))
                expandedProjects.value.push(pid);
        } else {
            const targetProjectId = selectedProjectId.value;
            if (!targetProjectId) {
                addToProjectError.value = 'Select a project';
                return;
            }
            projectId = targetProjectId;
            const project = await db.projects.get(targetProjectId);
            if (!project) throw new Error('Project not found');
            const entries = normalizeProjectData(project.data);
            const existing = entries.find(
                (d) => d.id === entry.id && d.kind === entry.kind
            );
            if (!existing) entries.push(entry);
            else existing.name = entry.name;
            notifyRelatedChats(await updateProjectEntries(project.id, entries));
        }
        // Project chats read a document through its Knowledge binding; without
        // one every read is refused. Idempotent, so re-adding repairs a
        // document that was added before this binding existed.
        if (entry.kind === 'doc' && projectId) {
            const { captureProjectOperation } = await import('~/utils/projects/operation');
            const { addProjectDocument } = await import('~/utils/projects/source-intake');
            await addProjectDocument(captureProjectOperation(), projectId, entry.id);
        }
        closeAddToProject();
    } catch (e: any) {
        console.error('add to project failed', e);
        addToProjectError.value = e?.message || 'Failed to add';
    } finally {
        addingToProject.value = false;
    }
}

// New documents start as "Untitled"; the editor focuses the title for naming.
function createDocument() {
    if (documentsEnabled.value && !requireCreationSignIn()) emit('newDocument');
}

// Expose focusSearchInput to parent components
async function focusSearchInput() {
    if (activePageId.value !== DEFAULT_PAGE_ID) {
        const switched = await resetToDefault();
        if (!switched) return false;
        await nextTick();
    }

    let focused = sideNavContentRef.value?.focusSearchInput?.() ?? false;
    if (focused) return true;

    await nextTick();
    focused = sideNavContentRef.value?.focusSearchInput?.() ?? false;
    return focused;
}

async function activateDefaultPage() {
    if (activePageId.value === DEFAULT_PAGE_ID) return true;
    return await resetToDefault();
}

defineExpose({
    focusSearchInput,
    createDocument,
    openCreateProject,
    activateDefaultPage,
});
</script>

<style>
/* Transient orientation cue after the command palette reveals a project. */
.or3-project-revealed > .project-root-toggle {
    outline: var(--md-border-width, 2px) solid var(--md-primary);
    outline-offset: -1px;
    background: color-mix(in srgb, var(--md-primary) 12%, transparent);
    transition: outline-color 200ms ease, background-color 200ms ease;
}
</style>
