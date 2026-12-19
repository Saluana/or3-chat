<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useModelStore } from '~/composables/chat/useModelStore';
import { useWorkspaceModels } from '~/composables/chat/useWorkspaceModels';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { WorkspaceModelChoicesSchema, type WorkspaceModelChoices, type WorkspaceModels } from '~~/shared/ai/workspace-models';
import WorkspaceModelPicker from './WorkspaceModelPicker.vue';

const { data: session, pending: sessionPending } = useSessionContext();
const { ensureCompleteCatalog } = useModelStore();
const workspaceId = computed(() => session.value?.session?.workspace?.id);
const unavailable = computed(() => !workspaceId.value && !sessionPending.value);
let catalogReady: Promise<boolean> | undefined;
const { load: refreshPolicy } = useWorkspaceModels();
const initial = ref<WorkspaceModels>();
const saving = ref(false);
const error = ref('');
const toast = useToast();
let revision = 0;
async function load() {
    const current = ++revision;
    initial.value = undefined;
    error.value = '';
    saving.value = false;
    if (!workspaceId.value) return;
    // Attach failure handling now, even if the policy never mounts a picker.
    if (typeof window !== 'undefined') catalogReady = ensureCompleteCatalog().then(() => true, () => false);
    try {
        const policy = await $fetch<unknown, '/api/workspaces/models'>('/api/workspaces/models', { query: { workspaceId: workspaceId.value } });
        if (current === revision) initial.value = policy;
    } catch {
        if (current === revision) error.value = 'Could not load workspace models.';
    }
}
watch([workspaceId, () => session.value?.session?.user?.id, () => session.value?.session?.role,
    () => session.value?.session?.authorizationRevision, () => session.value?.appAccessAllowed],
    load, { immediate: true, flush: 'sync' });
onBeforeUnmount(() => { revision++; });
async function save(models: WorkspaceModelChoices) {
    if (!workspaceId.value || saving.value) return;
    const current = revision;
    saving.value = true;
    error.value = '';
    try {
        const submitted = WorkspaceModelChoicesSchema.parse(models);
        await $fetch<void, '/api/workspaces/models'>('/api/workspaces/models', { method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId: workspaceId.value, models: submitted } });
        if (current !== revision) return;
        initial.value = { ...submitted, hidden: initial.value!.hidden };
        await refreshPolicy({ force: true });
        if (current === revision) toast.add({ title: 'Workspace models saved', color: 'success' });
    } catch {
        if (current === revision) error.value = 'Could not save or refresh workspace models. Try again.';
    } finally { if (current === revision) saving.value = false; }
}
</script>

<template>
    <div class="dashboard-page-frame models-page">
        <WorkspaceModelPicker v-if="initial" :key="workspaceId" :catalog-ready="catalogReady" :initial="initial" :hidden="initial.hidden" action="Save changes" :saving="saving" @apply="save" />
        <p v-else-if="unavailable" class="dashboard-list-footnote" role="status">Workspace unavailable. Choose a workspace to manage models.</p>
        <p v-else-if="!error" class="or3-loading-delay dashboard-list-footnote" role="status">Loading models…</p>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}
            <UButton v-if="!initial" variant="link" @click="load">Retry</UButton>
        </p>
    </div>
</template>


<style scoped>
.dashboard-page-frame.models-page { width: 100%; min-height: 100%; padding-bottom: 0; }
</style>
