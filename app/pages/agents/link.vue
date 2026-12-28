<template>
    <PlainCard :icon="state === 'ready' ? checkIcon : state === 'sending' ? loadingIcon : notWrong ? computerIcon : warningIcon" :busy="state === 'sending'">
        <p role="status" aria-live="polite" class="text-base leading-6 text-balance">{{ sentence }}</p>
        <template v-if="pairPage">
            <img class="size-44" :src="pairPage.image" :alt="`QR code for ${pairPage.address}`" />
            <p class="text-sm text-balance">Scan with your phone and sign in with the same account. Or open the address below.</p>
        </template>
        <p v-if="state === 'ready'" data-address class="text-lg font-medium leading-7 break-all select-all">{{ address }}</p>
        <p v-if="state === 'ask'" class="text-sm leading-5 text-balance text-[var(--md-on-surface-variant)]">
            Go on only if you just chose Link your device on your own computer.
        </p>
        <UButton v-if="action" block size="touch" :color="state === 'ask' ? 'primary' : 'neutral'"
            :variant="state === 'ask' ? 'solid' : 'outline'" @click="action.run">
            {{ action.label }}
        </UButton>
    </PlainCard>
</template>

<script setup lang="ts">
/**
 * The computer's own browser tells OR3 that the computer is ready. Nothing is sent until the person presses
 * the button, so a link from someone else can't quietly put their computer in front of this person's devices.
 */
import PlainCard from '~/components/desktop/PlainCard.vue';
import { agentPairPage } from '~/utils/agents-pair-page';
import { markLinkOfferSent, readLinkOffer } from '~/utils/agents-link-offer';

definePageMeta({
    layout: false,
    lockPageProtected: true,
    lockPageSignInRequired: true,
});

const SENTENCES = {
    ask: 'Link a device to this computer?',
    sending: 'Getting this computer ready.',
    ready: 'This computer is ready to link. Open OR3 on your other device.',
    expired: 'This link expired. Choose Link your device on your computer again.',
    ended: 'Check Your devices on your Mac. If you see a code, finish linking there.',
    missing: 'To link a computer, choose Link your device on it.',
    signedOut: 'Sign in to link this computer.',
    off: 'Agents is turned off on this site.',
    busy: 'There were too many tries, so wait a couple of minutes and try again.',
    failed: 'This computer could not be offered for linking.',
} as const;
type State = keyof typeof SENTENCES;

const checkIcon = useIcon('ui.check');
const computerIcon = 'pixelarticons:device-laptop';
const loadingIcon = useIcon('ui.loading');
const warningIcon = useIcon('ui.warning');
const config = useRuntimeConfig();
const state = ref<State>('sending');
/** Something to do, rather than something that went wrong. */
const notWrong = computed(() => state.value === 'ask' || state.value === 'missing' || state.value === 'signedOut');
const sentence = computed(() => SENTENCES[state.value]);
/** This site, as someone would type it on their other device. Only shown in the browser, after mounting. */
const pairPage = computed(() => state.value === 'ready' ? agentPairPage(window.location.origin) : undefined);
const address = computed(() => pairPage.value?.address ?? (state.value === 'ready' ? window.location.origin : ''));
let expiry: ReturnType<typeof setTimeout> | undefined;

const action = computed(() => {
    if (state.value === 'ask') return { label: 'Link your device', run: send };
    if (state.value === 'busy' || state.value === 'failed') return { label: 'Try again', run: send };
    if (state.value === 'signedOut') {
        return { label: 'Sign in', run: () => navigateTo({ path: '/welcome', query: { next: '/agents/link' } }) };
    }
    if (state.value === 'sending' || state.value === 'ready') return null;
    return { label: 'Open OR3', run: () => navigateTo('/') };
});

function expireAt(expiresAt: number) {
    clearTimeout(expiry);
    expiry = setTimeout(() => { state.value = state.value === 'ready' ? 'ended' : 'expired'; }, Math.max(0, expiresAt - Date.now()));
}

/** What was kept for this tab, or null after saying what is wrong with it. */
function waiting() {
    const stored = readLinkOffer();
    // A static build has no server to tell.
    if (stored && stored !== 'expired' && stored !== 'ended' && config.public.ssrAuthEnabled === true) return stored;
    state.value = typeof stored === 'string' ? stored : stored ? 'failed' : 'missing';
    return null;
}
function begin() {
    const stored = waiting();
    if (!stored) return;
    state.value = stored.sent ? 'ready' : 'ask';
    expireAt(stored.expiresAt);
}
async function send() {
    if (state.value === 'sending') return;
    const stored = waiting();
    if (!stored || stored.sent) return;
    clearTimeout(expiry);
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

onMounted(begin);
onBeforeUnmount(() => clearTimeout(expiry));
</script>
