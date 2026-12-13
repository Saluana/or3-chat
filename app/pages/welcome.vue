<template>
    <!-- Adapter registration is client-only, including custom full-page adapters. -->
    <ClientOnly>
        <component
            :is="lockPageComponent"
            v-if="customAdapterOwnsPage"
            :access-reason="access.reason === 'session-rate-limited' ? 'session-error' : access.reason"
            :error-message="access.errorMessage"
        />
        <LockPageShell v-else>
            <div class="or3-view-stack">
                <Transition name="or3-reveal" appear @before-leave="makeLeavingInert">
                    <component
                        :is="lockPageComponent"
                        :access-reason="access.reason === 'session-rate-limited' ? 'session-error' : access.reason"
                        :error-message="access.errorMessage"
                    />
                </Transition>
            </div>
        </LockPageShell>
        <template #fallback>
            <LockPageShell />
        </template>
    </ClientOnly>
</template>

<script setup lang="ts">
definePageMeta({
    // A draft fragment is consumed by the chat shell, never a scroll target.
    scrollToTop: to => !to.hash.startsWith('#or3-draft-'),
    layout: false,
});

import { computed } from 'vue';
import { makeLeavingInert } from '~/utils/motion';
import { navigateTo, useRoute, useRouter } from '#imports';
import DefaultLockPage from '~/components/lock-page/DefaultLockPage.vue';
import LockPageShell from '~/components/lock-page/LockPageShell.vue';
import { resolveLockPageAccess } from '~/core/lock-page/access';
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
const requestedDestination = resolvePostAuthRedirectTarget(route.query.next, lockPageConfig.route);
const requireSignIn = router.resolve(requestedDestination).meta.lockPageSignInRequired === true;
const access = await resolveLockPageAccess(requireSignIn);
const showAccessNotice = access.reason === 'session-error' || access.reason === 'session-rate-limited' || access.reason === 'forbidden';

if (access.allowed) {
    const next = Array.isArray(route.query.next) ? route.query.next[0] : route.query.next;
    // Browsers retain the original fragment across the server's redirect, but
    // fragments never reach SSR and therefore aren't included in its `next`.
    const destination = typeof next === 'string' && !next.includes('#')
        ? `${next}${route.hash}`
        : next;
    await navigateTo(
        resolvePostAuthRedirectTarget(destination, lockPageConfig.route),
        { replace: true }
    );
}

const customAdapterOwnsPage = computed(
    () =>
        !showAccessNotice &&
        lockPageConfig.adapter.toLowerCase() !== 'default' &&
        resolveLockPageAdapter(lockPageConfig.adapter) !== null
);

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
