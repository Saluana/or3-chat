<script setup lang="ts">
import { computed } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useSavedConnectorResult } from '~/composables/connectors/useSavedConnectorResult';
import { readCalendarResult } from '~/utils/connectors/calendar-actions';
import { connectorApprovalSchema } from '~~/shared/chat/cloud-connectors';
import { asConnectorRecord } from '~/utils/connectors/mcp-client';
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
const calendar = computed(() => {
    return readCalendarResult(saved.value);
});
</script>

<template>
    <ConnectorActionApproval v-if="approval" :card="card" :target="approval" />
    <p v-else-if="decision" class="my-3 text-sm text-muted">{{ decision }}</p>
    <ConnectorCalendarCard v-else-if="calendar" :card="card" :result="calendar"
        :saved-preview="typeof result === 'string' ? result : undefined" />
    <ConnectorSourceCard v-else :card="card" :saved="result" :unavailable="unavailable" />
</template>
