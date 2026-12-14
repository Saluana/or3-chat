<script setup lang="ts">
import { useRoute, useRouter } from '#imports';
import { useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';

const pages = [
    ['discover', 'Discover'],
    ['installed', 'Installed'],
    ['updates', 'Updates'],
    ['library', 'Library'],
] as const;
type Page = typeof pages[number][0];
defineProps<{ current: string }>();
const navigation = useDashboardNavigation();
const route = useRoute();
const router = useRouter();

function visit(page: Page) {
    // PageShell consumes changed deep links. A dashboard opened from the sidebar
    // may already have the destination URL or no deep link at all.
    if (!route.query.dashboard || (route.query.dashboard === 'marketplace' &&
        route.query.page === page && !route.query.plugin)) {
        return navigation.openPage('marketplace', page);
    }
    return router.replace({ query: {
        ...route.query, dashboard: 'marketplace', page,
        plugin: undefined, version: undefined, workspace: undefined, from: undefined,
        installRequest: undefined, acquisition: undefined, rollout: undefined, setup: undefined,
    } });
}
</script>

<template>
    <nav class="market-nav" aria-label="Marketplace">
        <button v-for="[id, label] in pages" :key="id" type="button"
            :aria-current="current === id ? 'page' : undefined"
            @click="current !== id && visit(id)">{{ label }}</button>
    </nav>
</template>

<style scoped>
.market-nav {
    display: flex;
    flex-wrap: wrap;
    margin: 4px var(--dashboard-gutter, 24px) 12px;
    flex-shrink: 0;
    padding: 4px;
    gap: 2px;
    background: var(--ui-bg-elevated);
    border-radius: 14px;
}
.market-nav button {
    flex: 1 0 auto;
    border-radius: 10px;
    padding: 0 4px;
    min-height: 40px;
    font-size: clamp(12px, 3.45vw, 14px);
    font-weight: 550;
    cursor: pointer;
    color: var(--ui-text-muted);
}
.market-nav button:hover { color: var(--ui-text-highlighted); }
.market-nav [aria-current] {
    background: var(--ui-bg);
    color: var(--ui-text-highlighted);
    box-shadow: 0 1px 4px #071e401c, 0 0 0 1px #071e4009;
    cursor: default;
}
</style>
