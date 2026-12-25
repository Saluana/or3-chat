<script setup lang="ts">
/** Rename and delete for one agent chat, in the same dialogs ordinary chats use. */
import { computed, ref, watch } from 'vue';
import { useToast } from '#imports';
import AppModal from '~/components/ui/AppModal.vue';
import SidebarRenameEntityModal from '~/components/sidebar/SidebarRenameEntityModal.vue';
import { createSidebarModalProps } from '~/components/sidebar/modalProps';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { agentThreadDialog } from '~/composables/agents/useAgentThreadDialog';
import { useIcon } from '~/composables/useIcon';
import { agentName } from '~~/shared/agents/names';

const session = useAgentSession();
const toast = useToast();
const iconEdit = useIcon('ui.edit');
const base = { ui: { footer: 'justify-end' }, class: 'border-[var(--md-border-width)]' };
const renameProps = createSidebarModalProps('sidebar.rename', base);
const deleteProps = createSidebarModalProps('sidebar.delete-thread', base);

const thread = computed(() => session.state.threads.find(t => t.id === agentThreadDialog.value?.threadId));
const open = (kind: 'rename' | 'delete') => agentThreadDialog.value?.kind === kind && !!thread.value;
const name = ref('');
const alsoAgent = ref(false);
const busy = ref(false);
const error = ref('');

// Keep the words in place while the dialog closes.
const copy = computed<{ title: string; agent: string; canDeleteCopy: boolean; hasCopy: boolean } | undefined>((previous) => {
    const current = thread.value;
    const binding = current && session.bindingFor(current.id);
    if (!current || !binding || agentThreadDialog.value?.kind !== 'delete') return previous;
    return {
        title: current.title, agent: agentName(binding),
        canDeleteCopy: binding.capabilities.sessionDelete === true && binding.status === 'connected',
        hasCopy: !!current.remoteSessionId || current.updatedAt > current.createdAt || !!session.state.messages[current.id]?.length,
    };
});

watch(agentThreadDialog, () => {
    name.value = thread.value?.title ?? '';
    alsoAgent.value = false;
    error.value = '';
    busy.value = false;
}, { immediate: true });

const close = () => { agentThreadDialog.value = null; };

async function rename() {
    const target = agentThreadDialog.value;
    const title = name.value.trim().slice(0, 120);
    if (!target || !title || busy.value) return;
    if (title === thread.value?.title && thread.value.titleLocked) return close();
    busy.value = true;
    const result = await session.renameThread(target.threadId, title);
    if (agentThreadDialog.value !== target) return;
    busy.value = false;
    if (result.ok) close();
    else if (result.error) toast.add({ title: result.error, color: 'warning' });
}

async function remove() {
    const target = agentThreadDialog.value;
    if (!target || busy.value) return;
    busy.value = true;
    error.value = '';
    const result = await session.deleteThread(target.threadId, alsoAgent.value);
    if (agentThreadDialog.value !== target) return;
    busy.value = false;
    if (result.ok) close();
    else error.value = result.error;
}
</script>

<template>
    <SidebarRenameEntityModal :modal-props="renameProps" :open="open('rename')" title="Rename chat" placeholder="Chat title"
        :icon="iconEdit" :value="name" @update:open="!$event && close()" @update:value="name = $event" @submit="rename" />
    <AppModal v-bind="deleteProps" :open="open('delete')" title="Delete chat" @update:open="!$event && close()">
        <div v-if="copy" class="space-y-3 text-sm">
            <p class="text-(--md-on-surface-variant)">“{{ copy.title }}” and its messages will be permanently deleted from OR3.{{
                copy.hasCopy && !copy.canDeleteCopy ? ` ${copy.agent} keeps its own copy.` : '' }}</p>
            <label v-if="copy.hasCopy && copy.canDeleteCopy" class="flex min-h-9 items-center gap-2">
                <input v-model="alsoAgent" type="checkbox" class="size-4.5 shrink-0 accent-(--md-primary)" :disabled="busy" />
                Also delete {{ copy.agent }}’s copy
            </label>
            <p v-if="error" role="alert" class="text-(--md-error)">{{ error }}</p>
        </div>
        <template #footer>
            <UButton variant="ghost" size="modal" @click="close">Cancel</UButton>
            <UButton color="error" size="modal" data-confirm-delete :loading="busy" :disabled="busy" @click="remove">Delete</UButton>
        </template>
    </AppModal>
</template>
