import { basename, resolve } from 'node:path';

function toolHarnesses(env: NodeJS.ProcessEnv) {
    return {
        chat: env.OR3_CHAT_TOOLS_TEST_HARNESS === 'true',
        cloud: env.OR3_CHAT_TOOLS_CLOUD_TEST_HARNESS === 'true',
        cards: env.OR3_TOOL_CARDS_TEST_HARNESS === 'true',
    };
}

// Directory isolation applies even in production, where the tool fixtures
// themselves must remain disabled. Chat tools only need a separate Vite cache.
export function resolveBuildProfile(root: string, env: NodeJS.ProcessEnv, staticGenerate: boolean) {
    const macServerBuild = !staticGenerate && env.OR3_MAC_SERVER_BUILD === 'true';
    const journeys = env.OR3_PRODUCTION_JOURNEY_TEST_HARNESS === 'true';
    const scroll = env.OR3_SCROLL_TEST_HARNESS === 'true';
    const tools = toolHarnesses(env);
    const sharedHarness = journeys ? 'journeys' : scroll ? 'scroll' : undefined;
    const nuxtHarness = sharedHarness ?? (tools.cards ? 'tool-cards' : undefined);
    const viteHarness = sharedHarness ??
        (tools.chat ? 'chat-tools' : tools.cloud ? 'chat-tools-cloud' : nuxtHarness);

    function buildDirectory() {
        if (macServerBuild) return resolve(root, 'desktop/stage/nuxt');
        if (env.OR3_DOT_TRIAL === 'true' && env.NODE_ENV !== 'production')
            return resolve(root, '.nuxt-dot-trial');
        if (env.OR3_PLUGIN_WATCH_ROOT && env.OR3_PLUGIN_DEV_PROFILE)
            return resolve(root, '.nuxt-plugin-dev', basename(env.OR3_PLUGIN_DEV_PROFILE));
        return nuxtHarness && resolve(root, `.nuxt-e2e-${nuxtHarness}`);
    }

    return {
        macServerBuild,
        journeys,
        scroll,
        tools,
        buildDir: buildDirectory(),
        cacheDir: viteHarness && resolve(root, 'node_modules/.cache', `vite-e2e-${viteHarness}`),
    };
}

// Route rules and pages must agree. Keep the dev-only gates live for
// pages:extend, while journey and scroll flags belong to the selected build.
export function harnessPages(
    root: string,
    { journeys, scroll }: ReturnType<typeof resolveBuildProfile>,
    env: NodeJS.ProcessEnv,
) {
    const pages: { name: string; path: string; file: string }[] = [];
    function add(route: string, fixture: string, name = route) {
        pages.push({ name, path: `/__${route}`, file: resolve(root, 'tests/e2e/fixtures', fixture) });
    }
    if (env.NODE_ENV !== 'production') {
        const tools = toolHarnesses(env);
        if (tools.cloud) add('or3-cloud-tools-test', 'CloudToolBridgeJourney.vue');
        if (tools.chat) add('or3-chat-tools-test', 'ChatToolsJourney.vue');
        if (tools.cards) add('or3-tool-cards-test', 'ToolCardsJourney.vue');
    }
    if (scroll) add('or3-scroll-test', 'Or3ScrollCanary.vue', 'or3-scroll-test-harness');
    if (journeys) {
        add('or3-restart-continuity', 'RestartContinuityJourney.vue');
        add('or3-projects-journey', 'ProjectsJourney.vue');
        add('or3-chat-journey-test', 'ProductionChatJourney.vue', 'or3-chat-journey-test-harness');
        add('or3-document-journey-test', 'ProductionDocumentJourney.vue', 'or3-document-journey-test-harness');
        add('or3-mobile-auth-test', 'MobileAuthJourney.vue', 'or3-mobile-auth-test-harness');
    }
    return pages;
}
