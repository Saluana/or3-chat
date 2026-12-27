<script setup lang="ts">
/** A connected or ended cloud agent: what it may do, and how to end it. */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { backupOnly } from '~/composables/agents/cloud/museDelivery';
import MuseDelivery from './MuseDelivery.vue';
import CloudCopyField from './CloudCopyField.vue';
import { deliveryOffline, DOT_REQUEST, endsAt, providerService, type CloudResult } from '~/composables/agents/cloud/cloudAgents';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';

const props = defineProps<{ agentId: string; inChat?: boolean }>();
const emit = defineEmits<{ 'open-chat': [id: string]; reconnect: []; done: [] }>();
const cloud = useCloudAgents();
const agent = computed(() => cloud.agent(props.agentId));
const ended = computed(() => agent.value?.status === 'revoked');
const service = computed(() => agent.value && providerService(agent.value.provider));
const formId = useId();
const asking = ref<{ id: string; action: 'delete' | 'disconnect' }>();
const busy = ref(false);
const error = ref('');
const url = ref('');
const key = ref('');
const changing = ref(false);
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const keep = ref<{ $el?: HTMLElement }>();

watch([() => props.agentId, () => agent.value?.status], () => {
    asking.value = undefined;
    changing.value = false;
    error.value = url.value = key.value = '';
});

async function ask() {
    asking.value = { id: props.agentId, action: ended.value ? 'delete' : 'disconnect' };
    await nextTick();
    keep.value?.$el?.focus?.();
}
async function run(work: () => Promise<CloudResult>, after: () => void) {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    const result = await work();
    busy.value = false;
    if (result.ok) after();
    else error.value = result.error;
}
function end() {
    const intent = asking.value;
    if (!intent || intent.id !== props.agentId) return;
    if (intent.action === 'delete' && ended.value)
        return run(() => cloud.deleteHistory(intent.id), () => emit('done'));
    if (intent.action === 'disconnect' && agent.value?.status === 'active')
        return run(() => cloud.disconnect(intent.id), () => { asking.value = undefined; });
}
const save = () => run(() => cloud.setRoutine(props.agentId, url.value, key.value), () => {
    url.value = key.value = '';
    changing.value = false;
});
</script>

