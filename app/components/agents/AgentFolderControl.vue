<script setup lang="ts">
/** The folder a new chat works in, shown until the agent starts in it. */
import { useIcon } from '~/composables/useIcon';
import { useAgentFolder } from '~/composables/agents/useAgentFolder';
import { agentClientKind } from '~/composables/agents/agentTransport';
import type { AgentBinding, AgentThread } from '~~/shared/agents/types';
import AgentCommand from './AgentCommand.vue';

const props = defineProps<{ thread: AgentThread; binding: AgentBinding }>();
const { folder, name, about, changeable, canChoose, canRemember, remembered, choosing, command, error, setFolder, showInFinder } =
    useAgentFolder(() => props.thread, () => props.binding);
const iconFolder = useIcon('sidebar.folder');
const linked = agentClientKind() === 'linked';
</script>

<template>
    <p v-if="changeable && linked && folder && !folder.isDefaultSafeDir" class="max-w-full wrap-anywhere text-center text-sm">
        Folder · {{ name }}<span v-if="remembered"> · Used for new chats</span>
    </p>
    <div v-else-if="changeable && folder && !linked" class="flex w-full max-w-sm flex-col items-center gap-2">
        <div class="flex max-w-full items-center gap-1">
            <UButton type="button" color="neutral" variant="soft" size="sm" class="min-w-0 max-w-full max-sm:min-h-11"
                data-folder-choose :icon="iconFolder" :aria-label="`Choose folder, ${name}`" :title="about"
                :loading="choosing" :disabled="!canChoose || choosing" @click="setFolder('choose')">
                <span class="min-w-0 truncate">{{ choosing ? `Choose on ${binding.hostName}…` : name }}</span>
            </UButton>
            <UButton v-if="showInFinder" type="button" color="neutral" variant="ghost" size="sm"
                :disabled="choosing" @click="showInFinder()">Show in Finder</UButton>
            <UButton v-if="!folder.isDefaultSafeDir && canChoose && !choosing" type="button" color="neutral" variant="ghost"
                size="sm" class="max-sm:min-h-11" data-folder-default aria-label="Reset folder" title="Use the OR3 folder"
                @click="setFolder('default')">Reset</UButton>
        </div>
        <UCheckbox v-if="canRemember" label="Use for new chats with this agent" :model-value="remembered"
            :disabled="choosing" @update:model-value="setFolder($event ? 'remember' : 'forget')" />
        <p v-if="choosing" role="status" class="sr-only">Choose a folder in the window on {{ binding.hostName }}.</p>
        <p v-if="error" role="alert" class="max-w-full wrap-anywhere text-center text-sm text-error">{{ error }}</p>
        <AgentCommand v-if="command" :command="command" class="max-w-full" />
    </div>
</template>
