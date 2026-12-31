<template>
    <!-- Tooltips open on hover or keyboard focus, not when a dialog hands focus back to its trigger. -->
    <UApp
        :toaster="{ position: 'top-right', ui: { viewport: 'mt-(--or3-safe-top)' } }"
        :tooltip="{ ignoreNonKeyboardFocus: true }"
    >
        <UTheme :props="componentDefaults">
            <!-- Shown by main.css only until mount or a saved tab restores. -->
            <span class="or3-boot-progress" role="progressbar" aria-label="Loading workspace" />
            <ClientOnly><component :is="billingBanner" v-if="billingBanner" /></ClientOnly>
            <!-- Register the PWA web manifest on all pages -->
            <NuxtPwaManifest />
            <ErrorRecovery />
            <RemoteKey v-if="runtimeConfig.public.authProvider === 'mac-remote'" />
            <ClientOnly><LazyDelegatedChatHost v-if="delegationActive" /></ClientOnly>
            <AccountDeletionReceipt v-if="closureReceipt" />
            <FatalErrorBoundary v-else>
                <!-- Use NuxtLayout to avoid warning when layouts/ are present -->
                <NuxtLayout>
                    <NuxtPage :transition="pageTransition" :keepalive="{ max: 3 }" />
                </NuxtLayout>
            </FatalErrorBoundary>
        </UTheme>
    </UApp>
</template>
<script setup lang="ts">
import { useAccountReceipt, recoverAccountReceipt } from '~/utils/account-deletion-receipt';
import { hasDelegatedChatJobs } from '~/utils/chat/delegated-chat-jobs';
import { defineAsyncComponent, resolveComponent, shallowRef, watch } from 'vue';
import { useSelectMenuSearchFocus } from '~/composables/ui/useSelectMenuSearchFocus';

const { suppressAutofocus } = useSelectMenuSearchFocus();
const componentDefaults = computed(() => suppressAutofocus.value
    ? { selectMenu: { searchInput: { autofocus: false } } }
    : undefined);

const closureReceipt = useAccountReceipt();
const AccountDeletionReceipt = defineAsyncComponent(() => import('~/components/dashboard/account/AccountDeletionReceipt.vue'));
onMounted(() => {
    if (runtimeConfig.public.ssrAuthEnabled && !closureReceipt.value) closureReceipt.value = recoverAccountReceipt();
});

const RemoteKey = defineAsyncComponent(() => import('~/features/remote-access/RemoteKey.vue'));
const LazyDelegatedChatHost = defineAsyncComponent(() => import('~/components/chat/DelegatedChatHost.vue'));
const delegationActive = computed(hasDelegatedChatJobs);
// Apply initial theme class to <html> so CSS variables cascade app-wide
const nuxtApp = useNuxtApp();
const runtimeConfig = useRuntimeConfig();
const pageTransition = shallowRef<false | { name: string }>(false);
const router = useRouter();
watch(router.currentRoute, (destination, previous) => {
    const fromSignIn = previous.name === 'welcome' || previous.name === 'admin-login';
    const toSignIn = destination.name === 'welcome' || destination.name === 'admin-login';
    pageTransition.value = (fromSignIn || toSignIn) && destination.name !== previous.name
        ? { name: 'or3-sign-in-page' }
        : false;
}, { flush: 'sync' });

const billingBanner = runtimeConfig.public.hostedBillingEnabled === true
    ? resolveComponent('HostedBillingBanner') : null;
const appName = computed(
    () => runtimeConfig.public?.branding?.appName || 'OR3'
);
const isDark = computed(() =>
    (
        (nuxtApp as any).$theme?.current?.value ||
        (nuxtApp as any).$theme?.get?.() ||
        'light'
    ).startsWith('dark')
);
const themeColor = computed(() => (isDark.value ? '#1A1F24' : '#F1F4FB'));

useHead({
    htmlAttrs: {
        lang: 'en',
    },
    title: appName,
    link: [{ key: 'site-favicon', rel: 'icon', href: runtimeConfig.public.or3.site.faviconUrl || '/favicon.ico' }],
    meta: [
        {
            name: 'description',
            content: runtimeConfig.public.or3.site.description ||
                'Chat with AI models, write documents, and organize your projects in a local-first workspace.',
        },
        // Dynamic browser/UI theme color (Chrome, Android, iOS 15+ Safari)
        { name: 'theme-color', content: themeColor },
        // Enable iOS PWA full-screen and control status bar style
        { name: 'mobile-web-app-capable', content: 'yes' },
        { name: 'apple-mobile-web-app-capable', content: 'yes' },
        {
            name: 'apple-mobile-web-app-status-bar-style',
            content: 'black-translucent',
        },
        // Keep the themed safe area behind the status bar and notch
        {
            name: 'viewport',
            content: 'width=device-width, initial-scale=1, viewport-fit=cover',
        },
    ],
});

// Fire app.init:action:after once after the root app mounts (client-only)
onMounted(() => {
    const g = globalThis as typeof globalThis & {
        __OR3_APP_INIT_FIRED__?: boolean;
    };
    document.documentElement.setAttribute('data-or3-booted', '');
    if (g.__OR3_APP_INIT_FIRED__) return;
    g.__OR3_APP_INIT_FIRED__ = true;
    const hooks = nuxtApp.$hooks;
    if (hooks && typeof hooks.doAction === 'function') {
        hooks.doAction('app.init:action:after', { nuxtApp });
    }
});
</script>
