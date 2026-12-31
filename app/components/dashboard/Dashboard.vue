<template>
    <AppModal
        id="dashboard-modal-shell"
        v-bind="dashboardModalProps"
        size="workspace"
        v-model:open="open"
        :modal="true"
        :title="pageTitle"
        :dismissible="true"
        description="Browse all apps, plugins, and settings."
    >
        <template #default>
            <div id="dashboard-shell" class="dashboard-shell">
                <aside
                    id="dashboard-sidebar"
                    class="dashboard-sidebar"
                    aria-label="Dashboard sections"
                >
                    <div class="dashboard-sidebar-brand">
                        <img
                            :src="logoUrl"
                            :class="{ 'dashboard-default-logo': !runtimeConfig.public?.branding?.logoUrl }"
                            :alt="appName"
                            class="h-7 w-auto max-w-full"
                        />
                    </div>
                    <nav class="dashboard-sidebar-nav">
                        <button
                            v-for="entry in sidebarEntries"
                            :key="entry.id"
                            type="button"
                            class="dashboard-nav-item"
                            :class="{ 'dashboard-nav-item--divided': entry.divided }"
                            :aria-current="entry.active ? 'page' : undefined"
                            @click="entry.open()"
                        >
                            <AppIcon
                                :icon="entry.icon"
                                :icon-token="entry.iconToken"
                                :image="entry.image"
                                class="size-5"
                            />
                            <span class="truncate">{{ entry.label }}</span>
                        </button>
                    </nav>
                </aside>

                <section class="dashboard-main">
                    <header id="dashboard-page-header" :class="{ 'market-header': marketplacePage, 'is-scrolled': pageScrolled, 'dashboard-page-header--template': isTemplatePublisher, 'dashboard-page-header--compact': subpage?.scrollInside }">
                        <div class="dashboard-header-text">
                            <button
                                v-if="backTarget"
                                id="dashboard-back-button"
                                type="button"
                                :class="['dashboard-back-button', { 'dashboard-back-button--home': backTarget.home }]"
                                :aria-label="`Back to ${backTarget.label}`"
                                @click="backTarget.action()"
                            >
                                <UIcon
                                    class="size-4 shrink-0"
                                    :name="hoistedUiChevronLeftIcon"
                                />
                                <span id="dashboard-page-breadcrumb" class="truncate">{{ backTarget.label }}</span>
                            </button>
                            <div class="dashboard-title-row">
                                <h2
                                    ref="titleEl"
                                    class="dashboard-shell-title"
                                    :class="{ 'dashboard-shell-title--template': isTemplatePublisher }"
                                    tabindex="-1"
                                >
                                    {{ pageTitle }}
                                </h2>
                                <div v-if="isTemplatePublisher" ref="templateHeader" class="dashboard-template-header" />
                            </div>
                            <p v-if="subpage?.description" class="text-[13px] text-muted">{{ subpage.description }}</p>
                        </div>
                        <UButton
                            :icon="hoistedUiCloseIcon"
                            color="neutral"
                            variant="ghost"
                            square
                            class="dashboard-close-button"
                            :class="{ 'dashboard-close-button--compact': subpage?.scrollInside }"
                            data-slot="close"
                            aria-label="Close dashboard"
                            @click="open = false"
                        />
                    </header>

                    <MarketplaceNav v-if="marketplacePage" :current="marketplacePage" />
                    <UProgress
                        v-if="contentBusy"
                        id="dashboard-content-progress"
                        size="xs"
                        :model-value="null"
                        aria-hidden="true"
                        class="pointer-events-none absolute inset-x-0 top-0 or3-loading-delay"
                    />

                    <div
                        v-if="state.error"
                        id="dashboard-page-error"
                        role="alert"
                        class="dashboard-error"
                    >
                        {{ presentError(state.error, { fallbackMessage: 'Could not open this page. Please try again.' }).message }}
                    </div>

                    <div class="or3-view-stack flex min-h-0 flex-1 flex-col" :aria-busy="contentBusy" :inert="state.loadingPage">
                    <Transition name="or3-reveal" @before-leave="makeLeavingInert">
                    <div
                        v-if="state.view === 'dashboard'"
                        key="dashboard"
                        id="dashboard-grid-view"
                        class="dashboard-main-scroll"
                    >
                        <div
                            v-if="shouldDeferDashboardGrid || dashboardItems.length"
                            :class="{ 'or3-loading-delay': shouldDeferDashboardGrid }"
                            id="dashboard-plugin-grid"
                            class="dashboard-plugin-grid"
                        >
                            <template v-if="shouldDeferDashboardGrid">
                                <div v-for="i in 6" :key="i" aria-hidden="true"
                                    class="dashboard-plugin-icon-button flex items-center gap-4 px-5 py-4 rounded-[var(--md-border-radius)] border border-[var(--md-border-color)]">
                                    <USkeleton class="size-6 shrink-0" />
                                    <div class="flex-1 space-y-2 py-[5px]">
                                        <USkeleton class="h-4 w-1/2" />
                                        <USkeleton class="h-3 w-4/5" />
                                    </div>
                                </div>
                            </template>
                            <plugin-icons
                                v-else
                                v-for="item in dashboardItems"
                                :key="item.id"
                                class="dashboard-plugin-icon-item"
                                :icon="item.icon"
                                :icon-token="item.iconToken"
                                :image="item.image"
                                :label="item.label"
                                :description="item.description"
                                @click="handlePluginClick(item.id)"
                            />
                        </div>
                    </div>

                    <div v-else-if="redirectStore" :key="redirectStore" class="flex-1" role="status">
                        <ShopDashboardLauncher v-if="catalog === 'customer'" :library="redirectStore === 'library'" />
                        <span v-else class="sr-only">Checking access…</span>
                    </div>

                    <!-- Landing list when no page has been chosen -->
                    <div
                        v-else-if="!state.activePageId && landingPages.length"
                        :key="`landing:${state.activePluginId}`"
                        id="dashboard-page-view"
                        class="dashboard-main-scroll"
                    >
                        <div id="dashboard-landing-grid" class="dashboard-list">
                            <DashboardListRow
                                v-for="p in landingPages"
                                :key="p.id"
                                v-bind="landingPageButtonProps"
                                :class="['dashboard-landing-item', (landingPageButtonProps as any)?.class || '']"
                                :label="p.title"
                                :description="p.description"
                                :image="p.image"
                                :icon="p.icon || (p.iconToken ? undefined : fallbackPageIcon)"
                                :icon-token="p.iconToken"
                                @click="handleLandingPageClick(p.id)"
                            />
                        </div>
                    </div>

                    <!-- Single page or chosen page -->
                    <div
                        v-else
                        :key="`${state.activePluginId}:${state.activePageId ?? ''}`"
                        id="dashboard-page-view"
                        class="flex min-h-0 min-w-0 flex-1 flex-col"
                    >
                        <div
                            id="dashboard-page-content"
                            @scroll.passive="pageScrolled = ($event.currentTarget as HTMLElement).scrollTop > 0"
                            class="dashboard-page-scroll or3-view-stack flex-1 min-h-0 min-w-0 max-w-full overflow-x-hidden"
                            :class="subpage?.scrollInside ? 'flex flex-col overflow-hidden' : 'overflow-y-auto'"
                        >
                            <Transition name="or3-reveal" @before-leave="makeLeavingInert">
                            <component
                                v-if="resolvedPageComponent"
                                :is="resolvedPageComponent"
                            />
                            <div
                                v-else-if="!landingPages.length && !state.loadingPage"
                                id="dashboard-empty-placeholder"
                                class="text-xs px-[var(--dashboard-gutter)]"
                            >
                                No pages registered for this plugin.
                            </div>
                            </Transition>
                        </div>
                    </div>
                    </Transition>
                    </div>
                </section>
            </div>
        </template>
    </AppModal>
