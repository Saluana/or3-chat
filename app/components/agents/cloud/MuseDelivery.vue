<script setup lang="ts">
import { ref, watch } from 'vue';
import type { CloudAgent } from '~~/shared/mcp/cloud-agents';
import { museHook, MUSE_REQUEST } from '~/composables/agents/cloud/cloudAgents';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { backupOnly, museBackup } from '~/composables/agents/cloud/museDelivery';
import CloudCopyField from './CloudCopyField.vue';

const props = defineProps<{ agent: CloudAgent }>();
const cloud = useCloudAgents();
const busy = ref(false);
const error = ref('');
const includeBackup = ref(false);
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
watch([() => props.agent.id, () => props.agent.delivery.kind === 'hook' && props.agent.delivery.url], () => {
    includeBackup.value = false;
    error.value = '';
});
async function setEnabled(enabled: boolean) {
    if (busy.value) return;
    const id = props.agent.id;
    busy.value = true;
    error.value = '';
    try {
        const result = await cloud.setMuseDelivery(props.agent.id, enabled);
        if (props.agent.id === id && !result.ok) error.value = result.error;
    } finally { busy.value = false; }
}
watch(() => props.agent.delivery.kind === 'hook' && !props.agent.delivery.ready && !props.agent.lastContactAt && !backupOnly(props.agent), (pending, _, cleanup) => {
    if (!pending) return;
    const timer = setInterval(() => { if (!document.hidden) void cloud.load(); }, 5000);
    cleanup(() => clearInterval(timer));
}, { immediate: true });
</script>

<template>
    <section class="flex flex-col items-start gap-3 text-sm">
        <template v-if="agent.delivery.kind === 'hook'">
            <p v-if="agent.delivery.ready" role="status">Automatic replies are on.</p>
            <template v-else>
                <p v-if="backupOnly(agent)">Only backup checks are reaching OR3. Restart the hook in Muse for faster replies.</p>
                <p v-else-if="agent.lastContactAt">Muse hasn’t checked in for an hour. Check that the hook is running in Muse.</p>
                <p v-else>Send this in <a href="https://muse.ai/" target="_blank" rel="noopener noreferrer" class="underline">Muse</a> and approve automatic replies for this chat.</p>
                <details class="w-full" :open="!agent.lastContactAt && !backupOnly(agent)">
                    <summary class="cursor-pointer">Setup message</summary>
                    <label v-if="!agent.lastBackupAt" class="flex items-center gap-2 py-2">
                        <input v-model="includeBackup" type="checkbox" />
                        Include 15-minute backup checks
                    </label>
                    <p v-if="includeBackup && !agent.lastBackupAt">Up to 96 checks a day may count toward your Muse allowance.</p>
                    <CloudCopyField label="Send in Muse" action-label="Copy Muse setup message" prose
                        :value="museHook(agent.delivery.url) + (includeBackup && !agent.lastBackupAt ? ' ' + museBackup(agent.delivery.url) : '')" />
                </details>
                <p v-if="!agent.lastContactAt && !backupOnly(agent)" role="status">Waiting for Muse to start checking…</p>
            </template>
            <details v-if="agent.delivery.ready || agent.lastBackupAt" class="w-full">
                <summary class="cursor-pointer">Backup checks</summary>
                <p v-if="agent.lastBackupAt">Last backup check · {{ when.format(agent.lastBackupAt) }}</p>
                <p>For a check every 15 minutes, send this in Muse. Up to 96 checks a day may count toward your allowance.</p>
                <CloudCopyField label="Backup message" action-label="Copy Muse backup message" prose :value="museBackup(agent.delivery.url)" />
            </details>
            <UButton color="neutral" :variant="!agent.delivery.ready && !agent.lastContactAt ? 'ghost' : 'soft'" :loading="busy" @click="setEnabled(false)">Turn off automatic replies</UButton>
        </template>
        <template v-else>
            <p>Anyone with the signal link can see when a message is waiting. They can’t read or reply with the link.</p>
            <UButton color="neutral" variant="soft" :loading="busy" @click="setEnabled(true)">Set up automatic replies</UButton>
        </template>
        <details class="w-full">
            <summary class="cursor-pointer">Check once instead</summary>
            <CloudCopyField label="Send in Muse" action-label="Copy one-time check message" prose :value="MUSE_REQUEST" />
        </details>
        <p v-if="error" role="alert">{{ error }}</p>
    </section>
</template>

<style scoped>
details :deep(.cloud-copy__value--prose) {
    max-height: 10rem;
    overflow-y: auto;
}
@media (pointer: coarse) {
    details > summary {
        display: flex;
        align-items: center;
        min-height: calc(44px / var(--app-ui-zoom, 1));
    }
}
</style>
