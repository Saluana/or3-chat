<script setup lang="ts">
import { useRoute, useRouter } from '#imports';
import { useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';

const pages = [
    ['discover', 'Discover', 'i-lucide-compass'],
    ['installed', 'Installed', 'i-lucide-blocks'],
    ['updates', 'Updates', 'i-lucide-refresh-cw'],
    ['library', 'Library', 'i-lucide-library'],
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
        <button v-for="[id, label, icon] in pages" :key="id" type="button"
            :aria-current="current === id ? 'page' : undefined"
            @click="current !== id && visit(id)">
            <UIcon :name="icon" class="market-tab-icon" aria-hidden="true" />
            {{ label }}
        </button>
    </nav>
</template>

<style scoped>
.market-nav {
    display: flex;
    flex-wrap: wrap;
    margin: 0 var(--dashboard-gutter, 24px) 14px;
    flex-shrink: 0;
    box-shadow: inset 0 -1px var(--ui-border);
}
.market-nav button {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 1 0 auto;
    gap: 7px;
    padding-inline: 3px;
    min-height: 46px;
    font-size: clamp(13px, 3.55cqi, 15px);
    font-weight: 550;
    cursor: pointer;
    color: var(--ui-text-muted);
}
.market-tab-icon { width: 18px; height: 18px; }
@container (max-width: 474px) {
    .market-tab-icon { display: none; }
}
.market-nav button:not([aria-current]):hover { color: var(--ui-text-highlighted); }
.market-nav button:focus-visible {
    outline: 2px solid light-dark(#075e9e, #82ccff);
    outline-offset: -2px;
    border-radius: 8px;
}
.market-nav [aria-current] {
    font-weight: 650;
    color: light-dark(#075e9e, #82ccff);
    cursor: default;
}
.market-nav [aria-current]::after {
    content: '';
    position: absolute;
    inset: auto 6% 0;
    height: 3px;
    border-radius: 4px;
    background: currentColor;
}
</style>