</template>
<script setup lang="ts">
import defaultLogo from '../../../public/logos/logo-svg.svg?url';
const hoistedUiChevronLeftIcon = useIcon('ui.chevron.left');
const hoistedUiCloseIcon = useIcon('ui.close');

import { makeLeavingInert } from '~/utils/motion';
import { presentError } from '~~/shared/errors';
import { computed, nextTick, provide, ref, shallowRef, watch } from 'vue';
import { useMediaQuery } from '@vueuse/core';
import PluginIcons from './PluginIcons.vue';
import { catalogView, customerDestination, showCatalogItem } from '~/utils/shopDashboard';
import ShopDashboardLauncher from '../shop/ShopDashboardLauncher.vue';
import MarketplaceNav from '../marketplace/MarketplaceNav.vue';
import DashboardListRow from './DashboardListRow.vue';
import AppModal from '~/components/ui/AppModal.vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { useDashboardNavigation } from '~/composables/dashboard/useDashboardPlugins';
import { createCoreDashboardItems } from '~/core/dashboard/core-items';
import {
    DASHBOARD_SUBPAGE_KEY,
    DASHBOARD_TEMPLATE_HEADER_KEY,
    type DashboardSubpage,
} from '~/core/dashboard/dashboard-navigation-types';
import { useRuntimeConfig } from '#imports';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '~/composables/useIcon';
import { useMarketplaceAccount } from '~/composables/marketplace/useMarketplace';
import { projectProfileItems } from '~/core/workspace-profiles';

