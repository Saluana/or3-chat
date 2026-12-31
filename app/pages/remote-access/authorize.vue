<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { directory, DirectoryError } from '~/features/remote-access/directory';
import { remoteSlug, type ApprovalPreview, type ApprovalResult } from '~~/shared/remote-access/hosted';

definePageMeta({ layout: false });
useHead({ meta: [{ name: 'referrer', content: 'no-referrer' }] });
const session = useSessionContext({ autoLoad: false });
const account = computed(() => session.data.value?.session?.user);
const request = ref<ApprovalPreview>();
const problem = ref('');
const busy = ref(true);
const done = ref(false);
const icon = useIcon('ui.shield');
const loading = useIcon('ui.loading');
const saved = 'or3:remote:approval';
let requestId = '';
let approvedBy = '';

function failure(error: unknown) {
    const status = error instanceof DirectoryError ? error.status : 0;
    problem.value = status === 402 ? 'Remote access requires a paid OR3 account.'
        : status === 403 ? 'Check that you’re using the same OR3 account as on the Mac.'
        : status === 401 ? 'Sign in to continue.'
        : status === 404 || status === 410 ? 'This request expired. Start again on your Mac.'
        : 'Couldn’t connect. Start again on your Mac.';
}

onMounted(async () => {
    try {
        // Preserve the pending request through sign-in without sending a fragment to the identity provider.
        const params = new URLSearchParams(location.hash.slice(1));
        requestId = params.get('request') ?? params.get('device') ?? sessionStorage.getItem(saved) ?? '';
        history.replaceState(history.state, '', location.pathname);
        if (!/^[a-zA-Z0-9_-]{16,128}$/.test(requestId)) throw new DirectoryError(410);
        if (!account.value) await session.refresh({ dedupe: 'defer' });
        if (!account.value?.id) {
            sessionStorage.setItem(saved, requestId);
            location.replace('/welcome?next=' + encodeURIComponent('/remote-access/authorize'));
            return;
        }
        approvedBy = account.value.id;
        sessionStorage.removeItem(saved);
        request.value = await directory<ApprovalPreview>('request?id=' + encodeURIComponent(requestId), undefined, undefined, approvedBy);
    } catch (error) { failure(error); }
    finally { busy.value = false; }
});

async function approve() {
    if (!request.value || busy.value) return;
    busy.value = true;
    try {
        if (!approvedBy || approvedBy !== account.value?.id) throw new DirectoryError(403);
        const result = await directory<ApprovalResult>('approve', { requestId }, undefined, approvedBy);
        if (request.value.kind === 'device') {
            const destination = new URL(result.returnUrl ?? '');
            if (destination.origin !== request.value.origin || !remoteSlug(destination.hostname, location.origin)
                || destination.username || destination.password || destination.pathname !== '/'
                || destination.search || destination.hash !== '#device=' + requestId) throw new DirectoryError(400);
            location.replace(destination.href);
        } else done.value = true;
    } catch (error) { failure(error); }
    finally { busy.value = false; }
}
</script>

<template>
    <PlainCard :icon="busy ? loading : icon" :busy="busy">
        <p v-if="problem" role="alert">{{ problem }}</p>
        <p v-else-if="done" role="status">Connected. Return to OR3 on your Mac.</p>
        <template v-else-if="request">
            <h1 class="text-lg font-semibold">{{ request.kind === 'mac' ? 'Enable remote access?' : 'Connect this device?' }}</h1>
            <p class="break-all text-sm">{{ account?.email || account?.displayName }}</p>
            <p v-if="request.kind === 'mac'" class="text-sm">Continue only if you started this on your Mac. Only devices you approve can open your chats.</p>
            <p v-else class="break-words text-sm">You’ll verify a code on the Mac hosting {{ request.origin }}.</p>
            <UButton block size="touch" :loading="busy" @click="approve">{{ request.kind === 'mac' ? 'Enable remote access' : 'Continue' }}</UButton>
        </template>
        <p v-else role="status">Checking your account…</p>
        <UButton v-if="!busy" block color="neutral" variant="ghost" to="/">{{ done || problem ? 'Back to OR3' : 'Cancel' }}</UButton>
    </PlainCard>
</template>
