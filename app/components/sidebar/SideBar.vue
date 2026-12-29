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
            :observe-search-rows="observeSearchRows"
            :read-error="searchFailed ? 'Couldn’t refresh search results.' : projectsFailed ? 'Couldn’t refresh projects.' : ''"
            :retry-reads="retrySidebarReads"
            :projects="projects"
            :expanded-projects="expandedProjects"
            :docs="docs"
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
            @add-to-project="openAddToProject({ kind: 'chat', threadId: $event.id })"
            @add-document-to-project="openAddToProject({ kind: 'doc', documentId: $event.id })"
            @add-chat-to-project="handleAddChatToProject"
            @add-document-to-project-root="handleAddDocumentToProject"
            @create-in-project-folder="handleCreateInProjectFolder"
            @rename-project="openRenameProject"
            @delete-project="confirmDeleteProject"
            @rename-entry="handleRenameEntry"
            @remove-from-project="handleRemoveFromProject"
            @chat-selected-from-project="selectChat"
            @document-selected-from-project="selectDocument"
            @select-thread="selectChat"
            @rename-thread="openRename"
            @delete-thread="confirmDelete"
            @add-thread-to-project="openAddToProject({ kind: 'chat', threadId: $event.id })"
            @select-document="selectDocument"
            @rename-document="openRename"
            @delete-document="confirmDeleteDocument"
            @add-document-to-project-from-list="openAddToProject({ kind: 'doc', documentId: $event.id })"
            @sidebar-footer-action="handleSidebarFooterAction"
        />
        <!-- Mobile-only bottom navigation bar (replaces the icon rail) -->
        <component
            :is="mobileNav"
            v-if="isMobile && mobileNav"
            @new-chat="onNewChat"
            @new-document="createDocument"
            @new-project="openCreateProject"
            @focus-search="openCommandPalette"
            @toggle-dashboard="emit('toggleDashboard')"
        />
        <UButton v-else-if="isMobile && navLoad.failedView.value" color="neutral" variant="ghost"
            class="min-h-11 w-full shrink-0 justify-center" @click="navLoad.retry()">
            Reload navigation
        </UButton>
    </div>

    <SidebarEntityModals
        v-if="entityModalsActivated"
        :rename-modal-props="renameModalProps"
        :show-rename-modal="showRenameModal"
        :rename-title="renameTitle"
        :is-renaming-doc="isRenamingDoc"
        :icon-edit="iconEdit"
        :rename-project-modal-props="renameProjectModalProps"
        :show-rename-project-modal="showRenameProjectModal"
        :rename-project-name="renameProjectName"
        :icon-folder="iconFolder"
        :delete-target="deleteTarget"
        :document-trash-enabled="documentTrashEnabled"
        @update:show-rename-modal="showRenameModal = $event"
        @update:rename-title="renameTitle = $event"
        @save-rename="saveRename"
        @update:show-rename-project-modal="showRenameProjectModal = $event"
        @update:rename-project-name="renameProjectName = $event"
        @save-rename-project="saveRenameProject"
        @cancel-delete="deleteTarget = null"
        @confirm-delete="deleteSelected"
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
        :open="addTarget !== null"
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
        @update:open="!$event && closeAddToProject()"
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
    inject,
    provide,
    readonly,
    getCurrentScope,
    onScopeDispose,
    onMounted,
    onUnmounted,
    ref,
    shallowRef,
    watch,
    computed,
    nextTick,
    defineAsyncComponent,
    type Ref,
} from 'vue';
import { useHooks } from '~/core/hooks/useHooks';
import { retryLiveQuery, SHORT_RETRY_DELAYS_MS } from '~/utils/db/live-query-retry';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { ThreadHasDescendantsError } from '~/db/threads';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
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
import SidebarEntityModals from './SidebarEntityModals.vue';
const SidebarAddToProjectModal = defineAsyncComponent(() => import('./SidebarAddToProjectModal.vue'));
const SidebarCreateProjectModal = defineAsyncComponent(() => import('./SidebarCreateProjectModal.vue'));
import { useNavigationLoad } from '~/utils/navigation-load';
import {
    isDocumentPost,
    type SidebarRenamePayload,
    type SidebarDeleteTarget,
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
}

