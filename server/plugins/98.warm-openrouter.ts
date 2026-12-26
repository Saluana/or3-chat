import { requiresPersonalAiCredentials } from '../cloud/access';

export default defineNitroPlugin(() => {
    if (import.meta.prerender) return;
    const config = useRuntimeConfig();
    const key = config.openrouterApiKey || process.env.OPENROUTER_API_KEY;
    if (!key || config.openrouterRequireUserKey || requiresPersonalAiCredentials()) return;
    void import('../utils/chat/context-admission')
        .then(({ warmOpenRouterCatalog }) => warmOpenRouterCatalog(key, config.openrouterBaseUrl))
        .catch(() => { /* Best effort. Admission retries a cold lookup. */ });
});
