<script setup lang="ts">
/**
 * Connects one cloud agent, a step at a time. The server knows how far it got, so closing this, reloading or
 * going to another device carries on at the same step.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { DOT_REQUEST, CHECK_INBOX, museSetup, endsAt, failureText, inHalves, PATIENCE_MS, providerName, providerService, type CloudResult } from '~/composables/agents/cloud/cloudAgents';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { useIcon } from '~/composables/useIcon';
import type { CloudProvider } from '~~/shared/mcp/cloud-agents';
import MuseDelivery from './MuseDelivery.vue';
import CloudCopyField from './CloudCopyField.vue';

const props = defineProps<{ provider: CloudProvider }>();
/** Absent until the invitation is made. */
const agentId = defineModel<string>('agentId');
const emit = defineEmits<{ 'open-chat': [id: string]; done: [] }>();

const cloud = useCloudAgents();
const ids = useId();
const checkIcon = useIcon('ui.check');
const dot = props.provider === 'chatgpt';
const muse = props.provider === 'muse';
const providerSetup = computed(() => cloud.state.providers.find(p => p.provider === props.provider)?.setup);
const grok = computed(() => props.provider === 'grok' && !!providerSetup.value);
const direct = computed(() => dot || muse || grok.value);
const service = providerService(props.provider);
const agent = computed(() => agentId.value ? cloud.agent(agentId.value) : undefined);
const name = ref(providerName(props.provider));
const shownName = computed(() => agent.value?.name ?? name.value);
const invitation = computed(() => agentId.value ? cloud.state.invitations[agentId.value] : undefined);
const url = ref('');
const key = ref('');
/** Changing an address that is already there. */
const editing = ref(false);
const busy = ref('');
const error = ref('');

const now = ref(Date.now());
const clock = setInterval(() => { now.value = Date.now(); }, 1000);
type Step = 'start' | 'code' | 'expired' | 'compare' | 'subscribe' | 'routine' | 'test' | 'done' | 'gone';
const step = computed<Step>(() => {
    if (!agentId.value) return 'start';
    if (direct.value && agent.value && ['pending', 'confirm', 'revoked'].includes(agent.value.status)) return 'start';
    switch (agent.value?.status) {
        case 'pending': return invitation.value && invitation.value.expiresAt > now.value ? 'code' : 'expired';
        case 'confirm': return agent.value.inviteExpiresAt && agent.value.inviteExpiresAt <= now.value ? 'gone' : 'compare';
        case 'testing':
            if (agent.value.delivery.kind === 'events') return agent.value.delivery.ready ? 'test' : 'subscribe';
            return editing.value || (agent.value.delivery.kind === 'routine' && !agent.value.delivery.ready) ? 'routine' : 'test';
        case 'active': return 'done';
        default: return 'gone';
    }
});
const PLACES: Partial<Record<Step, number>> = { code: 1, expired: 1, compare: 2, subscribe: 3, routine: 3, test: 4 };
const place = computed(() => PLACES[step.value]);
const until = computed(() => {
    const expiry = invitation.value?.expiresAt ?? agent.value?.inviteExpiresAt;
    return expiry && new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' }).format(expiry);
});

// The next step starts at its heading, for a keyboard and a screen reader alike.
const heading = ref<HTMLElement>();
let stepAt = Date.now();
watch(step, async () => {
    stepAt = Date.now();
    error.value = '';
    if (step.value !== 'routine') editing.value = false;
    follow.plan();
    await nextTick();
    heading.value?.focus({ preventScroll: true });
});
const testTurn = computed(() => agentId.value ? cloud.waitingTurn(agentId.value) : undefined);
const wakeFailed = computed(() => testTurn.value?.alert === 'failed');
const slow = computed(() => now.value - stepAt > PATIENCE_MS);
// What became of the test message is only in the chat itself.
watch([step, () => Math.floor(now.value / 5000)], ([at]) => {
    if (at === 'test' && !document.hidden) void cloud.refresh(agentId.value!);
}, { immediate: true });

const waitingForApproval = () => direct.value && step.value === 'start';
const follow = cloud.followSetup(() => agentId.value, waitingForApproval);
// The new inbox appears only after approval in the OAuth tab.
const existing = new Set(cloud.state.agents.map(a => a.id));
watch(() => cloud.state.agents, agents => {
    if (!waitingForApproval()) return;
    const connected = agents.find(a => a.provider === props.provider && !existing.has(a.id) &&
        (a.status === 'testing' || a.status === 'active'));
    if (connected) agentId.value = connected.id;
});
onMounted(() => {
    follow.plan();
    heading.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
    follow.stop();
    clearInterval(clock);
});

