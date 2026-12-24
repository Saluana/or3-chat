<template>
    <main
        class="min-h-[100dvh] flex items-center justify-center bg-[var(--md-surface)] text-[var(--md-on-surface)] px-4! py-10!"
    >
        <section
            class="w-full max-w-sm flex flex-col items-center gap-4! text-center p-6! sm:p-8! rounded-[var(--md-border-radius)] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)]"
            :aria-busy="state === 'sending'"
        >
            <UIcon
                :name="state === 'ready' ? checkIcon : state === 'sending' ? loadingIcon : warningIcon"
                class="size-7 text-[var(--md-primary)]"
                :class="{ 'animate-spin': state === 'sending' }"
                aria-hidden="true"
            />
            <p role="status" aria-live="polite" class="text-base leading-6 text-balance">{{ sentence }}</p>
            <p v-if="state === 'ready'" data-address class="text-lg font-medium leading-7 break-all select-all">{{ address }}</p>
            <UButton v-if="action" block size="touch" color="neutral" variant="outline" @click="action.run">
                {{ action.label }}
            </UButton>
        </section>
    </main>
</template>

<script setup lang="ts">
import { markLinkOfferSent, readLinkOffer } from '~/utils/agents-link-offer';

definePageMeta({
    layout: false,
    lockPageProtected: true,
    lockPageSignInRequired: true,
});

const SENTENCES = {
    sending: 'Getting this computer ready.',
    ready: 'This computer is ready to link. Open OR3 on your other device.',
    expired: 'This took too long, so choose Link your device on your computer again.',
    missing: 'To link a computer, choose Link your device on it.',
    signedOut: 'Sign in to link this computer.',
    off: 'Agents is turned off on this site.',
    busy: 'There were too many tries, so wait a couple of minutes and try again.',
    failed: 'This computer could not be offered for linking.',
} as const;
type State = keyof typeof SENTENCES;

const checkIcon = useIcon('ui.check');
const loadingIcon = useIcon('ui.loading');
const warningIcon = useIcon('ui.warning');
const config = useRuntimeConfig();
const state = ref<State>('sending');
const sentence = computed(() => SENTENCES[state.value]);
/** This site, as someone would type it on their other device. Only shown in the browser, after mounting. */
const address = computed(() => state.value === 'ready' ? window.location.origin.replace(/^https:\/\//, '') : '');
let expiry: ReturnType<typeof setTimeout> | undefined;

const action = computed(() => {
    if (state.value === 'busy' || state.value === 'failed') return { label: 'Try again', run: send };
    if (state.value === 'signedOut') {
        return { label: 'Sign in', run: () => navigateTo({ path: '/welcome', query: { next: '/agents/link' } }) };
    }
    if (state.value === 'sending' || state.value === 'ready') return null;
    return { label: 'Open OR3', run: () => navigateTo('/') };
});

function expireAt(expiresAt: number) {
    clearTimeout(expiry);
    expiry = setTimeout(() => { state.value = 'expired'; }, Math.max(0, expiresAt - Date.now()));
}

async function send() {
    const stored = readLinkOffer();
    if (stored === 'expired') { state.value = 'expired'; return; }
    // A static build has no server to tell.
    if (!stored || config.public.ssrAuthEnabled !== true) {
        state.value = stored ? 'failed' : 'missing';
        return;
    }
    if (stored.sent) { state.value = 'ready'; expireAt(stored.expiresAt); return; }
    state.value = 'sending';
    try {
        const { expiresAt } = await $fetch<{ expiresAt: number }>('/api/agents/link-offers', {
            method: 'POST',
            headers: { 'x-or3-agents-intent': 'link' },
            body: stored.offer,
            retry: 0,
            timeout: 15_000,
        });
        markLinkOfferSent(expiresAt);
        state.value = 'ready';
        expireAt(expiresAt);
    } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        state.value = status === 410 ? 'expired'
            : status === 401 ? 'signedOut'
            : status === 403 ? 'off'
            : status === 429 ? 'busy'
            : 'failed';
    }
}

onMounted(send);
onBeforeUnmount(() => clearTimeout(expiry));
</script>
