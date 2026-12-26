<template>
    <div class="space-y-6">
        <AdminConfigEditor
            :config-request="configRequest"
            title="Advanced settings"
            description="How this server is set up: sign-in, database, storage, limits and keys."
            :groups="advancedGroups"
            variant="advanced"
        />
        <section aria-label="Current setup" class="flex flex-wrap items-center gap-2 rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)] p-4 text-sm">
            <h3 class="me-1 font-semibold">Current setup</h3>
            <UBadge v-for="fact in profile" :key="fact" color="neutral" variant="soft">{{ fact }}</UBadge>
            <p class="w-full text-xs opacity-70">Changing the sign-in, database or storage provider means moving your data first.</p>
        </section>
        <ResourcePolicy :entries="config?.entries ?? []" :resolved="!!config || !!error" :error="!!error" />
        <ServicePauses />
    </div>
</template>

<script setup lang="ts">
import { useAdminSystemConfigEnriched } from '~/composables/admin/useAdminData';
import type { ConfigGroup } from '~/composables/admin/useAdminTypes';
import AdminConfigEditor from '~/components/admin/system/AdminConfigEditor.vue';
import ResourcePolicy from '~/components/admin/ResourcePolicy.vue';
import ServicePauses from '~/components/admin/ServicePauses.vue';

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});

const configRequest = useAdminSystemConfigEnriched();
const { data: config, error } = configRequest;
const publicConfig = useRuntimeConfig().public as Record<string, unknown> & { sync?: { provider?: string; enabled?: boolean }; storage?: { provider?: string }; openRouter?: { requireUserKey?: boolean } };
const profile = computed(() => [
    `Database: ${publicConfig.sync?.enabled === false ? 'off' : publicConfig.sync?.provider ?? 'unknown'}`,
    `Storage: ${publicConfig.storage?.provider ?? 'unknown'}`,
    publicConfig.hostedBillingEnabled === true ? 'Billing on' : 'Billing off',
    publicConfig.openRouter?.requireUserKey === true ? 'People bring their own AI key' : 'Shared AI key',
]);

const advancedGroups: ConfigGroup[] = [
    'Auth',
    'Sync',
    'Storage',
    'Limits & Security',
    'Background Processing',
    'Admin',
    'External Services',
];
</script>