const props = defineProps<{
    showModal: boolean;
}>();

const emit = defineEmits<{ (e: 'update:showModal', value: boolean): void }>();

// Bridge the shared modal's open state to the existing dashboard API.
const open = computed({
    get: () => props.showModal,
    set: (value: boolean) => emit('update:showModal', value),
});

provide('or3:dashboard:close', () => {
    // Pane launchers run on mount. Never restore one when reopening the modal.
    const launched = redirectStore.value;
    open.value = false;
    if (launched) reset();
});

const pageScrolled = ref(false);
const subpage = shallowRef<DashboardSubpage | null>(null);
provide(DASHBOARD_SUBPAGE_KEY, subpage);
const templateHeader = shallowRef<HTMLElement | null>(null);
provide(DASHBOARD_TEMPLATE_HEADER_KEY, templateHeader);

const runtimeConfig = useRuntimeConfig();
const ssrAuthEnabled = runtimeConfig.public.ssrAuthEnabled === true;
const sessionContext = ssrAuthEnabled ? useSessionContext() : null;
const shouldDeferDashboardGrid = computed(
    () =>
        ssrAuthEnabled &&
        sessionContext?.pending.value === true &&
        sessionContext?.data.value === null
);
const appName = computed(() => runtimeConfig.public?.branding?.appName || 'OR3');
const logoUrl = computed(
    () => runtimeConfig.public?.branding?.logoUrl || defaultLogo
);

// Core (built-in) items; can be overridden by external plugin with same id
const coreItems = createCoreDashboardItems(ssrAuthEnabled);

const {
    state,
    resolvedPageComponent,
    dashboardItems: rawDashboardItems,
    landingPages,
    headerPluginLabel,
    activePageTitle,
    openPlugin,
    openPage,
    goBack,
    reset,
} = useDashboardNavigation({ baseItems: coreItems });

const contentBusy = computed(() => state.loadingPage || shouldDeferDashboardGrid.value);

