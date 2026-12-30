<template>
    <div class="mt-4 space-y-2">
        <SidebarGroupHeader
            label="Recent projects"
            :collapsed="collapsed"
            :action-label="viewOnly ? undefined : '+ New'"
            action-aria-label="New project"
            @toggle="emit('toggle-collapse')"
            @action="emit('new-project')"
        />

        <!-- Grid-based height animation for smooth collapse/expand -->
        <div
            class="grid grid-cols-1 transition-[grid-template-rows,opacity] duration-300 ease-out"
            :class="
                collapsed
                    ? 'grid-rows-[0fr] opacity-0'
                    : 'grid-rows-[1fr] opacity-100'
            "
        >
            <div class="overflow-clip min-h-0">
                <div v-if="projects.length > 0" class="space-y-0.5">
                    <div
                        v-for="project in projects"
                        :key="project.id"
                        data-project-shortcut
                        class="project-group-container mb-0.5 rounded-[var(--md-border-radius)] overflow-clip"
                    >
                        <SidebarProjectRoot
                            :project="project"
                            :expanded="expandedProjectsSet.has(project.id)"
                            :can-create-folder="explorerEnabled && !viewOnly"
                            :can-pin="!viewOnly"
                            @toggle-expand="toggleProjectExpand(project.id)"
                            @add-chat="emit('add-chat-to-project', project.id)"
                            @add-document="
                                emit('add-document-to-project-root', project.id)
                            "
                            @rename="emit('rename-project', project.id)"
                            @delete="emit('delete-project', project.id)"
                            @new-folder="createRootFolder(project.id)"
                        />

                        <Transition name="shortcut" @before-leave="disableShortcut">
                            <div
                                v-if="!collapsed && expandedProjectsSet.has(project.id) && (explorerEnabled || children[project.id])"
                                class="shortcut-panel"
                            >
                                <div class="overflow-clip min-h-0">
                                    <SidebarProjectExplorer
                                        v-if="explorerEnabled"
                                        :key="project.id" :ref="el => setExplorer(project.id, el)" :project-id="project.id" :project-name="project.name"
                                        :documents-enabled="or3Config.features.documents.enabled" compact class="px-1 pb-1"
                                        @create="(kind, folder) => emit('create-in-project-folder', { kind, projectId: project.id, folder })"
                                    />
                                    <template v-else>
                                        <p
                                            v-if="!children[project.id]!.length"
                                            class="project-children-empty h-8 flex items-center ps-[42px] mx-1 mb-1 text-[13px] text-[color:var(--md-on-surface-variant)]"
                                        >
                                            No chats or docs yet
                                        </p>
                                        <div
                                            v-else
                                            class="project-children pb-1"
                                        >
                                            <SidebarProjectChild
                                                v-for="child in children[project.id]"
                                                :key="`${project.id}:${child.id}`"
                                                :child="child"
                                                :active="isProjectChildActive(child)"
                                                @select="
                                                    () => onProjectChildSelect(child)
                                                "
                                                @rename="
                                                    emit('rename-entry', {
                                                        projectId: project.id,
                                                        entryId: child.id,
                                                        kind: child.kind,
                                                    })
                                                "
                                                @remove="
                                                    emit('remove-from-project', {
                                                        projectId: project.id,
                                                        entryId: child.id,
                                                        kind: child.kind,
                                                    })
                                                "
                                            />
                                        </div>
                                    </template>
                                </div>
                            </div>
                        </Transition>
                    </div>
                </div>
                <UButton
                    v-if="hasMore"
                    label="Show more"
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    class="mx-1 mt-1"
                    trailing-icon="i-lucide-chevron-right"
                    @click="emit('show-more')"
                />
                <p
                    v-if="childError"
                    role="alert"
                    class="px-3 text-xs text-[var(--md-error)]"
                >
                    {{ childError }}
                </p>
            </div>
        </div>

    </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowReactive, watch, watchEffect } from 'vue';