const sideNavContentRef = ref<SideNavContentInstance | null>(null);
const items = shallowRef<Thread[]>([]);
const projects = shallowRef<Array<Project & { pinned: boolean }>>([]);
const expandedProjects = ref<string[]>([]);
import { matchesSidebarTitle } from '~/utils/sidebar/title-match';
import { useSidebarProjectDisplay } from '~/composables/sidebar/useSidebarProjectDisplay';
import {
    useSidebarSections,
    useSidebarFooterActions,
    type SidebarFooterActionEntry,
} from '~/composables/sidebar/useSidebarSections';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import {
    consumePaletteProjectReveal,
    subscribePaletteProjectReveal,
} from '~/core/search/command-palette/project-reveal';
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

const sidebarQuery = ref('');
const { displayProjects } = useSidebarProjectDisplay({ sidebarQuery, projects, documentsEnabled });

// Only extension pages and sections request the legacy entity collections.
// Built-in activity and project shortcuts already read their own bounded pages.
const readers = { threads: ref(0), documents: ref(0) };
const scopes = { threads: new WeakSet(), documents: new WeakSet() };
function observeSearchRows(kind: keyof typeof readers) {
    const scope = getCurrentScope() ?? readers;
    if (scopes[kind].has(scope)) return;
    scopes[kind].add(scope);
    const count = readers[kind];
    count.value++;
    if (getCurrentScope()) onScopeDispose(() => { count.value--; });
}
const displayThreads = computed(() => items.value.filter(row =>
    matchesSidebarTitle(row.title, sidebarQuery.value, 'Untitled Chat')));
const displayDocuments = computed(() => documentsEnabled.value && sidebarQuery.value.trim()
    ? docs.value.filter(row => matchesSidebarTitle(row.title, sidebarQuery.value, 'Untitled Document'))
    : undefined);
let sub: { unsubscribe: () => void } | null = null;
let subProjects: { unsubscribe: () => void } | null = null;
let stopWorkspaceSubscription: (() => void) | null = null;
const searchFailed = ref(false);
const projectsFailed = ref(false);
// The active workspace's projects have answered (rows or failure) at least
// once. Home waits for it before deciding the workspace is empty.
const projectsLoaded = ref(false);
provide('or3:sidebar-projects-loaded', readonly(projectsLoaded));
function retrySidebarReads() {
    if (searchFailed.value) bindSearchQueries(true);
    if (projectsFailed.value) bindProjectQuery();
}
let projectBinding = 0;
let searchBinding = 0;
let workspaceQueriesMounted = false;
let sidebarDisposed = false;

function bindProjectQuery() {
    projectsFailed.value = false;
    const binding = ++projectBinding;
    subProjects?.unsubscribe();
    const workspaceDb = getDb(); const generation = getWorkspaceGeneration();
    const fullCatalog = Boolean(sidebarQuery.value.trim() || addTarget.value);
    subProjects = retryLiveQuery(async () => {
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
    }, workspaceDb, () => !sidebarDisposed && binding === projectBinding && generation === getWorkspaceGeneration()).subscribe({
        next: rows => { projects.value = rows; projectsLoaded.value = true; },
        error: () => { projectsFailed.value = true; projectsLoaded.value = true; },
    });
}

function bindSearchQueries(keepRows = false) {
    searchFailed.value = false;
    const binding = ++searchBinding;
    sub?.unsubscribe();
    subDocs?.unsubscribe();
    if (!keepRows) { items.value = []; docs.value = []; }
    if (!sidebarQuery.value.trim()) return;
    const workspaceDb = getDb();
    const generation = getWorkspaceGeneration();
    const current = () => !sidebarDisposed && binding === searchBinding && generation === getWorkspaceGeneration();
    // Threads subscription (sorted by last opened, excluding deleted)
    if (readers.threads.value) sub = retryLiveQuery(() =>
        workspaceDb.threads
            .orderBy('updated_at')
            .reverse()
            .filter((t) => !t.deleted)
            .toArray(), workspaceDb,
        current, SHORT_RETRY_DELAYS_MS).subscribe({
        next: results => { items.value = results; },
        error: () => { searchFailed.value = true; },
    });
    if (readers.documents.value && documentsEnabled.value) {
        // Documents subscription (docs only, excluding deleted)
        subDocs = retryLiveQuery(() =>
            workspaceDb.posts
                .where('postType')
                .equals('doc')
                .and(isVisibleWorkspaceItem)
                .toArray(), workspaceDb,
            current, SHORT_RETRY_DELAYS_MS).subscribe({
            next: res => { docs.value = res; },
            error: () => { searchFailed.value = true; },
        });
    } else {
        docs.value = [];
    }
}