const marketplaceAccount = useMarketplaceAccount();
watch(
    [
        open,
        () => sessionContext?.data.value?.shopEnabled,
        () => sessionContext?.data.value?.session?.user?.id,
        () => sessionContext?.data.value?.session?.workspace?.id,
        () => sessionContext?.data.value?.session?.authorizationRevision,
        () => sessionContext?.data.value?.session?.role,
        () => sessionContext?.data.value?.session?.authenticated,
        () => sessionContext?.data.value?.session?.deploymentAdmin,
        () => sessionContext?.data.value?.appAccessAllowed,
    ] as const,
    ([isOpen, ...scope], [, ...previous]) => {
        if (previous.length && scope.some((value, index) => value !== previous[index])) {
            marketplaceAccount.invalidate();
        }
        const session = sessionContext?.data.value?.session;
        if (isOpen && ssrAuthEnabled && session?.user?.id && session.authenticated !== false) {
            void marketplaceAccount.load({ refresh: true });
        }
    },
    { immediate: true, flush: 'sync' },
);

const catalog = computed(() => {
    const session = sessionContext?.data.value;
    if (ssrAuthEnabled && !session?.session?.user?.id) return 'checking';
    return catalogView(ssrAuthEnabled, marketplaceAccount.checked.value, marketplaceAccount.canInstall.value);
});
const redirectStore = computed(() => {
    if (catalog.value === 'standalone' || catalog.value === 'admin') return null;
    const target = customerDestination(state.activePluginId, state.activePageId);
    return target === 'shop' && !sessionContext?.data.value?.shopEnabled ? 'library' : target;
});
const dashboardItems = computed(() => {
    const items = projectProfileItems('dashboard', rawDashboardItems.value.filter(
        (item) => showCatalogItem(item.id, catalog.value),
    ).map(item => item.id === 'marketplace' && catalog.value === 'admin'
        ? { ...item, label: 'Marketplace (admin)', description: 'Manage site plugins and releases' }
        : item));
    // Standalone installations combine Library and Marketplace where available.
    return items.some(item => item.id === 'marketplace')
        ? items.filter(item => item.id !== 'library') : items;
});

const handlePluginClick = (pluginId: string) => {
    if (pluginId === 'marketplace') {
        void openPage(pluginId, 'discover');
        return;
    }
    void openPlugin(pluginId);
};

const handleLandingPageClick = (pageId: string) => {
    const pluginId = state.activePluginId;
    if (!pluginId) return;
    void openPage(pluginId, pageId);
};

const fallbackPageIcon = useIcon('sidebar.page.default');

// Settings leads the list; every other app follows a divider. There is no
// "home" entry: on wide screens the sidebar is the overview, so the card grid
// would only repeat it.
const sidebarEntries = computed(() => {
    const settings = dashboardItems.value.find((item) => item.id === 'core:settings');
    const apps = dashboardItems.value.filter((item) => item !== settings);
    return [
        ...[settings, ...apps].filter((item) => item !== undefined).map((item, index) => ({
            id: item.id,
            label: item.label,
            icon: item.icon,
            iconToken: item.iconToken,
            image: item.image,
            active: state.view === 'page' && (state.activePluginId === item.id ||
                (item.id === 'marketplace' && !!marketplacePage.value)),
            divided: settings !== undefined && index === 1,
            open: () => handlePluginClick(item.id),
        })),
    ];
});

const isTemplatePublisher = computed(() =>
    state.activePluginId === 'workspaces' && state.activePageId === 'template-setup' && !subpage.value,
);

const marketplacePage = computed(() => {
    if (redirectStore.value) return null;
    // Old Library links share the hub when Marketplace is available.
    if (state.activePluginId === 'library' && dashboardItems.value.some(item => item.id === 'marketplace')) {
        return 'library';
    }
    return state.activePluginId === 'marketplace' && state.activePageId !== 'configure'
        ? state.activePageId : null;
});
const pageTitle = computed(() => {
    if (state.view === 'dashboard') return 'Dashboard';
    if (redirectStore.value) return redirectStore.value === 'library' ? 'My plugins' : 'Shop';
    if (subpage.value) return subpage.value.title;
    if (marketplacePage.value) return 'Marketplace';
    return activePageTitle.value || headerPluginLabel.value;
});

