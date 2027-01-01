<template>
    <!-- The shell handles local owner sign-in and opens the browser for other servers. -->
    <LockPageShell v-if="macSignIn">
        <div class="space-y-3">
            <UButton block size="touch" color="primary" data-mac-sign-in @click="macSignIn">{{ managedLocal ? 'Sign in as owner' : 'Sign in with your browser' }}</UButton>
            <UButton block size="touch" color="neutral" variant="ghost" @click="macSignIn = undefined">{{ managedLocal ? 'Sign in with password' : 'Sign in here instead' }}</UButton>
        </div>
    </LockPageShell>
    <!-- A custom full-page adapter registers on the client only, so the server
         cannot render it. -->
    <ClientOnly v-else-if="customAdapterConfigured">
        <component
            :is="lockPageComponent"
            v-if="customAdapterOwnsPage"
            :access-reason="accessReason"
            :error-message="access.errorMessage"
        />
        <LockPageShell v-else>
            <div class="or3-view-stack">
                <Transition name="or3-reveal" appear @before-leave="makeLeavingInert">
                    <component
                        :is="lockPageComponent"
                        :access-reason="accessReason"
                        :error-message="access.errorMessage"
                    />
                </Transition>
            </div>
        </LockPageShell>
        <template #fallback>
            <LockPageShell />
        </template>
    </ClientOnly>
    <!-- The server renders the page around the form. The provider form
         registers on the client and replaces the placeholder once mounted. -->
    <LockPageShell v-else>
        <!-- Basic Auth's form is rendered by the server and swaps in place for
             the provider's identical form, keeping the visitor's input. -->
        <div v-if="basicAuthLayout" ref="basicAuthHost" class="or3-view-stack">
            <component
                :is="lockPageComponent"
                v-if="basicAuthReady"
                :access-reason="accessReason"
                :error-message="access.errorMessage"
            />
            <BasicAuthSsrForm v-else ref="basicAuthSsrForm" />
        </div>
        <div v-else class="or3-view-stack">
            <Transition name="or3-reveal" @before-leave="makeLeavingInert">
                <component
                    :is="lockPageComponent"
                    v-if="mounted"
                    :access-reason="accessReason"
                    :error-message="access.errorMessage"
                />
                <!-- Shaped like a provider's sign-in surface (a full-width
                     button over one line of help text), so the shell does not
                     re-center when the form replaces it. -->
                <div v-else role="status" class="or3-loading-delay space-y-3">
                    <span class="sr-only">Loading sign-in options…</span>
                    <div class="h-10 animate-pulse rounded-(--md-border-radius-small) bg-(--md-surface-variant)" aria-hidden="true" />
                    <div class="flex h-5 items-center justify-center" aria-hidden="true">
                        <div class="h-3 w-4/5 animate-pulse rounded bg-(--md-surface-variant)" />
                    </div>
                </div>
            </Transition>
        </div>
    </LockPageShell>
</template>

<script setup lang="ts">
definePageMeta({
    // A draft fragment is consumed by the chat shell, never a scroll target.
    scrollToTop: to => !to.hash.startsWith('#or3-draft-'),
    layout: false,
});

import { computed, onMounted, shallowRef, useTemplateRef, watch } from 'vue';
import { findThisMac } from '../../packages/agent-link/src/providers/this-mac/device';
import { makeLeavingInert } from '~/utils/motion';
import { navigateTo, useRoute, useRouter } from '#imports';
import BasicAuthSsrForm from '~/components/lock-page/BasicAuthSsrForm.vue';
import { type BasicAuthSsrFormApi, useBasicAuthHandoff } from '~/components/lock-page/basic-auth-handoff';
import DefaultLockPage from '~/components/lock-page/DefaultLockPage.vue';
import LockPageShell from '~/components/lock-page/LockPageShell.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { evaluateCachedLockPageAccess, resolveLockPageAccess } from '~/core/lock-page/access';
import {
    resolveLockPageAdapter,
    resolveRuntimeLockPageComponent,
} from '~/core/lock-page/registry';
import {
    resolvePostAuthRedirectTarget,
    useLockPageRuntimeConfig,
} from '~/core/lock-page/runtime';

