<template>
    <div class="space-y-6">
        <header>
            <h1 class="text-2xl font-semibold">Overview</h1>
            <p class="mt-1 text-sm opacity-70">What needs your attention, and what this site runs on.</p>
        </header>

        <AdminAttention />

        <!-- Loading Skeleton -->
        <div v-if="pending" class="or3-loading-delay animate-pulse space-y-6">
            <div class="h-8 w-32 bg-[var(--md-surface-container-highest)] rounded"></div>
            <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <div v-for="i in 4" :key="i" class="h-24 rounded-[var(--md-sys-shape-corner-medium,12px)] bg-[var(--md-surface-container-highest)]"></div>
            </div>
        </div>

        <!-- Error -->
        <div v-else-if="errorMessage" class="p-4 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)]">
            <div class="text-sm font-semibold">Could not load the overview</div>
            <div class="text-sm opacity-70 mt-1">{{ errorMessage }}</div>
            <div class="mt-3">
                <UButton size="xs" icon="i-heroicons-arrow-path" @click="() => refresh()">
                    Try again
                </UButton>
            </div>
        </div>

        <!-- Status Cards Grid -->
        <div v-else-if="status" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
             <div 
                v-for="(item, key) in statusItems" 
                :key="key"
                class="p-4 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)]"
            >
                <template v-if="item">
                    <div class="text-sm opacity-70 mb-1">
                        {{ item.label }}
                    </div>
                    <div class="text-lg font-medium flex items-center gap-2">
                        {{ item.value }}
                        <UBadge v-if="!item.enabled && item.value !== 'Off'" color="neutral" variant="subtle" size="sm">Off</UBadge>
                    </div>
                </template>
            </div>
        </div>

        <!-- Warnings -->
        <AdminSystemWarnings
            v-if="!pending && !errorMessage && status"
            :warnings="warnings"
            :storage="status.storage"
        />

        <!-- Overview Widgets -->
        <div v-if="!pending && !errorMessage && overviewWidgets.length > 0">
             <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <component
                    v-for="widget in overviewWidgets"
                    :key="widget.id"
                    :is="resolveAdminComponent(widget)"
                    class="w-full"
                />
            </div>
        </div>
    </div>
</template>

	<script setup lang="ts">
        import { parseErrorMessage } from '~/utils/admin/parse-error';
		import {
		    useAdminWidgets,
		    resolveAdminComponent,
		} from '~/composables/admin/useAdminPlugins';
		import { useAdminSystemStatus } from '~/composables/admin/useAdminData';
import AdminSystemWarnings from '~/components/admin/system/AdminSystemWarnings.vue';
import { providerName } from '~/utils/admin/provider-names';
import AdminAttention from '~/components/admin/AdminAttention.vue';

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});

const { data, error, refresh, status: fetchStatus } = useAdminSystemStatus();
const errorMessage = computed(() =>
    error.value ? parseErrorMessage(error.value, 'Unknown error') : null
);
const hasStatus = computed(() => Boolean(data.value?.status));
const pending = computed(() => !errorMessage.value && !hasStatus.value);
const status = computed(() => data.value?.status);
const warnings = computed(() => data.value?.warnings ?? []);
const overviewWidgets = useAdminWidgets('overview');

const statusItems = computed(() => {
    if (!status.value) return {};
    return {
        auth: { label: 'Sign-in', value: providerName(status.value.auth.provider), enabled: status.value.auth.enabled },
        sync: { label: 'Database', value: providerName(status.value.sync.provider), enabled: status.value.sync.enabled },
        storage: { label: 'Storage', value: providerName(status.value.storage.provider), enabled: status.value.storage.enabled },
        streaming: { label: 'Background replies', value: status.value.backgroundStreaming.enabled ? 'On' : 'Off', enabled: status.value.backgroundStreaming.enabled },
    };
});
</script>
