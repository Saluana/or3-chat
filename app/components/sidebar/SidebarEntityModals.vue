<template>
    <SidebarRenameEntityModal
        v-if="renameModalMounted"
        :modal-props="renameModalProps"
        :open="showRenameModal"
        :title="isRenamingDoc ? 'Rename document' : 'Rename chat'"
        :placeholder="isRenamingDoc ? 'Document title' : 'Chat title'"
        :icon="iconEdit"
        :value="renameTitle"
        @update:open="emit('update:showRenameModal', $event)"
        @update:value="emit('update:renameTitle', $event)"
        @submit="emit('saveRename')"
    />

    <SidebarRenameEntityModal
        v-if="renameProjectModalMounted"
        :modal-props="renameProjectModalProps"
        :open="showRenameProjectModal"
        :value="renameProjectName"
        title="Rename project"
        placeholder="Project name"
        :icon="iconFolder"
        @update:open="emit('update:showRenameProjectModal', $event)"
        @update:value="emit('update:renameProjectName', $event)"
        @submit="emit('saveRenameProject')"
    />

    <AppModal
        v-if="deleteModalMounted"
        v-bind="deleteDialog?.modalProps"
        :open="deleteTarget !== null"
        :title="deleteDialog?.title ?? ''"
        @update:open="!$event && emit('cancelDelete')"
    >
        <p class="text-sm opacity-70">{{ deleteDialog?.message }}</p>
        <template #footer>
            <UButton variant="ghost" size="modal" @click="emit('cancelDelete')">Cancel</UButton>
            <UButton color="error" size="modal" @click="emit('confirmDelete')">Delete</UButton>
        </template>
    </AppModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { SidebarDeleteTarget } from '~/core/sidebar/sidebar-types';
import { createSidebarModalProps } from './modalProps';
import AppModal from '~/components/ui/AppModal.vue';
import SidebarRenameEntityModal from './SidebarRenameEntityModal.vue';

const props = defineProps<{
    renameModalProps: Record<string, unknown>;
    showRenameModal: boolean;
    renameTitle: string;
    isRenamingDoc: boolean;
    iconEdit: string;

    renameProjectModalProps: Record<string, unknown>;
    showRenameProjectModal: boolean;
    renameProjectName: string;
    iconFolder: string;

    deleteTarget: SidebarDeleteTarget | null;
    documentTrashEnabled: boolean;
}>();

const renameModalMounted = ref(props.showRenameModal);
const renameProjectModalMounted = ref(props.showRenameProjectModal);
const deleteModalMounted = ref(props.deleteTarget !== null);
watch(() => props.showRenameModal, (open) => { if (open) renameModalMounted.value = true; });
watch(() => props.showRenameProjectModal, (open) => { if (open) renameProjectModalMounted.value = true; });
watch(() => props.deleteTarget, (target) => { if (target !== null) deleteModalMounted.value = true; });

const base = { ui: { footer: 'justify-end' }, class: 'border-[var(--md-border-width)]' };
const deleteModalProps = {
    chat: createSidebarModalProps('sidebar.delete-thread', base),
    document: createSidebarModalProps('sidebar.delete-document', base),
    project: createSidebarModalProps('sidebar.delete-project', base),
};

interface DeleteDialog {
    title: string;
    message: string;
    modalProps: Record<string, unknown>;
}

// Retain the dialog content during its close transition.
const deleteDialog = computed<DeleteDialog | undefined>(previous => {
    const target = props.deleteTarget;
    if (!target) return previous;
    const label = target.title.trim() ? `“${target.title.trim()}”` : `This ${target.kind}`;
    let message: string;
    switch (target.kind) {
        case 'chat':
            message = target.hasDescendants
                ? `${label} has branches. It will be removed from your chats, and its branches keep their link to the original conversation.`
                : `${label} and its messages will be permanently deleted.`;
            break;
        case 'document':
            message = props.documentTrashEnabled
                ? `${label} will move to Files Trash, where you can restore it. Its history and shared files are kept.`
                : `${label} will be permanently deleted.`;
            break;
        case 'project':
            message = `${label} cannot be restored from Trash. Its settings, brief, memory, and knowledge links are removed; chats are detached, and documents and files remain.`;
            break;
    }
    return { title: `Delete ${target.kind}`, message, modalProps: deleteModalProps[target.kind].value };
});

const emit = defineEmits<{
    (e: 'update:showRenameModal', value: boolean): void;
    (e: 'update:renameTitle', value: string): void;
    (e: 'saveRename'): void;

    (e: 'update:showRenameProjectModal', value: boolean): void;
    (e: 'update:renameProjectName', value: string): void;
    (e: 'saveRenameProject'): void;

    (e: 'confirmDelete'): void;
    (e: 'cancelDelete'): void;
}>();
</script>
