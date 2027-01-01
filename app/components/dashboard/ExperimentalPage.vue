<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useToast } from '#imports';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { useAgentAccess } from '~/composables/agents/useAgentAccess';
import { isRemoteAccess } from '~/utils/remote-access';
import DashboardListRow from './DashboardListRow.vue';

const { settings, set, ensureLoaded } = useAiSettings();
const busy = ref(true);
const toast = useToast();
const access = isRemoteAccess() ? null : useAgentAccess();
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
            <DashboardListRow v-if="!access" static label="Agents"
                description="Open OR3 on the host Mac to use its agents." />
            <DashboardListRow v-else static label="Agents (Experimental)"
                description="Chat with agents on your computer. You choose which agents to connect there. Turning this on grants no access.">
                <span v-if="settings.experimentalAgents && !access.trustedClient && access.instanceOff.value" role="status"
                    class="dashboard-list-description mt-1 block">
                    Ask your server administrator to enable Agents.
                </span>
                <span v-else-if="settings.experimentalAgents && access.noRelay.value" role="status"
                    class="dashboard-list-description mt-1 block">
                    Use OR3 for Mac or ask your administrator to set up a relay for other devices.
                </span>
                <template #trailing>
                    <USwitch aria-label="Agents (Experimental)" :model-value="settings.experimentalAgents === true"
                        :disabled="busy" @update:model-value="save('experimentalAgents', $event)" />
                </template>
            </DashboardListRow>
        </div>
    </div>
</template>
