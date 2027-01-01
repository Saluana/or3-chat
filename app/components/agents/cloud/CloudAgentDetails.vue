<script setup lang="ts">
/** A connected or ended cloud agent: what it may do, and how to end it. */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import MuseDelivery from './MuseDelivery.vue';
import CloudCopyField from './CloudCopyField.vue';
import { CHECK_INBOX, DOT_REQUEST, GROK_POLL, deliveryOffline, endsAt, providerService, type CloudResult } from '~/composables/agents/cloud/cloudAgents';
import { useCloudAgents } from '~/composables/agents/cloud/useCloudAgents';

const props = defineProps<{ agentId: string; inChat?: boolean; toolCount?: number }>();
const emit = defineEmits<{ 'open-chat': [id: string]; reconnect: []; done: []; tools: [] }>();
const cloud = useCloudAgents();
const agent = computed(() => cloud.agent(props.agentId));
const ended = computed(() => agent.value?.status === 'revoked');
const service = computed(() => agent.value && providerService(agent.value.provider));
const iconOpen = useIcon('ui.open_tab');
const appLink = computed(() => {
    if (agent.value?.status !== 'active') return;
    if (agent.value.provider === 'muse') return { name: 'Muse', url: 'https://muse.ai/' };
    if (agent.value.provider === 'chatgpt') return { name: 'ChatGPT', url: 'https://chatgpt.com/' };
});
const formId = useId();
const asking = ref<{ id: string; action: 'delete' | 'disconnect' }>();
const busy = ref(false);
const error = ref('');
const url = ref('');
const key = ref('');
const changing = ref(false);
const toolButton = ref<{ $el?: HTMLButtonElement }>();
defineExpose({ focusTools: () => toolButton.value?.$el?.focus() });
const keep = ref<{ $el?: HTMLElement }>();

watch([() => props.agentId, () => agent.value?.status], () => {
    asking.value = undefined;
    changing.value = false;
    error.value = url.value = key.value = '';
});

