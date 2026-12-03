<template>
    <div id="side-nav-content-header" class="side-nav-content-header pt-2 pb-2">
        <div class="flex w-full items-center gap-2">
            <div class="relative flex-1">
                <SidebarSearchField
                    ref="searchField"
                    v-model="sidebarQuery"
                    input-id="sidebar-search"
                    placeholder="Filter by title…"
                    aria-label="Filter sidebar by title"
                    @keydown.enter.prevent="searchEverything"
                />
            </div>
        </div>
        <!-- The filter matches titles instantly; message and document text lives in the palette. -->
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

        <SidebarRenameEntityModal
            :modal-props="renameModalProps"
            :open="showRenameModal"
            :title="isRenamingDoc ? 'Rename document' : 'Rename chat'"
            :placeholder="isRenamingDoc ? 'Document title' : 'Chat title'"
            :icon="iconEdit"
            :value="renameTitle"
            @update:open="showRenameModal = $event"
            @update:value="renameTitle = $event"
            @submit="saveRename"
        />

        <SidebarRenameProjectModal
            :modal-props="renameProjectModalProps"
            :open="showRenameProjectModal"
            :value="renameProjectName"
            :icon-folder="iconFolder"
            @update:open="showRenameProjectModal = $event"
            @update:value="renameProjectName = $event"
            @submit="saveRenameProject"
        />

        <SidebarCreateProjectModal
            v-if="createProjectModalActivated"
            :modal-props="createProjectModalProps"
            :open="showCreateProjectModal"
            title="New project"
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
            title="Add thread to project"
            :mode="addMode"
            :selected-project-id="selectedProjectId"
            :new-project-name="newProjectName"
            :new-project-description="newProjectDescription"
            :error-message="addToProjectError"
            :project-select-options="projectSelectOptions"
            :icon-folder="iconFolder"
            :loading-icon="iconLoading"
            :loading="addingToProject"
            :searchable="true"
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
    </div>
</template>
<script setup lang="ts">
import { ref, computed, watch, defineAsyncComponent } from 'vue';
import { useProjectsCrud } from '~/composables/projects/useProjectsCrud';
import { useCommandPalette } from '~/composables/search/useCommandPalette';
import { useSidebarThemeProps } from '~/composables/sidebar/useSidebarThemeProps';
import { createSidebarModalProps } from '~/components/sidebar/modalProps';
import { useIcon } from '~/composables/useIcon';
const SidebarAddToProjectModal = defineAsyncComponent(() => import('./SidebarAddToProjectModal.vue'));
const SidebarCreateProjectModal = defineAsyncComponent(() => import('./SidebarCreateProjectModal.vue'));
import SidebarSearchField from '~/components/sidebar/SidebarSearchField.vue';
import SidebarRenameEntityModal from '~/components/sidebar/SidebarRenameEntityModal.vue';
import SidebarRenameProjectModal from '~/components/sidebar/SidebarRenameProjectModal.vue';
import type { Project } from '~/db';
import type {
    ProjectEntryKind,
} from '~/utils/projects/normalizeProjectData';
import type { UnifiedSidebarItem } from '~/types/sidebar';

type RenameTarget =
    | UnifiedSidebarItem
    | { id: string; title?: string; kind?: 'chat' | 'doc' }
    | { projectId: string; entryId: string; kind: ProjectEntryKind }
    | { docId: string };
type AddToProjectRequest = {
    threadId: string | null;
    documentId: string | null;
    mode: 'select' | 'create';
    selectedProjectId: string | null | undefined;
    newProjectName: string;
    newProjectDescription: string;
};

const iconEdit = useIcon('ui.edit');
const iconFolder = useIcon('sidebar.folder');
const iconLoading = useIcon('ui.loading');
const iconSearch = useIcon('sidebar.search');

const props = defineProps<{
    sidebarQuery: string;
    activeSections: {
        projects: boolean;
        chats: boolean;
        docs: boolean;
    };
    projects: Project[];
}>();