async function run(what: string, work: () => Promise<CloudResult>) {
    if (busy.value) return false;
    busy.value = what;
    error.value = '';
    try {
        const result = await work();
        if (!result.ok) error.value = result.error;
        return result.ok;
    } catch (reason) {
        error.value = failureText(reason);
        return false;
    } finally {
        busy.value = '';
        follow.plan();
    }
}
const invite = (again: boolean) => run('invite', async () => {
    const result = await (again ? cloud.inviteAgain(agentId.value!) : cloud.invite(props.provider, name.value));
    if (result.id) agentId.value = result.id;
    return result;
});
const confirm = () => run('confirm', () => cloud.confirm(agentId.value!, agent.value!.challenge!));
async function save() {
    if (!await run('save', () => cloud.setRoutine(agentId.value!, url.value, key.value))) return;
    // It is kept on the server now, and never shown again.
    url.value = key.value = '';
    editing.value = false;
    stepAt = Date.now();
}
const check = () => run('check', async () => {
    const [read] = await Promise.all([cloud.load(), cloud.refresh(agentId.value!)]);
    return read ? { ok: true } : { ok: false, error: cloud.state.error };
});
async function cancel() {
    if (await run('cancel', () => cloud.forget(agentId.value!))) emit('done');
}

/** Sent to the person's own Bot, in Grok, by the person. */
const REQUEST = 'Make a routine called “OR3” that starts from a webhook. On every run, use the OR3 connector: call inbox_read, ' +
    'answer the message you get, then send your answer with inbox_reply and the same request ID.';
</script>

