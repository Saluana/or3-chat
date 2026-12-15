<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { GeneratedBlock } from '~~/shared/workspace-chat-home/generated';
import { workspaceHomeAssetPath } from '~~/shared/workspace-chat-home/schema';
import { saveWidget } from './widget-library';

const props = defineProps<{ block: GeneratedBlock; html?: string; compact?: boolean }>();
const session = useSessionContext({ autoLoad: false });
const scope = computed(() => {
    const current = session.data.value?.session;
    if (current?.role === 'owner' && current.user?.id && current.workspace?.id) {
        return JSON.stringify([current.user.id, current.workspace.id]);
    }
});
const status = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const label = computed(() => status.value === 'saved' ? 'Saved on this device'
    : status.value === 'error' ? 'Save failed. Retry' : 'Save to widgets');
let generation = 0;
watch([scope, () => JSON.stringify(props.block), () => props.html], () => {
    generation++;
    status.value = 'idle';
}, { flush: 'sync' });
async function save() {
    const key = scope.value;
    if (!key || status.value === 'saving') return;
    const request = ++generation;
    status.value = 'saving';
    try {
        const html = props.html ?? await $fetch<string, string>(workspaceHomeAssetPath(props.block.assetId), { responseType: 'text' });
        if (request !== generation || key !== scope.value) return;
        await saveWidget(key, props.block, html);
        if (request === generation) status.value = 'saved';
    } catch {
        if (request === generation) status.value = 'error';
    }
}
</script>

<template>
    <UButton v-if="scope" size="sm" :square="compact" :color="status === 'error' ? 'error' : 'neutral'" variant="ghost"
        :icon="status === 'saved' ? 'i-lucide-check' : 'i-lucide-bookmark'" :title="label" :aria-label="label"
        :loading="status === 'saving'" :disabled="status === 'saved'" @click="save">
        <span v-if="!compact">{{ label }}</span>
    </UButton>
</template>