const emit = defineEmits<{
    (e: 'update:sidebarQuery', value: string): void;
    (e: 'update:activeSections', value: typeof props.activeSections): void;
    (e: 'new-chat'): void;
    (e: 'new-document', initial?: { title?: string }): void;
    (e: 'open-rename', target: RenameTarget): void;
    (e: 'open-rename-project', projectId: string): void;
    (
        e: 'add-to-project',
        payload: UnifiedSidebarItem | AddToProjectRequest
    ): void;
    (e: 'add-document-to-project', payload: UnifiedSidebarItem): void;
}>();

const { createProject: createProjectCrud, renameProject: renameProjectCrud } =
    useProjectsCrud();

// Theme overrides for interactive elements



const commandPalette = useCommandPalette();
function searchEverything() {
    const text = sidebarQuery.value.trim();
    commandPalette.open();
    if (text) commandPalette.query.value = text;
}



const { projectSelect: sidebarProjectSelectProps, formField: sidebarFormFieldProps } = useSidebarThemeProps();

// Direct focus support for external callers
const searchField = ref<{ focus: () => boolean } | null>(null);
function focusSearchInput() {
    return searchField.value?.focus() ?? false;
}
defineExpose({ focusSearchInput });

const sidebarQuery = computed({
    get: () => props.sidebarQuery,
    set: (value) => emit('update:sidebarQuery', value),
});


// ----- Actions: menu, rename, delete -----
const showRenameModal = ref(false);
const renameId = ref<string | null>(null);
const renameTitle = ref('');
const renameMetaKind = ref<'chat' | 'doc' | null>(null);
const isRenamingDoc = computed(() => renameMetaKind.value === 'doc');

const renameModalProps = createSidebarModalProps('sidebar.rename', {
    ui: { footer: 'justify-end' },
});

async function saveRename() {
    if (!renameId.value) return;
    emit('open-rename', {
        id: renameId.value,
        title: renameTitle.value,
        kind: renameMetaKind.value ?? undefined,
    });
    showRenameModal.value = false;
    renameId.value = null;
    renameTitle.value = '';
    renameMetaKind.value = null;
}

// ---- Project Rename Modal Logic ----
const showRenameProjectModal = ref(false);
const renameProjectId = ref<string | null>(null);
const renameProjectName = ref('');

const renameProjectModalProps = createSidebarModalProps(
    'sidebar.rename-project',
    {
        ui: { footer: 'justify-end' },
    }
);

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

function closeCreateProject() {
    showCreateProjectModal.value = false;
}

async function submitCreateProject() {
    if (creatingProject.value) return;
    const name = createProjectState.value.name.trim();
    if (!name) {
        createProjectErrors.value.name = 'Title required';
        return;
    }
    creatingProject.value = true;
    try {
        await createProjectCrud({
            name,
            description:
                createProjectState.value.description?.trim() || undefined,
        });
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

const projectSelectOptions = computed(() =>
    props.projects.map((p) => ({ label: p.name, value: p.id }))
);

const addToProjectModalProps = createSidebarModalProps(
    'sidebar.add-to-project',
    {
        ui: { footer: 'justify-end' },
    }
);

function openAddToProject(thread: UnifiedSidebarItem) {
    emit('add-to-project', thread);
}

function openAddDocumentToProject(doc: UnifiedSidebarItem) {
    emit('add-document-to-project', doc);
}

function closeAddToProject() {
    showAddToProjectModal.value = false;
    addToProjectThreadId.value = null;
    addToProjectDocumentId.value = null;
}

async function submitAddToProject() {
    emit('add-to-project', {
        threadId: addToProjectThreadId.value,
        documentId: addToProjectDocumentId.value,
        mode: addMode.value,
        selectedProjectId: selectedProjectId.value,
        newProjectName: newProjectName.value,
        newProjectDescription: newProjectDescription.value,
    });
    closeAddToProject();
}

</script>

<style scoped>
/* Match the initial header fallback without constraining taller theme controls. */
.side-nav-content-header {
    min-height: 56px;
    flex-shrink: 0;
}
</style>
