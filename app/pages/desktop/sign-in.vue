<template>
    <PlainCard :icon="state === 'done' ? checkIcon : state === 'busy' ? loadingIcon : state === 'ask' ? macIcon : warningIcon" :busy="state === 'busy'">
        <p role="status" aria-live="polite" class="text-base leading-6 text-balance">{{ sentence }}</p>
        <p v-if="state === 'ask' && account" data-account class="text-sm leading-5 break-all text-[var(--md-on-surface-variant)]">
            Signed in as {{ account }}
        </p>
        <UButton v-if="action" block size="touch" :color="state === 'ask' ? 'primary' : 'neutral'"
            :variant="state === 'ask' ? 'solid' : 'outline'" @click="action.run">
            {{ action.label }}
        </UButton>
    </PlainCard>
</template>

<script setup lang="ts">
/**
 * The Mac app opens this page in the person's normal browser. Nothing happens until they press the
 * button, so another site can't sign their app in without them seeing it. The code goes straight to the
 * app, which alone holds the secret that makes it worth anything.
 */
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';

definePageMeta({
    layout: false,
    lockPageProtected: true,
    lockPageSignInRequired: true,
});

const checkIcon = useIcon('ui.check');
const loadingIcon = useIcon('ui.loading');
const warningIcon = useIcon('ui.warning');
const macIcon = 'pixelarticons:device-laptop';

const route = useRoute();
const config = useRuntimeConfig();
const one = (value: unknown) => typeof value === 'string' && /^[\w-]{43}$/.test(value) ? value : '';
const challenge = one(route.query.challenge);
const appState = one(route.query.state);

const SENTENCES = {
    ask: `Open ${config.public.branding.appName || 'OR3'} on this Mac with this account?`,
    busy: 'Opening OR3 on your Mac.',
    done: 'You’re signed in on your Mac. You can close this page.',
    missing: 'To sign in on your Mac, choose Sign in in the OR3 app.',
    unsupported: 'This server can’t sign in the Mac app from here yet. Ask whoever runs it to update OR3.',
    busyServer: 'There were too many tries, so wait a minute and try again.',
    failed: 'That didn’t work.',
} as const;
type State = keyof typeof SENTENCES;
const state = ref<State>(!challenge || !appState || config.public.ssrAuthEnabled !== true ? 'missing' : 'ask');
const sentence = computed(() => SENTENCES[state.value]);
const session = useSessionContext();
const account = computed(() => {
    const user = session.data.value?.session?.user;
    return user?.email || user?.displayName || '';
});

async function open() {
    state.value = 'busy';
    try {
        const { code } = await $fetch<{ code: string }>('/api/desktop/grant', {
            method: 'POST', headers: { 'x-or3-desktop-intent': 'sign-in' }, body: { challenge }, retry: 0, timeout: 15_000,
        });
        window.location.href = `or3-mac://signed-in?${new URLSearchParams({ code, state: appState })}`;
        state.value = 'done';
    } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 401) return void navigateTo({ path: '/welcome', query: { next: route.fullPath } });
        state.value = status === 409 ? 'unsupported' : status === 429 || status === 503 ? 'busyServer' : 'failed';
    }
}
const action = computed(() => {
    if (state.value === 'ask') return { label: 'Open OR3 on this Mac', run: open };
    if (state.value === 'failed' || state.value === 'busyServer') return { label: 'Try again', run: open };
    return null;
});
</script>
