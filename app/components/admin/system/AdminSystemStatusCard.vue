<template>
    <div class="p-5 rounded-[var(--md-border-radius,var(--md-sys-shape-corner-medium,12px))] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface)]">
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-lg font-medium">Health checks</h3>
            <UButton size="sm" color="neutral" variant="soft" :loading="checking" @click="refreshChecks">Check now</UButton>
        </div>
        <p v-if="error" role="alert" class="mb-3 text-sm text-[var(--md-error)]">{{ error }}</p>
        <div class="divide-y divide-[var(--md-outline-variant)] text-sm">
            <div v-for="{ kind, label } in kinds" :key="kind" class="py-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <span><strong class="font-medium">{{ label }}</strong> <span class="opacity-70">{{ providerName(providers[kind].provider) }}</span></span>
                    <UBadge v-bind="result(kind)" variant="soft" />
                </div>
                <p v-if="providers[kind].check?.checkedAt" class="mt-1 text-xs opacity-70">Checked {{ formatTime(providers[kind].check.checkedAt) }}<template v-if="providers[kind].check.result === 'failed'"> · <code>{{ providers[kind].check.code }}</code></template></p>
            </div>
            <div v-if="status.backgroundStreaming.enabled" class="py-3">
                <strong class="font-medium">Unfinished background replies</strong>
                <dl v-if="status.backgroundStreaming.recovery" class="mt-2 grid grid-cols-2 gap-1 text-xs">
                    <dt>Last looked for</dt><dd>{{ formatTime(status.backgroundStreaming.recovery.lastAttemptAt) }}</dd>
                    <dt>Last successful look</dt><dd>{{ formatTime(status.backgroundStreaming.recovery.lastSuccessAt) }}</dd>
                    <dt>Last problem</dt><dd>{{ formatTime(status.backgroundStreaming.recovery.latestFailureAt) }}</dd>
                </dl>
                <p class="mt-1 text-xs opacity-70">These times reset when the server restarts.</p>
            </div>
        </div>

        <AdminSystemWarnings :warnings="warnings" :storage="status.storage" class="mt-6" />
    </div>
</template>

<script setup lang="ts">
import type { StatusResponse, SystemStatus } from '~/composables/admin/useAdminTypes';
import { providerName } from '~/utils/admin/provider-names';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { formatTime } from '~/utils/admin/customer-display';
import AdminSystemWarnings from './AdminSystemWarnings.vue';

const props = defineProps<{
    status: SystemStatus;
    warnings: StatusResponse['warnings'];
}>();
const kinds = [{ kind: 'auth', label: 'Sign-in' }, { kind: 'sync', label: 'Database' }, { kind: 'storage', label: 'File storage' }] as const;
/** Without a recent successful check nothing is called healthy. */
function result(kind: (typeof kinds)[number]['kind']) {
    const { enabled, check } = providers.value[kind];
    if (!enabled) return { label: 'Off', color: 'neutral' as const };
    if (check?.result === 'passed') return { label: 'Working', color: 'success' as const };
    if (check?.result === 'failed') return { label: 'Problem found', color: 'error' as const };
    return { label: check?.result === 'stale' ? 'Check again' : 'Not checked', color: 'neutral' as const };
}
const fresh = ref<SystemStatus | null>(null);
const providers = computed(() => fresh.value ?? props.status);
const checking = ref(false);
const error = ref('');
async function refreshChecks() {
    checking.value = true;
    error.value = '';
    try {
        const result = await $fetch<{ providers: Pick<SystemStatus, 'auth' | 'sync' | 'storage'> }, '/api/admin/system/checks'>('/api/admin/system/checks', { method: 'POST', headers: ADMIN_HEADERS });
        fresh.value = { ...props.status, ...result.providers };
    } catch { error.value = 'The check did not finish. Earlier results are still shown.'; }
    finally { checking.value = false; }
}
</script>
