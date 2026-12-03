<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useToast } from '#imports';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import DashboardListRow from './DashboardListRow.vue';

const { settings, set, ensureLoaded } = useAiSettings();
const busy = ref(true);
const toast = useToast();
onMounted(async () => {
    try { await ensureLoaded(); }
    catch { toast.add({ title: 'Couldn’t load your setting. Try again.', color: 'error' }); }
    finally { busy.value = false; }
});

async function save(setting: 'experimentalToolRouting' | 'experimentalPromptSelection', enabled: boolean) {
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
        </div>
    </div>
</template>
