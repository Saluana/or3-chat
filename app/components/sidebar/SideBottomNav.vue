<template>
    <div
        v-bind="rootAttrs"
        :id="
            (typeof attrs.id === 'string' ? attrs.id : null) ??
            'bottom-nav-root'
        "
        :class="only ? 'flex flex-col items-center' : 'bottomnav-root w-[63.5px] bg-transparent px-1 flex flex-col items-center justify-between'"
    >
        <!-- Visual separator between app navigation and personal section -->
        <div
            v-if="!only"
            class="w-[40px] h-[var(--md-border-width-subtle,var(--md-border-width,1px))] bg-[var(--md-border-color)]/50 my-1 sb-bottom-border"
        />

        <!-- Auth Button (Clerk SSR or OpenRouter) - placed above user info -->
        <component
            :is="sidebarAuthButtonComponent"
            v-if="!only || only === 'connections' || (only === 'account' && !authButtonOverridden)"
            v-bind="only && !authButtonOverridden ? { part: only } : {}"
        />

        <!-- MY INFO (OpenRouter only - hidden in SSR auth mode) -->
        <UPopover
            v-if="!isSsrAuthEnabled && (!only || only === 'info')"
            :content="{
                side: 'right',
            }"
        >
            <UTooltip
                id="tooltip-account-info"
                :delay-duration="0"
                :content="{
                    side: 'right',
                }"
                text="Account"
            >
                <UButton
                    v-bind="infoButtonProps"
                    type="button"
                    aria-label="Account"
                >
                    <template #default>
                        <span class="flex flex-col items-center gap-1 w-full">
                            <UIcon :name="iconUser" class="h-[24px] w-[24px]" />
                        </span>
                    </template>
                </UButton>
            </UTooltip>
            <template #content>
                <div class="or3-action-menu flex flex-col items-start p-1" :class="inMacApp ? 'min-w-[140px] max-w-60' : 'w-[140px]'">
                    <component :is="DesktopAccountItem" v-if="DesktopAccountItem" v-bind="activityButtonProps" />
                    <!-- The Connections menu has both, once OpenRouter is connected. -->
                    <template v-if="!inMacApp">
                        <UButton
                            v-bind="activityButtonProps"
                            @click="navigateToActivity"
                        >
                            <UIcon :name="iconActivity" class="mr-1.5" />
                            Activity
                        </UButton>
                        <UButton
                            v-bind="creditsButtonProps"
                            @click="navigateToCredits"
                        >
                            <UIcon :name="iconCredits" class="mr-1.5" />
                            Credits
                        </UButton>
                    </template>
                </div>
            </template>
        </UPopover>

    </div>
    <component
        v-if="settingsModalActivated"
        :is="modelCatalogModalComponent"
        v-model:showModal="showSettingsModal"
    />
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, ref, shallowRef, useAttrs, watch, type Component } from 'vue';
import { useNuxtApp, useRuntimeConfig } from '#imports';
import { useButtonOverrides } from '~/composables/useTypedThemeOverrides';
import { useIcon } from '~/composables/useIcon';
import { agentClientKind } from '~/composables/agents/agentTransport';
import SidebarAuthButton from '~/components/sidebar/SidebarAuthButton.vue';
import { CORE_APP_COMPONENT_DEFAULTS } from '~/theme/_shared/theme-components-registry';

const iconUser = useIcon('sidebar.user');
const iconActivity = useIcon('sidebar.activity');
const iconCredits = useIcon('sidebar.credits');
const themePlugin = useNuxtApp().$theme;
const modelCatalogModalDefault = defineAsyncComponent(
    () => import('~/components/modal/ModelCatalog.vue')
);
const sidebarAuthButtonComponent = computed(
    () =>
        themePlugin?.activeComponents?.value?.['sidebar-auth-button'] ??
        SidebarAuthButton
);
/**
 * The rail renders the footer in separately movable parts. A theme's own
 * auth button is drawn whole under the connections part.
 */
const props = defineProps<{ only?: 'connections' | 'account' | 'info' }>();
const only = computed(() => props.only);
const authButtonOverridden = computed(() =>
    sidebarAuthButtonComponent.value !== SidebarAuthButton &&
    sidebarAuthButtonComponent.value !== CORE_APP_COMPONENT_DEFAULTS['sidebar-auth-button']);
const modelCatalogModalComponent = computed(
    () =>
        themePlugin?.activeComponents?.value?.['model-catalog-modal'] ??
        modelCatalogModalDefault
);

// Check if SSR auth is enabled via runtime config
const config = useRuntimeConfig();
const isSsrAuthEnabled = computed(() => config.public?.ssrAuthEnabled === true);

/** The Mac app's own chats need no account, so this is where somebody looks for signing in. */
const inMacApp = agentClientKind() === 'desktop';
// Loaded ahead, so the menu opens with it in place and focused first.
const DesktopAccountItem = shallowRef<Component>();
if (inMacApp) void import('~/features/desktop/DesktopAccountItem.vue').then(item => { DesktopAccountItem.value = item.default; });

defineOptions({ inheritAttrs: false });
const showSettingsModal = ref(false);
const settingsModalActivated = ref(false);
watch(showSettingsModal, (open) => {
    if (open) settingsModalActivated.value = true;
});
const attrs = useAttrs();
const rootAttrs = computed(() => {
    return Object.fromEntries(
        Object.entries(attrs).filter(([key]) => key !== 'id')
    ) as Record<string, unknown>;
});

function navButton(action: string, variant: 'soft' | 'ghost' = 'ghost') {
    return useButtonOverrides(
        { component: 'button', context: 'sidebar', identifier: `sidebar.bottom-nav.${action}` },
        { variant, color: 'neutral', block: true }
    );
}
const infoButtonProps = navButton('info', 'soft');
const activityButtonProps = navButton('activity');
const creditsButtonProps = navButton('credits');

function navigateToActivity() {
    window.open('https://openrouter.ai/activity', '_blank');
}

function navigateToCredits() {
    window.open('https://openrouter.ai/settings/credits', '_blank');
}
</script>

<style scoped>
/* Root area background uses configurable bottom nav color */
.bottomnav-root {
    justify-content: flex-start;
    gap: 4px; /* MD3 vertical spacing unit */
    /* Respect device safe areas so the bottom button never collides with OS UI */
    padding-bottom: calc(16px + env(safe-area-inset-bottom));
}
</style>
