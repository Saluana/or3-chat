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

<style>
/* The server cannot read the viewport. Give the empty slot and live
   navigation the same footprint at the useResponsiveState breakpoint. */
@media (width < 768px) {
    .chat-mobile-nav {
        height: 68px;
        flex-shrink: 0;
    }
    #page-container:not([data-keyboard-open]) :is(.pane-mobile-footer, .chat-input-wrapper:has(.chat-mobile-nav)) {
        padding-bottom: max(var(--mobile-nav-bottom, 28px), env(safe-area-inset-bottom, 0px)) !important;
    }
    #page-container .chat-inner-input-container:has(> .chat-mobile-nav) {
        flex-direction: column;
        padding-bottom: 0 !important;
    }
}
@media (width >= 768px) {
    .chat-mobile-nav[aria-hidden] { display: none; }
}
@media (display-mode: standalone) {
    #page-container { --mobile-nav-bottom: 34px; }
}
</style>

<style scoped>
.chat-mobile-nav {
    display: flex;
    /* Mobile is single-pane. Use the same zoom-adjusted viewport as the
       shell so composer padding never shifts the tabs between views. */
    --nav-gutter: 16px;
    width: min(440px, calc(100dvw / var(--app-ui-zoom, 1) - 2 * var(--nav-gutter)));
    align-self: center;
    gap: 2px;
    padding-top: 14px;
}
@container (width < 340px) {
    .chat-mobile-nav { --nav-gutter: 12px; }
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
