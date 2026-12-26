<script setup lang="ts">
import { useSelectMenuSearchFocus } from '~/composables/ui/useSelectMenuSearchFocus';
import { presentError } from '~~/shared/errors';
import { saveClassifiedProjectMemory } from '~/utils/projects/memory';
import {
    computed,
    onBeforeUnmount,
    onActivated,
    onDeactivated,
    nextTick,
    ref,
    shallowRef,
    watch,
    toRaw,
} from 'vue';
import { retryLiveQuery, SHORT_RETRY_DELAYS_MS } from '~/utils/db/live-query-retry';
import { Or3Scroll } from 'or3-scroll';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { createThreadInDb } from '~/db/threads';
import { getWriteTxTableNames } from '~/db/util';
import {
    readProjectWorkspace,
    saveProjectSettings,
    deleteProjectRecord,
    saveProjectSource,
    saveProjectNote,
    PROJECT_INTAKE_TIMEOUT_SECONDS,
    moveChatToProject,
    projectSettingsId,
    setProjectPinned,
} from '~/db/project-workspace';
import {
    captureProjectOperation,
    projectToolEnabled,
    projectToolRequiresApproval,
} from '~/utils/projects/context';
import { relatedChatsNotice } from '~/utils/projects/related-chats';
import { useRuntimeConfig, useToast } from '#imports';
import { getLocalWorkspaceSession, useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import {
    addProjectUpload,
    addProjectDocument,
    processProjectSource,
    addExistingProjectFile,
} from '~/utils/projects/source-intake';
import { getFileBlob } from '~/db/files';
import { newId, nowSec } from '~/db/util';
import { ensurePaletteHostContext } from '~/composables/search/useCommandPalette';
import {
    useToolRegistry,
    type RegisteredTool,
} from '~/utils/chat/tool-registry';
import { useModelStore } from '~/composables/chat/useModelStore';
import {
    defaultProjectSettings,
    ProjectSettingsSchema,
    readPersistedProjectRecord,
    type ProjectSettings,
    type ProjectSource,
} from '~~/shared/projects/workspace';
import type { ProjectRecord } from '~/db/project-workspace';
import type { Project, Thread, Post } from '~/db/schema';
import { useProjectSidebar } from '~/composables/sidebar/useProjectSidebar';
import { useActiveSidebarPage } from '~/composables/sidebar/useActiveSidebarPage';
import { useOr3Config } from '~/composables/useOr3Config';
import ProjectResourceSheet from './ProjectResourceSheet.vue';
import ProjectMemoryText from './ProjectMemoryText.vue';
import { tiptapToPlainText } from '~/core/search/command-palette/normalize';
import SidebarProjectActions from './SidebarProjectActions.vue';
import SidebarProjectCreateMenu from './SidebarProjectCreateMenu.vue';
import SidebarProjectExplorer from './SidebarProjectExplorer.vue';
import { useExplorerAvailable } from '~/composables/explorer/explorer-availability';
import { useProjectsCrud } from '~/composables/projects/useProjectsCrud';
import { moveExplorerRows, readExplorerProjectItems } from '~/db/explorer';
import { explorerItemKey } from '~~/shared/explorer/records';
import type { ExplorerItemRef } from '~~/shared/explorer/records';
import type { ExplorerFolderRow } from '~~/shared/explorer/tree';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import SidebarEmptyState from './SidebarEmptyState.vue';
import { useSidebarProjectActionButtonProps } from '~/composables/sidebar/useSidebarProjectActionButtonProps';
import SidebarTimeGroupedList from './SidebarTimeGroupedList.vue';
import type { UnifiedSidebarItem } from '~/types/sidebar';

defineOptions({ name: 'sidebar-projects-home' });
const selectMenuSearch = useSelectMenuSearchFocus();

const props = defineProps<{
    sidebarQuery?: string;
    activeThreadIds?: string[];
    activeDocumentIds?: string[];
}>();
const emit = defineEmits<{
    (e: 'new-project'): void;
    (e: 'update:sidebar-query', query: string): void;
    (e: 'rename-project' | 'delete-project', projectId: string): void;
    (e: 'add-document-to-project-root', projectId: string): void;
    (
        e:
            | 'rename-thread'
            | 'delete-thread'
            | 'add-to-project'
            | 'rename-document'
            | 'delete-document'
            | 'add-document-to-project-from-list',
        item: UnifiedSidebarItem,
    ): void;
}>();
function clearExplorerSearch() {
    query.value = '';
    if (props.sidebarQuery !== undefined) emit('update:sidebar-query', '');
}
const { projectId: id, returnTo, settingsRequest, syncProjectLocation } = useProjectSidebar();
const { setActivePage } = useActiveSidebarPage();
const config = useRuntimeConfig().public;
const localSession = useLocalWorkspaceSession();
const { refresh: refreshSession } = useSessionContext({ autoLoad: false });
const backIcon = useIcon('ui.chevron.left');
const projectIcon = useIcon('sidebar.folder');
const newProjectIcon = useIcon('sidebar.new_folder');
const newProjectButtonOverrides = useThemeOverrides({ component: 'button', context: 'sidebar', identifier: 'sidebar.projects-new-project', isNuxtUI: true });
const chatIcon = useIcon('sidebar.chat');
const or3Config = useOr3Config();
const documentsEnabled = computed(() => or3Config.features.documents.enabled);
const explorerEnabled = useExplorerAvailable();
const projectExplorerActive = ref(false);
const projectHeading = ref<HTMLElement | null>(null);
const { createDocumentEntry } = useProjectsCrud();
watch(id, () => { projectExplorerActive.value = false; });
const knowledgeIcon = useIcon('sidebar.note');
const settingsIcon = useIcon('ui.settings');
const pinIcon = useIcon('ui.pin');
const editIcon = useIcon('ui.edit');
const chevronIcon = useIcon('ui.chevron.right');
const plusIcon = useIcon('ui.plus');
const trashIcon = useIcon('ui.trash');
const moreIcon = useIcon('ui.more');
const searchIcon = useIcon('ui.search');
const toolIcon = useIcon('chat.tool.wrench');
const closeIcon = useIcon('ui.close');
const projectMemoryIcon = useIcon('sidebar.project.memory');
const sectionMenuButton = useSidebarProjectActionButtonProps({ identifier: 'sidebar.project-section' });
const projectSections = computed(() => [
    { label: 'Knowledge' as const, icon: knowledgeIcon.value, count: state.value?.sources.length ?? 0 },
    { label: 'Memory' as const, icon: projectMemoryIcon.value, count: state.value?.memories.length ?? 0 },
]);
const sourceUploadIcon = useIcon('sidebar.project.knowledge.upload');
const sourceDocumentIcon = useIcon('sidebar.project.knowledge.document');
const sourceFileIcon = useIcon('sidebar.project.knowledge.file');
const sourceAttachmentIcon = useIcon('sidebar.project.knowledge.saved-file');

// The directive decorates the element and the composable resolves its component props.
function projectControl(component: string, identifier: string, isNuxtUI = true) {
    const target = { context: 'sidebar', identifier };
    const props = useThemeOverrides({ component, ...target, isNuxtUI });
    return computed(() => ({ target, props: props.value }));
}

const resourceInputTheme = projectControl('input', 'sidebar.project-content.field', false);
const resourceTextareaTheme = projectControl('textarea', 'sidebar.project-content.field', false);
const resourceSelectTheme = projectControl('select', 'sidebar.project-content.field', false);
const resourceActionTheme = projectControl('button', 'sidebar.project-content.action');
const resourceSaveTheme = projectControl('button', 'sidebar.project-content.save');
const sourceMenuItemTheme = projectControl('button', 'sidebar.project-content.source-menu-item');
const sourcePopoverTheme = projectControl('popover', 'sidebar.project-content.source-menu');
const memoryMenuTheme = projectControl('dropdownmenu', 'sidebar.project-content.memory-menu');
const memoryActionsTheme = projectControl('button', 'sidebar.project-content.memory-actions');

const instructionsTheme = projectControl('textarea', 'sidebar.project-settings.instructions');
const repositoriesTheme = projectControl('textarea', 'sidebar.project-settings.repositories');
const modelTheme = projectControl('selectmenu', 'sidebar.project-settings.model');
const toolSearchTheme = projectControl('input', 'sidebar.project-settings.tool-search');
const permissionTheme = projectControl('select', 'sidebar.project-settings.permission');
const saveTheme = projectControl('button', 'sidebar.project-settings.save');
const discardTheme = projectControl('button', 'sidebar.project-settings.discard');
const actionTheme = projectControl('button', 'sidebar.project-settings.action');
const removeTheme = projectControl('button', 'sidebar.project-settings.remove');
const memoryTheme = projectControl('switch', 'sidebar.project-settings.memory');
const sourceInput = ref<'' | 'note' | 'document' | 'file'>('');
const sourceDestination = shallowRef<ExplorerFolderRow>();
const sourceMenuOpen = ref(false);
const briefEditing = ref(false);
const inlineBriefEditor = ref<HTMLTextAreaElement | null>(null);
const creatingMemory = ref(false);
const editingMemory = ref<{
    record: NonNullable<
        Awaited<ReturnType<typeof readProjectWorkspace>>
    >['memories'][number];
    text: string;
} | null>(null);
const tab = ref('Overview');
const sectionDescriptions: Record<string, string> = {
    Knowledge: 'Files and notes OR3 can use in project chats.',
    Memory: 'What OR3 should remember across project chats.',
    Settings: 'Instructions and tools for this project.',
};
const query = ref('');
const projects = ref<Array<{ project: Project; pinned: boolean }>>([]);
// Hold the empty state until the first read, so "No projects yet" never flashes.
const projectsLoaded = ref(false);
const readError = ref('');
const state = ref<Awaited<ReturnType<typeof readProjectWorkspace>> | null>(
    null,
);
const chats = ref<Thread[]>([]);
const documents = ref<Post[]>([]);
const settings = ref<ProjectSettings>(defaultProjectSettings());
const dirty = ref(false);
// Sync can land different settings at the same clock; edits keep the revision they read.
const editRevision = ref<Pick<Post, 'clock' | 'content'> | null>(null);
const revisionOf = (row?: Post) => (row ? { clock: row.clock, content: row.content } : null);
const memory = ref('');
const documentId = ref('');
const fileId = ref('');
const files = ref<Post[]>([]);
const existingSource = computed(() => {
    if (sourceInput.value === 'document') return {
        title: 'OR3 document', label: 'Existing OR3 document',
        placeholder: 'Choose an OR3 document', action: 'Add document',
        choices: documents.value, submit: addSelectedDocument,
    };
    if (sourceInput.value === 'file') return {
        title: 'Saved file',
        label: 'Existing workspace file', placeholder: 'Choose a saved file', action: 'Add saved file',
        choices: files.value, submit: addSelectedFile,
    };
    return null;
});
const existingSourceId = computed({
    get: () => sourceInput.value === 'document' ? documentId.value : fileId.value,
    set(value: string) {
        if (sourceInput.value === 'document') documentId.value = value;
        else if (sourceInput.value === 'file') fileId.value = value;
    },
});
const busy = ref(false);
const error = ref('');
const toast = useToast();
const notifyRelatedChats = (count: number) => {
    const notice = relatedChatsNotice(count);
    if (notice) toast.add(notice);
};
const previewId = ref('');
const displayedRevision = ref<ProjectSource['revisions'][number]>();
const resourceScroll = ref<HTMLElement>();
let previousScroll = 0;
const historyId = ref('');
const fullscreen = ref(false);
const previewText = ref('');
const previewTitle = ref('');
const previewImage = ref('');
const previewLocations = ref<
    Array<{ label: string; start: number; end: number }>
>([]);
const noteTitle = ref('');
const noteText = ref('');
const upload = ref<HTMLInputElement | null>(null);
const replace = ref<ProjectRecord<ProjectSource> | undefined>();
const existingChatId = ref('');
const allChats = ref<Thread[]>([]);
const tools = useToolRegistry().listTools;
const { catalog, favoriteModels } = useModelStore();
const toolQuery = ref('');
const manageChatsOpen = ref(false);
const chatDefaultModel = 'or3:chat-default';
const modelItems = computed(() => {
    const items = new Map<string, { label: string; value: string }>();
    items.set(chatDefaultModel, {
        label: 'Use chat default',
        value: chatDefaultModel,
    });
    for (const model of [...favoriteModels.value, ...catalog.value]) {
        const value = model.canonical_slug ?? model.id;
        items.set(value, { label: model.name || value, value });
    }
    const current = settings.value.default_model;
    if (current && !items.has(current))
        items.set(current, { label: current, value: current });
    return [...items.values()];
});
function toolLabel(tool: RegisteredTool) {
    return (
        tool.definition.ui?.label ||
        tool.definition.function.name
            .replaceAll('_', ' ')
            .replace(/^./, (letter) => letter.toUpperCase())
    );
}
function toolReady(tool: RegisteredTool) {
    return tool.runtime !== 'server' && tool.enabled.value;
}
const matchingTools = computed(() => {
    const query = toolQuery.value.trim().toLowerCase();
    return tools.value.filter((tool) =>
        `${toolLabel(tool)} ${tool.definition.ui?.category ?? ''} ${tool.definition.function.name}`
            .toLowerCase()
            .includes(query),
    );
});
const toolGroups = computed(() => {
    const groups = new Map<string, RegisteredTool[]>();
    for (const tool of matchingTools.value.filter(toolReady)) {
        const category =
            tool.definition.ui?.category ?? tool.definition.category ?? 'Other';
        const group = groups.get(category) ?? [];
        group.push(tool);
        groups.set(category, group);
    }
    return [...groups].map(([label, tools]) => ({
        label,
        tools,
        allowed: tools.filter(
            (tool) =>
                toolModeValue(tool.definition.function.name) !== 'disabled',
        ).length,
    }));
});
const unavailableTools = computed(() =>
    matchingTools.value.filter((tool) => !toolReady(tool)),
);
function toolModeValue(name: string) {
    const mode =
        settings.value.tools[name]?.mode ??
        (projectToolEnabled(settings.value, name) ? 'enabled' : 'disabled');
    return mode === 'enabled' && projectToolRequiresApproval(name) ? 'ask' : mode;
}
const toolModes: Array<{
    label: string;
    value: 'disabled' | 'ask' | 'enabled';
}> = [
    { label: 'Off', value: 'disabled' },
    { label: 'Ask first', value: 'ask' },
    { label: 'On', value: 'enabled' },
];
function supportsRepositories(tool: RegisteredTool) {
    const properties = tool.definition.function.parameters.properties;
    return ['repository', 'repo'].some((key) => {
        const property = properties?.[key];
        if (!property || typeof property !== 'object') return false;
        const type = (property as { type?: unknown }).type;
        return (
            type === 'string' ||
            (Array.isArray(type) && type.includes('string'))
        );
    });
}
function setToolResources(name: string, value: string) {
    settings.value.tools[name] = {
        mode: toolModeValue(name),
        resources: value
            .split('\n')
            .map((value) => value.trim())
            .filter(Boolean),
    };
    dirty.value = true;
}
function discardSettings() {
    if (!state.value) return;
    settings.value = structuredClone(toRaw(state.value.settings));
    editRevision.value = revisionOf(state.value.settingsRow);
    dirty.value = false;
}
let controller = new AbortController();
type ProjectScope = ReturnType<typeof captureProjectOperation>;
let scope: ProjectScope | undefined;
const connectionFailed = ref(false);
const reconnecting = ref(false);
function requireScope(): ProjectScope {
    if (!scope) throw new Error('Project workspace is unavailable.');
    return scope;
}
let subscription: { unsubscribe(): void } | undefined;
let disposed = false;
let active = true;
let readRevision = 0;
let intakeRefresh: ReturnType<typeof setTimeout> | undefined;
const filtered = computed(() =>
    projects.value
        .filter((p) =>
            p.project.name
                .toLowerCase()
                .includes((props.sidebarQuery ?? query.value).toLowerCase()),
        )
        .sort(
            (a, b) =>
                Number(b.pinned) - Number(a.pinned) ||
                b.project.updated_at - a.project.updated_at,
        ),
);
const projectListItems = computed(() =>
    filtered.value.map((entry, index, entries) => ({
        ...entry,
        // The virtual slot runs as its window moves. Keep the UButton callback
        // stable so retained rows do not recompute forwarded link props.
        onPin: () => run(() => setProjectPinned(requireScope(), entry.project.id, !entry.pinned)),
        heading:
            index === 0 || entries[index - 1]?.pinned !== entry.pinned
                ? entry.pinned
                    ? 'Pinned'
                    : 'Recent'
                : '',
    })),
);
// Bumped by every preview request and release, so an older revision read
// cannot replace a newer preview or one cleared by a scope change.
let previewRevision = 0;
function closeHistory() {
    // A pending revision read must not reopen a dismissed sheet as a preview.
    previewRevision++;
    historyId.value = '';
}
function releasePreview() {
    previewRevision++;
    previewId.value = '';
    displayedRevision.value = undefined;
    historyId.value = '';
    fullscreen.value = false;
    if (previewImage.value) URL.revokeObjectURL(previewImage.value);
    previewImage.value = '';
    previewText.value = '';
    previewLocations.value = [];
}
/** Swap in a complete preview at once, then release the image it replaced. */
function showPreview(next: {
    title: string;
    text: string;
    image: string;
    locations: Array<{ label: string; start: number; end: number }>;
}) {
    const previous = previewImage.value;
    previewTitle.value = next.title;
    previewText.value = next.text;
    previewImage.value = next.image;
    previewLocations.value = next.locations;
    if (previous && previous !== next.image) URL.revokeObjectURL(previous);
}
// Drafts live with this kept-alive page and are discarded on workspace changes.
function captureDraft() {
    return {
        tab: tab.value,
        settings: dirty.value ? settings.value : null,
        editRevision: editRevision.value,
        briefEditing: briefEditing.value,
        sourceInput: sourceInput.value,
        sourceDestination: sourceInput.value === 'file' ? sourceDestination.value : undefined,
        noteTitle: noteTitle.value,
        noteText: noteText.value,
        documentId: documentId.value,
        fileId: fileId.value,
        memory: memory.value,
        creatingMemory: creatingMemory.value,
        editingMemory: editingMemory.value,
    };
}
const drafts = new Map<string, ReturnType<typeof captureDraft>>();
function rememberDraft(projectId: string) {
    if (state.value?.project.id !== projectId) return;
    if (dirty.value || briefEditing.value || sourceInput.value || creatingMemory.value || editingMemory.value)
        drafts.set(projectId, JSON.parse(JSON.stringify(captureDraft())));
    else drafts.delete(projectId);
}
// The auth snapshot can be expired or between workspaces even when it still
// says authenticated. Never let a failed scope capture escape a Vue lifecycle.
function openScope(): boolean {
    scope = undefined;
    connectionFailed.value = false;
    const signedOut = config.ssrAuthEnabled && !getLocalWorkspaceSession()?.authenticated;
    if (!signedOut) {
        try {
            scope = captureProjectOperation(controller.signal);
            syncProjectLocation(scope.db.name);
            return true;
        } catch {
            connectionFailed.value = true;
        }
    }
    clearTimeout(intakeRefresh);
    readRevision++;
    state.value = null;
    projects.value = [];
    projectsLoaded.value = false;
    chats.value = [];
    documents.value = [];
    files.value = [];
    allChats.value = [];
    busy.value = false;
    error.value = '';
    releasePreview();
    return false;
}
async function retryConnection() {
    if (reconnecting.value) return;
    reconnecting.value = true;
    try {
        if (config.ssrAuthEnabled) await refreshSession({ dedupe: 'defer' });
    } catch {
        // Keep the matching local authorization checks and offer another retry.
    } finally {
        reconnecting.value = false;
    }
    if (active && !disposed && !scope) connect();
}
function connect() {
    readError.value = '';
    subscription?.unsubscribe();
    controller.abort();
    controller = new AbortController();
    if (!openScope()) return;
    state.value = null;
    busy.value = false;
    error.value = '';
    dirty.value = false;
    toolQuery.value = '';
    manageChatsOpen.value = false;
    memory.value = '';
    sourceInput.value = '';
    noteTitle.value = '';
    noteText.value = '';
    documentId.value = '';
    fileId.value = '';
    sourceMenuOpen.value = false;
    briefEditing.value = false;
    creatingMemory.value = false;
    editingMemory.value = null;
    releasePreview();
    const draft = drafts.get(id.value);
    sourceDestination.value = draft?.sourceDestination;
    drafts.delete(id.value);
    tab.value = draft?.tab ?? 'Overview';
    if (draft) {
        if (draft.settings) {
            settings.value = draft.settings;
            editRevision.value = draft.editRevision;
            dirty.value = true;
        }
        briefEditing.value = draft.briefEditing;
        sourceInput.value = draft.sourceInput;
        noteTitle.value = draft.noteTitle;
        noteText.value = draft.noteText;
        documentId.value = draft.documentId;
        fileId.value = draft.fileId;
        memory.value = draft.memory;
        creatingMemory.value = draft.creatingMemory;
        editingMemory.value = draft.editingMemory;
    }
    subscribePage();
}
function subscribePage() {
    if (readError.value) projectsLoaded.value = false;
    readError.value = '';
    clearTimeout(intakeRefresh);
    subscription?.unsubscribe();
    const revision = ++readRevision;
    if (!active || disposed || !scope) return;
    const captured = scope;
    const projectId = id.value;
    const section = tab.value;
    const picker = sourceInput.value;
    const manage = manageChatsOpen.value;
    const currentRead = () => active && !disposed && captured === scope && revision === readRevision;
    subscription = retryLiveQuery(async () => {
        const rows = projectId
            ? []
            : (await captured.db.projects.toArray()).filter((p) => !p.deleted);
        const settingsRows = await captured.db.posts.bulkGet(
            rows.map((project) => projectSettingsId(project.id)),
        );
        const list = rows.map((project, index) => {
            const settingsRow = settingsRows[index];
            return {
                project,
                pinned:
                    settingsRow && !settingsRow.deleted
                        ? (readPersistedProjectRecord(
                              ProjectSettingsSchema,
                              settingsRow.content,
                          )?.pinned ?? false)
                        : false,
            };
        });
        const project = projectId ? await captured.db.projects.get(projectId) : null;
        const current = project && !project.deleted
            ? await readProjectWorkspace(captured.db, projectId)
            : null;
        const all =
            projectId && section === 'Settings' && manage
                ? (await captured.db.threads.toArray()).filter(
                      (t) => !t.deleted,
                  )
                : [];
        let threads: Thread[] = [];
        if (current && section === 'Settings') {
            const owned = (
                await captured.db.threads
                    .where('project_id')
                    .equals(projectId)
                    .toArray()
            ).filter((t) => !t.deleted);
            const { preservedProjectEntries, projectEntryIdentity } =
                await import('~/utils/projects/normalizeProjectData');
            const legacyIds = preservedProjectEntries(current.project.data)
                .map(projectEntryIdentity)
                .filter((key): key is string =>
                    Boolean(key?.startsWith('chat:')),
                )
                .map((key) => key.slice(5));
            const legacy = (
                await captured.db.threads.bulkGet(legacyIds)
            ).filter((t): t is Thread =>
                Boolean(t && !t.deleted && !t.project_id),
            );
            threads = [...owned, ...legacy];
        }
        const { isVisibleWorkspaceItem } =
            await import('~~/shared/posts/workspace-item');
        const docs =
            projectId && section === 'Knowledge' && picker === 'document'
                ? (
                      await captured.db.posts
                          .where('postType')
                          .equals('doc')
                          .toArray()
                  ).filter(isVisibleWorkspaceItem)
                : [];
        const files =
            projectId && section === 'Knowledge' && picker === 'file'
                ? (
                      await captured.db.posts
                          .where('postType')
                          .equals('or3:file')
                          .toArray()
                  ).filter(isVisibleWorkspaceItem)
                : [];
        captured.assertCurrent();
        return { list, current, threads, docs, all, files };
    }, captured.db, currentRead, SHORT_RETRY_DELAYS_MS).subscribe({
        next(value) {
            clearTimeout(intakeRefresh);
            allChats.value = value.all;
            projects.value = value.list;
            if (!projectId) projectsLoaded.value = true;
            state.value = value.current;
            if (projectId && !value.current) {
                drafts.delete(projectId);
                id.value = '';
                return;
            }
            const processing = value.current?.sources.flatMap(source => source.value.revisions)
                .filter(revision => revision.status === 'processing') ?? [];
            if (processing.length) {
                const deadline = Math.min(...processing.map(revision =>
                    (revision.processing_started_at ?? revision.created_at) + PROJECT_INTAKE_TIMEOUT_SECONDS));
                intakeRefresh = setTimeout(() => {
                    if (active && !disposed && captured === scope && revision === readRevision) subscribePage();
                }, Math.max(1, deadline * 1000 - Date.now()));
            }
            chats.value = value.threads.sort(
                (a, b) =>
                    (b.last_message_at ?? b.updated_at) -
                    (a.last_message_at ?? a.updated_at),
            );
            documents.value = value.docs;
            files.value = value.files;
            if (!dirty.value && value.current) {
                settings.value = structuredClone(value.current.settings);
                editRevision.value = revisionOf(value.current.settingsRow);
            }
        },
        error(cause) {
            clearTimeout(intakeRefresh);
            readError.value =
                presentError(cause, { fallbackMessage: 'Could not load projects.' }).message;
        },
    });
}
watch([tab, sourceInput, manageChatsOpen], subscribePage);
onDeactivated(() => {
    clearTimeout(intakeRefresh);
    active = false;
    readRevision++;
    subscription?.unsubscribe();
    controller.abort();
    releasePreview();
});
onActivated(() => {
    if (active) return;
    active = true;
    controller = new AbortController();
    if (!openScope()) return;
    busy.value = false;
    subscribePage();
});
const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    drafts.clear();
    settingsRequest.value = null;
    state.value = null;
    id.value = '';
    connect();
});
watch(id, (_next, previous) => {
    if (previous) rememberDraft(previous);
    connect();
});
connect();
watch(localSession, () => {
    if (active && !disposed && !scope) connect();
});
watch(settingsRequest, (requestedId) => {
    if (!requestedId) return;
    if (requestedId === id.value) tab.value = 'Settings';
    settingsRequest.value = null;
}, { immediate: true, flush: 'post' });
onBeforeUnmount(() => {
    clearTimeout(intakeRefresh);
    disposed = true;
    subscription?.unsubscribe();
    stopWorkspace();
    controller.abort();
    releasePreview();
});
async function run(action: () => Promise<unknown>) {
    if (busy.value || !scope) return;
    const captured = scope;
    busy.value = true;
    error.value = '';
    try {
        await action();
    } catch (cause) {
        if (captured !== scope || captured.signal.aborted) return;
        error.value =
            presentError(cause, { fallbackMessage: 'Project operation failed.' }).message;
    } finally {
        if (captured === scope) busy.value = false;
    }
}
function openProject(projectId: string) {
    id.value = projectId;
    returnTo.value = 'projects';
}
function goBack() {
    if (previewId.value) {
        const sourceId = previewId.value;
        releasePreview();
        void nextTick(() => {
            const panel = resourceScroll.value;
            if (!panel) return;
            panel.scrollTop = previousScroll;
            panel.querySelector<HTMLElement>(`[data-source="${CSS.escape(sourceId)}"]`)?.focus({ preventScroll: true });
        });
        return;
    }
    if (id.value && tab.value !== 'Overview') {
        tab.value = 'Overview';
    } else if (id.value && returnTo.value === 'projects') {
        id.value = '';
    } else {
        id.value = '';
        void setActivePage('sidebar-home');
    }
}

