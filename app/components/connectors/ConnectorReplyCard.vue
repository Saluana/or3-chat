<script setup lang="ts">
import { computed } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useSavedConnectorResult } from '~/composables/connectors/useSavedConnectorResult';
import { readCalendarResult } from '~/utils/connectors/calendar-actions';
import ConnectorCalendarCard from './ConnectorCalendarCard.vue';
import ConnectorSourceCard from './ConnectorSourceCard.vue';

const props = defineProps<{ card: ToolCardContext }>();
const { result, unavailable } = useSavedConnectorResult(() => props.card);
const calendar = computed(() => {
    const value = result.value;
    if (typeof value !== 'string') return readCalendarResult(value);
    try { return readCalendarResult(JSON.parse(value)); } catch { return null; }
});
</script>

<template>
    <ConnectorCalendarCard v-if="calendar" :card="card" :result="calendar"
        :saved-preview="typeof result === 'string' ? result : undefined" />
    <ConnectorSourceCard v-else :card="card" :saved="result" :unavailable="unavailable" />
</template>
