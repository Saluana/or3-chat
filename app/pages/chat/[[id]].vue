<template>
    <PageShell
        :initial-thread-id="isDocs ? undefined : routeId"
        :initial-document-id="isDocs ? routeId : undefined"
        :default-mode="isDocs ? 'doc' : 'chat'"
        :validate-initial="Boolean(routeId)"
    />
    <PluginDevelopmentController v-if="pluginDevelopment && !isDocs" />
    <CloudAgentDialog v-if="linkedTools" :agent-id="linkedTools" initial-tools @close="requestedTools = undefined" />
</template>
<script setup lang="ts">
import PageShell from '~/components/PageShell.vue';
import { computed, defineAsyncComponent, onMounted, ref } from 'vue';
import { toolFilters } from '~/composables/agents/cloud/toolFilters';
import { useCloudAgents, useCloudOffered } from '~/composables/agents/cloud/useCloudAgents';
import { useHead, useRoute, useRuntimeConfig, useState } from '#imports';
import { BOOT_SESSION_SCRIPT } from '~/utils/boot-session';
import type { SessionPayload } from '~/composables/auth/useSessionContext';

const PluginDevelopmentController = defineAsyncComponent(() =>
    import('~/components/plugins/PluginDevelopmentController.vue')
);

// The workspace routes share a page key, keeping one shell mounted as their
// distinct route records change. These props only seed its first render.
definePageMeta({
    scrollToTop: to => !to.hash.startsWith('#or3-draft-') && !to.hash.startsWith('#or3-tools='),
    key: 'workspace',
    lockPageProtected: true,
});

const route = useRoute();
const isDocs = computed(() => route.path === '/docs' || route.path.startsWith('/docs/'));
const routeId = computed(() => (typeof route.params.id === 'string' ? route.params.id : '') || undefined);
const runtimeConfig = useRuntimeConfig();
const pluginDevelopment = runtimeConfig.public.pluginDevelopment === true;

// Only restore an explicit link after this workspace has offered the agent.
const CloudAgentDialog = defineAsyncComponent(() => import('~/components/agents/cloud/CloudAgentDialog.vue'));
const requestedTools = ref<string>();
const offered = useCloudOffered();
onMounted(() => {
    if (!route.query.dashboard) requestedTools.value = toolFilters(location.hash)?.id;
});
const linkedTools = computed(() => {
    if (!requestedTools.value || !offered.value) return;
    const agent = useCloudAgents().agent(requestedTools.value);
    if (agent?.tools && agent.status === 'active') return agent.id;
});

// Start the session check from the HTML; every boot request waits on it.
// A render the server found signed out (guest access) revalidates after it
// is interactive instead, so it would never use this early request.
if (import.meta.server && runtimeConfig.public.ssrAuthEnabled === true) {
    const rendered = useState<SessionPayload | null>('auth-session', () => null).value;
    if (!rendered || rendered.session?.authenticated) {
        useHead({ script: [{ key: 'or3-boot-session', innerHTML: BOOT_SESSION_SCRIPT, tagPriority: 'critical' }] });
    }
}
</script>
