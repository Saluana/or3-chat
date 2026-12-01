<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useSavedConnectorResult } from '~/composables/connectors/useSavedConnectorResult';
import { readCalendarResult } from '~/utils/connectors/calendar-actions';
import { connectorApprovalSchema, connectorJobResultSchema, type ConnectorJobStatus } from '~~/shared/chat/cloud-connectors';
import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import { cloudCalendarOwner, readCloudConnectorJob } from '~/utils/connectors/cloud-client';
import ConnectorActionApproval from './ConnectorActionApproval.vue';
import ConnectorCalendarCard from './ConnectorCalendarCard.vue';
import ConnectorSourceCard from './ConnectorSourceCard.vue';

const props = defineProps<{ card: ToolCardContext }>();
const { result, unavailable } = useSavedConnectorResult(() => props.card);
const saved = computed((): unknown => {
    if (typeof result.value !== 'string') return result.value;
    try { return JSON.parse(result.value); } catch { return null; }
});
const approval = computed(() => {
    const parsed = connectorApprovalSchema.safeParse(saved.value);
    return parsed.success && parsed.data.toolName === props.card.tool ? parsed.data : null;
});
const decision = computed(() => {
    const value = asConnectorRecord(saved.value);
    return value?.kind === 'connector-decision' && typeof value.text === 'string' ? value.text : null;
});
const job = computed(() => {
    const parsed = connectorJobResultSchema.safeParse(saved.value);
    return parsed.success && parsed.data.target.toolName === props.card.tool ? parsed.data.target : null;
});
const jobStatus = shallowRef<ConnectorJobStatus>({ state: 'working' });
watch([job, cloudCalendarOwner, () => props.card.messageId, () => props.card.callId], ([target, owner, messageId, callId], _previous, cleanup) => {
    jobStatus.value = { state: 'working' };
    if (!target || !owner) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([props.card.signal, controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    cleanup(() => {
        controller.abort();
        if (timer) clearTimeout(timer);
    });
    const check = async () => {
        try {
            const status = await readCloudConnectorJob(target, { messageId, callId }, signal);
            if (signal.aborted) return;
            jobStatus.value = status;
            failures = 0;
            if (status.state === 'working') timer = setTimeout(check, Math.max(1000, status.retryIn ?? 4000));
        } catch {
            if (signal.aborted) return;
            if (++failures < 3) timer = setTimeout(check, 5000 * failures);
            else jobStatus.value = { state: 'unknown' };
        }
    };
    void check();
}, { immediate: true });
const jobText = computed(() => ({
    working: 'Working…', complete: 'Completed.', failed: 'Couldn’t complete the action.',
    unknown: 'Couldn’t confirm whether the action finished.',
})[jobStatus.value.state]);
const calendar = computed(() => {
    return readCalendarResult(saved.value);
});
</script>

<template>
    <ConnectorActionApproval v-if="approval" :card="card" :target="approval" />
    <p v-else-if="job" class="my-3 text-sm text-muted" role="status">
        {{ jobText }}
        <a v-if="jobStatus.url" :href="jobStatus.url" target="_blank" rel="noopener noreferrer"
           class="ml-1 text-primary underline" @click.prevent="card.openLink(jobStatus.url)">
            {{ jobStatus.state === 'complete' ? 'Open page' : 'Check page' }}
        </a>
    </p>
    <p v-else-if="decision" class="my-3 text-sm text-muted">{{ decision }}</p>
    <ConnectorCalendarCard v-else-if="calendar" :card="card" :result="calendar"
        :saved-preview="typeof result === 'string' ? result : undefined" />
    <ConnectorSourceCard v-else :card="card" :saved="result" :unavailable="unavailable" />
</template>
