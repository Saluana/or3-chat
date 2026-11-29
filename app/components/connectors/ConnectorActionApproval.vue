<script setup lang="ts">
import { computed } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { activeConnectorReview } from '~/utils/connectors/action-review';
import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import { connectorExpiredText, connectorUncertainText, type ConnectorApproval } from '~~/shared/chat/cloud-connectors';

const props = defineProps<{ card: ToolCardContext; target: ConnectorApproval }>();
const api = useConnectors();
const review = computed(() => activeConnectorReview(props.target, props.card));
const connector = computed(() => api.connectors.value.find(row => row.id === props.target.connectorId));
const action = computed(() => connector.value?.actions.find(action => action.toolName === props.target.toolName));
const available = computed(() => connector.value?.revision === props.target.revision &&
    connector.value?.status === 'ready' && action.value?.mode === 'ask');
const label = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ').replace(/^./, first => first.toUpperCase());
function readable(value: unknown): string {
    if (value === null) return 'None';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value)) return value.length ? value.map(readable).join(' · ') : 'None';
    const object = asConnectorRecord(value);
    if (object) return Object.entries(object).map(([key, child]) => `${label(key)} – ${readable(child)}`).join('\n') || 'None';
    return String(value);
}
const fields = computed(() => Object.entries(asConnectorRecord(props.card.args) ?? {})
    .map(([key, value]) => ({ key, label: label(key), value: readable(value) })));

</script>

<template>
    <details open class="my-3 rounded-lg border border-default bg-default px-3 py-2 text-sm">
        <summary class="cursor-pointer break-words font-medium">{{ target.service }} · {{ target.action }}</summary>
        <p v-if="!review" class="mt-2 text-muted" role="status">{{ target.approved ? connectorUncertainText : connectorExpiredText }}</p>
        <p v-else-if="review.decision" class="mt-2 text-muted" role="status">
            {{ review.decision === 'decline' ? 'Declining…' : 'Running…' }}
        </p>
        <p v-else class="mt-2 text-muted">Review this action before it runs.</p>
        <dl v-if="review && fields.length" class="mt-2 grid gap-2">
            <div v-for="field in fields" :key="field.key" class="min-w-0">
                <dt class="break-words font-medium">{{ field.label }}</dt>
                <dd class="whitespace-pre-wrap break-words text-muted">
                    <details v-if="field.value.length > 180">
                        <summary class="cursor-pointer">{{ field.value.slice(0, 180) }}…</summary>
                        <p>{{ field.value }}</p>
                    </details>
                    <template v-else>{{ field.value }}</template>
                </dd>
            </div>
        </dl>
        <div v-if="review && !review.decision" class="mt-3 flex flex-wrap gap-2">
            <UButton size="xs" label="Allow once" :disabled="!available" @click="review.choose('once')" />
            <UButton v-if="!target.alwaysAsk && action && !action.alwaysAsk" size="xs" variant="outline"
                label="Always allow" :disabled="!available" @click="review.choose('always')" />
            <UButton size="xs" color="neutral" variant="ghost" label="Don’t allow" @click="review.choose('decline')" />
        </div>
    </details>
</template>