<template>
    <section v-if="agent" class="cloud-details">
        <dl>
            <dt>Status</dt>
            <dd v-if="backupOnly(agent)">Backup only</dd>
            <dd v-else-if="deliveryOffline(agent)">Offline · Automatic delivery paused</dd>
            <dd v-else-if="agent.status === 'active' && agent.provider === 'muse' && agent.delivery.kind === 'hook' && !agent.delivery.ready && !agent.lastContactAt">Automatic replies awaiting setup</dd>
            <dd v-else>{{ ended ? 'Disconnected. The chat is still here to read.' : agent.provider === 'muse' && agent.accessExpiresAt ? `Renews on use · expires ${endsAt(agent.accessExpiresAt)} if idle` : agent.accessExpiresAt ? `Connected until ${endsAt(agent.accessExpiresAt)}` : 'Connected' }}</dd>
            <template v-if="!ended">
                <dt>Can</dt>
                <dd>Read and answer this private chat</dd>
                <dt>Can’t</dt>
                <dd>See or change anything else in OR3</dd>
            </template>
            <dt>Privacy</dt>
            <dd>{{ ended ? `Messages already sent stay with ${service} under its own rules.`
                : agent.provider === 'muse' ? 'Messages and files you send here go to Muse.'
                : agent.provider === 'chatgpt' ? 'Any ChatGPT conversation with access to this plugin can read and answer this chat.'
                : `Messages here go to ${service}’s service, under your account there. Every Bot on that account can use the connection.` }}</dd>
            <template v-if="agent.lastContactAt">
                <dt>Last check-in</dt>
                <dd>{{ when.format(agent.lastContactAt) }}</dd>
            </template>
        </dl>

        <template v-if="!ended && !asking && agent.delivery.kind === 'events' && !agent.delivery.ready">
            <p>To resume monitoring, send this to your Dot in ChatGPT.</p>
            <CloudCopyField label="Message to your Dot" prose :value="DOT_REQUEST" />
        </template>
        <MuseDelivery v-if="!asking && agent.status === 'active' && agent.provider === 'muse'" :agent="agent" />
        <form v-if="changing" :id="formId" class="cloud-details__form" @submit.prevent="save">
            <p>In {{ service }}, open the routine <b>OR3</b>. Copy these two from its <b>Webhook</b> section.</p>
            <label><span>URL</span><UInput v-model="url" type="url" required maxlength="2048" autocomplete="off" placeholder="https://" size="lg" class="w-full" /></label>
            <label><span>Key</span><UInput v-model="key" type="password" required maxlength="4096" autocomplete="off" data-1p-ignore size="lg" class="w-full" /></label>
        </form>
        <p v-else-if="asking" role="alert">{{ asking.action === 'delete' ? 'Delete this chat? It can’t be brought back.'
            : `Disconnect ${agent.name}? It can’t read or answer here anymore. It may still finish what it already started. Your chat stays.` }}</p>
        <p v-if="error" role="alert" class="cloud-details__error">{{ error }}</p>

        <div class="cloud-details__actions">
            <template v-if="changing">
                <UButton color="primary" size="lg" :loading="busy" :disabled="busy || !url.trim() || !key.trim()"
                    type="submit" :form="formId">Save</UButton>
                <UButton color="neutral" variant="ghost" size="lg" :disabled="busy" @click="changing = false">Cancel</UButton>
            </template>
            <template v-else-if="asking">
                <UButton color="error" size="lg" data-end :loading="busy" :disabled="busy" @click="end">{{ asking.action === 'delete' ? 'Delete chat' : 'Disconnect' }}</UButton>
                <UButton ref="keep" color="neutral" variant="ghost" size="lg" :disabled="busy" @click="asking = undefined">Keep it</UButton>
            </template>
            <template v-else>
                <UButton v-if="ended" color="primary" size="lg" data-primary @click="emit('reconnect')">Connect again</UButton>
                <UButton v-if="!inChat" :color="ended ? 'neutral' : 'primary'" :variant="ended ? 'ghost' : 'solid'" size="lg" :data-primary="ended ? undefined : ''"
                    @click="emit('open-chat', agentId)">Open chat</UButton>
                <UButton v-if="!ended && agent.delivery.kind === 'routine'" color="neutral" variant="ghost" size="lg" @click="changing = true">Change URL or key</UButton>
                <UButton color="error" variant="ghost" size="lg" data-ask-end @click="ask">{{ ended ? 'Delete chat' : 'Disconnect' }}</UButton>
            </template>
        </div>
    </section>
</template>

<style scoped>
.cloud-details { display: flex; flex-direction: column; gap: 1rem; color: var(--md-on-surface); font-size: 0.875rem; line-height: 1.5; }
.cloud-details p { margin: 0; }
.cloud-details dl { display: grid; grid-template-columns: 5rem minmax(0, 1fr); gap: 0.625rem 0.75rem; margin: 0; }
.cloud-details dt { color: var(--md-on-surface-variant); }
.cloud-details dd { margin: 0; }
.cloud-details b { font-weight: 600; }
.cloud-details__form { display: flex; flex-direction: column; gap: 0.75rem; }
.cloud-details__form label { display: flex; flex-direction: column; gap: 0.25rem; }
.cloud-details__form span { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.cloud-details__error { color: var(--md-error); }
.cloud-details__actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.cloud-details__actions :deep(button) { min-height: 2.75rem; justify-content: center; }
@media (max-width: 40rem) { .cloud-details__actions :deep(button) { flex: 1 1 100%; } }
</style>
