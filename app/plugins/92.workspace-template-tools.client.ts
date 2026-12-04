import { getCurrentScope, onScopeDispose } from 'vue';

import { registerWorkspaceTemplateTools } from '~/utils/chat/workspace-template-tools';

export default defineNuxtPlugin(() => {
    const config = useRuntimeConfig().public;
    if (!config.ssrAuthEnabled || config.authProvider !== 'basic-auth' || config.sync?.provider !== 'sqlite') return;
    const dispose = registerWorkspaceTemplateTools();
    if (getCurrentScope()) onScopeDispose(dispose);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
});
