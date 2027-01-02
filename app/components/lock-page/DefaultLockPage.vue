<template>
    <div class="space-y-6">
        <UAlert
            v-if="accessReason === 'invite-required'"
            color="warning"
            variant="soft"
            title="Invitation required"
            description="New accounts need an invitation to this server. Open the invite link for this email address, ask the administrator for one, or switch to an existing account."
        />

        <UAlert
            v-if="accessReason === 'session-error'"
            color="error"
            variant="soft"
            title="We couldn't check your session"
            :description="errorDescription"
        />

        <UAlert
            v-if="accessReason === 'forbidden'"
            color="warning"
            variant="soft"
            title="Workspace access unavailable"
            description="You're signed in, but this account doesn't have permission to open a workspace. Switch accounts below or ask your administrator for access."
        />

        <!-- Auth surface. The lock page mounts this on the client only, where
             provider auth UI adapters register. -->
        <div class="or3-view-stack">
            <Transition name="or3-reveal" @before-leave="makeLeavingInert">
                <!-- Provider authentication can succeed while OR3 registration
                     rejects the identity. Keep account switching reachable. -->
                <div v-if="authUiComponent" class="space-y-3">
                    <component :is="authUiComponent" />
                    <UButton
                        v-if="showRetry"
                        block
                        size="lg"
                        color="neutral"
                        variant="outline"
                        :icon="refreshIcon"
                        @click="retrySessionCheck"
                    >
                        {{ accessReason === 'session-error' ? 'Try again' : 'Retry' }}
                    </UButton>
                </div>

                <div v-else class="space-y-3">
                    <UAlert
                        color="warning"
                        variant="soft"
                        title="Auth unavailable"
                        description="Sign-in is unavailable. Ask your administrator for help."
                    />
                    <UButton
                        v-if="showRetry"
                        block
                        size="lg"
                        color="neutral"
                        variant="outline"
                        :icon="refreshIcon"
                        @click="retrySessionCheck"
                    >
                        Retry session check
                    </UButton>
                </div>

            </Transition>
        </div>

        <!-- Redirect hint -->
        <p
            v-if="requestedPath && accessReason !== 'forbidden' && accessReason !== 'invite-required'"
            class="text-xs text-(--md-on-surface-variant)/60 break-all"
        >
            Redirecting to <span class="font-mono">{{ requestedPath }}</span> after sign-in
        </p>

        <!-- Footer -->
        <div
            v-if="termsUrl || privacyUrl"
            class="text-xs text-(--md-on-surface-variant)/50 space-x-3"
        >
            <a v-if="termsUrl" :href="termsUrl" class="hover:text-(--md-primary) transition-colors">Terms</a>
            <span v-if="termsUrl && privacyUrl">·</span>
            <a v-if="privacyUrl" :href="privacyUrl" class="hover:text-(--md-primary) transition-colors">Privacy</a>
        </div>
    </div>
</template>

<script setup lang="ts">
import { makeLeavingInert } from '~/utils/motion';
import { computed } from 'vue';
import { useRoute, useRuntimeConfig } from '#imports';
import { resolveAuthUiAdapter } from '~/core/auth-ui/registry';
import {
    resolvePostAuthRedirectTarget,
    useLockPageRuntimeConfig,
} from '~/core/lock-page/runtime';

const props = withDefaults(defineProps<{
    accessReason?: string;
    errorMessage?: string;
}>(), {
    accessReason: 'unauthenticated',
    errorMessage: undefined,
});

const route = useRoute();
const runtimeConfig = useRuntimeConfig();
const lockPageConfig = useLockPageRuntimeConfig();

const refreshIcon = 'i-heroicons-arrow-path';

const authProviderId = computed(() => lockPageConfig.authProvider);
const authUiComponent = computed(
    () => resolveAuthUiAdapter(authProviderId.value)?.component ?? null
);
const requestedPath = computed(() => {
    const target = resolvePostAuthRedirectTarget(
        route.query.next,
        lockPageConfig.route
    );
    return target === '/' ? null : target;
});
const termsUrl = computed(() => runtimeConfig.public?.legal?.termsUrl || null);
const privacyUrl = computed(() => runtimeConfig.public?.legal?.privacyUrl || null);
const errorDescription = computed(() => {
    return props.errorMessage || 'The server could not verify your session right now. Try again in a moment.';
});
const showRetry = computed(
    () => props.accessReason === 'session-error' || props.accessReason === 'forbidden'
);

function retrySessionCheck(): void {
    if (typeof window !== 'undefined') {
        window.location.reload();
    }
}
</script>
