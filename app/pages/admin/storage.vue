<template>
    <div class="space-y-6">
        <header>
            <h1 class="text-2xl font-semibold">Storage</h1>
            <p class="mt-1 text-sm opacity-70">How much space accounts use, and the limits on uploads.</p>
        </header>

        <UAlert v-if="!billingEnabled" color="neutral" variant="soft" title="Account limits need OR3 Cloud billing"
            description="This site has no per-account storage limits. Set file limits for each workspace below, or measure disk use in Operations." >
            <template #actions><UButton to="/admin/system" color="neutral" variant="soft">Open Operations</UButton></template>
        </UAlert>

        <section class="space-y-3 rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4">
            <h2 class="font-semibold">Upload limits</h2>
            <p class="text-sm opacity-70">Set how large files can be in a workspace. Allowed file types and the limit for every workspace are in Advanced settings.</p>
            <div class="flex flex-wrap gap-2"><UButton color="neutral" variant="soft" @click="chooseWorkspace = true">Choose a workspace</UButton><UButton to="/admin/advanced" color="neutral" variant="soft">Open Advanced settings</UButton><UButton to="/admin/system#storage-usage" color="neutral" variant="soft">Measure physical usage</UButton></div>
            <FileCacheSettings v-if="selectedWorkspace" :workspace-id="selectedWorkspace" />
            <StorageGenerationPreview v-if="selectedWorkspace" :workspace-id="selectedWorkspace" />
            <WorkspaceSelector v-model="chooseWorkspace" description="Choose a workspace to edit its upload size and device-copy settings." @select="selectedWorkspace = $event.id" />
        </section>
        <template v-if="billingEnabled">
            <UAlert v-if="error" color="error" title="Could not load storage use" :description="`${error} The amounts are unknown, not zero.`">
                <template #actions><UButton color="neutral" variant="soft" @click="load">Try again</UButton></template>
            </UAlert>
            <div v-else-if="!data" class="or3-loading-delay animate-pulse h-24 rounded-[var(--md-border-radius)] bg-[var(--md-surface-container-highest)]" role="status" aria-label="Loading storage" />

            <template v-if="data">
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    <div class="tile">
                        <div class="tile-label">Counted towards limits</div>
                        <div class="tile-value">{{ formatBytes(data.summary.chargedBytes) }}</div>
                        <div class="tile-note">Saved files and uploads in progress</div>
                    </div>
                    <div class="tile">
                        <div class="tile-label">Uploads in progress</div>
                        <div class="tile-value">{{ formatBytes(data.summary.reservedBytes) }}</div>
                        <div class="tile-note">{{ formatBytes(data.summary.expiredReservedBytes) }} from uploads that never finished</div>
                    </div>
                    <div class="tile">
                        <div class="tile-label">In deleted workspaces</div>
                        <div class="tile-value">{{ formatBytes(data.summary.deletedWorkspaceBytes) }}</div>
                        <div class="tile-note">Kept for recovery, and still counted</div>
                    </div>
                    <div class="tile">
                        <div class="tile-label">Disk space</div>
                        <div class="tile-value">Not measured</div>
                        <div class="tile-note"><NuxtLink to="/admin/system" class="underline">Measure it in Operations</NuxtLink></div>
                    </div>
                </div>
                <p class="text-xs opacity-60">Updated {{ formatTime(data.summary.observedAt) }}</p>

                <div class="overflow-hidden rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4">
                    <h2 class="mb-3 font-semibold">What is using space</h2>
                    <div class="flex h-4 w-full overflow-hidden rounded bg-[var(--md-surface-container-high)]" role="img" :aria-label="breakdownLabel">
                        <div v-for="part in parts" :key="part.label" :style="{ width: `${part.percent}%` }" :class="part.class" />
                    </div>
                    <ul class="mt-3 grid gap-2 text-sm sm:grid-cols-3">
                        <li v-for="part in parts" :key="part.label" class="flex items-start gap-2">
                            <span class="mt-1 inline-block size-3 shrink-0 rounded-sm" :class="part.class" aria-hidden="true" />
                            <span><strong>{{ part.label }}</strong> {{ formatBytes(part.bytes) }} ({{ part.percent.toFixed(1) }}%)<br><span class="opacity-70">{{ part.note }}</span></span>
                        </li>
                    </ul>
                </div>

                <UAlert color="warning" variant="soft" title="Deleted files still count"
                    description="Deleting a file or workspace doesn’t free up space yet. If someone runs out, raise the limit for everyone or give their account more storage." />

                <div class="grid gap-4 lg:grid-cols-2">
                    <div class="rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4 text-sm">
                        <h2 class="mb-2 font-semibold">Limits</h2>
                        <dl class="facts">
                            <dt>Each trial account</dt><dd>{{ data.settings.trialStorageGb }} GB</dd>
                            <dt>Each paid account</dt><dd>{{ data.settings.paidStorageGb }} GB</dd>
                            <dt>Each workspace</dt><dd>{{ data.workspaceCapBytes ? formatBytes(data.workspaceCapBytes) : 'None' }}</dd>
                        </dl>
                        <p class="mt-2 opacity-70">An account’s limit covers every workspace it owns. The workspace limit is set with <code>OR3_STORAGE_WORKSPACE_QUOTA_BYTES</code> where you host OR3.</p>
                        <UButton class="mt-3" to="/admin/extensions/hosted-billing" color="neutral" variant="soft">Change account limits</UButton>
                    </div>
                    <div class="rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4 text-sm">
                        <h2 class="mb-2 font-semibold">New uploads</h2>
                        <p class="opacity-80">You can pause new uploads for the whole site. Downloads and uploads already in progress continue.</p>
                        <UButton class="mt-3" to="/admin/advanced#pauses" color="neutral" variant="soft">Pause uploads</UButton>
                    </div>
                </div>

                <section aria-labelledby="largest-heading" class="space-y-2">
                    <h2 id="largest-heading" class="text-lg font-semibold">Largest accounts</h2>
                    <div class="overflow-x-auto rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]">
                        <table class="w-full min-w-[640px] text-sm">
                            <thead class="bg-[var(--md-surface-container-low)] text-left">
                                <tr>
                                    <th scope="col" class="p-3 font-medium">Account</th>
                                    <th scope="col" class="p-3 font-medium">Used</th>
                                    <th scope="col" class="p-3 font-medium">Limit</th>
                                    <th scope="col" class="p-3 font-medium">Usage</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="row in data.largest" :key="row.userId" class="border-t border-[var(--md-outline-variant)]">
                                    <td class="p-3"><NuxtLink :to="`/admin/customers/${encodeURIComponent(row.userId)}`" class="font-mono text-xs underline-offset-2 hover:underline">{{ row.userId }}</NuxtLink></td>
                                    <td class="p-3">{{ formatBytes(row.chargedBytes) }}</td>
                                    <td class="p-3">{{ row.access.nominalStorageLimitBytes ? formatBytes(row.access.nominalStorageLimitBytes) : 'None' }}</td>
                                    <td class="p-3">
                                        <template v-if="row.access.nominalStorageLimitBytes">
                                            <div class="flex items-center gap-2">
                                                <div class="h-2 w-24 overflow-hidden rounded bg-[var(--md-surface-container-high)]"><div class="h-full" :class="ratio(row) >= 1 ? 'bg-[var(--md-error)]' : 'bg-[var(--md-primary)]'" :style="{ width: `${Math.min(100, ratio(row) * 100)}%` }" /></div>
                                                <span>{{ Math.round(ratio(row) * 100) }}%</span>
                                            </div>
                                        </template>
                                        <span v-else class="opacity-60">—</span>
                                    </td>
                                </tr>
                                <tr v-if="!data.largest.length"><td colspan="4" class="p-3 opacity-70">Nothing stored yet.</td></tr>
                            </tbody>
                        </table>
                    </div>
                </section>
            </template>
        </template>
    </div>