import { liveQuery } from 'dexie';
import {
    getDb,
    getWorkspaceGeneration,
    subscribeActiveWorkspaceDb,
} from '~/db/client';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import { parseFileHashes } from '~/db/files-util';
import type { SidebarProject } from '~/composables/sidebar/useSidebarProjectDisplay';
import type {
    ProjectEntry,
    ProjectEntryKind,
} from '~/utils/projects/normalizeProjectData';
import SidebarProjectRoot from './SidebarProjectRoot.vue';
import SidebarProjectChild from './SidebarProjectChild.vue';
import SidebarGroupHeader from './SidebarGroupHeader.vue';
import type { ExplorerFolderRow } from '~~/shared/explorer/tree';
import { useOr3Config } from '~/composables/useOr3Config';
import { useExplorerAvailable } from '~/composables/explorer/explorer-availability';
import { useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';

type ProjectEntryPayload = {
    projectId: string;
    entryId: string;
    kind: ProjectEntryKind;
};

const props = defineProps<{
    projects: SidebarProject[];
    hasMore: boolean;
    collapsed: boolean;
    expandedProjects: string[];
    activeThreadIds: string[];
    activeDocumentIds: string[];
}>();


const emit = defineEmits<{
    (e: 'toggle-collapse'): void;
    (e: 'show-more'): void;
    (e: 'new-project'): void;
    (e: 'add-chat-to-project', id: string): void;
    (e: 'add-document-to-project-root', id: string): void;
    (e: 'rename-project', id: string): void;
    (e: 'delete-project', id: string): void;
    (e: 'rename-entry', payload: ProjectEntryPayload): void;
    (e: 'remove-from-project', payload: ProjectEntryPayload): void;
    (e: 'select-thread', id: string): void;
    (e: 'select-document', id: string): void;
    (e: 'create-in-project-folder', value: { kind: 'chat' | 'document'; projectId: string; folder: ExplorerFolderRow }): void;
    (e: 'update:expandedProjects', value: string[]): void;
}>();

const explorerEnabled = useExplorerAvailable();
const viewOnly = useViewOnlyAccess();
const or3Config = useOr3Config();
const SidebarProjectExplorer = defineAsyncComponent(() => import('./SidebarProjectExplorer.vue'));
type Explorer = InstanceType<typeof SidebarProjectExplorer>;
const projectExplorers = shallowReactive(new Map<string, Explorer>());
function setExplorer(id: string, instance: unknown) {
    if (instance) projectExplorers.set(id, instance as Explorer);
    else projectExplorers.delete(id);
}

const expandedProjectsSet = computed(() => new Set(props.expandedProjects));
const children = ref<Record<string, ProjectEntry[]>>({});
const childError = ref('');
let childSubscription: { unsubscribe(): void } | undefined;
function bindChildren() {
    childSubscription?.unsubscribe();
    childError.value = '';
    const expanded = props.collapsed
        ? []
        : props.projects.filter((project) =>
              expandedProjectsSet.value.has(project.id),
          );
    // Keep unaffected shortcuts mounted while the replacement query starts.
    children.value = explorerEnabled.value ? {} : Object.fromEntries(
        Object.entries(children.value).filter(([id]) => expanded.some(project => project.id === id)),
    );
    if (explorerEnabled.value || !expanded.length) return;
    const db = getDb();
    const generation = getWorkspaceGeneration();
    childSubscription = liveQuery(async () => {
        const result: Record<string, ProjectEntry[]> = {};
        for (const project of expanded) {
            const entries: ProjectEntry[] = [];
            for (const entry of project.data) {
                const row =
                    entry.kind === 'chat'
                        ? await db.threads.get(entry.id)
                        : await db.posts.get(entry.id);
                if (!row || !isVisibleWorkspaceItem(row)) continue;
                if (entry.kind !== 'chat') {
                    if (
                        !('postType' in row) ||
                        row.postType !==
                            (entry.kind === 'file' ? 'or3:file' : 'doc')
                    )
                        continue;
                    if (entry.kind === 'file') {
                        const hashes = parseFileHashes(row.file_hashes);
                        const meta =
                            hashes.length === 1
                                ? await db.file_meta.get(hashes[0]!)
                                : undefined;
                        if (!meta || meta.deleted) continue;
                    }
                }
                entries.push({
                    ...entry,
                    name: entry.kind === 'file'
                        ? entry.name ?? row.title ?? undefined
                        : row.title ?? entry.name ?? undefined,
                });
            }
            result[project.id] = entries;
        }
        return result;
    }).subscribe({
        next(value) {
            if (generation === getWorkspaceGeneration()) children.value = value;
        },
        error() {
            if (generation === getWorkspaceGeneration())
                childError.value = 'Could not load project shortcuts.';
        },
    });
}
watch(
    () => [props.projects, props.expandedProjects.slice(), props.collapsed, explorerEnabled.value],
    bindChildren,
    { immediate: true },
);
const pendingFolder = ref<string | null>(null);
const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    pendingFolder.value = null;
    childSubscription?.unsubscribe();
    children.value = {};
    childError.value = '';
});
onBeforeUnmount(() => {
    stopWorkspace();
    childSubscription?.unsubscribe();
});

function disableShortcut(element: Element) {
    element.setAttribute('inert', '');
}

function toggleProjectExpand(id: string) {
    const next = new Set(props.expandedProjects);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    emit('update:expandedProjects', Array.from(next));
}

function createRootFolder(id: string) {
    if (!explorerEnabled.value || viewOnly.value) return;
    if (!expandedProjectsSet.value.has(id)) toggleProjectExpand(id);
    pendingFolder.value = id;
}

// Vue sets the exposed ref only after the explorer chunk resolves. A post-flush
// effect also lets the parent apply the expansion before we check visibility.
watchEffect((onCleanup) => {
    const id = pendingFolder.value;
    if (!id) return;
    if (props.collapsed || !expandedProjectsSet.value.has(id) || !explorerEnabled.value ||
        viewOnly.value || !props.projects.some(project => project.id === id)) {
        pendingFolder.value = null;
        return;
    }
    const explorer = projectExplorers.get(id);
    if (explorer) {
        pendingFolder.value = null;
        explorer.openRootFolderDialog();
        return;
    }
    const timeout = setTimeout(() => { pendingFolder.value = null; }, 5000);
    onCleanup(() => clearTimeout(timeout));
}, { flush: 'post' });

function isProjectChildActive(child: ProjectEntry) {
    if (child.kind === 'chat') {
        return props.activeThreadIds.includes(child.id);
    }
    return props.activeDocumentIds.includes(child.id);
}

function onProjectChildSelect(child: ProjectEntry) {
    if (child.kind === 'chat') {
        emit('select-thread', child.id);
    } else {
        emit('select-document', child.id);
    }
}
</script>

<style scoped>
.shortcut-panel {
    display: grid;
    grid-template-rows: 1fr;
    transition: grid-template-rows var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, ease);
}
/* The two live queries may finish after Vue's enter transition starts. */
.shortcut-panel:has(.project-explorer[aria-busy="true"]),
.shortcut-enter-from,
.shortcut-leave-to {
    grid-template-rows: 0fr;
}
@media (prefers-reduced-motion: reduce) {
    .shortcut-panel { transition: none; }
}
</style>
