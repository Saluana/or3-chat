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
const tree = ref<{ replaceValues: (values: Record<string, string | boolean>) => void } | null>(null);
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

watch([() => props.width, () => JSON.stringify(Object.entries(settings.value).sort())], () => {
    if (mounted.value) void renderWidget();
});

watch(view, (current) => {
    if (current) error.value = null;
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
        if (delivered?.fieldValues && mounted.value?.viewId === mount.viewId) tree.value?.replaceValues(delivered.fieldValues);
    } catch {
        if (mounted.value?.viewId === mount.viewId) error.value = 'The plugin could not complete this action.';
    } finally {
        if (mounted.value?.viewId === mount.viewId) busy.value = false;
    }
}
</script>

<template>
    <section v-if="definition" class="chat-home-widget" :aria-label="definition.label">
        <header class="chat-home-widget-header">
            <UIcon :name="definition.icon.replace('lucide:', 'i-lucide-')" class="chat-home-widget-icon" aria-hidden="true" />
            <h3 class="chat-home-widget-title">{{ (view && !preview ? view.title : definition.preview.title) || definition.label }}</h3>
        </header>
        <div v-if="error" role="status" class="chat-home-widget-error">
            <UIcon name="i-lucide-circle-alert" class="size-5" aria-hidden="true" />
            <span>{{ error }}</span>
            <UButton size="sm" color="neutral" variant="soft" @click="retry">Try again</UButton>
        </div>
        <UButton
            v-else-if="definition.kind === 'action' && !preview && mounted"
            :icon="definition.icon.replace('lucide:', 'i-lucide-')"
            :loading="busy"
            block
            @click="invoke()"
        >
            {{ definition.label }}
        </UButton>
        <PortableUiTree
            v-else-if="view && !preview && draft"
            ref="tree"
            class="chat-home-widget-body"
            :nodes="view.nodes"
            :store="draft.values"
            :retained-dirty-keys="draft.dirty"
            :disabled="busy"
            @ui-event="invoke"
        />
        <div v-else class="chat-home-widget-body" inert :aria-busy="preview ? undefined : true"
            :class="{ 'chat-home-widget-loading': !preview }">
            <PortableUiTree :nodes="definition.preview.nodes" disabled />
        </div>
    </section>
</template>

<style scoped>
.chat-home-widget {
    display: grid;
    gap: 12px;
    min-width: 0;
    min-height: 88px;
}
.chat-home-widget-header {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    color: var(--md-on-surface-variant);
}
.chat-home-widget-icon {
    flex: none;
    width: 16px;
    height: 16px;
    color: var(--md-primary);
}
.chat-home-widget-title {
    min-width: 0;
    overflow: hidden;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.chat-home-widget-body { min-width: 0; }
.chat-home-widget-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    color: var(--md-on-surface-variant);
    font-size: 14px;
}
/* The static preview doubles as a skeleton with the widget's final shape. */
.chat-home-widget-loading {
    opacity: 0.55;
    animation: chat-home-widget-pulse 1.4s var(--app-motion-easing-standard, ease) infinite alternate;
}
@keyframes chat-home-widget-pulse {
    to { opacity: 0.3; }
}
@media (prefers-reduced-motion: reduce) {
    .chat-home-widget-loading { animation: none; }
}
</style>