const route = useRoute();
const lockPageConfig = useLockPageRuntimeConfig();
const router = useRouter();
// Register before the first await. The form replaces its placeholder once mounted.
const mounted = shallowRef(false);
/** Only in the Mac app, and only when this server supports it. */
const macSignIn = shallowRef<() => void>();
const managedLocal = shallowRef(false);
onMounted(() => {
    mounted.value = true;
    if (!access.allowed && !showAccessNotice) {
        const mac = findThisMac(window);
        managedLocal.value = mac?.managedLocal === true;
        macSignIn.value = mac?.signIn;
    }
});
const basicAuthHost = useTemplateRef<HTMLElement>('basicAuthHost');
const basicAuthSsrForm = useTemplateRef<BasicAuthSsrFormApi | null>('basicAuthSsrForm');
const requestedDestination = resolvePostAuthRedirectTarget(route.query.next, lockPageConfig.route);
const requireSignIn = router.resolve(requestedDestination).meta.lockPageSignInRequired === true;
const access = await resolveLockPageAccess(requireSignIn);
const showAccessNotice = access.reason === 'session-error' || access.reason === 'session-rate-limited' ||
    access.reason === 'forbidden' || access.reason === 'invite-required';

function continueToDestination() {
    const next = Array.isArray(route.query.next) ? route.query.next[0] : route.query.next;
    // Browsers retain the original fragment across the server's redirect, but
    // fragments never reach SSR and therefore aren't included in its `next`.
    const destination = typeof next === 'string' && !next.includes('#')
        ? `${next}${route.hash}`
        : next;
    return navigateTo(
        resolvePostAuthRedirectTarget(destination, lockPageConfig.route),
        { replace: true }
    );
}

if (access.allowed) {
    await continueToDestination();
} else if (import.meta.client && access.reason === 'unauthenticated') {
    // The first render reuses the server's check. If background validation
    // then restores a provider session, continue as a fresh check would have.
    const sessionData = useSessionContext({ autoLoad: false }).data;
    const stop = watch(sessionData, (payload) => {
        if (!payload?.session?.authenticated || router.currentRoute.value.path !== lockPageConfig.route) return;
        const restored = evaluateCachedLockPageAccess(requireSignIn);
        if (restored.allowed && restored.reason === 'authenticated') {
            stop();
            void continueToDestination();
        }
    });
}

const accessReason = access.reason === 'session-rate-limited' ? 'session-error' : access.reason;
// Decided from configuration alone, so the server and the client agree.
const customAdapterConfigured = !showAccessNotice && lockPageConfig.adapter.toLowerCase() !== 'default';
const customAdapterOwnsPage = computed(
    () => customAdapterConfigured && resolveLockPageAdapter(lockPageConfig.adapter) !== null
);

// Decided from configuration alone, so the server and the client agree.
const basicAuthLayout = !customAdapterConfigured && !showAccessNotice &&
    lockPageConfig.authProvider.toLowerCase() === 'basic-auth';
// Provider plugins register before the app mounts, so once mounted the
// provider form is either available or never will be. Without it the generic
// page explains that sign-in is unavailable instead of leaving a form that
// cannot act. The server-rendered form holds the swap while the visitor is
// typing in it, and its state, including a queued action, carries over once.
const basicAuthReady = import.meta.client && basicAuthLayout
    ? useBasicAuthHandoff({ mounted, form: basicAuthSsrForm, host: basicAuthHost })
    : mounted;

const lockPageComponent = computed(() =>
    showAccessNotice
        ? DefaultLockPage
        : resolveRuntimeLockPageComponent({
              adapterId: lockPageConfig.adapter,
              authProviderId: lockPageConfig.authProvider,
              fallback: DefaultLockPage,
          })
);
</script>
