<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import type { MobileNavigation } from './mobile-navigation';

defineProps<{ mobileNav: MobileNavigation; atStart?: boolean; pluginsActive?: boolean }>();
const chatIcon = useIcon('shell.tab.chat');
const searchIcon = useIcon('sidebar.search');
const dashboardIcon = useIcon('dashboard.home');
</script>

<template>
    <nav
        v-theme="{ identifier: 'chat.mobile-navigation', context: 'chat' }"
        class="chat-mobile-nav pointer-events-auto"
        aria-label="Chat navigation"
    >
        <button type="button" :aria-current="atStart ? 'page' : undefined"
            @click="!atStart && mobileNav.chat()">
            <UIcon :name="chatIcon" />Chat
        </button>
        <button type="button" @click="mobileNav.search()">
            <UIcon :name="searchIcon" />Search
        </button>
        <button v-if="mobileNav.pluginsAvailable.value" :aria-current="pluginsActive ? 'page' : undefined" type="button" @click="mobileNav.plugins()">
            <UIcon name="i-lucide-box" />Plugins
        </button>
        <button v-if="mobileNav.dashboardEnabled.value" type="button" @click="mobileNav.dashboard()">
            <UIcon :name="dashboardIcon" />Dashboard
        </button>
    </nav>
</template>

<style scoped>
.chat-mobile-nav {
    display: flex;
    width: min(100%, 440px);
    margin-inline: auto;
    gap: 2px;
    height: 68px;
    padding-top: 14px;
    flex-shrink: 0;
}
:global(.pane-mobile-footer .chat-mobile-nav) {
    height: 58px;
    padding-top: 4px;
}
.chat-mobile-nav button {
    display: flex;
    flex: 1 1 0;
    min-width: 0;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    border-radius: 999px;
    font-size: 12px;
    line-height: 15px;
    font-weight: 500;
    color: var(--md-on-surface-variant);
}
.chat-mobile-nav button > span { font-size: 23px; }
.chat-mobile-nav button:is([aria-current], :active) {
    position: relative;
    isolation: isolate;
    color: var(--md-on-surface);
    font-weight: 600;
}
.chat-mobile-nav button:is([aria-current], :active)::before {
    content: '';
    position: absolute;
    inset: 0 5%;
    z-index: -1;
    border-radius: inherit;
    background: color-mix(in srgb, var(--md-on-surface) 7%, transparent);
}
</style>
