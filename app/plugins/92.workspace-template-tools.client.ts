import { getCurrentScope, onScopeDispose } from 'vue';

export default defineNuxtPlugin(async () => {
    const config = useRuntimeConfig().public;
    if (!config.ssrAuthEnabled) return;
    // The template schemas are not needed in a local chat. Keep registration
    // awaited in Cloud so the tool list is complete before the first chat.
    const { registerWorkspaceTemplateTools } = await import('~/utils/chat/workspace-template-tools');
    const dispose = registerWorkspaceTemplateTools();
    if (getCurrentScope()) onScopeDispose(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
