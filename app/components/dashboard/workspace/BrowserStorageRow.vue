<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useButtonOverrides } from '~/composables/useTypedThemeOverrides';
import { formatBytes } from '~/utils/admin/customer-display';
import DashboardListRow from '../DashboardListRow.vue';

const state = ref<'hidden' | 'available' | 'requesting' | 'protected' | 'denied' | 'failed'>('hidden');
const usage = ref<number>();
const button = useButtonOverrides(
    { component: 'button', context: 'dashboard', identifier: 'dashboard.workspace.persistence' },
    { size: 'sm', variant: 'outline' },
);
const status = computed(() => {
    switch (state.value) {
        case 'protected': return 'This browser granted persistent storage.';
        case 'denied': return 'This browser declined the request. Your saved data is unchanged.';
        case 'failed': return 'This browser couldn’t change storage protection. Your saved data is unchanged.';
        case 'requesting': return 'Waiting for the browser…';
        default: return 'Ask this browser to keep local files and unsynced changes when disk space runs low.';
    }
});

onMounted(async () => {
    try {
        const storage = navigator.storage;
        if (typeof storage?.persisted !== 'function' || typeof storage.persist !== 'function') return;
        state.value = await storage.persisted() ? 'protected' : 'available';
        const bytes = (await storage.estimate?.())?.usage;
        if (bytes !== undefined && Number.isFinite(bytes)) usage.value = bytes;
    } catch { /* Storage estimates and persistence are optional browser capabilities. */ }
});

async function requestStorage() {
    if (state.value === 'protected' || state.value === 'requesting') return;
    state.value = 'requesting';
    try {
        // Keep the request inside the click gesture. No prompt during file intake.
        state.value = await navigator.storage.persist() ? 'protected' : 'denied';
    } catch { state.value = 'failed'; }
}
</script>

<template>
    <section v-if="state !== 'hidden'" class="dashboard-list-group" aria-labelledby="workspace-browser-storage">
        <h3 id="workspace-browser-storage" class="dashboard-list-heading">Browser storage</h3>
        <div class="dashboard-list" role="status">
            <DashboardListRow static label="Protect local data" :description="status">
                <template #trailing>
                    <UButton
                        v-if="state !== 'protected'"
                        v-bind="button"
                        :loading="state === 'requesting'"
                        @click="requestStorage"
                    >
                        Request protection
                    </UButton>
                </template>
            </DashboardListRow>
        </div>
        <p class="dashboard-list-footnote">
            <template v-if="usage !== undefined">This site uses about {{ formatBytes(usage) }} across all workspaces. </template>
            OR3 can still replace cached previews and synced copies. Export a backup before clearing site data.
        </p>
    </section>
</template>
