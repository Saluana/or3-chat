<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PortableUiEvent } from '~~/shared/plugins/isolation/ui-primitives';
import { isHostAction } from '~/utils/plugins/portable-host-actions';
import { useChatHomeWidgets } from '~/composables/plugins/useChatHomeWidgets';
import { openPortablePane } from '~/composables/plugins/portable-pane';
import {
    dispatchPortableChatHomeWidget,
    ensurePortableClientActivation,
    getPortableChatHomeWidgetView,
    getPortableClientDraft,
    getPortableClientSource,
    mountPortableChatHomeWidget,
    restartPortableClient,
    unmountPortableChatHomeWidget,
    usePortableActivations,
} from '~/composables/plugins/portable-client-runtime';
import type { PortableChatHomeWidgetMount } from '../../../packages/plugin-sdk/src/portable-runtime';
import PortableUiTree from './PortableUiTree.vue';

const props = defineProps<{
    pluginId: string;
    widgetId: string;
    placementId: string;
    width: 'compact' | 'regular';
    settings?: Readonly<Record<string, string>>;
    preview?: boolean;
}>();

const catalog = useChatHomeWidgets();
const definition = computed(() => catalog.value.find(
    (widget) => widget.pluginId === props.pluginId && widget.id === props.widgetId,
));
const activations = usePortableActivations();
const activation = computed(() => activations.get(props.pluginId));
const mounted = ref<PortableChatHomeWidgetMount | null>(null);
const ready = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const view = computed(() => mounted.value ? getPortableChatHomeWidgetView(mounted.value.viewId) : null);
const draft = computed(() => {
    const source = getPortableClientSource(props.pluginId);
    if (!mounted.value || !source || !view.value) return undefined;
    return getPortableClientDraft(props.pluginId, source.workspaceId, mounted.value.viewId);
});
const settings = computed(() => Object.fromEntries((definition.value?.settings ?? []).flatMap(
    (field) => {
        const value = props.settings?.[field.id];
        return value !== undefined && field.choices.some((choice) => choice.value === value)
            ? [[field.id, value]] : [];
    },
)));
let mountAttempt = 0;

function release() {
    mountAttempt++;
    if (mounted.value) unmountPortableChatHomeWidget(mounted.value);
    mounted.value = null;
    error.value = null;
    busy.value = false;
}

onMounted(() => { ready.value = true; });
onBeforeUnmount(release);

watch(
    () => [ready.value, props.preview, props.pluginId, props.widgetId, props.placementId,
        getPortableClientSource(props.pluginId)?.descriptor.descriptorKey,
        activation.value?.status, activation.value?.generation] as const,
    () => {
        release();
        if (!ready.value || props.preview || !definition.value) return;
        const current = activation.value;
        if (!current) {
            const attempt = mountAttempt;
            void ensurePortableClientActivation(props.pluginId).catch(() => {
                if (mountAttempt === attempt) error.value = 'The widget could not start.';
            });
        } else if (current.status === 'active') {
            void renderWidget();
        } else if (current.status === 'blocked' || current.status === 'stopped') {
            error.value = 'The widget could not start.';
        }
    },
    { immediate: true, flush: 'sync' },
);

watch([() => props.width, settings], () => {
    if (mounted.value) void renderWidget();
});

async function renderWidget() {
    const attempt = ++mountAttempt;
    const mount = {
        widgetId: props.widgetId,
        placementId: props.placementId,
        viewId: mounted.value?.viewId ?? `chat-home:${crypto.randomUUID()}`,
        width: props.width,
        settings: settings.value,
    };
    mounted.value = mount;
    error.value = null;
    try {
        await mountPortableChatHomeWidget(props.pluginId, mount);
        if (mountAttempt === attempt && definition.value?.kind === 'view' && !view.value) {
            error.value = 'The plugin did not render this widget.';
        }
    } catch {
        if (mountAttempt === attempt) error.value = 'The widget could not load.';
    }
}

async function retry() {
    if (busy.value) return;
    error.value = null;
    if (activation.value?.status === 'active') {
        await renderWidget();
        return;
    }
    try {
        await restartPortableClient(props.pluginId);
    } catch {
        error.value = 'The widget could not start.';
    }
}

async function invoke(event?: PortableUiEvent) {
    const mount = mounted.value;
    if (!mount || busy.value || props.preview) return;
    if (event && (event.kind !== 'action' || isHostAction(event.action))) return;
    const pluginId = props.pluginId;
    busy.value = true;
    error.value = null;
    try {
        const delivered = await dispatchPortableChatHomeWidget(mount, event && {
            action: event.action,
            formId: event.formId,
            values: event.values,
        });
        if (delivered && (event
            ? event.action === 'chat-home.open-pane' || event.action.startsWith('chat-home.open-pane:')
            : delivered.openPane)) {
            await openPortablePane(pluginId);
        }
    } catch {
        if (mounted.value?.viewId === mount.viewId) error.value = 'The plugin could not complete this action.';
    } finally {
        if (mounted.value?.viewId === mount.viewId) busy.value = false;
    }
}
</script>

<template>
    <section v-if="definition" class="min-h-28 min-w-0" :aria-label="definition.label">
        <div v-if="error" role="status" class="flex flex-wrap items-center gap-2 text-sm text-muted">
            <span>{{ error }}</span>
            <UButton size="xs" color="neutral" variant="outline" @click="retry">Retry</UButton>
        </div>
        <UButton
            v-else-if="definition.kind === 'action' && !preview && mounted"
            :icon="definition.icon.replace('lucide:', 'i-lucide-')"
            :loading="busy"
            @click="invoke()"
        >
            {{ definition.label }}
        </UButton>
        <template v-else-if="view && !preview">
            <h3 v-if="view.title" class="font-medium">{{ view.title }}</h3>
            <PortableUiTree
                v-if="draft"
                :nodes="view.nodes"
                :store="draft.values"
                :retained-dirty-keys="draft.dirty"
                :disabled="busy"
                @ui-event="invoke"
            />
        </template>
        <div v-else inert :aria-busy="preview ? undefined : true">
            <h3 v-if="definition.preview.title" class="font-medium">{{ definition.preview.title }}</h3>
            <PortableUiTree :nodes="definition.preview.nodes" disabled />
        </div>
    </section>
</template>