// The sidebar already leads home, so a link back to the Dashboard is mobile-only.
const backTarget = computed(() => {
    if (state.view === 'dashboard' || redirectStore.value) return null;
    if (subpage.value) {
        return { label: subpage.value.backLabel ?? activePageTitle.value, action: subpage.value.back, home: false };
    }
    if (!marketplacePage.value && state.activePageId && landingPages.value.length > 1) {
        return { label: headerPluginLabel.value, action: goBack, home: false };
    }
    return { label: 'Dashboard', action: reset, home: true };
});

// Wide screens show the sidebar, so open the first section instead of a grid
// that repeats it. Narrow screens keep the grid as their only navigation.
// Resizing alone never changes the page the user is looking at.
const wideLayout = useMediaQuery('(min-width: 768px)');
watch(
    () => [open.value, state.view, shouldDeferDashboardGrid.value] as const,
    ([isOpen, view, deferred]) => {
        if (!isOpen || view !== 'dashboard' || !wideLayout.value || deferred) return;
        if (state.loadingPage || state.error) return;
        const first = sidebarEntries.value[0];
        if (first) first.open();
    },
    { immediate: true }
);

watch(() => [state.view, state.activePluginId, state.activePageId], () => {
    subpage.value = null;
    pageScrolled.value = false;
});

// Navigating removes the control that was clicked. Keep keyboard focus in the
// header rather than letting it fall back to the dialog itself.
const titleEl = ref<HTMLElement | null>(null);
watch(pageTitle, async () => {
    await nextTick();
    requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body && active.getAttribute('role') !== 'dialog') return;
        const back = document.getElementById('dashboard-back-button');
        const target = back?.getClientRects().length ? back : titleEl.value;
        target?.focus({ preventScroll: true });
    });
});

// Theme overrides for Nuxt UI elements
const dashboardModalOverrides = useThemeOverrides({
    component: 'modal',
    context: 'dashboard',
    identifier: 'dashboard.shell',
    isNuxtUI: true,
});

const dashboardModalProps = computed(() => {
    const base = (dashboardModalOverrides.value ?? {}) as Record<string, any>;
    return {
        ...base,
        ...(subpage.value?.backOnEscape ? {
            content: {
                ...base.content,
                onEscapeKeyDown(event: KeyboardEvent) {
                    base.content?.onEscapeKeyDown?.(event);
                    if (event.defaultPrevented) return;
                    event.preventDefault();
                    if (!event.isComposing && !event.repeat) subpage.value?.back();
                },
            },
        } : {}),
        ui: {
            ...(base.ui ?? {}),
            content: [base.ui?.content, 'app-modal--dashboard'].filter(Boolean).join(' '),
        },
    };
});

const landingPageButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'dashboard',
        identifier: 'dashboard.landing-page',
        isNuxtUI: false,
    });
    return overrides.value;
});
</script>

<style scoped>
@layer utilities {
    /* A settings-sized sheet; phones get the full screen from AppModal's workspace size. */
    @media (min-width: 640px) {
        :global(.app-modal--dashboard) {
            max-width: 1040px;
            height: min(760px, calc(100dvh - 2rem));
        }
    }

    /* The dashboard draws its own title bar inside the main column. The hidden
       header still names the dialog through aria-labelledby. */
    :global(.app-modal--dashboard > [data-slot='header']) {
        display: none !important;
    }
}

.dashboard-shell {
    --dashboard-gutter: 32px;
    display: flex;
    height: 100%;
    min-height: 0;
    min-width: 0;
}

.dashboard-sidebar {
    display: none;
    width: 232px;
    flex-shrink: 0;
    flex-direction: column;
    gap: 24px;
    padding: 24px 14px;
    overflow-y: auto;
    /* Themes match this to their icon rail; the default is the rail's surface. */
    background: var(--md-surface);
    border-right: var(--md-border-width, 1px) solid var(--md-border-color);
}

.dashboard-sidebar-brand {
    display: flex;
    align-items: center;
    min-height: 36px;
    padding-inline: 10px;
}