function chooseSource(kind: 'note' | 'document' | 'file', destination?: ExplorerFolderRow) {
    sourceDestination.value = destination;
    sourceInput.value = kind;

    sourceMenuOpen.value = false;
}
function addFileInExplorer(folder: ExplorerFolderRow) {
    tab.value = 'Knowledge';
    chooseSource('file', folder);
}
function currentRevision(source: ProjectRecord<ProjectSource>) {
    return (
        source.value.revisions.find(
            (revision) => revision.id === source.value.current_revision_id,
        ) ?? source.value.revisions.at(-1)
    );
}
function cancelBriefEdit() {
    if (!state.value) return;
    settings.value.brief = state.value.settings.brief;
    briefEditing.value = false;
    dirty.value =
        JSON.stringify(settings.value) !== JSON.stringify(state.value.settings);
    if (!dirty.value) editRevision.value = revisionOf(state.value.settingsRow);
}
function startMemory(example = '') {
    memory.value = example;
    creatingMemory.value = true;
}
async function editInlineBrief() {
    if (!state.value || busy.value) return;
    settings.value.brief = state.value.settings.brief;
    dirty.value = JSON.stringify(settings.value) !== JSON.stringify(state.value.settings);
    briefEditing.value = true;
    await nextTick();
    inlineBriefEditor.value?.focus();
}
async function placeCreatedItem(origin: ProjectScope, projectId: string, item: ExplorerItemRef, folder: ExplorerFolderRow) {
    try {
        await moveExplorerRows(origin, { kind: 'project', project_id: projectId },
            [{ row: { kind: 'item', item }, expected: null }], folder.id);
    } catch {
        origin.assertCurrent();
        toast.add({ title: 'Saved to the project root', description: 'The selected folder could not be used.', color: 'warning' });
    }
}
async function createInExplorer(kind: 'chat' | 'document', folder: ExplorerFolderRow) {
    await run(async () => {
        if (kind === 'chat') return newChat(folder);
        const projectId = id.value;
        const origin = requireScope();
        const entry = await createDocumentEntry(projectId);
        if (!entry) return;
        origin.assertCurrent();
        await placeCreatedItem(origin, projectId, { kind: 'document', item_id: entry.id }, folder);
        const host = await projectNavigationHost();
        const result = await host?.openDocument(entry.id, 'active');
        if (result && !result.ok) throw new Error(result.error.message);
    });
}
function createAtProjectRoot(kind: 'chat' | 'document') {
    if (busy.value || !scope?.writable) return;
    if (kind === 'chat') void run(() => newChat());
    else if (documentsEnabled.value) emit('add-document-to-project-root', id.value);
}
async function newChat(folder?: ExplorerFolderRow) {
    const projectId = id.value;
    const captured = requireScope();
    captured.assertCurrent('write');
    const thread = await createThreadInDb(
        captured.db,
        {
            id: newId(),
            title: 'New chat',
            project_id: projectId,
            forked: false,
            created_at: nowSec(),
            updated_at: nowSec(),
            clock: 0,
            deleted: false,
        },
        { assertCurrent: () => captured.assertCurrent('write') },
    );
    captured.assertCurrent();
    if (folder) await placeCreatedItem(captured, projectId, { kind: 'chat', item_id: thread.id }, folder);
    await openChat(thread.id);
}
async function projectNavigationHost() {
    const origin = requireScope();
    const host = await ensurePaletteHostContext();
    origin.assertCurrent();
    return host;
}
async function openChat(threadId: string) {
    const host = await projectNavigationHost();
    const result = await host?.openChat(threadId, 'active');
    if (result && !result.ok) throw new Error(result.error.message);
}
async function openActivity(item: UnifiedSidebarItem) {
    requireScope().assertCurrent();
    if (item.type === 'thread') return openChat(item.id);
    const host = await projectNavigationHost();
    const result = await host?.openDocument(
        item.id,
        'active',
    );
    if (result && !result.ok) throw new Error(result.error.message);
}
async function addNote() {
    const captured = requireScope();
    const projectId = id.value;
    const title = noteTitle.value;
    const text = noteText.value;
    await saveProjectNote(captured, projectId, { title, text });
    if (captured !== scope || projectId !== id.value || sourceInput.value !== 'note'
        || noteTitle.value !== title || noteText.value !== text) return;
    noteTitle.value = '';
    noteText.value = '';
    sourceInput.value = '';
}
async function addSelectedDocument() {
    const captured = requireScope();
    const projectId = id.value;
    const selected = documentId.value;
    await addProjectDocument(captured, projectId, selected);
    if (captured === scope && projectId === id.value && sourceInput.value === 'document' && documentId.value === selected)
        sourceInput.value = '';
}
async function addSelectedFile() {
    const captured = requireScope();
    const projectId = id.value;
    const selected = fileId.value;
    const intake = captureIntakeScope();
    const destination = sourceDestination.value;
    const item = { kind: 'file', item_id: selected } as const;
    const alreadyInProject = destination && (await readExplorerProjectItems(captured.db, projectId)).has(explorerItemKey(item));
    await addExistingProjectFile(intake, projectId, selected);
    if (destination && !alreadyInProject) await placeCreatedItem(captured, projectId, item, destination);
    if (captured === scope && projectId === id.value && sourceInput.value === 'file' && fileId.value === selected) {
        sourceInput.value = '';
        sourceDestination.value = undefined;
        if (destination) tab.value = 'Overview';
    }
}