function bindWorkspaceQueries() {
    projects.value = [];
    projectsLoaded.value = false;
    bindSearchQueries();
    bindProjectQuery();
}

watch([() => Boolean(sidebarQuery.value.trim()), () => readers.threads.value > 0,
    () => readers.documents.value > 0, documentsEnabled], () => {
    if (workspaceQueriesMounted) bindSearchQueries();
}, { flush: 'sync' });

const sidebarOpen = inject<Ref<boolean> | null>('or3:sidebar-visible', null);
const mobileNav = shallowRef<typeof import('./SideMobileBottomNav.vue')['default']>();
const navLoad = useNavigationLoad();
let mobileQueryWarmTimer: ReturnType<typeof setTimeout> | undefined;

function startWorkspaceQueries() {
    if (workspaceQueriesMounted || sidebarDisposed) return;
    if (mobileQueryWarmTimer !== undefined) {
        clearTimeout(mobileQueryWarmTimer);
        mobileQueryWarmTimer = undefined;
    }
    workspaceQueriesMounted = true;
    bindWorkspaceQueries();
    stopWorkspaceSubscription = subscribeActiveWorkspaceDb(() => {
        closeAddToProject();
        deleteTarget.value = null;
        bindWorkspaceQueries();
    });
}

if (sidebarOpen) {
    watch(sidebarOpen, (open) => {
        if (open) startWorkspaceQueries();
    });
}

onMounted(() => {
    if (sidebarDisposed) return;
    // A window can cross the mobile breakpoint for the first time while offline.
    // Load cached code if possible, then retry on reconnect without interrupting the chat.
    watch(isMobile, mobile => {
        if (!mobile) return navLoad.cancel();
        if (!mobileNav.value) return navLoad.prepare('Navigation', () => import('./SideMobileBottomNav.vue'),
            module => { mobileNav.value = module.default; });
    }, { immediate: true });
    if (sidebarOpen && !sidebarOpen.value) {
        mobileQueryWarmTimer = setTimeout(() => {
            mobileQueryWarmTimer = undefined;
            startWorkspaceQueries();
        }, 700);
        return;
    }
    startWorkspaceQueries();
});

onUnmounted(() => {
    if (mobileQueryWarmTimer !== undefined) {
        clearTimeout(mobileQueryWarmTimer);
        mobileQueryWarmTimer = undefined;
    }
});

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

const deleteTarget = shallowRef<SidebarDeleteTarget | null>(null);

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
    deleteTarget.value = {
        kind: 'chat', id: thread.id, title: thread.title?.trim() || 'Untitled',
        generation: getWorkspaceGeneration(), hasDescendants: false,
    };
}

function confirmDeleteDocument(doc: DocumentItem) {
    deleteTarget.value = {
        kind: 'document', id: doc.id, title: doc.title?.trim() || 'Untitled', generation: getWorkspaceGeneration(),
    };
}

function confirmDeleteProject(project: string | Project) {
    const id = typeof project === 'string' ? project : project.id;
    if (!id) return;
    const name = typeof project === 'string' ? undefined : project.name;
    const title = name || projects.value.find(row => row.id === id)?.name || '';
    deleteTarget.value = { kind: 'project', id, title, generation: getWorkspaceGeneration() };
}