:root:is(.dark, .dark-high-contrast, .dark-medium-contrast) .dashboard-default-logo {
    content: url('/logos/logo-svg-dark.svg');
}

.dashboard-sidebar-nav {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.dashboard-nav-item {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 40px;
    padding: 8px 12px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 15px;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out)),
        color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out));
}

.dashboard-nav-item:hover {
    background: var(--md-surface-hover);
    color: var(--md-on-surface);
}

.dashboard-nav-item[aria-current='page'] {
    background: color-mix(in srgb, var(--md-primary) 10%, transparent);
    color: var(--md-primary);
}

.dashboard-nav-item:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: -2px;
}

.dashboard-nav-item--divided {
    position: relative;
    margin-top: 25px;
}

.dashboard-nav-item--divided::before {
    content: '';
    position: absolute;
    top: -13px;
    inset-inline: 10px;
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.dashboard-main {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    container-type: inline-size;
}

#dashboard-page-header {
    display: flex;
    flex-shrink: 0;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 28px var(--dashboard-gutter) 20px;
}

#dashboard-page-header { box-shadow: inset 0 -1px transparent; }
.dashboard-main:has(.model-picker) #dashboard-page-header.is-scrolled { box-shadow: inset 0 -1px var(--ui-border); }
@media (prefers-reduced-motion: no-preference) {
    #dashboard-page-header { transition: box-shadow 140ms ease-out; }
}

/* Keep the artwork in the existing header so it costs no space in the list. */
#dashboard-page-header.market-header {
    background:
        url('../../assets/marketplace-facets.svg') right 32px center / min(48%, 312px) auto no-repeat,
        linear-gradient(178deg, light-dark(#c4e7f97a, #298ed529), transparent 96%),
        radial-gradient(ellipse at 88% 16%, light-dark(#c4f8ee8a, #238c8821), transparent 66%);
}
@container (min-width: 560px) {
    .market-header .dashboard-header-text { justify-content: center; }
}
.market-header .dashboard-shell-title {
    font-weight: 700;
    font-size: clamp(27px, 5cqi, 36px);
    letter-spacing: -.045em;
}
.market-header .dashboard-close-button { border-radius: 50%; }
@container (max-width: 480px) {
    #dashboard-page-header.market-header {
        background-position: right 12px bottom, center, center;
        background-size: min(45%, 180px) auto, cover, cover;
    }
}
@container (max-width: 346px) {
    #dashboard-page-header.market-header {
        background-size: 34% auto, cover, cover;
    }
}

.dashboard-header-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    /* Keep desktop titles aligned when the sidebar replaces the home link. */
    justify-content: flex-end;
    min-height: calc(32px + 6px + 30px * 1.15);
    gap: 6px;
    min-width: 0;
}

/* Let the title row span the header beneath the close button. */
#dashboard-page-header.dashboard-page-header--template {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
}

.dashboard-page-header--template > * {
    grid-area: 1 / 1;
}

.dashboard-page-header--template .dashboard-close-button {
    justify-self: end;
    align-self: start;
    z-index: 1;
}

.dashboard-title-row {
    min-width: 0;
}

.dashboard-page-header--template .dashboard-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 16px;
    width: 100%;
}

.dashboard-template-header {
    min-width: 0;
    margin-inline-start: auto;
}

.dashboard-template-header:empty {
    display: none;
}

/* A plain button: themes style every UButton with borders and fills. The
   negative margin puts the chevron on the title's edge, and the cap gives that
   back so the label never clips. */
.dashboard-back-button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: calc(100% + 4px);
    min-height: 32px;
    margin-inline-start: -4px;
    padding: 4px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out)),
        color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, var(--ease-out));
}

.dashboard-back-button:hover {
    background: var(--md-surface-hover);
    color: var(--md-on-surface);
}

.dashboard-back-button:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 1px;
}

.dashboard-shell-title {
    color: var(--md-on-surface);
    font-size: 30px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.15;
    overflow-wrap: anywhere;
    outline: none;
}

