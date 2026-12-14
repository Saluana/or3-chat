/** An empty environment produces safe build defaults. The server supplies its real bindings once at startup. */
export function applyDeploymentCredentials(config, env) {
    config.admin.auth.password = env.OR3_ADMIN_PASSWORD ?? '';
    config.admin.auth.jwtSecret = env.OR3_ADMIN_JWT_SECRET ?? '';
    config.auth.invite.tokenSecret = env.OR3_AUTH_INVITE_TOKEN_SECRET ?? '';
    config.admin.pluginConnectionSecret = env.OR3_PLUGIN_CONNECTION_SECRET ?? '';
    config.admin.libraryLinkSecret = env.OR3_LIBRARY_LINK_SECRET ?? '';
    config.sync.convexAdminKey = env.CONVEX_SELF_HOSTED_ADMIN_KEY ?? '';
    config.backgroundJobs.encryptionKey = env.OR3_BACKGROUND_ENCRYPTION_KEY ?? '';
    config.webhooks.encryptionKey = env.OR3_WEBHOOKS_ENCRYPTION_KEY || env.OR3_ADMIN_JWT_SECRET || '';
    config.connect.encryptionKey = env.OR3_CONNECT_ENCRYPTION_KEY ?? '';
    config.connect.cloudflare.apiToken = env.OR3_CONNECT_CLOUDFLARE_API_TOKEN ?? '';
    config.clerkSecretKey = '';
    if (config.clerk) {
        for (const key of ['secretKey', 'machineSecretKey', 'jwtKey', 'webhookSigningSecret']) config.clerk[key] = '';
    }
    config.openrouterApiKey = env.OPENROUTER_API_KEY ?? '';
    config.openaiApiKey = env.OR3_OPENAI_API_KEY ?? '';

    // Publish only the protocol selector. The namespace and journal are server-only.
    if (config.public.storage) {
        config.public.storage.versionedUploads = Boolean(env.OR3_STORAGE_S3_GENERATION_NAMESPACE_ID)
            && config.public.storage.provider === 's3' && config.public.storage.enabled === true
            && config.public.sync?.provider === 'sqlite' && config.public.sync.enabled === true;
    }
    const auth = env.NITRO_PUBLIC_SSR_AUTH_ENABLED ?? env.NUXT_PUBLIC_SSR_AUTH_ENABLED ?? env.SSR_AUTH_ENABLED;
    const allowed = config.public.ssrAuthEnabled && !config.public.hostedBillingEnabled && auth !== 'false';
    const openRouter = env.NITRO_OPENROUTER_API_KEY ?? env.NUXT_OPENROUTER_API_KEY ?? config.openrouterApiKey;
    const openai = env.NITRO_OPENAI_API_KEY ?? env.NUXT_OPENAI_API_KEY ?? config.openaiApiKey;
    config.public.openRouter.hasInstanceKey = allowed && Boolean(openRouter);
    config.public.openai.hasInstanceKey = allowed && Boolean(openai);
    return config;
}