async function deleteSelected() {
    const target = deleteTarget.value;
    if (!target || target.generation !== getWorkspaceGeneration()) return;
    try {
        switch (target.kind) {
            case 'chat':
                if (target.hasDescendants) await dbDel.soft.thread(target.id);
                else await dbDel.hard.thread(target.id);
                break;
            case 'document':
                await removeDocument(target.id);
                break;
            case 'project':
                await deleteProjectCrud(target.id);
                break;
        }
    } catch (error) {
        if (deleteTarget.value !== target) return;
        if (target.kind === 'chat' && !target.hasDescendants && error instanceof ThreadHasDescendantsError) {
            deleteTarget.value = { ...target, hasDescendants: true };
            return;
        }
        let title = `Could not delete ${target.kind}`;
        let description = 'The delete operation could not be completed. Please try again.';
        if (target.kind === 'chat' && target.hasDescendants) {
            title = 'Could not move chat to Trash';
            description = 'The operation could not be completed. Please try again.';
        }
        if (target.kind === 'document') {
            if (documentTrashEnabled.value) title = 'Could not move document to Trash';
            description = presentError(error).message;
        }
        toast.add({ title, description, color: 'error' });
        if (target.kind !== 'project') return;
        console.error('delete project failed', error);
    }
    if (deleteTarget.value === target) deleteTarget.value = null;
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
const entityModalsActivated = ref(false);
watch([showRenameModal, showRenameProjectModal, deleteTarget], ([rename, project, target]) => {
    if (rename || project || target) entityModalsActivated.value = true;
});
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
        const entry = entries.find(d => d.id === payload.entryId && (!payload.kind || d.kind === payload.kind));
        if (!entry) return;
        const newName = prompt('Rename entry', entry.name || '');
        if (newName == null) return;
        const name = newName.trim();
        if (!name) return;
        for (const member of entries) {
            if (member.id === entry.id && member.kind === entry.kind) member.name = name;
        }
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
        const removed = entries.find(d => d.id === payload.entryId && (!payload.kind || d.kind === payload.kind));
        if (!removed) return;
        // Legacy lists may contain several references to the same member.
        const remaining = entries.filter(d => d.id !== removed.id || d.kind !== removed.kind);
        notifyRelatedChats(await updateProjectEntries(payload.projectId, remaining));
        // Its Knowledge would otherwise keep feeding the project's chats.
        if (removed.kind === 'doc' || removed.kind === 'file') {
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
type AddTarget =
    | { kind: 'chat'; threadId: string }
    | { kind: 'doc'; documentId: string };

const addTarget = shallowRef<AddTarget | null>(null);
const addToProjectModalActivated = ref(false);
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

watch(() => Boolean(sidebarQuery.value.trim() || addTarget.value), () => {
    if (workspaceQueriesMounted) bindProjectQuery();
});

const projectSelectOptions = computed(() =>
    projects.value.map((p) => ({ label: p.name, value: p.id }))
);

function openAddToProject(target: AddTarget) {
    addTarget.value = target;
    addToProjectModalActivated.value = true;
    addMode.value = 'select';
    selectedProjectId.value = undefined;
    newProjectName.value = '';
    newProjectDescription.value = '';
    addToProjectError.value = null;
}

function closeAddToProject() {
    addTarget.value = null;
}

async function submitAddToProject() {
    const target = addTarget.value;
    if (!target || addingToProject.value) return;
    addToProjectError.value = null;
    addingToProject.value = true;
    try {
        const scope = captureProjectOperation();
        const mode = addMode.value;
        const selectedId = selectedProjectId.value;
        const name = newProjectName.value.trim();
        const description = newProjectDescription.value.trim() || undefined;
        let entry: ProjectEntry;
        if (target.kind === 'chat') {
            const thread = await scope.db.threads.get(target.threadId);
            if (!thread) throw new Error('Thread not found');
            entry = {
                id: thread.id,
                name: thread.title || 'New Thread',
                kind: 'chat',
            };
        } else {
            const doc = await scope.db.posts.get(target.documentId);
            if (!doc || doc.postType !== 'doc')
                throw new Error('Document not found');
            entry = {
                id: doc.id,
                name: doc.title || 'Untitled',
                kind: 'doc',
            };
        }
        scope.assertCurrent('write');
        let projectId: string;
        if (mode === 'create') {
            if (!name) {
                addToProjectError.value = 'Project name required';
                return;
            }
            projectId = await createProjectCrud({ name, description });
        } else {
            if (!selectedId) {
                addToProjectError.value = 'Select a project';
                return;
            }
            projectId = selectedId;
        }
        scope.assertCurrent('write');
        const related = await updateProjectEntries(projectId, entries => {
            const index = entries.findIndex(item => item.id === entry.id && item.kind === entry.kind);
            const next = entries.slice();
            if (index < 0) next.push(entry);
            else next[index] = entry;
            return next;
        });
        scope.assertCurrent('write');
        notifyRelatedChats(related);
        if (mode === 'create' && !expandedProjects.value.includes(projectId)) {
            expandedProjects.value.push(projectId);
        }
        // Project chats read a document through its Knowledge binding; without
        // one every read is refused. Idempotent, so re-adding repairs a
        // document that was added before this binding existed.
        if (entry.kind === 'doc') {
            const { addProjectDocument } = await import('~/utils/projects/source-intake');
            await addProjectDocument(scope, projectId, entry.id);
        }
        if (addTarget.value === target) closeAddToProject();
    } catch (error) {
        console.error('add to project failed', error);
        if (addTarget.value === target) {
            addToProjectError.value = error instanceof Error && error.message ? error.message : 'Failed to add';
        }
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