.dashboard-shell-title--template {
    color: color-mix(in srgb, var(--md-on-surface) 94%, var(--md-surface));
    letter-spacing: -0.025em;
}

.dashboard-close-button {
    flex-shrink: 0;
    margin-inline-end: -8px;
}

.dashboard-page-header--compact .dashboard-header-text {
    min-height: auto;
}

.dashboard-page-header--compact .dashboard-shell-title {
    font-size: 22px;
}

.dashboard-close-button--compact {
    width: 32px;
    height: 32px;
    justify-content: center;
    border-radius: 999px;
}

.dashboard-close-button--compact :deep([data-slot='leadingIcon']) {
    width: 16px;
    height: 16px;
}

.dashboard-error {
    margin: 0 var(--dashboard-gutter) 12px;
    padding: 8px 12px;
    border: var(--md-border-width) solid var(--md-error);
    border-radius: var(--md-border-radius);
    background: var(--md-error-container);
    color: var(--md-on-error-container);
    font-size: 12px;
}

.dashboard-main-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 4px var(--dashboard-gutter) max(32px, env(safe-area-inset-bottom));
}

.dashboard-page-scroll {
    scrollbar-gutter: stable;
    padding-bottom: env(safe-area-inset-bottom);
}

#dashboard-plugin-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
}

@container (min-width: 560px) {
    #dashboard-plugin-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
    }
}

/* One column reads as a grouped list, like the settings rows. */
@container (max-width: 559px) {
    #dashboard-plugin-grid {
        gap: 0;
        overflow: hidden;
        border: var(--md-border-width) solid var(--md-border-color);
        border-radius: var(--md-border-radius-large, var(--md-border-radius));
    }

    #dashboard-plugin-grid > .dashboard-plugin-icon-button {
        position: relative;
        border: 0 !important;
        border-radius: 0 !important;
        outline-offset: -2px;
    }

    #dashboard-plugin-grid :deep(.dashboard-plugin-chevron) {
        display: block;
    }

    #dashboard-plugin-grid > .dashboard-plugin-icon-button + .dashboard-plugin-icon-button::before {
        content: '';
        position: absolute;
        top: 0;
        left: 60px;
        right: 20px;
        border-top: var(--md-border-width, 1px) solid var(--md-border-color);
    }
}

@media (min-width: 768px) {
    .dashboard-sidebar {
        display: flex;
    }

    .dashboard-back-button--home {
        display: none;
    }
}

@media (max-width: 767px), (pointer: coarse) {
    /* Reserve the same zoom-adjusted touch row on the home and detail screens.
       Let the title size its own row, including wrapped or themed headings. */
    .dashboard-header-text {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: minmax(var(--app-modal-touch-size), auto) auto;
        justify-items: start;
        min-height: 0;
    }

    .dashboard-title-row {
        grid-row: 2;
    }

    /* Keep the header and scroll surface still. Only the incoming content
       fades in, so two lists of text never overlap on slow frames. */
    .or3-view-stack > .or3-reveal-leave-active {
        visibility: hidden;
        transition: none;
    }

    .or3-view-stack > .or3-reveal-enter-active {
        transition: none;
        translate: none;
        opacity: 1;
    }

    @media (prefers-reduced-motion: no-preference) {
        html:not([data-motion-resolved='reduced']) .or3-view-stack > .or3-reveal-enter-active {
            animation: dashboard-arrive clamp(140ms, var(--app-motion-duration-fast, 150ms), 180ms) ease-out both;
        }
    }
}

@keyframes dashboard-arrive {
    from { opacity: 0.3; }
    to { opacity: 1; }
}

@media (max-width: 639px), (max-height: 500px) {
    .dashboard-shell {
        --dashboard-gutter: 16px;
    }

    #dashboard-page-header {
        padding-top: 12px;
        padding-bottom: 16px;
    }

    .dashboard-shell-title {
        font-size: 26px;
    }
}
</style>
