<script setup lang="ts">
import { computed, onUnmounted } from 'vue';
import { useRoute, useRouter } from '#imports';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';
import {
    setMarketplaceSetupPlugin,
    useMarketplaceSetupPlugin,
} from '~/composables/marketplace/useMarketplaceSetup';
import PluginSetupPage from '~/components/plugins/PluginSetupPage.vue';

const navigation = useDashboardNavigation();
const route = useRoute();
const router = useRouter();
const selectedPluginId = useMarketplaceSetupPlugin();
const { data: session, pending } = useSessionContext();
const workspaceId = computed(() => session.value?.session?.workspace?.id);
const pluginId = computed(() => {
    const queryPlugin = typeof route.query.plugin === 'string' ? route.query.plugin : null;
    const queryWorkspace = typeof route.query.workspace === 'string' ? route.query.workspace : null;
    if (queryWorkspace && queryWorkspace !== workspaceId.value) return null;
    return queryPlugin && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(queryPlugin)
        ? queryPlugin : selectedPluginId.value;
});
const setupKey = computed(() => JSON.stringify([
    pluginId.value, workspaceId.value, session.value?.session?.user?.id, session.value?.session?.authorizationRevision,
]));
const fromPage = computed(() => route.query.from === 'discover' || route.query.from === 'updates'
    ? route.query.from : 'installed');

// Do not leave a stale plugin selection behind when the dashboard page closes.
onUnmounted(() => setMarketplaceSetupPlugin(null));

async function backToOrigin(): Promise<void> {
    const page = fromPage.value;
    await router.replace({ query: { ...route.query, dashboard: 'marketplace', page, setup: undefined, from: undefined } });
    await navigation.openPage('marketplace', page);
}
</script>

<template>
    <div class="dashboard-page-frame" data-testid="marketplace-configure">
        <div v-if="route.query.workspace && pending && !workspaceId" class="or3-loading-delay space-y-4 p-4" role="status" aria-label="Loading plugin setup">
            <USkeleton class="h-12" />
            <USkeleton class="h-32" />
        </div>
        <div v-else-if="!pluginId" class="flex flex-col gap-3 p-4" role="alert">
            <h2 class="text-lg font-semibold">Choose a plugin to configure</h2>
            <p class="text-sm text-(--ui-text-muted)">
                Open Configure from an installed plugin to edit its settings and connections.
            </p>
            <div>
                <UButton
                    color="neutral"
                    variant="soft"
                    icon="i-lucide-arrow-left"
                    @click="backToOrigin"
                >
                    Back to {{ fromPage === 'discover' ? 'installation' : fromPage === 'updates' ? 'update' : 'Installed' }}
                </UButton>
            </div>
        </div>
        <template v-else>
            <div class="flex flex-wrap items-center justify-between gap-3 border-b border-(--ui-border) px-4 py-3">
                <div>
                    <p class="text-xs uppercase tracking-wide text-(--ui-text-muted)">Plugin configuration</p>
                    <h2 class="text-base font-semibold">{{ pluginId }}</h2>
                </div>
                <UButton
                    color="neutral"
                    variant="ghost"
                    icon="i-lucide-arrow-left"
                    @click="backToOrigin"
                >
                    Back to {{ fromPage === 'discover' ? 'installation' : fromPage === 'updates' ? 'update' : 'Installed' }}
                </UButton>
            </div>
            <PluginSetupPage :key="setupKey" :plugin-id="pluginId" embedded />
        </template>
    </div>
</template>
