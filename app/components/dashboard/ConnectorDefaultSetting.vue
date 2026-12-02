<script setup lang="ts">
import { ref } from 'vue';
import { getWorkspaceGeneration } from '~/db/client';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import DashboardListRow from './DashboardListRow.vue';

const { settings, set } = useAiSettings();
const saving = ref(false);
const error = ref(false);

async function save(enabled: boolean) {
    const generation = getWorkspaceGeneration();
    saving.value = true;
    error.value = false;
    try {
        await set({ defaultConnectorsEnabled: enabled });
    } catch {
        if (generation === getWorkspaceGeneration()) error.value = true;
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <DashboardListRow static icon-token="connectors.connector" label="Connectors"
        description="Use ready connectors by default in new chats">
        <template #trailing>
            <USwitch aria-label="Enable connectors by default"
                :model-value="settings.defaultConnectorsEnabled"
                :disabled="saving"
                @update:model-value="save"
            />
        </template>
    </DashboardListRow>
    <p v-if="error" class="dashboard-list-footnote text-error" role="alert">
        Couldn’t save the connector default. Try again.
    </p>
</template>