async function saveSettings() {
    const captured = requireScope();
    const projectId = id.value;
    const draft = ProjectSettingsSchema.parse(settings.value);
    const expected = editRevision.value;
    captured.assertCurrent('write');
    const saved = await saveProjectSettings(captured, projectId, draft, expected);
    if (captured !== scope || projectId !== id.value) return;
    editRevision.value = revisionOf(saved);
    dirty.value = JSON.stringify(settings.value) !== JSON.stringify(draft);
}
async function saveBrief() {
    const captured = requireScope();
    const projectId = id.value;
    const brief = settings.value.brief;
    const expected = editRevision.value;
    captured.assertCurrent('write');
    const current = await readProjectWorkspace(captured.db, projectId);
    if (JSON.stringify(revisionOf(current.settingsRow)) !== JSON.stringify(expected))
        throw new Error(
            'Project settings changed. Reload before saving your brief.',
        );
    const next = { ...current.settings, brief };
    const saved = await saveProjectSettings(
        captured,
        projectId,
        next,
        current.settingsRow ?? null,
    );
    if (captured !== scope || projectId !== id.value) return;
    editRevision.value = revisionOf(saved);
    dirty.value = JSON.stringify(settings.value) !== JSON.stringify(next);
    if (settings.value.brief === brief) briefEditing.value = false;
}
async function uploadFiles(event: Event) {
    const files = Array.from((event.target as HTMLInputElement).files ?? []);
    (event.target as HTMLInputElement).value = '';
    const projectId = id.value;
    const replacement = replace.value;
    replace.value = undefined;
    await run(async () => {
        const captured = captureIntakeScope();
        for (const file of files)
            await addProjectUpload(captured, projectId, file, replacement);
    });
}
function captureIntakeScope() {
    requireScope().assertCurrent('write');
    // An admitted extraction belongs to its captured workspace/project, not
    // the sidebar view. Workspace and permission changes still fence writes.
    return captureProjectOperation();
}
const historySource = computed(() => state.value?.sources.find(s => s.row.id === historyId.value));
const visibleSources = computed(() => {
    const sources = state.value?.sources ?? [];
    return previewId.value ? sources.filter(s => s.row.id === previewId.value) : sources;
});
const modes = [
    { value: 'relevant', label: 'When relevant', hint: 'Use excerpts that match the question.' },
    { value: 'always', label: 'Always include', hint: 'Include in every chat. The entire source must fit.' },
    { value: 'off', label: 'Off', hint: 'Keep it saved and exclude it from chat context.' },
] as const;
const examples = ['Use British spelling.', 'Keep answers short.', 'Our frontend uses Vue 3.'];
const memoryDraft = computed({
    get: () => editingMemory.value?.text ?? memory.value,
    set: (value: string) => {
        if (editingMemory.value) editingMemory.value.text = value;
        else memory.value = value;
    },
});
function closeMemory() {
    editingMemory.value = null;
    creatingMemory.value = false;
    memory.value = '';
}
async function copyMemory(text: string) {
    await navigator.clipboard.writeText(text);
    toast.add({ title: 'Memory copied' });
}
function pickUpload(source?: ProjectRecord<ProjectSource>) {
    sourceMenuOpen.value = false;
    replace.value = source;
    if (upload.value) {
        upload.value.multiple = !source;
        upload.value.click();
    }
}
function sourceActions(source: ProjectRecord<ProjectSource>) {
    return [
        { label: 'Revision history', icon: 'i-lucide-history', onSelect: () => { historyId.value = source.row.id; } },
        ...(source.value.kind === 'file' ? [
            { label: 'Replace', icon: sourceUploadIcon.value, onSelect: () => pickUpload(source) },
        ] : []),
        { label: 'Remove knowledge', icon: trashIcon.value, color: 'error' as const,
            onSelect: () => run(() => deleteProjectRecord(requireScope(), id.value, source.row)) },
    ];
}
watch(tab, () => {
    releasePreview();
    sourceMenuOpen.value = false;
});
watch(visibleSources, sources => {
    if (previewId.value && !sources.length) releasePreview();
    if (historyId.value && !historySource.value) historyId.value = '';
});
async function openSourceDocument(itemId: string) {
    const host = await projectNavigationHost();
    const result = await host?.openDocument(itemId, 'active');
    if (result && !result.ok) throw new Error(result.error.message);
}
async function showRevision(
    source: ProjectRecord<ProjectSource>,
    revisionId: string,
) {
    const revision = source.value.revisions.find((r) => r.id === revisionId)!;
    // Read the revision first and show it in one step. The previous preview
    // stays until then, and the fallback message never flashes ahead of text
    // that is about to load.
    const request = ++previewRevision;
    const captured = requireScope();
    const isCurrent = () => request === previewRevision && captured === scope && tab.value === 'Knowledge';
    let text = revision.error ??
        'No extracted text. The original is available for download.';
    let image = '';
    const commit = () => {
        historyId.value = '';
        if (!previewId.value) previousScroll = resourceScroll.value?.scrollTop ?? 0;
        previewId.value = source.row.id;
        displayedRevision.value = revision;
        void nextTick(() => {
            if (!resourceScroll.value || !isCurrent()) return;
            resourceScroll.value.scrollTop = 0;
            resourceScroll.value.querySelector('h1')?.focus({ preventScroll: true });
        });
        showPreview({
            title: source.value.title,
            text,
            image,
            locations: revision.locations,
        });
    };
    try {
        if (source.value.kind === 'document') {
            const doc = await captured.db.posts.get(source.value.item_id);
            captured.assertCurrent();
            text = doc && doc.postType === 'doc' && !doc.deleted
                ? tiptapToPlainText(doc.content) || 'Empty document'
                : 'Document unavailable.';
        } else if (revision.text_hash) {
            const blob = await getFileBlob(revision.text_hash, captured.db);
            captured.assertCurrent();
            if (blob) {
                const extracted = await blob.text();
                captured.assertCurrent();
                text = extracted;
            }
        } else if (revision.original_hash) {
            const blob = await getFileBlob(revision.original_hash, captured.db);
            captured.assertCurrent();
            if (blob?.type.startsWith('image/') && isCurrent()) {
                image = URL.createObjectURL(blob);
                text = '';
            }
        }
    } catch (error) {
        // As before, a failed read still shows the revision's message.
        if (isCurrent()) commit();
        throw error;
    }
    if (!isCurrent()) {
        if (image) URL.revokeObjectURL(image);
        return;
    }
    commit();
}
async function download(hash: string) {
    const captured = requireScope();
    const blob = await getFileBlob(hash, captured.db);
    captured.assertCurrent();
    if (!blob) throw new Error('Original unavailable offline.');
    const meta = await captured.db.file_meta.get(hash);
    captured.assertCurrent();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = meta?.name ?? 'original';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function addMemory() {
    const captured = requireScope();
    const projectId = id.value;
    const text = memory.value;
    captured.assertCurrent('write');
    await saveClassifiedProjectMemory(captured, projectId, { text });
    if (
        captured !== scope ||
        projectId !== id.value ||
        memory.value !== text
    )
        return;
    memory.value = '';
    creatingMemory.value = false;
}
async function saveMemoryEdit() {
    const edit = editingMemory.value;
    if (!edit) return;
    const captured = requireScope();
    const projectId = id.value;
    const record = edit.record;
    const text = edit.text;
    await saveClassifiedProjectMemory(
        captured,
        projectId,
        { ...record.value, text },
        record.row.id,
        record.row,
    );
    if (
        captured === scope &&
        projectId === id.value &&
        editingMemory.value === edit &&
        edit.text === text
    )
        editingMemory.value = null;
}
async function exclude(thread: Thread) {
    const captured = requireScope();
    const projectId = id.value;
    const threadId = thread.id;
    const current = await readProjectWorkspace(captured.db, projectId);
    const exclusions = current.settings.excluded_chat_ids;
    await saveProjectSettings(
        captured,
        projectId,
        {
            ...current.settings,
            excluded_chat_ids: exclusions.includes(threadId)
                ? exclusions.filter((value) => value !== threadId)
                : [...exclusions, threadId],
        },
        current.settingsRow ?? null,
    );
}
function toolMode(name: string, mode: 'enabled' | 'disabled' | 'ask') {
    settings.value.tools[name] = {
        mode,
        resources: settings.value.tools[name]?.resources ?? [],
    };
    dirty.value = true;
}
</script>

<template>
    <section
        class="sidebar-projects-page h-full flex flex-col min-h-0 min-w-0"
        aria-label="Projects"
    >
        <header
            class="px-3 py-2 flex items-center justify-between gap-2 shrink-0"
        >
            <UButton
                variant="ghost"
                color="neutral"
                size="sm"
                :icon="backIcon"
                class="min-w-0 hover:bg-[var(--md-surface-hover)] theme-btn"
                :aria-label="
                    previewId ? 'Back to Knowledge' : id && tab !== 'Overview'
                        ? 'Overview'
                        : id && returnTo === 'projects'
                          ? 'All projects'
                          : 'Home'
                "
                @click="goBack"
            >
                <span class="truncate">{{
                    previewId ? 'Knowledge' : id && tab !== 'Overview'
                        ? state?.project.name
                        : id && returnTo === 'projects'
                          ? 'Projects'
                          : 'Home'
                }}</span>
            </UButton>
            <UButton
                v-if="!id"
                variant="ghost"
                color="neutral"
                size="sm"
                :icon="newProjectIcon"
                class="bg-[color:var(--md-primary)]/5 text-[color:var(--md-primary)] hover:bg-[color:var(--md-primary)]/10 theme-btn"
                v-bind="newProjectButtonOverrides"
                @click="emit('new-project')"
                >New project</UButton
            >
            <div v-else class="flex shrink-0 items-center gap-1">
                <UButton
                    v-if="tab !== 'Settings'"
                    variant="ghost"
                    color="neutral"
                    size="sm"
                    :icon="settingsIcon"
                    aria-label="Settings"
                    title="Project settings"
                    square
                    class="hover:bg-[var(--md-surface-hover)] theme-btn"
                    :disabled="!state"
                    @click="tab = 'Settings'"
                />
                <SidebarProjectActions
                    v-if="state"
                    :name="state.project.name"
                    :disabled="busy"
                    @rename="emit('rename-project', id)"
                    @delete="emit('delete-project', id)"
                    ><template #default="{ close }">
                        <UButton
                            v-for="section in projectSections"
                            :key="section.label"
                            v-bind="sectionMenuButton"
                            :icon="section.icon"
                            :aria-label="section.label"
                            class="w-full justify-start"
                            @click.stop.prevent="close(); tab = section.label"
                        >
                            <span class="flex-1 truncate text-start">{{ section.label }}</span>
                            <span class="project-muted text-xs tabular-nums">{{ section.count }}</span>
                        </UButton>
                    </template></SidebarProjectActions
                >
            </div>
        </header>
        <p
            v-if="error && !sourceInput && !creatingMemory && !editingMemory && !historySource"
            role="alert"
            class="px-3 text-sm text-[var(--md-error)]"
        >
            {{ error }}
        </p>
        <div v-if="connectionFailed" class="px-3 py-2 text-sm">
            <p role="alert">Could not open Projects. Your workspace may still be reconnecting.</p>
            <UButton size="sm" variant="ghost" color="neutral" :loading="reconnecting" @click="retryConnection">
                Try again
            </UButton>
        </div>
        <div v-else-if="readError" class="px-3 py-2 text-sm">
            <p role="alert">{{ readError }}</p>
            <UButton size="sm" variant="ghost" color="neutral" @click="subscribePage()">Try again</UButton>
        </div>
        <template v-else-if="!id">
            <h1 class="sr-only">Projects</h1>
            <label
                v-if="props.sidebarQuery === undefined"
                class="px-3 block text-sm"
            >
                Search projects<input
                    v-model="query"
                    type="search"
                    class="project-input"
                />
            </label>
            <Or3Scroll
                v-if="filtered.length"
                :items="projectListItems"
                :item-key="(entry) => entry.project.id"
                :estimate-height="48"
                :overscan="600"
                mutation-mode="arbitrary"
                :maintain-bottom="false"
                role="list"
                aria-label="Project list"
                class="flex-1 min-h-0 sidebar-scroll px-2 pb-3"
            >
                <template #default="{ item: entry }">
                    <div role="listitem">
                        <p
                            v-if="entry.heading"
                            class="px-2 py-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--md-on-surface-variant)]"
                        >
                            {{ entry.heading }}
                        </p>
                        <div
                            class="relative min-w-0 group flex items-center gap-2.5 px-2.5 py-2.5 rounded-[var(--md-border-radius-small,var(--md-border-radius))] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-hover)] unified-sb-item theme-btn"
                        >
                            <!-- Stretch the native button over the card; keep the pin above its hit area. -->
                            <button
                                type="button"
                                class="min-w-0 flex-1 flex items-center gap-2.5 text-left cursor-pointer before:absolute before:inset-0 before:rounded-[inherit] focus-visible:outline-none focus-visible:before:outline-2 focus-visible:before:outline-[var(--md-primary)] focus-visible:before:outline-offset-2"
                                @click="openProject(entry.project.id)"
                            >
                                <UIcon
                                    :name="projectIcon"
                                    class="size-[18px] shrink-0 text-[var(--md-on-surface-variant)]"
                                />
                                <span class="min-w-0 flex-1">
                                    <span
                                        class="block truncate text-sm font-normal leading-tight sb-btn-title"
                                        >{{ entry.project.name }}</span
                                    >
                                    <span
                                        v-if="entry.project.description"
                                        class="block truncate text-xs text-[var(--md-on-surface-variant)]"
                                        >{{ entry.project.description }}</span
                                    >
                                </span>
                            </button>
                            <UButton
                                class="relative z-10"
                                :color="entry.pinned ? 'primary' : 'neutral'"
                                variant="ghost"
                                size="xs"
                                square
                                :aria-label="
                                    entry.pinned
                                        ? 'Unpin project'
                                        : 'Pin project'
                                "
                                :icon="pinIcon"
                                @click="entry.onPin"
                            />
                            <SidebarProjectActions
                                :name="entry.project.name"
                                :disabled="busy"
                                @rename="emit('rename-project', entry.project.id)"
                                @delete="emit('delete-project', entry.project.id)"
                            />
                        </div>
                    </div>
                </template>
            </Or3Scroll>
            <SidebarEmptyState
                v-else-if="projectsLoaded && !error"
                class="flex-1 min-h-0"
                :icon="projectIcon"
                :title="
                    projects.length ? 'No matching projects' : 'No projects yet'
                "
                :description="
                    projects.length
                        ? 'Try another search to find your project.'
                        : 'Create a project to keep your work organized.'
                "
            >
                <template v-if="!projects.length" #actions>
                    <UButton
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        class="w-fit justify-center whitespace-nowrap truncate text-[14px] leading-tight bg-[color:var(--md-primary)]/10 text-[color:var(--md-on-surface)]/80 hover:bg-[color:var(--md-primary)]/15 backdrop-blur theme-btn"
                        @click="emit('new-project')"
                        >Create a project</UButton
                    >
                </template>
            </SidebarEmptyState>
        </template>
        <template v-else-if="state">
            <div v-if="tab === 'Overview'" class="flex min-h-0 min-w-0 flex-1 flex-col">
                <header class="project-overview-header project-content shrink-0 space-y-3 px-4 pt-3 pb-4">
                    <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto_minmax(20px,auto)] items-center gap-x-3 gap-y-1">
                        <span class="project-avatar row-span-2 self-start mt-1" aria-hidden="true">
                            <UIcon :name="projectIcon" class="size-5" />
                        </span>
                        <h1
                            ref="projectHeading"
                            class="line-clamp-2 self-start text-lg font-semibold leading-snug"
                            :title="state.project.name"
                        >
                            {{ state.project.name }}
                        </h1>
                        <div class="project-new row-span-2 self-start flex h-12 items-center">
                            <SidebarProjectCreateMenu
                                :key="id"
                                :project-name="state.project.name"
                                :documents-enabled="documentsEnabled"
                                :disabled="busy || !scope?.writable"
                                @create="createAtProjectRoot"
                            />
                        </div>
                        <div v-if="!briefEditing" class="project-summary col-start-2 row-start-2 flex items-center">
                            <p
                                class="project-muted min-w-0 text-xs leading-relaxed whitespace-pre-wrap line-clamp-2"
                                aria-label="Project brief"
                            >
                                {{ state.settings.brief || 'Add a project brief' }}
                            </p>
                            <UButton
                                :icon="editIcon"
                                :aria-label="state.settings.brief ? 'Edit project brief' : 'Add project brief'"
                                square
                                size="xs"
                                color="neutral"
                                variant="ghost"
                                :ui="{ leadingIcon: 'size-3.5' }"
                                class="project-brief-edit shrink-0"
                                @click="editInlineBrief"
                            />
                        </div>
                    </div>
                    <form
                        v-if="briefEditing"
                        class="project-inline-brief space-y-2"
                        aria-label="Edit project brief"
                        @submit.prevent="run(saveBrief)"
                    >
                        <label class="sr-only" for="project-inline-brief-editor">Project brief</label>
                        <textarea
                            id="project-inline-brief-editor"
                            ref="inlineBriefEditor"
                            v-model="settings.brief"
                            class="project-input !mt-0"
                            rows="2"
                            maxlength="8000"
                            placeholder="Describe the current state and next steps…"
                            :disabled="busy"
                            @input="dirty = true"
                            @keydown.esc.stop.prevent="cancelBriefEdit"
                        />
                        <div class="flex justify-end items-center gap-2">
                            <UButton
                                label="Cancel"
                                color="neutral"
                                variant="ghost"
                                size="xs"
                                :disabled="busy"
                                @click="cancelBriefEdit"
                            />
                            <UButton
                                type="submit"
                                label="Save brief"
                                color="neutral"
                                size="xs"
                                :loading="busy"
                                :disabled="busy"
                            />
                        </div>
                    </form>
                </header>
                <SidebarProjectExplorer
                    v-if="explorerEnabled"
                    :key="id"
                    class="project-switcher mx-4 border-t pt-2"
                    :root-target="projectHeading"
                    :project-id="id"
                    :project-name="state.project.name"
                    :documents-enabled="documentsEnabled"
                    :query="props.sidebarQuery ?? query"
                    @view="projectExplorerActive = $event"
                    @create="createInExplorer"
                    @add-file="addFileInExplorer"
                    @clear-search="clearExplorerSearch"
                />
                <div v-else class="mx-3 shrink-0 border-t border-[var(--md-outline-variant)] pt-3">
                    <h2 class="project-section-label">Recent</h2>
                </div>
                <SidebarTimeGroupedList
                    role="region"
                    aria-label="Project activity"
                    type="all"
                    :hide-activity="explorerEnabled && projectExplorerActive"
                    :project-id="id"
                    :query="props.sidebarQuery ?? query"
                    :active-ids="[
                        ...(props.activeThreadIds ?? []),
                        ...(props.activeDocumentIds ?? []),
                    ]"
                    empty-message="No activity yet"
                    empty-description="Your project chats and documents will appear here."
                    @select="(item) => run(() => openActivity(item))"
                    @rename="
                        (item) =>
                            emit(
                                item.type === 'thread'
                                    ? 'rename-thread'
                                    : 'rename-document',
                                item,
                            )
                    "
                    @delete="
                        (item) =>
                            emit(
                                item.type === 'thread'
                                    ? 'delete-thread'
                                    : 'delete-document',
                                item,
                            )
                    "
                    @add-to-project="
                        (item) =>
                            emit(
                                item.type === 'thread'
                                    ? 'add-to-project'
                                    : 'add-document-to-project-from-list',
                                item,
                            )
                    "
                />
            </div>
            <div v-else class="flex-1 min-h-0 flex flex-col">
                <div
                    ref="resourceScroll"
                    class="project-content flex-1 min-h-0 min-w-0 overflow-y-auto sidebar-scroll px-3 pt-2 pb-5 space-y-4 text-sm"
                    :class="{
                        'project-settings-content': tab === 'Settings',
                        'project-resource-content': tab === 'Knowledge' || tab === 'Memory',
                    }"
                >
                    <div v-if="!previewId" class="project-section-heading">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex items-center gap-2">
                                <h1 class="text-lg font-semibold">{{ tab }}</h1>
                                <span v-if="tab !== 'Settings'" class="resource-count project-muted text-xs tabular-nums">
                                    {{ tab === 'Memory' ? state.memories.length : state.sources.length }}
                                </span>
                            </div>
                            <UButton v-if="tab !== 'Settings'" :icon="plusIcon" label="Add"
                                :aria-label="tab === 'Memory' ? 'Add memory' : 'Add source'"
                                variant="ghost" size="sm" class="resource-add" :disabled="busy"
                                v-bind="resourceActionTheme.props" v-theme="resourceActionTheme.target"
                                @click="tab === 'Memory' ? startMemory() : sourceMenuOpen = true" />
                        </div>
                        <p :class="tab === 'Settings' ? 'text-xs' : 'text-sm'" class="project-muted leading-relaxed">{{ sectionDescriptions[tab] }}</p>
                    </div>
                    <div v-if="tab === 'Knowledge'" class="project-knowledge-view">
                        <input ref="upload" type="file" hidden tabindex="-1" aria-hidden="true" :multiple="!replace" :disabled="busy"
                            accept=".pdf,.docx,.txt,.md,.csv,image/png,image/jpeg,image/webp,image/gif"
                            aria-label="Upload project knowledge" @change="uploadFiles" />
                        <ProjectResourceSheet v-if="sourceMenuOpen" title="Add source" @close="sourceMenuOpen = false">
                            <UButton v-for="option in [
                                { label: 'Upload files', hint: 'Images, PDFs, text and more', icon: sourceUploadIcon, action: () => pickUpload() },
                                { label: 'Saved file', hint: 'Choose from workspace Files', icon: sourceAttachmentIcon, action: () => chooseSource('file') },
                                { label: 'OR3 document', hint: 'Link a document from this workspace', icon: sourceDocumentIcon, action: () => chooseSource('document') },
                                { label: 'Write a note', hint: 'Add text directly to this project', icon: knowledgeIcon, action: () => chooseSource('note') },
                            ]" :key="option.label" :label="option.label" :aria-label="option.label"
                                v-bind="sourceMenuItemTheme.props" v-theme="sourceMenuItemTheme.target"
                                color="neutral" variant="ghost" class="resource-choice" @click="option.action">
                                <span class="resource-icon"><UIcon :name="option.icon" /></span>
                                <span class="min-w-0">{{ option.label }}<span class="block text-xs font-normal project-muted mt-1">{{ option.hint }}</span></span>
                                <UIcon :name="chevronIcon" class="ms-auto size-4 project-muted" />
                            </UButton>
                        </ProjectResourceSheet>
                        <ProjectResourceSheet v-if="sourceInput" :title="existingSource?.title ?? 'Write a note'"
                            editing :busy="busy" @close="sourceInput = ''">
                            <template #action>
                                <UButton type="submit" form="project-source-form" :label="existingSource ? 'Add' : 'Add note'"
                                    :aria-label="existingSource?.action ?? 'Add note'"
                                    :disabled="busy || (existingSource ? !existingSourceId : !noteTitle.trim() || !noteText.trim())"
                                    v-bind="resourceSaveTheme.props" v-theme="resourceSaveTheme.target" />
                            </template>
                            <form id="project-source-form" @submit.prevent="run(existingSource?.submit ?? addNote)">
                                <p v-if="sourceInput === 'file' && sourceDestination" class="project-muted text-sm mb-2 wrap-anywhere">
                                    Add to {{ sourceDestination.payload.name }}
                                </p>
                                <select v-if="existingSource" v-model="existingSourceId" :aria-label="existingSource.label"
                                    v-bind="resourceSelectTheme.props" v-theme="resourceSelectTheme.target"
                                    class="resource-field w-full" required>
                                    <option value="">{{ existingSource.placeholder }}</option>
                                    <option v-for="item in existingSource.choices" :key="item.id" :value="item.id">{{ item.title }}</option>
                                </select>
                                <template v-else>
                                    <input v-model="noteTitle" data-initial-focus aria-label="Note title" placeholder="Note title"
                                        v-bind="resourceInputTheme.props" v-theme="resourceInputTheme.target"
                                        class="resource-field font-semibold" maxlength="500" required />
                                    <textarea v-model="noteText" aria-label="Note text" placeholder="Write your note…"
                                        v-bind="resourceTextareaTheme.props" v-theme="resourceTextareaTheme.target"
                                        class="resource-field" rows="4" maxlength="16000" required />
                                </template>
                                <p v-if="error" role="alert" class="text-sm text-[var(--md-error)]">{{ error }}</p>
                            </form>
                        </ProjectResourceSheet>
                        <div v-if="!state.sources.length" class="resource-empty">
                            <span class="resource-icon"><UIcon :name="knowledgeIcon" /></span>
                            <h2 class="font-medium">No sources yet</h2>
                            <p class="project-muted">Use Add to upload a file, link a document or write a note.</p>
                        </div>
                        <article v-for="source in visibleSources" :key="source.row.id" class="resource-source">
                            <div class="resource-row">
                                <div class="min-w-0 flex-1">
                                    <button v-if="!previewId" class="source-open" type="button" :data-source="source.row.id"
                                        :aria-label="'Preview ' + source.value.title" :disabled="busy || !currentRevision(source)"
                                        @click="run(() => showRevision(source, currentRevision(source)!.id))">
                                        <span class="resource-icon"><UIcon :name="source.value.kind === 'document' ? knowledgeIcon : sourceFileIcon" /></span>
                                        <span class="truncate font-medium">{{ source.value.title }}</span>
                                    </button>
                                    <h1 v-else tabindex="-1" class="font-semibold text-lg wrap-anywhere">{{ source.value.title }}</h1>
                                    <div class="source-meta flex flex-wrap items-center text-xs project-muted" :class="{ 'ps-11': !previewId }">
                                        <span v-if="previewId && displayedRevision?.id !== source.value.current_revision_id" class="me-1">Current source ·</span>
                                        <span class="capitalize">{{ currentRevision(source)?.status === 'partial' ? 'Partially readable' : currentRevision(source)?.status }}</span>
                                        <span aria-hidden="true" class="source-divider mx-1">·</span>
                                        <UPopover v-bind="sourcePopoverTheme.props" :content="{ align: 'start' }">
                                            <button type="button" :disabled="busy" class="context-choice flex items-center gap-1"
                                                :aria-label="'Context for ' + source.value.title">
                                                {{ modes.find(mode => mode.value === source.value.mode)?.label }}
                                                <UIcon :name="chevronIcon" class="size-3 rotate-90" />
                                            </button>
                                            <template #content="{ close }">
                                                <div class="or3-action-menu p-1 w-72 max-w-[calc(100vw-2rem)]">
                                                    <button v-for="mode in modes" :key="mode.value" type="button"
                                                        :aria-pressed="mode.value === source.value.mode" class="resource-choice"
                                                        @click="close(); mode.value !== source.value.mode && run(() => saveProjectSource(requireScope(), id, { ...source.value, mode: mode.value }, source.row.id, source.row))">
                                                        <span>{{ mode.label }}<small class="block text-xs font-normal project-muted mt-1">{{ mode.hint }}</small></span>
                                                        <UIcon v-if="mode.value === source.value.mode" name="i-lucide-check" class="ms-auto size-4 shrink-0" />
                                                    </button>
                                                </div>
                                            </template>
                                        </UPopover>
                                    </div>
                                </div>
                                <UDropdownMenu :items="sourceActions(source)" :content="{ align: 'end' }">
                                    <UButton :icon="moreIcon" :aria-label="'Actions for ' + source.value.title" square color="neutral"
                                        class="resource-more" variant="ghost" size="xs" :disabled="busy" />
                                </UDropdownMenu>
                            </div>
                            <p v-if="source.value.revisions.at(-1)?.status === 'failed'" role="status" class="text-xs pb-2 text-[var(--md-error)]">
                                {{ source.value.revisions.at(-1)?.id !== source.value.current_revision_id && ['ready', 'partial'].includes(currentRevision(source)!.status)
                                    ? 'Last update failed. The current version is still available.' : 'Processing failed.' }}
                                {{ source.value.revisions.at(-1)?.error }}
                            </p>
                            <div v-if="previewId" class="project-source-preview">
                                <p v-if="displayedRevision && displayedRevision.id !== source.value.current_revision_id" class="text-sm font-medium mb-3">
                                    {{ source.value.current_revision_id ? 'Previous revision' : 'Revision' }} · {{ new Date(displayedRevision.created_at * 1000).toLocaleString() }}
                                </p>
                                <button v-if="previewImage" type="button" class="relative w-full" aria-label="View fullscreen" @click="fullscreen = true">
                                    <img :src="previewImage" :alt="previewTitle" class="w-full rounded-[var(--md-border-radius)]" />
                                    <span class="absolute bottom-2 end-2 rounded-full bg-[var(--md-surface)] p-2 flex"><UIcon name="i-lucide-maximize-2" /></span>
                                </button>
                                <ProjectResourceSheet v-if="fullscreen" :title="previewTitle" fullscreen @close="fullscreen = false">
                                    <img :src="previewImage" :alt="previewTitle" class="w-full h-[80dvh] object-contain" />
                                </ProjectResourceSheet>
                                <p v-if="previewLocations.length" class="text-xs project-muted mb-3">{{ previewLocations.map(location => location.label).join(', ') }}</p>
                                <pre v-if="previewText" class="whitespace-pre-wrap wrap-anywhere font-sans leading-relaxed">{{ previewText }}</pre>
                                <UButton v-if="source.value.kind === 'document'" label="Open document" variant="soft"
                                    class="mt-4" @click="run(() => openSourceDocument(source.value.item_id))" />
                            </div>
                        </article>
                        <ProjectResourceSheet v-if="historySource" title="Revision history" @close="closeHistory">
                            <p class="project-muted text-sm truncate">{{ historySource.value.title }}</p>
                            <div v-for="revision in [...historySource.value.revisions].reverse()" :key="revision.id" class="py-3 text-sm">
                                <p>{{ revision.id === historySource.value.current_revision_id ? 'Current' : 'Revision' }} · {{ revision.status === 'partial' ? 'Partially readable' : revision.status }} · {{ new Date(revision.created_at * 1000).toLocaleDateString() }}</p>
                                <p v-if="revision.error" class="text-xs text-[var(--md-error)]">{{ revision.error }}</p>
                                <div class="flex flex-wrap gap-1 mt-1">
                                    <UButton label="Preview revision" color="neutral" variant="ghost" @click="run(() => showRevision(historySource!, revision.id))" />
                                    <UButton v-if="revision.original_hash" label="Download original" color="neutral" variant="ghost" @click="run(() => download(revision.original_hash!))" />
                                    <UButton v-if="['failed', 'processing'].includes(revision.status)" label="Retry" :disabled="busy" variant="soft"
                                        @click="run(() => processProjectSource(captureIntakeScope(), id, historySource!, revision.id))" />
                                </div>
                            </div>
                            <p v-if="error" role="alert" class="text-sm text-[var(--md-error)]">{{ error }}</p>
                        </ProjectResourceSheet>
                    </div>
                    <section v-if="tab === 'Memory'" aria-label="Saved memories">
                        <div v-if="!state.memories.length" class="resource-empty">
                            <span class="resource-icon"><UIcon :name="projectMemoryIcon" /></span>
                            <h2 class="font-semibold text-base">What should OR3 remember?</h2>
                            <p class="project-muted">Try an example and edit it before saving.</p>
                            <div class="grid gap-2 mt-3 w-full">
                                <button v-for="example in examples" :key="example" type="button" class="memory-example" @click="startMemory(example)">
                                    <UIcon :name="plusIcon" class="size-4 project-muted" />{{ example }}
                                </button>
                            </div>
                        </div>
                        <article v-for="record in state.memories" :key="record.row.id" class="resource-row memory-row">
                            <button type="button" class="resource-icon" aria-label="Edit memory" @click="editingMemory = { record, text: record.value.text }">
                                <UIcon :name="projectMemoryIcon" />
                            </button>
                            <ProjectMemoryText :text="record.value.text" @edit="editingMemory = { record, text: record.value.text }" />
                            <UDropdownMenu v-bind="memoryMenuTheme.props" :content="{ align: 'end' }" :items="[
                                ...(record.value.source_thread_id ? [{ label: 'View original chat', icon: chatIcon, disabled: busy,
                                    onSelect: () => run(() => openChat(record.value.source_thread_id!)) }] : []),
                                { label: 'Edit memory', icon: editIcon, onSelect: () => { editingMemory = { record, text: record.value.text }; } },
                                { label: 'Copy memory', icon: 'i-lucide-copy', onSelect: () => run(() => copyMemory(record.value.text)) },
                                { label: 'Delete memory', icon: trashIcon, color: 'error', disabled: busy,
                                    onSelect: () => run(() => deleteProjectRecord(requireScope(), id, record.row)) },
                            ]">
                                <UButton :icon="moreIcon" aria-label="Memory actions" class="resource-more" square size="xs" color="neutral"
                                    variant="ghost" v-bind="memoryActionsTheme.props" v-theme="memoryActionsTheme.target" />
                            </UDropdownMenu>
                        </article>
                        <ProjectResourceSheet v-if="creatingMemory || editingMemory" :title="editingMemory ? 'Edit memory' : 'New memory'"
                            editing :busy="busy" @close="closeMemory">
                            <template #action>
                                <UButton type="submit" form="project-memory-form" label="Save" :aria-label="editingMemory ? 'Save changes' : 'Save memory'"
                                    :disabled="busy || !memoryDraft.trim() || memoryDraft.trim() === editingMemory?.record.value.text.trim()"
                                    v-bind="resourceSaveTheme.props" v-theme="resourceSaveTheme.target" />
                            </template>
                            <form id="project-memory-form" @submit.prevent="run(editingMemory ? saveMemoryEdit : addMemory)">
                                <textarea v-model="memoryDraft" data-initial-focus class="resource-field" rows="4" maxlength="4000" required
                                    v-bind="resourceTextareaTheme.props" v-theme="resourceTextareaTheme.target"
                                    :aria-label="editingMemory ? 'Edit saved memory' : 'New project memory'" placeholder="What should OR3 remember?" />
                                <p v-if="error" role="alert" class="text-sm text-[var(--md-error)]">{{ error }}</p>
                            </form>
                        </ProjectResourceSheet>
                    </section>
                    <form
                        v-if="tab === 'Settings'"
                        :id="'project-settings-' + id"
                        class="project-settings min-w-0 space-y-7"
                        @submit.prevent="run(saveSettings)"
                    >
                        <section
                            class="project-settings-behaviour space-y-3"
                            aria-label="Project behaviour"
                        >
                            <label class="block">
                                <span class="font-medium text-sm"
                                    >Instructions</span
                                >
                                <span class="project-muted block mt-1 text-xs"
                                    >How should OR3 work in this project?</span
                                >
                                <UTextarea
                                    v-model="settings.instructions"
                                    aria-label="Instructions"
                                    class="w-full min-w-0 mt-2"
                                    :ui="{ base: 'project-input mt-0! ring-0' }"
                                    size="sm"
                                    color="neutral"
                                    v-bind="instructionsTheme.props"
                                    v-theme="instructionsTheme.target"
                                    placeholder="Tone, goals, or guidelines to keep in mind…"
                                    :maxlength="16000"
                                    :rows="4"
                                    @update:model-value="dirty = true"
                                />
                            </label>
                            <div class="space-y-2">
                                <label
                                    class="block font-medium text-sm"
                                    :for="'project-model-' + id"
                                    >Default model</label
                                >
                                <USelectMenu
                                    :id="'project-model-' + id"
                                    :model-value="
                                        settings.default_model ??
                                        chatDefaultModel
                                    "
                                    :items="modelItems"
                                    value-key="value"
                                    aria-label="Default model"
                                    :search-input="selectMenuSearch.searchInput({
                                        placeholder: 'Search models…',
                                    })"
                                    class="w-full min-w-0"
                                    size="sm"
                                    color="neutral"
                                    v-bind="modelTheme.props"
                                    v-theme="modelTheme.target"
                                    @update:model-value="
                                        settings.default_model =
                                            $event === chatDefaultModel
                                                ? null
                                                : ($event ?? null);
                                        dirty = true;
                                    "
                                />
                                <p
                                    class="project-muted text-[11px] leading-relaxed"
                                >
                                    Individual chats can choose another model.
                                </p>
                            </div>
                        </section>
                        <section
                            class="project-settings-tools space-y-3"
                            aria-label="Project tools"
                        >
                            <div class="space-y-1">
                                <h2 class="font-semibold text-sm">Tools</h2>
                                <p
                                    class="project-muted text-xs leading-relaxed"
                                >
                                    Choose what OR3 can use. Sending,
                                    publishing, deleting, and external tools require
                                    approval. Those tools offer Off or Ask first.
                                </p>
                            </div>
                            <UInput
                                v-model="toolQuery"
                                :icon="searchIcon"
                                aria-label="Search project tools"
                                placeholder="Search tools"
                                size="sm"
                                color="neutral"
                                class="w-full"
                                :ui="{
                                    base: 'border-0! bg-[var(--md-surface-container-low)]! focus-visible:outline-2 focus-visible:outline-[var(--md-primary)]',
                                }"
                                v-bind="toolSearchTheme.props"
                                v-theme="toolSearchTheme.target"
                            />
                            <details
                                v-for="group in toolGroups"
                                :key="group.label"
                                :open="!!toolQuery.trim()"
                                class="or3-details project-tool-group"
                            >
                                <summary
                                    class="project-tool-summary"
                                    role="button"
                                    :aria-label="group.label + ' tools'"
                                >
                                    <span class="min-w-0 flex-1 font-medium">{{
                                        group.label
                                    }}</span>
                                    <span class="project-muted text-[11px]">{{
                                        group.allowed
                                            ? `${group.allowed} allowed`
                                            : 'All off'
                                    }}</span>
                                    <UIcon
                                        :name="chevronIcon"
                                        class="size-3.5 shrink-0 project-muted project-disclosure-icon"
                                        aria-hidden="true"
                                    />
                                </summary>
                                <div
                                    v-for="tool in group.tools"
                                    :key="tool.definition.function.name"
                                    class="project-tool-row"
                                >
                                    <div class="flex items-center gap-2.5">
                                        <UIcon
                                            :name="
                                                tool.definition.ui?.icon ||
                                                tool.definition.icon ||
                                                toolIcon
                                            "
                                            class="size-4 shrink-0 project-muted"
                                            aria-hidden="true"
                                        />
                                        <p
                                            class="min-w-0 flex-1 text-xs font-medium leading-5"
                                        >
                                            {{ toolLabel(tool) }}
                                        </p>
                                        <USelect
                                            :model-value="
                                                toolModeValue(
                                                    tool.definition.function
                                                        .name,
                                                )
                                            "
                                            :items="projectToolRequiresApproval(tool.definition.function.name) ? toolModes.slice(0, 2) : toolModes"
                                            value-key="value"
                                            :aria-label="
                                                'Permission for ' +
                                                toolLabel(tool)
                                            "
                                            size="xs"
                                            color="neutral"
                                            variant="ghost"
                                            class="project-tool-permission shrink-0"
                                            :content="{ align: 'end' }"
                                            :ui="{
                                                base: 'border-0! bg-transparent! shadow-none! min-h-8',
                                                content: 'w-56! max-w-[calc(100vw-2rem)]!',
                                            }"
                                            v-bind="permissionTheme.props"
                                            v-theme="permissionTheme.target"
                                            @update:model-value="
                                                toolMode(
                                                    tool.definition.function
                                                        .name,
                                                    $event,
                                                )
                                            "
                                        >
                                            <template #content-top>
                                                <div
                                                    class="w-56 max-w-[calc(100vw-2rem)] px-3 py-2"
                                                >
                                                    <p
                                                        class="text-xs font-medium"
                                                    >
                                                        {{ toolLabel(tool) }}
                                                    </p>
                                                    <p
                                                        v-if="
                                                            tool.definition.ui
                                                                ?.descriptionHint
                                                        "
                                                        class="project-muted text-[11px] leading-relaxed mt-1"
                                                    >
                                                        {{
                                                            tool.definition.ui
                                                                .descriptionHint
                                                        }}
                                                    </p>
                                                </div>
                                            </template>
                                        </USelect>
                                    </div>
                                    <details
                                        v-if="supportsRepositories(tool)"
                                        class="or3-details project-repository-details mt-2 ml-6.5 text-xs"
                                    >
                                        <summary
                                            class="project-muted cursor-pointer py-1"
                                        >
                                            Repository restrictions<span
                                                v-if="
                                                    settings.tools[
                                                        tool.definition.function
                                                            .name
                                                    ]?.resources.length
                                                "
                                            >
                                                ·
                                                {{
                                                    settings.tools[
                                                        tool.definition.function
                                                            .name
                                                    ]?.resources.length
                                                }}</span
                                            >
                                        </summary>
                                        <label class="block mt-2">
                                            <span>Allowed repositories</span>
                                            <UTextarea
                                                :model-value="
                                                    settings.tools[
                                                        tool.definition.function
                                                            .name
                                                    ]?.resources.join('\n') ??
                                                    ''
                                                "
                                                :aria-label="
                                                    'Allowed repositories for ' +
                                                    toolLabel(tool)
                                                "
                                                class="w-full min-w-0 mt-1.5"
                                                :ui="{ base: 'project-input mt-0! ring-0' }"
                                                size="sm"
                                                color="neutral"
                                                v-bind="repositoriesTheme.props"
                                                v-theme="repositoriesTheme.target"
                                                placeholder="owner/repository"
                                                :rows="2"
                                                @update:model-value="
                                                    setToolResources(
                                                        tool.definition.function
                                                            .name,
                                                        $event ?? '',
                                                    )
                                                "
                                            />
                                        </label>
                                        <p
                                            class="project-muted text-[11px] leading-relaxed mt-2"
                                        >
                                            One repository per line. Leave empty
                                            to allow any repository.
                                        </p>
                                    </details>
                                    <div
                                        v-else-if="
                                            settings.tools[
                                                tool.definition.function.name
                                            ]?.resources.length
                                        "
                                        class="mt-2 ml-6.5 text-xs"
                                    >
                                        <p class="project-muted">
                                            Saved repository restrictions cannot
                                            apply to this tool.
                                        </p>
                                        <UButton
                                            label="Clear restrictions"
                                            color="neutral"
                                            variant="ghost"
                                            size="xs"
                                            v-bind="actionTheme.props"
                                            v-theme="actionTheme.target"
                                            @click="
                                                setToolResources(
                                                    tool.definition.function
                                                        .name,
                                                    '',
                                                )
                                            "
                                        />
                                    </div>
                                </div>
                            </details>
                            <p
                                v-if="!matchingTools.length"
                                class="project-muted text-xs py-3"
                            >
                                No matching tools.
                            </p>
                            <details
                                v-if="unavailableTools.length"
                                :open="!!toolQuery.trim()"
                                class="or3-details project-unavailable-tools project-tool-group"
                            >
                                <summary
                                    class="project-tool-summary text-xs font-medium"
                                    role="button"
                                >
                                    <span class="flex-1"
                                        >Unavailable tools</span
                                    >
                                    <span class="project-muted text-[11px]">{{
                                        unavailableTools.length
                                    }}</span>
                                    <UIcon
                                        :name="chevronIcon"
                                        class="size-3.5 project-disclosure-icon"
                                        aria-hidden="true"
                                    />
                                </summary>
                                <div
                                    v-for="tool in unavailableTools"
                                    :key="tool.definition.function.name"
                                    class="project-unavailable-tool-row flex gap-2.5 py-2.5"
                                >
                                    <UIcon
                                        :name="
                                            tool.definition.ui?.icon ||
                                            toolIcon
                                        "
                                        class="size-4 mt-0.5 shrink-0 project-muted"
                                        aria-hidden="true"
                                    />
                                    <div class="min-w-0">
                                        <p class="text-xs font-medium">
                                            {{ toolLabel(tool) }}
                                        </p>
                                        <p
                                            class="project-muted text-[11px] leading-relaxed mt-1"
                                        >
                                            {{
                                                tool.runtime === 'server'
                                                    ? 'This tool is unavailable in project chats.'
                                                    : 'Turn this tool on in chat settings to use it here.'
                                            }}
                                        </p>
                                    </div>
                                </div>
                            </details>
                        </section>
                    </form>
                    <section
                        v-if="tab === 'Settings'"
                        class="project-chat-settings pt-3"
                    >
                        <button
                            type="button"
                            class="project-chat-settings-trigger flex items-center gap-2 w-full py-2 text-left"
                            aria-label="Manage chats"
                            :aria-expanded="manageChatsOpen"
                            :aria-controls="'project-chats-' + id"
                            @click="manageChatsOpen = !manageChatsOpen"
                        >
                            <UIcon
                                :name="chatIcon"
                                class="size-4 project-muted shrink-0"
                                aria-hidden="true"
                            />
                            <span class="text-sm font-medium flex-1"
                                >Project chats</span
                            >
                            <span class="project-muted text-xs">{{
                                chats.length
                            }}</span>
                            <UIcon
                                :name="chevronIcon"
                                :class="[
                                    'size-4 project-muted',
                                    manageChatsOpen && 'rotate-90',
                                ]"
                                aria-hidden="true"
                            />
                        </button>
                        <div
                            v-if="manageChatsOpen"
                            :id="'project-chats-' + id"
                            class="space-y-3 pt-2"
                        >
                            <p class="project-muted text-xs leading-relaxed">
                                Choose which chats OR3 can recall. Changes here
                                save immediately.
                            </p>
                            <p v-if="dirty" class="project-muted text-xs">
                                Save or discard your settings before managing
                                chats.
                            </p>
                            <form
                                class="flex gap-2 items-center"
                                @submit.prevent="
                                    run(() =>
                                        moveChatToProject(
                                            requireScope(),
                                            existingChatId,
                                            id,
                                        ).then(notifyRelatedChats),
                                    )
                                "
                            >
                                <select
                                    v-model="existingChatId"
                                    required
                                    aria-label="Move existing chat"
                                    class="project-input !mt-0 flex-1"
                                    :disabled="busy || dirty"
                                >
                                    <option value="">
                                        Add an existing chat…
                                    </option>
                                    <option
                                        v-for="chat in allChats"
                                        :key="chat.id"
                                        :value="chat.id"
                                    >
                                        {{ chat.title || chat.id }}
                                    </option>
                                </select>
                                <UButton
                                    type="submit"
                                    label="Add"
                                    aria-label="Move into project"
                                    size="xs"
                                    color="neutral"
                                    variant="outline"
                                    v-bind="actionTheme.props"
                                    v-theme="actionTheme.target"
                                    :disabled="busy || dirty || !existingChatId"
                                />
                            </form>
                            <p
                                v-if="!chats.length"
                                class="project-muted text-xs py-2"
                            >
                                No chats in this project yet.
                            </p>
                            <div
                                v-for="chat in chats"
                                :key="chat.id"
                                role="group"
                                :aria-label="chat.title || 'Chat'"
                                class="project-tool-row flex items-center gap-2"
                            >
                                <div class="min-w-0 flex-1">
                                    <button
                                        type="button"
                                        class="block text-left text-xs font-medium truncate max-w-full"
                                        :disabled="busy || dirty"
                                        @click="run(() => openChat(chat.id))"
                                    >
                                        {{ chat.title || 'Chat' }}
                                    </button>
                                    <p class="project-muted text-[11px] mt-1">
                                        {{
                                            state.settings.excluded_chat_ids.includes(
                                                chat.id,
                                            )
                                                ? 'Excluded from memory'
                                                : 'Included in memory'
                                        }}
                                    </p>
                                </div>
                                <USwitch
                                    :model-value="
                                        !state.settings.excluded_chat_ids.includes(
                                            chat.id,
                                        )
                                    "
                                    :aria-label="
                                        'Include ' +
                                        (chat.title || 'chat') +
                                        ' in memory'
                                    "
                                    :disabled="busy || dirty"
                                    size="xs"
                                    v-bind="memoryTheme.props"
                                    v-theme="memoryTheme.target"
                                    @update:model-value="
                                        run(() => exclude(chat))
                                    "
                                />
                                <UTooltip text="Remove from project">
                                    <UButton
                                        :icon="closeIcon"
                                        aria-label="Remove"
                                        color="neutral"
                                        variant="ghost"
                                        size="xs"
                                        square
                                        v-bind="removeTheme.props"
                                        v-theme="removeTheme.target"
                                        :disabled="busy || dirty"
                                        @click="
                                            run(() =>
                                                moveChatToProject(
                                                    requireScope(),
                                                    chat.id,
                                                    null,
                                                ).then(notifyRelatedChats),
                                            )
                                        "
                                    />
                                </UTooltip>
                            </div>
                        </div>
                    </section>
                </div>
                <footer
                    v-if="tab === 'Settings'"
                    class="project-settings-footer shrink-0 flex items-center gap-2 px-5 py-3"
                >
                    <p
                        role="status"
                        class="project-muted text-[11px] flex-1 min-w-0"
                    >
                        {{ dirty ? 'Unsaved changes' : 'All changes saved' }}
                    </p>
                    <UButton
                        v-if="dirty"
                        label="Discard"
                        aria-label="Discard changes"
                        color="neutral"
                        variant="ghost"
                        size="xs"
                        v-bind="discardTheme.props"
                        v-theme="discardTheme.target"
                        :disabled="busy"
                        @click="discardSettings"
                    />
                    <UButton
                        :form="'project-settings-' + id"
                        type="submit"
                        label="Save changes"
                        color="neutral"
                        size="xs"
                        class="project-settings-save"
                        v-bind="saveTheme.props"
                        v-theme="saveTheme.target"
                        :disabled="busy || !dirty"
                        :loading="busy"
                    />
                </footer>
            </div>
        </template>
        <p
            v-else
            class="p-3 text-sm text-[var(--md-on-surface-variant)]"
            :class="{ 'or3-loading-delay': !error }"
        >
            {{
                error
                    ? 'Return to Projects to choose another workspace.'
                    : 'Loading project…'
            }}
        </p>
    </section>
