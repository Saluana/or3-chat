<template>
    <PlainCard :icon="step === 'checked' ? checkIcon : step === 'stopped' ? warningIcon : keyIcon" :busy="sending || step === 'loading'">
        <form v-if="step === 'code'" class="consent" @submit.prevent="send">
            <h1 class="consent__title">Connect an agent to OR3</h1>
            <p>You’re signed in as <b>{{ account }}</b>, in <b>{{ workspace }}</b>.</p>
            <p>The agent gets one private chat with you. It can’t see anything else.</p>
            <label class="consent__field">
                <span>Code from OR3</span>
                <UInput v-model="code" autofocus required autocomplete="off" autocapitalize="characters" spellcheck="false"
                    size="lg" class="w-full" :aria-invalid="!!error" :aria-describedby="error ? 'consent-error' : undefined" />
            </label>
            <p v-if="error" id="consent-error" role="alert" class="text-error">{{ error }}</p>
            <UButton type="submit" block size="touch" color="primary" :loading="sending" :disabled="!code.trim() || sending">Continue</UButton>
        </form>
        <div v-else-if="step === 'checked' && answer" class="consent" role="status">
            <h1 class="consent__title">Remember this</h1>
            <p class="consent__challenge">{{ inHalves(answer.challenge, ' ') }}</p>
            <p>OR3 shows the same number when you go back. If it does, <b>{{ answer.name }}</b> is really yours.</p>
            <UButton block size="touch" color="primary" @click="leave">Continue</UButton>
        </div>
        <p v-else-if="step === 'loading'" role="status">Loading…</p>
        <template v-else>
            <p role="status" class="text-base leading-6 text-balance">{{ stopped }}</p>
            <UButton block size="touch" color="neutral" variant="outline" @click="onward">
                {{ signedOut ? 'Sign in' : 'Open OR3' }}
            </UButton>
        </template>
    </PlainCard>
</template>

<script setup lang="ts">
/** Opened by the agent's own service while it signs in to OR3. The person says which invitation it is for. */
import PlainCard from '~/components/desktop/PlainCard.vue';
import { failureText, inHalves, readFailure } from '~/composables/agents/cloud/cloudAgents';
import { CLOUD_WRITE_HEADERS } from '~/composables/agents/cloud/useCloudAgents';
import { useSessionContext } from '~/composables/auth/useSessionContext';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });

const AGAIN = 'Go back to OR3, get a new code, and connect again from the agent’s app.';
const keyIcon = useIcon('ui.lock');
const checkIcon = useIcon('ui.check');
const warningIcon = useIcon('ui.warning');
const route = useRoute();
const uid = computed(() => typeof route.query.uid === 'string' ? route.query.uid : '');
const { data: session } = useSessionContext();
const account = computed(() => session.value?.session?.user?.email ?? session.value?.session?.user?.displayName ?? 'your account');
const workspace = computed(() => session.value?.session?.workspace?.name ?? 'your workspace');

const code = ref('');
const sending = ref(false);
const error = ref('');
const answer = ref<{ challenge: string; name: string; redirect: string }>();
const stopped = ref(uid.value ? '' : `This page has nothing to connect. ${AGAIN}`);
const signedOut = ref(false);
/** What is typed before the page is awake would be lost. */
const awake = ref(false);
onMounted(() => { awake.value = true; });
const step = computed(() => stopped.value ? 'stopped' : answer.value ? 'checked' : awake.value ? 'code' : 'loading');

async function send() {
    if (sending.value || !code.value.trim()) return;
    sending.value = true;
    error.value = '';
    try {
        answer.value = await $fetch<{ challenge: string; name: string; redirect: string }>('/api/agents/cloud/consent', {
            method: 'POST', headers: CLOUD_WRITE_HEADERS, body: { uid: uid.value, code: code.value.trim() }, retry: 0, timeout: 20_000,
        });
    } catch (reason) {
        const failure = readFailure(reason);
        signedOut.value = failure.status === 401;
        if (signedOut.value) stopped.value = 'Sign in to connect your agent.';
        else if (failure.code === 'expired' || failure.code === 'missing') stopped.value = `This took too long. ${AGAIN}`;
        else error.value = failureText(reason, { invalid: 'That code isn’t right. Check it in OR3 and try again.' });
    } finally {
        sending.value = false;
    }
}
const onward = () => navigateTo(signedOut.value ? { path: '/welcome', query: { next: route.fullPath } } : '/chat');
/** Back to the agent's service, where its sign-in finishes. */
const leave = () => window.location.assign(answer.value!.redirect);
</script>

<style scoped>
.consent { display: flex; width: 100%; flex-direction: column; gap: 1rem; font-size: 0.9375rem; line-height: 1.5; }
.consent p { margin: 0; overflow-wrap: anywhere; }
.consent b { font-weight: 600; }
.consent__title { margin: 0; font-size: 1.25rem; font-weight: 600; line-height: 1.3; }
.consent__field { display: flex; flex-direction: column; gap: 0.25rem; text-align: start; }
.consent__field span { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.consent__challenge { font-size: 2rem; font-weight: 600; line-height: 1.2; letter-spacing: 0.08em; font-variant-numeric: tabular-nums; }
</style>
