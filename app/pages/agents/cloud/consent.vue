<template>
    <PlainCard :icon="step === 'checked' ? checkIcon : step === 'stopped' ? warningIcon : keyIcon">
        <p v-if="returning" role="status">Returning to {{ service }}…</p>
        <form v-else-if="step === 'connect'" class="consent" :aria-busy="sending" @submit.prevent="connect">
            <h1 class="consent__title">Connect {{ service }} to OR3?</h1>
            <p><b>{{ account }}</b> · {{ workspace }}</p>
            <p v-if="grok">Every Bot on your Grok account can read and reply in this new chat, including files you send. Access expires after 30 days without a token refresh.</p>
            <p v-else-if="muse">Muse can read and reply in one new chat, including files you send there. Access expires after 30 days without a token refresh. Keep the connector private.</p>
            <p v-else>ChatGPT can read and reply in one new chat. Other Dots and chats with access to this plugin can use it too. Keep the plugin private.</p>
            <label class="consent__field">
                <span>Name in OR3</span>
                <UInput v-model="name" required maxlength="80" autocomplete="off" size="lg" class="w-full" :disabled="sending" />
            </label>
            <p v-if="error" role="alert" class="text-error">{{ error }}</p>
            <div class="flex gap-2">
                <UButton type="button" color="neutral" variant="outline" size="touch" block :disabled="sending" @click="cancel">Cancel</UButton>
                <UButton type="submit" color="primary" size="touch" block :loading="sending"
                    :disabled="!name.trim() || !identity || sending">Connect</UButton>
            </div>
        </form>
        <form v-else-if="step === 'code'" class="consent" :aria-busy="sending" @submit.prevent="send">
            <h1 class="consent__title">Connect an agent to OR3</h1>
            <p>You’re signed in as <b>{{ account }}</b>, in <b>{{ workspace }}</b>.</p>
            <p>This connection can read and reply in one OR3 chat. Anyone with access to the plugin can use it.</p>
            <label class="consent__field">
                <span>Code from OR3 (8 characters)</span>
                <UInput v-model="code" placeholder="XXXX-XXXX" :disabled="sending" @update:model-value="error = ''" autofocus required autocomplete="off" autocapitalize="characters" spellcheck="false"
                    size="lg" class="w-full" :aria-invalid="!!error" :aria-describedby="error ? 'consent-error' : undefined" />
            </label>
            <p v-if="error" id="consent-error" role="alert" class="text-error">{{ error }}</p>
            <UButton type="submit" block size="touch" color="primary" :loading="sending" :disabled="!code.trim() || sending">Continue</UButton>
        </form>
        <div v-else-if="step === 'checked' && answer" class="consent" role="status">
            <h1 class="consent__title">Compare these numbers</h1>
            <p class="consent__challenge">{{ inHalves(answer.challenge, ' ') }}</p>
            <p>Switch to the original OR3 tab. Confirm <b>{{ answer.name }}</b> only if the six digits match. Then return here and choose <b>Continue</b>.</p>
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
import type { ConnectInbox } from '~~/shared/mcp/cloud-agents';
import PlainCard from '~/components/desktop/PlainCard.vue';
import { failureText, inHalves, readFailure } from '~/composables/agents/cloud/cloudAgents';
import { CLOUD_WRITE_HEADERS } from '~/composables/agents/cloud/useCloudAgents';
import { useSessionContext } from '~/composables/auth/useSessionContext';

definePageMeta({ layout: false, lockPageProtected: true, lockPageSignInRequired: true });


const keyIcon = useIcon('ui.lock');
const checkIcon = useIcon('ui.check');
const warningIcon = useIcon('ui.warning');
const route = useRoute();
const muse = route.query.provider === 'muse';
const grok = route.query.provider === 'grok';
const direct = grok || muse || route.query.provider === 'chatgpt';
const service = grok ? 'Grok Bot' : muse ? 'Muse' : 'ChatGPT';
const AGAIN = direct ? `Start sign-in again from ${service}.` : 'Go back to OR3, get a new code, and connect again from the agent’s app.';
const uid = computed(() => typeof route.query.uid === 'string' ? route.query.uid : '');
const { data: session } = useSessionContext();
const account = computed(() => session.value?.session?.user?.email ?? session.value?.session?.user?.displayName ?? 'your account');
const workspace = computed(() => session.value?.session?.workspace?.name ?? 'your workspace');

const name = ref(grok ? 'Grok Bot' : muse ? 'Muse' : 'ChatGPT Dot');
const identity = computed(() => {
    const owner = session.value?.session?.user?.id;
    const workspace = session.value?.session?.workspace?.id;
    return owner && workspace ? { owner, workspace } : undefined;
});
const code = ref('');
const sending = ref(false);
const returning = ref(false);
const error = ref('');
const answer = ref<{ challenge: string; name: string; redirect: string }>();
const stopped = ref(uid.value ? '' : `This page has nothing to connect. ${AGAIN}`);
const signedOut = ref(false);
/** What is typed before the page is awake would be lost. */
const awake = ref(false);
onMounted(() => { awake.value = true; });
const step = computed(() => stopped.value ? 'stopped' : answer.value ? 'checked' : !awake.value ? 'loading' : direct ? 'connect' : 'code');

function cancel() {
    stopped.value = 'Connection cancelled. No chat was connected.';
}
async function connect() {
    if (sending.value || !identity.value || !name.value.trim()) return;
    sending.value = true;
    error.value = '';
    try {
        const body: ConnectInbox = { provider: grok ? 'grok' : muse ? 'muse' : 'chatgpt', uid: uid.value, ...identity.value, name: name.value.trim() };
        const { redirect } = await $fetch<{ redirect: string }>('/api/agents/cloud/consent', {
            method: 'POST', headers: CLOUD_WRITE_HEADERS, body, retry: 0, timeout: 20_000,
        });
        returning.value = true;
        await nextTick();
        window.location.replace(redirect);
    } catch (reason) {
        returning.value = false;
        sending.value = false;
        handleFailure(reason);
    }
}

async function send() {
    if (sending.value || !code.value.trim()) return;
    const compact = code.value.replace(/[\s-]/g, '');
    if (/^\d{6}$/.test(compact)) {
        error.value = 'Those six digits are for comparison only. Return to the original OR3 tab. If setup expired, choose Get a new code.';
        return;
    }
    if (compact.length !== 8) {
        error.value = 'Copy the eight-character code from the original OR3 setup tab.';
        return;
    }
    sending.value = true;
    error.value = '';
    try {
        answer.value = await $fetch<{ challenge: string; name: string; redirect: string }>('/api/agents/cloud/consent', {
            method: 'POST', headers: CLOUD_WRITE_HEADERS, body: { uid: uid.value, code: code.value.trim() }, retry: 0, timeout: 20_000,
        });
    } catch (reason) {
        handleFailure(reason);
    } finally {
        sending.value = false;
    }
}
function handleFailure(reason: unknown) {
    const failure = readFailure(reason);
    signedOut.value = failure.status === 401;
    if (signedOut.value) stopped.value = 'Sign in to connect your agent.';
    else if (failure.code === 'expired' || failure.code === 'missing' || failure.code === 'conflict')
        stopped.value = `This sign-in has ended. ${AGAIN}`;
    else error.value = failureText(reason, direct ? {} : { invalid: 'That code didn’t match an unused invitation. Check your OR3 tab and workspace.' });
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