</template>
<style scoped>
.sidebar-projects-page {
    --project-accent: var(--blank-brand-accent, var(--md-primary));
}
.project-muted {
    color: var(--md-on-surface-variant);
}
.project-overview-header {
    container-type: inline-size;
}
@container (max-width: 280px) {
    .project-overview-header > .grid {
        column-gap: 8px;
    }
    .project-overview-header .project-new {
        grid-row: 1;
        grid-column: 3;
        height: 26px;
    }
    .project-overview-header .project-summary {
        grid-column: 2 / -1;
        margin-top: 6px;
    }
}
.project-switcher {
    border-color: color-mix(in srgb, var(--md-on-surface) 10%, transparent);
}
.project-summary {
    min-height: 20px;
}
.project-summary .project-brief-edit {
    margin-block: -10px;
}
.project-inline-brief #project-inline-brief-editor {
    field-sizing: content;
    min-height: 4.25rem;
    max-height: min(10rem, 25dvh);
    resize: none;
    font-size: 1rem;
    background: var(--md-surface);
    border-color: color-mix(in srgb, var(--md-on-surface) 16%, transparent);
}
#project-inline-brief-editor:focus {
    outline: 2px solid color-mix(in srgb, var(--project-accent) 24%, transparent);
    border-color: var(--project-accent);
}
.project-inline-brief :deep(button) {
    min-height: 36px !important;
    padding: 6px 12px !important;
}
.project-inline-brief :deep(button:first-child) {
    color: var(--md-on-surface-variant);
}
.project-brief-edit {
    color: var(--md-on-surface-variant);
    background: transparent;
}
.project-brief-edit:hover {
    color: var(--md-on-surface);
    background: transparent;
}
.project-avatar {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: var(--md-border-radius-medium, 12px);
    background: color-mix(in srgb, var(--project-accent) 12%, transparent);
    color: var(--project-accent);
}
.project-content.project-resource-content {
    padding-inline: 1rem !important;
    --resource-rule: color-mix(in srgb, var(--md-on-surface) 10%, transparent);
}
.resource-count {
    padding: .125rem .45rem;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: var(--md-surface-hover);
}
.resource-add {
    padding: .3125rem .625rem;
    background: color-mix(in srgb, var(--project-accent) 9%, transparent);
    color: color-mix(in srgb, var(--project-accent) 78%, var(--md-on-surface));
}
.resource-add:hover { background: color-mix(in srgb, var(--project-accent) 16%, transparent); }
.resource-row {
    display: flex;
    align-items: center;
    gap: .75rem;
    min-height: 4rem;
    border-top: 1px solid var(--resource-rule);
}
.resource-icon {
    --accent: var(--blank-brand-accent, var(--md-primary));
    display: grid;
    place-items: center;
    flex: none;
    width: 2rem;
    height: 2rem;
    font-size: 1rem;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    color: var(--accent);
}
.memory-row { align-items: flex-start; padding-top: .375rem; }
.memory-row .resource-icon { margin-top: .375rem; }
.memory-row .resource-more { margin-top: .125rem; }
.resource-row { position: relative; }
.resource-more { position: relative; color: var(--md-on-surface-variant); }
.resource-more:is(:hover,:focus-visible,[data-state="open"]) { color: var(--md-on-surface); }
.source-open {
    display: flex;
    width: 100%;
    align-items: center;
    gap: .75rem;
    text-align: start;
    padding-block: .5rem .125rem;
    padding-inline-start: 2.75rem;
}
.source-open::after { content: ''; position: absolute; inset: 0; }
.source-open .resource-icon {
    position: absolute;
    inset-inline-start: 0;
    top: 50%;
    transform: translateY(-50%);
}
.context-choice { position: relative; min-height: 1.75rem; }
.project-resource-sheet .resource-choice {
    min-height: 4rem !important;
    height: auto !important;
    padding-block: .75rem !important;
}

