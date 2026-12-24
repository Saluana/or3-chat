<template>
    <PlainCard :icon="failed ? warningIcon : loadingIcon" :busy="!failed">
        <p role="status" aria-live="polite" class="text-base leading-6 text-balance">
            {{ failed ? 'Signing in didn’t finish.' : 'Signing in.' }}
        </p>
        <UButton v-if="failed" block size="touch" color="neutral" variant="outline" @click="again">Try again</UButton>
    </PlainCard>
</template>

<script setup lang="ts">
/** Inside the Mac app's window: trades what the browser brought back for this window's own session. */
import PlainCard from '~/components/desktop/PlainCard.vue';
import { resolveAuthUiAdapter } from '~/core/auth-ui/registry';
import { findThisMac } from '../../../packages/agent-link/src/providers/this-mac/device';

definePageMeta({ layout: false });

const loadingIcon = useIcon('ui.loading');
const warningIcon = useIcon('ui.warning');
const config = useRuntimeConfig();
const failed = ref(false);

/** The provider's page code registers a moment after the page opens. */
async function finisher() {
    const id = String(config.public.authProvider);
    for (let tries = 0; tries < 200; tries++) {
        const adapter = resolveAuthUiAdapter(id);
        if (adapter) return adapter.finishAppSignIn;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return undefined;
}
function again() {
    const mac = findThisMac(window);
    if (mac?.signIn) mac.signIn();
    else void navigateTo('/welcome');
}
onMounted(async () => {
    const handed = await findThisMac(window)?.takeSignIn?.().catch(() => null);
    // Reloaded, or opened by hand: there is nothing to finish.
    if (!handed) return void window.location.replace('/');
    try {
        const { ticket } = await $fetch<{ ticket?: string }>('/api/desktop/session', {
            method: 'POST', headers: { 'x-or3-desktop-intent': 'sign-in' }, body: handed, retry: 0, timeout: 20_000,
        });
        if (ticket) {
            const finish = await finisher();
            if (!finish) throw new Error('This provider can’t finish signing in here.');
            await finish(ticket);
        }
        // A whole new page, so nothing from before signing in is left in memory.
        window.location.replace('/');
    } catch {
        failed.value = true;
    }
});
</script>
