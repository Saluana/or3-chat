<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { resolveAuthUiAdapter } from '~/core/auth-ui/registry';
import { directory, DirectoryError } from '~/features/remote-access/directory';
import { remoteLabel, workspaceSite, type ApprovalPreview, type ApprovalResult } from '~~/shared/remote-access/hosted';

// Welcome must require sign-in even if guests are allowed. Save the fragment
// here before redirecting so the request never appears in a sign-in URL.
definePageMeta({ layout: false, lockPageSignInRequired: true });
useHead({ meta: [{ name: 'referrer', content: 'no-referrer' }] });
const session = useSessionContext({ autoLoad: false });
const account = computed(() => session.data.value?.session?.user);
const request = ref<ApprovalPreview>();
const problem = ref('');
const status = ref(0);
const switching = ref(false);
const config = useRuntimeConfig().public;
const accountUi = computed(() => resolveAuthUiAdapter(String(config.authProvider ?? 'clerk'))?.component);
const busy = ref(true);
const done = ref(false);
const laptop = useIcon('glyph.laptop');
const back = useIcon('ui.arrow.left');
const pose = computed(() => {
    if (problem.value || !request.value) return;
    if (done.value) return 'connected';
    return request.value.kind === 'mac' ? 'enable' : 'pair';
});
const saved = 'or3:remote:approval';
let requestId = '';
let approvedBy = '';

function failure(error: unknown) {
    status.value = error instanceof DirectoryError ? error.status : 0;
    problem.value = status.value === 402 ? 'Remote access requires a paid OR3 account.'
        : status.value === 423 ? 'Remote access is suspended for this account. Contact OR3 support.'
        : status.value === 403 ? 'Check the account connected to this Mac. If the request expired, start again on the Mac.'
        : status.value === 409 ? 'Disconnect the previous Mac before connecting a new one.'
        : status.value === 401 ? 'Sign in to continue.'
        : status.value === 404 || status.value === 410 ? 'This request expired. Start again on your Mac.'
        : 'Couldn’t connect. Check your connection and try again.';
}

async function preview() {
    busy.value = true;
    problem.value = '';
    switching.value = false;
    request.value = undefined;
    try {
        if (!account.value || status.value) await session.refresh({ dedupe: 'defer' });
        if (!account.value?.id) {
            location.replace('/welcome?next=' + encodeURIComponent('/remote-access/authorize'));
            return;
        }
        approvedBy = account.value.id;
        request.value = await directory<ApprovalPreview>('request?id=' + encodeURIComponent(requestId), undefined, undefined, approvedBy);
    } catch (error) { failure(error); }
    finally { busy.value = false; }
}

onMounted(() => {
    try {
        const params = new URLSearchParams(location.hash.slice(1));
        history.replaceState(history.state, '', location.pathname);
        requestId = params.get('request') ?? params.get('device') ?? sessionStorage.getItem(saved) ?? '';
        if (!/^[a-zA-Z0-9_-]{16,128}$/.test(requestId)) throw new DirectoryError(410);
        sessionStorage.setItem(saved, requestId);
        void preview();
    } catch (error) { failure(error); busy.value = false; }
});

function clearRequest() {
    if (sessionStorage.getItem(saved) === requestId) sessionStorage.removeItem(saved);
}

async function approve() {
    if (!request.value || busy.value) return;
    busy.value = true;
    try {
        if (!approvedBy || approvedBy !== account.value?.id) throw new DirectoryError(403);
        const result = await directory<ApprovalResult>('approve', { requestId }, undefined, approvedBy);
        clearRequest();
        if (request.value.kind === 'device') {
            const destination = new URL(result.returnUrl ?? '');
            const approval = new URLSearchParams(destination.hash.slice(1)).get('approval') ?? '';
            if (!/^[a-zA-Z0-9_-]{43}$/.test(approval) || destination.origin !== request.value.origin ||
                !remoteLabel(destination.hostname, workspaceSite(location.origin))
                || destination.username || destination.password || destination.pathname !== '/'
                || destination.search || destination.hash !== '#device=' + requestId + '&approval=' + approval) throw new DirectoryError(400);
            location.replace(destination.href);
        } else done.value = true;
    } catch (error) { failure(error); }
    finally { busy.value = false; }
}
</script>

<template>
    <PlainCard :pose="pose" :busy="busy">
        <template v-if="problem">
            <h1>Remote access</h1>
            <p role="alert">{{ problem }}</p>
            <p v-if="account?.email" class="text-sm break-all">{{ account.email }}</p>
            <UButton v-if="status === 402" block to="/billing" target="_blank">View plans</UButton>
            <UButton v-if="status === 409" block to="/remote-access/manage" target="_blank">Manage connected Mac</UButton>
            <template v-if="accountUi && [402, 403, 409, 423].includes(status)">
                <component v-if="switching" :is="accountUi" layout="more-sheet" />
                <UButton v-else block color="neutral" variant="outline" @click="switching = true">Use another account</UButton>
            </template>
            <UButton v-if="requestId && ![404, 410, 423].includes(status)" block :color="[402, 409].includes(status) ? 'neutral' : 'primary'"
                :variant="[402, 409].includes(status) ? 'outline' : 'solid'" @click="preview">{{ status === 401 ? 'Sign in' : 'Try again' }}</UButton>
        </template>
        <template v-else-if="done">
            <h1>Remote access approved</h1>
            <p role="status">Return to OR3 on your Mac to finish connecting and pair a device.</p>
        </template>
        <template v-else-if="request">
            <h1>{{ request.kind === 'mac' ? 'Enable remote access?' : 'Connect this device?' }}</h1>
            <p v-if="account?.email || account?.displayName" class="access-account">
                {{ account.email || account.displayName }}
            </p>
            <p v-if="request.kind === 'mac'">Only continue if you started this on your Mac. Only devices you approve can open your chats.</p>
            <template v-else>
                <div class="flex items-center gap-3 font-medium">
                    <UIcon :name="laptop" class="size-5 shrink-0" aria-hidden="true" />
                    <span>{{ request.origin.replace(/^https:\/\//, '') }}</span>
                </div>
                <p>You’ll check a code on your Mac.</p>
            </template>
            <UButton block class="access-action" size="touch" :loading="busy" @click="approve">
                {{ request.kind === 'mac' ? 'Enable remote access' : 'Continue' }}
            </UButton>
        </template>
        <p v-else role="status">Checking your account…</p>
        <UButton v-if="!busy" block color="neutral" :variant="done ? 'outline' : 'ghost'"
            :class="done ? 'access-action' : 'access-secondary'" :icon="done ? back : undefined"
            to="/" @click="clearRequest">{{ done || problem ? 'Back to OR3' : 'Cancel' }}</UButton>
    </PlainCard>
</template>
