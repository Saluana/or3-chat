<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useToast } from '#imports';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import DashboardListRow from './DashboardListRow.vue';

const { settings, set, ensureLoaded } = useAiSettings();
const busy = ref(true);
const toast = useToast();
const { instanceOff, noRelay } = useAgentAccess();
onMounted(async () => {
    try { await ensureLoaded(); }
    catch { toast.add({ title: 'Couldn’t load your setting. Try again.', color: 'error' }); }
    finally { busy.value = false; }
});

async function save(
    setting: 'experimentalToolRouting' | 'experimentalPromptSelection' | 'experimentalAgents',
    enabled: boolean,
) {
    busy.value = true;
    try {
        await set({ [setting]: enabled });
    } catch {
        toast.add({ title: 'Couldn’t save your setting. Try again.', color: 'error' });
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <div class="dashboard-page-frame text-sm">
        <div class="dashboard-list">
            <DashboardListRow static label="Smart tool selection"
                description="Keep chats lighter by loading tools, plugins, and connectors only when needed. OR3 remembers them for follow-up messages.">
                <template #trailing>
                    <USwitch aria-label="Smart tool selection" :model-value="settings.experimentalToolRouting"
                        :disabled="busy" @update:model-value="save('experimentalToolRouting', $event)" />
                </template>
            </DashboardListRow>
            <DashboardListRow static label="Automatic system prompts"
                description="Send the first message and excerpts from your prompt library to the decision model to choose a system prompt.">
                <template #trailing>
                    <USwitch aria-label="Automatic system prompts" :model-value="settings.experimentalPromptSelection"
                        :disabled="busy" @update:model-value="save('experimentalPromptSelection', $event)" />
                </template>
            </DashboardListRow>
            <DashboardListRow static label="Agents (Experimental)"
                description="Chat with agents running on your own computer, like Hermes or Codex. Turning this on doesn’t give anything access to a computer. You connect each agent yourself, on that computer.">
                <span v-if="settings.experimentalAgents && instanceOff" role="status"
                    class="dashboard-list-description mt-1 block">
                    Your server hasn’t turned on Agents, so they won’t appear here yet.
                </span>
                <span v-else-if="settings.experimentalAgents && noRelay" role="status"
                    class="dashboard-list-description mt-1 block">
                    Your server can’t reach agents on other computers yet. They work in the OR3 app for Mac.
                </span>
                <template #trailing>
                    <USwitch aria-label="Agents (Experimental)" :model-value="settings.experimentalAgents === true"
                        :disabled="busy" @update:model-value="save('experimentalAgents', $event)" />
                </template>
            </DashboardListRow>
        </div>
    </div>
</template>
