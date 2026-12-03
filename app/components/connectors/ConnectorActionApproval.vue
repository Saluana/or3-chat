<script setup lang="ts">
import { makeLeavingInert } from '~/utils/motion';
import { computed, shallowRef, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { activeConnectorReview } from '~/utils/connectors/action-review';
import { asConnectorRecord } from '~/utils/connectors/mcp-client';
import { connectorExpiredText, connectorUncertainText, connectorUploadArgsSchema, connectorUploadHost, type ConnectorApproval } from '~~/shared/chat/cloud-connectors';
import { chatFileDetails } from '~/utils/connectors/chat-files';

const props = defineProps<{ card: ToolCardContext; target: ConnectorApproval }>();
const api = useConnectors();
const review = computed(() => activeConnectorReview(props.target, props.card));
const connector = computed(() => api.connectors.value.find(row => row.id === props.target.connectorId));
const action = computed(() => connector.value?.actions.find(action => action.toolName === props.target.toolName));
const available = computed(() => connector.value?.revision === props.target.revision &&
    connector.value?.status === 'ready' && action.value?.mode === 'ask');
const alwaysRequiresApproval = computed(() => props.target.alwaysAsk || action.value?.alwaysAsk === true);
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
// A file upload shows what leaves the chat and where it goes. Its address carries the service's upload credential.
const uploadHost = computed(() => action.value && 'upload' in action.value && action.value.upload
    ? connectorUploadHost(props.card.args) : undefined);
const uploadFile = shallowRef<{ name: string; size: number } | null>();
watch([uploadHost, () => props.card.args], async ([host, args], _previous, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    uploadFile.value = undefined;
    if (!host) return;
    const details = await chatFileDetails(props.target.threadId, connectorUploadArgsSchema.safeParse(args).data?.file).catch(() => undefined);
    if (current) uploadFile.value = details ?? null;
}, { immediate: true });
const size = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const fields = computed(() => uploadHost.value ? [
    { key: 'file', label: 'File', value: uploadFile.value ? `${uploadFile.value.name} · ${size(uploadFile.value.size)}`
        : uploadFile.value === null ? 'Not found in this chat' : 'Checking…' },
    { key: 'destination', label: 'Sends to', value: uploadHost.value },
] : Object.entries(asConnectorRecord(props.card.args) ?? {})
    .map(([key, value]) => ({ key, label: label(key), value: readable(value) })));

const shieldIcon = useIcon('ui.shield');
</script>

<template>
    <section class="connector-approval or3-new-content" :aria-label="`${target.service} · ${target.action}`">
        <header class="flex items-start gap-2.5">
            <UIcon :name="shieldIcon" class="mt-0.5 size-4 shrink-0 text-(--md-on-surface-variant)" aria-hidden="true" />
            <div class="min-w-0 flex-1">
                <p class="break-words font-medium text-(--md-on-surface)">{{ target.action }}</p>
                <p class="break-words text-xs text-(--md-on-surface-variant)">{{ target.service }}</p>
            </div>
        </header>
        <p v-if="!review" class="connector-approval-note" role="status">{{ target.approved ? connectorUncertainText : connectorExpiredText }}</p>
        <p v-else-if="review.decision" class="connector-approval-note" role="status">
            {{ review.decision === 'decline' ? 'Declining…' : 'Running…' }}
        </p>
        <p v-else class="connector-approval-note">
            {{ available ? 'This action is waiting for your approval.' : 'This connector changed. Deny this request and try again.' }}
        </p>
        <dl v-if="review && fields.length" class="connector-approval-fields">
            <div v-for="field in fields" :key="field.key" class="min-w-0">
                <dt class="break-words text-xs text-(--md-on-surface-variant)">{{ field.label }}</dt>
                <dd class="whitespace-pre-wrap break-words text-(--md-on-surface)">
                    <details v-if="field.value.length > 180">
                        <summary class="cursor-pointer">{{ field.value.slice(0, 180) }}…</summary>
                        <p>{{ field.value }}</p>
                    </details>
                    <template v-else>{{ field.value }}</template>
                </dd>
            </div>
        </dl>
        <Transition name="or3-reveal" @before-leave="makeLeavingInert">
        <div v-if="review && !review.decision" class="grid gap-2">
            <div role="group" aria-label="Tool approval" class="flex flex-wrap gap-2">
                <UButton size="xs" label="Allow once" :disabled="!available" @click="review.choose('once')" />
                <UButton size="xs" variant="outline" color="neutral" label="Always allow"
                    :disabled="!available || alwaysRequiresApproval" @click="review.choose('always')" />
                <UButton size="xs" color="neutral" variant="ghost" label="Deny" @click="review.choose('decline')" />
            </div>
            <p v-if="available" class="connector-approval-note">
                {{ alwaysRequiresApproval ? 'This tool needs approval every time.'
                    : uploadHost ? `Always allow lets this connector send your chat files to ${uploadHost} without asking.`
                    : 'Always allow remembers this tool for your chats.' }}
            </p>
        </div>
        </Transition>
    </section>
</template>

<style scoped>
.connector-approval {
    display: grid;
    gap: 0.75rem;
    margin: 0.75rem 0;
    padding: 0.875rem;
    font-size: 0.875rem;
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}
.connector-approval :where(p, dl, dd) {
    margin: 0;
}
.connector-approval-note {
    margin: 0;
    color: var(--md-on-surface-variant);
    font-size: 0.8125rem;
}
.connector-approval-fields {
    display: grid;
    gap: 0.5rem;
    margin: 0;
    padding: 0.625rem 0.75rem;
    background: var(--md-surface-container);
    border-radius: var(--md-border-radius);
}
</style>