.source-meta { padding-bottom: .25rem; }
.resource-source { container-type: inline-size; }
@container (max-width: 255px) {
    .source-meta { align-items: start; flex-direction: column; }
    .source-divider { display: none; }
    .context-choice { min-height: 1.5rem; }
}
.context-choice:hover, .source-open:hover { color: var(--project-accent); }
.resource-choice, .memory-example {
    display: flex;
    align-items: center;
    justify-content: start;
    width: 100%;
    gap: .75rem;
    padding: .75rem;
    text-align: start;
    white-space: normal;
    font-size: .875rem;
    font-weight: 500;
    color: var(--md-on-surface);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}
.resource-choice:hover, .memory-example { background: var(--md-surface-hover); }
.memory-example:hover { background: var(--md-surface-active); }
.resource-empty {
    display: grid;
    justify-items: center;
    gap: .5rem;
    padding: 2rem .5rem;
    text-align: center;
}
.resource-empty .resource-icon { width: 3rem; height: 3rem; font-size: 1.5rem; margin-bottom: .5rem; }
.resource-field {
    display: block;
    width: 100%;
    font-size: 1rem;
    line-height: 1.5;
    padding: .75rem;
    background: var(--md-surface);
    color: var(--md-on-surface);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    border: 1px solid color-mix(in srgb, var(--md-on-surface) 14%, transparent);
}
textarea.resource-field {
    field-sizing: content;
    min-height: 7rem;
    max-height: min(40dvh, 20rem);
    resize: none;
    margin-top: .5rem;
}
.resource-field:focus {
    border-color: var(--blank-brand-accent, var(--md-primary));
    outline: 2px solid color-mix(in srgb, var(--blank-brand-accent, var(--md-primary)) 20%, transparent);
}
.project-source-preview { padding-top: 1rem; border-top: 1px solid var(--resource-rule); }
.project-section-label {
    padding: 0 4px 6px;
    font-size: 11px;
    font-weight: 600;
    color: var(--md-on-surface-variant);
}
.project-section-heading {
    display: grid;
    gap: 5px;
    margin-bottom: 16px;
}
.project-content :deep(.project-input) {
    font-size: 12px;
}
.project-input {
    display: block;
    width: 100%;
    min-width: 0;
    padding: 8px 10px;
    margin-top: 6px;
    border: 1px solid var(--md-outline-variant, #8886);
    border-radius: var(--md-border-radius-small, 8px);
    background: var(--md-surface-container-low);
    color: inherit;
}
.project-content {
    overflow-wrap: anywhere;
}
.project-content.project-settings-content {
    padding-inline: 20px;
    scrollbar-gutter: stable;
}
.project-tool-summary {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 8px;
    cursor: pointer;
    list-style: none;
    border-radius: var(--md-border-radius-small, 8px);
    font-size: 12px;
}
.project-tool-summary:hover {
    background: var(--md-surface-hover);
}
.project-tool-summary:focus-visible,
.project-tool-permission:focus-visible {
    outline: 2px solid var(--md-primary);
    outline-offset: 2px;
}
.project-tool-row {
    padding: 8px 0;
    margin-inline: 8px;
}
.project-tool-permission {
    width: auto;
    max-width: 88px;
}
.project-tool-summary::-webkit-details-marker {
    display: none;
}
.project-disclosure-icon {
    transition: transform var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, var(--ease-out));
}
.project-tool-group[open] > summary .project-disclosure-icon {
    transform: rotate(90deg);
}
.project-settings-footer {
    background: var(--md-surface);
}
.project-settings-save {
    white-space: nowrap;
}
.project-settings :deep(button),
.project-settings :deep(input) {
    font-size: 12px;
}
.project-link {
    padding: 8px 0;
    text-decoration: underline;
    text-underline-offset: 4px;
}
</style>
