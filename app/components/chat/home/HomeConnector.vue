<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import { useWidgetReadAccess } from './widget-read-access';
import { useDocumentVisibility } from '@vueuse/core';
import { readWidgetConnector, widgetReads, useConnectors } from '~/composables/connectors/useConnectors';
import type { WidgetConnector } from '~~/shared/workspace-chat-home/connector';
import type { BindingValues } from '~~/shared/workspace-chat-home/source';
import { subscribeSource } from './widget-source-runtime';

const props = defineProps<{
    userId: string; workspaceId: string; blockId: string; assetId: string;
    connector: WidgetConnector; preview: boolean; visible: boolean;
}>();
const emit = defineEmits<{ values: [values: BindingValues | undefined] }>();
const { ready } = useConnectors();
const target = computed(() => widgetReads().find(row =>
    row.id === props.connector.id && row.action.name === props.connector.tool));
const minutes = computed(() => props.connector.refreshMinutes ?? 15);
const storage = computed(() => 'or3:widget-connector:' + JSON.stringify([
    props.userId, props.workspaceId, props.blockId, props.assetId,
]));
// An approval belongs to one device, account, design and exact Dashboard
// grant. Keep credentials, action arguments and results out of localStorage.
const signature = computed(() => {
    const row = target.value;
    return row && JSON.stringify([storage.value, row.cloud, row.grant, row.revision, row.action.toolName, props.connector]);
});
const { digest, allowed, checking, issue, restore, permit } = useWidgetReadAccess(storage, signature);
const visibility = useDocumentVisibility();
const subscription = shallowRef<ReturnType<typeof subscribeSource>>();
watch([allowed, signature, () => props.preview], ([enabled, key, preview], _, cleanup) => {
    const row = target.value;
    if (!enabled || !key || !row) return;
    const { userId, workspaceId, blockId, assetId, connector } = props;
    const run = subscribeSource('connector:' + digest.value + ':' + preview, async signal => {
        restore();
        if (!allowed.value || signature.value !== key) throw Error('Access changed');
        const values = await readWidgetConnector(row, connector, { userId, workspaceId, blockId, assetId, preview }, signal);
        return { rows: [], values };
    }, undefined, minutes.value);
    subscription.value = run;
    const stop = watch([() => props.visible, visibility], ([visible, state]) => {
        run.visible(visible && state === 'visible');
    }, { immediate: true });
    cleanup(() => {
        stop();
        run.dispose();
        subscription.value = undefined;
    });
}, { flush: 'sync' });
watch(() => subscription.value?.state, state => {
    emit('values', state?.error ? undefined : state?.values);
}, { deep: true });
</script>

<template>
    <div class="text-xs text-muted" :data-widget-pending="subscription?.state.busy || undefined">
        <p v-if="!ready || checking" class="or3-loading-delay">Checking connectors…</p>
        <p v-else-if="!target">Check Dashboard → Connectors. This widget needs automatic read access to {{ connector.tool }}.</p>
        <template v-else-if="!allowed">
            <p>Allow {{ target.name }} · {{ connector.tool }} every {{ minutes }} min while visible?</p>
            <pre class="whitespace-pre-wrap break-all">{{ JSON.stringify(connector.args, null, 2) }}</pre>
            <p>Your results stay private. Published settings and arguments are shared with the workspace.</p>
            <UButton size="xs" variant="soft" :disabled="!digest" @click="permit(true)">Allow automatic reads</UButton>
        </template>
        <template v-else>
            <div class="flex items-center justify-between">
                <span>{{ target.name }} · {{ connector.tool }}</span>
                <UButton color="neutral" variant="ghost" size="xs" @click="permit(false)">Stop automatic reads</UButton>
            </div>
            <p v-if="subscription?.state.error" role="status">
                {{ subscription.state.error }}
                <UButton size="xs" variant="ghost" @click="subscription.retry()">Retry</UButton>
            </p>
        </template>
        <p v-if="issue" role="status">{{ issue }}</p>
    </div>
</template>