<template>
    <section class="cloud-setup" :data-step="step" :aria-busy="!!busy">
        <header :class="{ 'sr-only': waitingForApproval() }">
            <p v-if="place && !direct" class="cloud-setup__place">Step {{ place }} of 4</p>
            <h3 ref="heading" class="cloud-setup__title" tabindex="-1">{{
                step === 'start' ? muse ? 'Connect Muse' : dot ? 'Connect your ChatGPT Dot' : `Connect your ${service} Bot`
                : step === 'code' ? `Add OR3 in ${service}`
                : step === 'expired' ? 'This code can’t be used anymore'
                : step === 'compare' ? `Is this your ${service}?`
                : step === 'subscribe' ? 'Ask your Dot to watch this chat'
                : step === 'routine' ? `Let ${service} know when you write`
                : step === 'test' ? wakeFailed ? `${service} didn’t answer the call` : 'Testing the connection'
                : step === 'done' ? `${shownName} is connected`
                : direct || !agent ? 'Setup ended'
                : 'Setup ran out of time'
            }}</h3>
        </header>

        <div v-if="step === 'start' && grok && providerSetup" class="cloud-setup__body">
            <p>Every Bot on your Grok account can read and reply in this chat.</p>
            <ol class="setup-steps">
                <li>In Grok Bot, open <b>Connect apps → Add a custom connector</b>.</li>
                <li>Name it <b>OR3 Chat</b>. Choose <b>Remote HTTPS</b> on <b>Grok Bot’s computer</b>.
                    <CloudCopyField label="Server URL" :value="providerSetup.endpoint" />
                    <CloudCopyField label="Client ID" :value="providerSetup.clientId" />
                </li>
                <li>Leave the headers and secret blank. Choose <b>Add plugin → Connect</b>, then approve the new chat in OR3.</li>
            </ol>
        </div>
        <div v-else-if="step === 'start' && muse" class="cloud-setup__body">
            <ol v-if="providerSetup" class="setup-steps">
                <li>Send this in <a href="https://muse.ai/" target="_blank" rel="noopener noreferrer" class="underline">Muse</a>.
                    <CloudCopyField label="Setup message" prose :value="museSetup(providerSetup.endpoint, providerSetup.clientId)" />
                </li>
                <li>Choose <b>Connect</b> → <b>Continue</b>. Enter the client ID and choose <b>Add</b>.
                    <CloudCopyField label="Client ID" :value="providerSetup.clientId" />
                </li>
                <li>Choose <b>Connect</b> in OR3. Return to Muse to review the test request.</li>
            </ol>
            <p v-else role="status">Muse setup is unavailable. Reopen Agents to try again.</p>
        </div>
        <div v-else-if="step === 'start' && dot" class="cloud-setup__body">
            <template v-if="providerSetup">
                <ol class="setup-steps">
                    <li>Open <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" class="underline">ChatGPT Plugins</a>
                        and choose <b>+ → Add custom MCP server</b>.</li>
                    <li>Name it <b>OR3 Chat</b>. Paste this URL and keep <b>OAuth</b>.
                        <CloudCopyField label="Server URL" :value="providerSetup.endpoint" />
                        <details>
                            <summary>Need a client ID?</summary>
                            <p>Open <b>Advanced OAuth settings</b>. Use <b>CIMD</b> if available, or choose
                                <b>User-Defined OAuth Client</b> and paste this ID.</p>
                            <CloudCopyField label="OAuth client ID" :value="providerSetup.clientId" />
                            <p>Leave the secret blank. Keep <b>none</b> for token authentication and both inbox scopes checked.</p>
                        </details>
                    </li>
                    <li>Choose <b>Create as a plugin</b>, then <b>Connect</b> in OR3.</li>
                </ol>
            </template>
            <p v-else role="status">ChatGPT setup is unavailable. Reopen Agents to try again.</p>
        </div>

        <form v-else-if="step === 'start'" class="cloud-setup__body" @submit.prevent="invite(false)">
            <p>Your messages in this chat go to {{ service }}’s service, under your {{ service }} account.</p>
            <p>{{ service }} can read and answer this one private chat. It can’t see anything else in OR3. Every Bot on your
                {{ service }} account can use the connection.</p>
            <label class="cloud-setup__field">
                <span>Name in OR3</span>
                <UInput v-model="name" maxlength="80" required autocomplete="off" size="lg" class="w-full" />
            </label>
            <p v-if="error" role="alert" class="cloud-setup__error">{{ error }}</p>
            <div class="cloud-setup__actions">
                <UButton type="submit" color="primary" size="lg" data-primary :loading="busy === 'invite'"
                    :disabled="!name.trim() || !!busy">Continue</UButton>
            </div>
        </form>

        <div v-else-if="step === 'code' && invitation" class="cloud-setup__body">
            <ol>
                <li>In the {{ service }} desktop app, open <b>Connect apps</b> and choose <b>Add a custom connector</b>.</li>
                <li>Name it OR3, choose <b>Remote HTTPS</b> and fill in:
                    <CloudCopyField label="Server URL" :value="invitation.endpoint" />
                    <CloudCopyField v-if="invitation.clientId" label="Client ID" :value="invitation.clientId" />
                </li>
                <li>Choose <b>Add plugin</b>, then <b>Authenticate</b>. OR3 opens and asks for this code:
                    <CloudCopyField label="Code" :value="inHalves(invitation.code, '-')" />
                </li>
            </ol>
            <p role="status" class="cloud-setup__waiting"><span class="cloud-setup__pulse" aria-hidden="true" />
                <span>Waiting for {{ service }} to sign in. Finish pairing by {{ until }}.</span></p>
        </div>

        <div v-else-if="step === 'expired'" class="cloud-setup__body">
            <p>Codes work for ten minutes, in the browser that made them. Nothing was connected.</p>
            <div class="cloud-setup__actions">
                <UButton color="primary" size="lg" data-primary :loading="busy === 'invite'" :disabled="!!busy" @click="invite(true)">Get a new code</UButton>
            </div>
        </div>

        <div v-else-if="step === 'compare' && agent" class="cloud-setup__body">
            <p>Compare these six digits with the other tab. <span v-if="until">Confirm by {{ until }}.</span></p>
            <p class="cloud-setup__challenge">{{ inHalves(agent.challenge ?? '', ' ') }}</p>
            <div class="cloud-setup__actions">
                <UButton color="primary" size="lg" data-primary :loading="busy === 'confirm'"
                    :disabled="!agent.challenge || !!busy" @click="confirm">Yes, it’s the same</UButton>
            </div>
        </div>

        <div v-else-if="step === 'subscribe'" class="cloud-setup__body">
            <p>Finish installing the private plugin in ChatGPT. Open your Dot, enable OR3 and send this message.</p>
            <CloudCopyField label="Message to your Dot" prose :value="DOT_REQUEST" />
            <p role="status" class="cloud-setup__waiting"><span class="cloud-setup__pulse" aria-hidden="true" />
                Waiting for your Dot to subscribe…</p>
            <p v-if="slow">Check that the plugin lists inbox.message under Events. Rescan it and approve monitoring in ChatGPT.</p>
        </div>

        <form v-else-if="step === 'routine'" class="cloud-setup__body" @submit.prevent="save">
            <ol>
                <li>Send this to your Bot in {{ service }}:
                    <CloudCopyField label="Message to your Bot" prose :value="REQUEST" /></li>
                <li>
                    Open the Bot’s details, then the routine <b>OR3</b>. Copy these two from its <b>Webhook</b> section:
                    <label class="cloud-setup__field" :for="`${ids}-url`">
                        <span>URL</span>
                        <UInput :id="`${ids}-url`" v-model="url" type="url" inputmode="url" required maxlength="2048" autocomplete="off"
                            spellcheck="false" placeholder="https://" size="lg" class="w-full" />
                    </label>
                    <label class="cloud-setup__field" :for="`${ids}-key`">
                        <span>Key</span>
                        <UInput :id="`${ids}-key`" v-model="key" type="password" required maxlength="4096" autocomplete="off"
                            data-1p-ignore data-lpignore="true" size="lg" class="w-full" />
                    </label>
                </li>
            </ol>
            <div class="cloud-setup__actions">
                <UButton type="submit" color="primary" size="lg" data-primary :loading="busy === 'save'"
                    :disabled="!url.trim() || !key.trim() || !!busy">Save and test</UButton>
            </div>
        </form>

        <div v-else-if="step === 'test'" class="cloud-setup__body">
            <template v-if="grok || muse">
                <p v-if="grok">Send this to your Bot in Grok and review any approval requests.</p>
                <p v-else>Check Muse for approval requests. If it’s connected but hasn’t replied, send this in Muse.</p>
                <details v-if="muse && slow">
                    <summary>Did Muse report a 403?</summary>
                    <p>Muse couldn’t finish signing in. Cancel setup and ask your OR3 admin to check the public token endpoint.</p>
                </details>
                <CloudCopyField label="Check inbox" prose :value="CHECK_INBOX" />
                <UButton color="neutral" size="lg" :loading="busy === 'check'" @click="check">Check again</UButton>
            </template>
            <template v-else-if="dot && (slow || wakeFailed)">
                <p>Check for approval requests in ChatGPT. If your Dot missed the test, ask it to check the inbox.</p>
                <CloudCopyField label="Message to your Dot" prose value="Call OR3 inbox_read now. Reply with the six digits using inbox_reply and the same requestId." />
                <UButton color="neutral" size="lg" :loading="busy === 'check'" @click="check">Check again</UButton>
            </template>
            <template v-else-if="wakeFailed">
                <p>In {{ service }}, check that the routine isn’t paused. Then copy its URL and key here again.</p>
                <div class="cloud-setup__actions">
                    <UButton color="primary" size="lg" data-primary @click="editing = true">Enter them again</UButton>
                </div>
            </template>
            <template v-else>
                <p role="status" class="cloud-setup__waiting"><span class="cloud-setup__pulse" aria-hidden="true" />
                    <span>{{ slow ? `Still waiting. Open ${service} and see whether it is asking for your OK.`
                        : `Waiting for ${service} to answer a test message. It may ask for your OK in ${service} first.` }}</span></p>
                <div v-if="slow" class="cloud-setup__actions">
                    <UButton color="primary" size="lg" data-primary :loading="busy === 'check'" :disabled="!!busy" @click="check">Check again</UButton>
                    <UButton color="neutral" variant="ghost" size="lg" @click="editing = true">Change URL or key</UButton>
                </div>
            </template>
        </div>

        <div v-else-if="step === 'done'" class="cloud-setup__body">
            <p class="cloud-setup__done"><UIcon :name="checkIcon" class="size-5 shrink-0" aria-hidden="true" />
                <span v-if="muse">Muse answered the test.</span>
                <span v-else>It answered the test. You can now chat from OR3.</span></p>
            <MuseDelivery v-if="muse && agent" :agent="agent" />
            <p v-else-if="grok">Ask your Bot to check OR3 when you send a message, or set up automatic replies in chat settings.</p>
            <p v-else-if="agent?.accessExpiresAt">In this trial the connection lasts until {{ endsAt(agent.accessExpiresAt) }}. Then you can connect again, and this chat stays.</p>
            <div class="cloud-setup__actions">
                <UButton color="primary" size="lg" data-primary @click="emit('open-chat', agentId!)">Open chat</UButton>
            </div>
        </div>

        <div v-else class="cloud-setup__body">
            <template v-if="direct || !agent">
                <p>Setup was cancelled or expired. Start again to connect.</p>
                <div class="cloud-setup__actions">
                    <UButton color="primary" size="lg" data-primary @click="agentId = undefined">Start again</UButton>
                </div>
            </template>
            <template v-else>
                <p>The invitation expired. Get a new eight-character code to finish signing in.</p>
                <div class="cloud-setup__actions">
                    <UButton color="primary" size="lg" data-primary :loading="busy === 'invite'" :disabled="!!busy" @click="invite(true)">Get a new code</UButton>
                </div>
            </template>
        </div>

        <p v-if="error && step !== 'start'" role="alert" class="cloud-setup__error">{{ error }}</p>
        <button v-if="place" type="button" class="cloud-setup__cancel" data-cancel :disabled="!!busy" @click="cancel">{{ step === 'compare' ? 'No, cancel setup' : 'Cancel setup' }}</button>
    </section>