const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
function shortDate(timestamp: number, last = false) {
    const now = new Date();
    const date = new Date(timestamp);
    if (last && Math.abs(now.getTime() - timestamp) < 60_000) return 'Just now';
    if (date.toDateString() === now.toDateString()) return 'Today, ' + time.format(date);
    now.setDate(now.getDate() + (last ? -1 : 1));
    if (date.toDateString() === now.toDateString()) return (last ? 'Yesterday, ' : 'Tomorrow, ') + time.format(date);
    return endsAt(timestamp);
}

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
        <template v-if="!asking && !changing">
            <div v-if="!ended" class="cloud-details__settings">
                <DashboardListRow v-if="agent.tools && agent.status === 'active'" ref="toolButton" class="cloud-details__tools"
                    label="Tool access" :value="toolCount === undefined ? '' : toolCount ? toolCount + ' enabled' : 'All off'"
                    @click="emit('tools')" />
                <a v-if="appLink" :href="appLink.url" target="_blank" rel="noopener noreferrer" class="dashboard-list-row" data-open-service>
                    <span class="dashboard-list-text"><span class="dashboard-list-label">Open {{ appLink.name }}</span></span>
                    <UIcon :name="iconOpen" class="size-4" aria-hidden="true" />
                </a>
                <DashboardListRow v-if="agent.lastContactAt && deliveryOffline(agent)" static label="Last check-in"
                    :title="endsAt(agent.lastContactAt)" :value="shortDate(agent.lastContactAt, true)" />
                <DashboardListRow v-if="agent.accessExpiresAt" static :label="agent.provider === 'muse' || agent.delivery.kind === 'manual' ? 'Expires if idle' : 'Access expires'"
                    :title="endsAt(agent.accessExpiresAt)" :value="shortDate(agent.accessExpiresAt)" />
            </div>
            <p class="cloud-details__privacy">{{ ended ? `Disconnecting doesn’t delete messages already sent to ${service}.`
                : agent.provider === 'muse' ? 'Muse can reply here and read your messages and files.'
                : agent.provider === 'chatgpt' ? 'Any ChatGPT chat with this plugin can read and reply here.'
                : `Every bot on your ${service} account can read and reply to this chat.` }}</p>
        </template>

        <template v-if="!ended && !asking && agent.delivery.kind === 'events' && !agent.delivery.ready">
            <p>Send this to your Dot in ChatGPT to resume automatic replies.</p>
            <CloudCopyField label="Message to your Dot" prose :value="DOT_REQUEST" />
        </template>
        <template v-if="!asking && agent.status === 'active' && agent.provider === 'grok' && agent.delivery.kind === 'manual'">
            <CloudCopyField label="Check in Grok Bot" prose :value="CHECK_INBOX" />
            <details>
                <summary class="cursor-pointer">Set up automatic replies</summary>
                <div class="cloud-details__form pt-2">
                    <p>Send this to your Bot to let it check and answer text in this chat. Checks can take 15 minutes or longer.</p>
                    <CloudCopyField label="Message to Grok Bot" prose :value="GROK_POLL" />
                    <p>Check, pause or delete the routine in Grok Bot. OR3 can’t see whether it’s running.</p>
                </div>
            </details>
        </template>
        <MuseDelivery v-if="!asking && agent.status === 'active' && agent.provider === 'muse'" :agent="agent" />
        <form v-if="changing" :id="formId" class="cloud-details__form" @submit.prevent="save">
            <p>In {{ service }}, copy the URL and key from <b>Webhook</b> in the <b>OR3</b> routine.</p>
            <label><span>URL</span><UInput v-model="url" type="url" required maxlength="2048" autocomplete="off" placeholder="https://" size="lg" class="w-full" /></label>
            <label><span>Key</span><UInput v-model="key" type="password" required maxlength="4096" autocomplete="off" data-1p-ignore size="lg" class="w-full" /></label>
        </form>
        <div v-else-if="asking" role="alert">
            <p class="text-base font-semibold">{{ asking.action === 'delete' ? 'Delete this chat?' : `Disconnect ${agent.name}?` }}</p>
            <p class="pt-2 text-muted">{{ asking.action === 'delete' ? 'You can’t undo this.'
                : 'Your chat stays. The agent loses access but may finish work already in progress.' }}</p>
        </div>
        <p v-if="error" role="alert" class="cloud-details__error">{{ error }}</p>

        <div class="cloud-details__actions">
            <template v-if="changing">
                <UButton color="primary" size="lg" :loading="busy" :disabled="busy || !url.trim() || !key.trim()"
                    type="submit" :form="formId">Save changes</UButton>
                <UButton color="neutral" variant="ghost" size="lg" :disabled="busy" @click="changing = false">Cancel</UButton>
            </template>
            <template v-else-if="asking">
                <UButton color="error" size="lg" data-end :loading="busy" :disabled="busy" @click="end">{{ asking.action === 'delete' ? 'Delete chat' : 'Disconnect' }}</UButton>
                <UButton ref="keep" color="neutral" variant="ghost" size="lg" :disabled="busy" @click="asking = undefined">Cancel</UButton>
            </template>
            <template v-else>
                <UButton v-if="ended" color="primary" size="lg" data-primary @click="emit('reconnect')">Connect again</UButton>
                <UButton v-if="!inChat" :color="ended ? 'neutral' : 'primary'" :variant="ended ? 'ghost' : 'solid'" size="lg" :data-primary="ended ? undefined : ''"
                    @click="emit('open-chat', agentId)">Open chat</UButton>
                <UButton v-if="!ended && agent.delivery.kind === 'routine'" color="neutral" variant="ghost" size="lg" @click="changing = true">Change URL or key</UButton>
                <UButton :color="ended ? 'error' : 'neutral'" variant="ghost" size="lg" data-ask-end @click="ask">{{ ended ? 'Delete chat' : 'Disconnect' }}</UButton>
            </template>
        </div>
    </section>
</template>

<style scoped>
.cloud-details { display: flex; flex-direction: column; gap: 1rem; color: var(--md-on-surface); font-size: 0.875rem; line-height: 1.5; }
.cloud-details p { margin: 0; }
.cloud-details__privacy { text-wrap: pretty; color: var(--md-on-surface-variant); }
.cloud-details__settings:empty { display: none; }
.cloud-details__settings { margin-inline: -0.625rem; }
.cloud-details__settings :deep(.dashboard-list-row) {
    --dashboard-row-inset: 0.625rem;
    min-height: 3.25rem;
    padding: 0.5rem 0.625rem;
    gap: 0.625rem;
    border-radius: var(--md-border-radius);
}
.cloud-details__settings :deep(.dashboard-list-row + .dashboard-list-row::before) { right: var(--dashboard-row-inset); }
.cloud-details__settings :deep(.dashboard-list-value) { max-width: 60%; white-space: normal; }
.cloud-details b { font-weight: 600; }
.cloud-details__form { display: flex; flex-direction: column; gap: 0.75rem; }
.cloud-details__form label { display: flex; flex-direction: column; gap: 0.25rem; }
.cloud-details__form span { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.cloud-details__error { color: var(--md-error); }
.cloud-details__actions { display: flex; flex-wrap: wrap; margin-top: auto; gap: 0.5rem; align-items: center; justify-content: flex-end; }
.cloud-details__actions :deep(button) { min-height: 2.75rem; justify-content: center; }
.cloud-details__actions :deep([data-ask-end]) { order: -1; margin-inline-end: auto; }
.cloud-details__actions :deep([data-ask-end]:only-child) { margin-inline-start: -0.75rem; }
</style>