</template>

<script setup lang="ts">
import StorageGenerationPreview from '~/components/admin/StorageGenerationPreview.vue';
import FileCacheSettings from '~/components/admin/FileCacheSettings.vue';
import WorkspaceSelector from '~/components/admin/WorkspaceSelector.vue';
import { formatBytes, formatTime } from '~/utils/admin/customer-display';

definePageMeta({ layout: 'admin', middleware: ['admin-auth'] });

interface StorageData {
    summary: { chargedBytes: number; retainedBytes: number; reservedBytes: number; expiredReservedBytes: number; deletedWorkspaceBytes: number; activeWorkspaceRetainedBytes: number; activeWorkspaceReservedBytes: number; observedAt: number };
    workspaceCapBytes: number | null;
    settings: { trialStorageGb: number; paidStorageGb: number };
    largest: Array<{ userId: string; chargedBytes: number; access: { nominalStorageLimitBytes: number } }>;
}
const chooseWorkspace = ref(false);
const selectedWorkspace = ref('');
const billingEnabled = useRuntimeConfig().public.hostedBillingEnabled === true;
const data = ref<StorageData | null>(null);
const error = ref('');
const { getMessage } = useApiError();

const ratio = (row: StorageData['largest'][number]) => row.chargedBytes / row.access.nominalStorageLimitBytes;
const parts = computed(() => {
    const summary = data.value?.summary;
    if (!summary) return [];
    const total = summary.chargedBytes || 1;
    // The server partitions charged bytes, so the parts never overlap.
    return [
        { label: 'Active workspaces', bytes: summary.activeWorkspaceRetainedBytes, note: 'Stored files, including files in Trash', class: 'bg-[var(--md-primary)]' },
        { label: 'Deleted workspaces', bytes: summary.deletedWorkspaceBytes, note: 'Kept so they can be recovered', class: 'bg-[var(--md-primary)] opacity-50' },
        { label: 'Uploads in progress', bytes: summary.activeWorkspaceReservedBytes, note: 'Started but not finished', class: 'bg-[var(--md-outline-variant)]' },
    ].map(part => ({ ...part, percent: (part.bytes / total) * 100 }));
});
const breakdownLabel = computed(() => parts.value.map(part => `${part.label} ${formatBytes(part.bytes)}`).join(', '));

async function load() {
    error.value = '';
    try { data.value = await $fetch<StorageData, '/api/admin/hosted-billing/storage'>('/api/admin/hosted-billing/storage', { credentials: 'include' }); }
    catch (err) { error.value = getMessage(err) || 'Try again.'; }
}
onMounted(() => { if (billingEnabled) void load(); });
</script>

<style scoped>
.tile { border: 1px solid var(--md-outline-variant); border-radius: var(--md-border-radius); background: var(--md-surface); padding: 1rem; }
.tile-label { font-size: 0.875rem; opacity: 0.7; }
.tile-value { font-size: 1.5rem; font-weight: 600; }
.tile-note { font-size: 0.75rem; opacity: 0.7; }
.facts { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 0.75rem; }
.facts dt { opacity: 0.7; }
.facts dd { text-align: right; }
</style>