</template>

<style scoped>
.cloud-setup { display: flex; flex-direction: column; gap: 1rem; color: var(--md-on-surface); font-size: 0.875rem; line-height: 1.5; }
.cloud-setup p { margin: 0; }
.cloud-setup__place { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.cloud-setup__title { margin: 0; font-size: 1.0625rem; font-weight: 600; line-height: 1.35; outline: none; }
.cloud-setup__body { display: flex; flex-direction: column; gap: 0.875rem; }
.cloud-setup ol { display: flex; flex-direction: column; gap: 1rem; margin: 0; padding: 0; list-style: none; counter-reset: step; }
.cloud-setup li { position: relative; display: block; padding-inline-start: 1.75rem; counter-increment: step; }
.cloud-setup li::before { content: counter(step) '.'; position: absolute; inset-inline-start: 0; font-weight: 600; color: var(--md-on-surface-variant); font-variant-numeric: tabular-nums; }
.cloud-setup .setup-steps { gap: 1.25rem; }
.setup-steps li { padding-inline-start: 2rem; }
.setup-steps li::before {
    content: counter(step);
    display: grid;
    place-items: center;
    width: 1.375rem;
    height: 1.375rem;
    border-radius: 50%;
    background: var(--md-surface-container-low);
    font-size: 0.75rem;
}
.setup-steps details { margin-top: 0.625rem; font-size: 0.8125rem; }
.setup-steps summary { width: fit-content; cursor: pointer; color: var(--md-on-surface-variant); }
.setup-steps details[open] > * + * { margin-top: 0.625rem; }
.cloud-setup li b { font-weight: 600; }
.cloud-setup li > :deep(.cloud-copy), .cloud-setup li > .cloud-setup__field { margin-top: 0.5rem; }
.cloud-setup__field { display: flex; flex-direction: column; gap: 0.25rem; }
.cloud-setup__field > span { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.cloud-setup__actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.cloud-setup__actions :deep(button) { min-height: 2.75rem; justify-content: center; }
.cloud-setup__challenge { font-size: 2rem; font-weight: 600; line-height: 1.2; letter-spacing: 0.08em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.cloud-setup__waiting, .cloud-setup__done { display: flex; align-items: flex-start; gap: 0.625rem; }
.cloud-setup__pulse { flex: none; width: 0.5rem; height: 0.5rem; margin-top: 0.4rem; border-radius: 50%; background: var(--md-primary); }
.cloud-setup__done > :first-child { color: var(--md-primary); }
.cloud-setup__error { color: var(--md-error); }
.cloud-setup__cancel { align-self: flex-start; min-height: 2rem; font-size: 0.8125rem; color: var(--md-on-surface-variant); cursor: pointer; }
.cloud-setup__cancel:hover { color: var(--md-on-surface); text-decoration: underline; }
.cloud-setup__cancel:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: 2px; border-radius: var(--md-border-radius-small); }
@media (pointer: coarse) { .cloud-setup__cancel { min-height: 2.75rem; } }
@media (max-width: 40rem) { .cloud-setup__actions :deep(button) { flex: 1 1 100%; } }
@media (prefers-reduced-motion: no-preference) {
    .cloud-setup__pulse { animation: cloud-setup-pulse 2s ease-in-out infinite; }
    @keyframes cloud-setup-pulse { 50% { opacity: 0.35; } }
}
</style>
