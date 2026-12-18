<script setup lang="ts">
import { publicWidgetUrl, type BindingValues } from '~~/shared/workspace-chat-home/source';
import SaveHomeWidget from './SaveHomeWidget.vue';
import HomeSource from './HomeSource.vue';
import HomeWeather from './HomeWeather.vue';
import { useNuxtApp } from '#imports';
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch, type ObjectDirective } from 'vue';
import { liveQuery } from 'dexie';
import { useElementVisibility } from '@vueuse/core';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import { readDesign } from './widget-assets';
import { initialWidgetHeight, observeWidgetColors, widgetColors } from './widget-layout';
import { mayHaveWidgetControls, widgetRendererDocument } from '~~/shared/workspace-chat-home/frame';
import { privateCacheEpoch } from '~/utils/private-cache-reset';
import { previousHeight, rememberHeight } from '../tool-cards/widget-size';
import WidgetSkeleton from './WidgetSkeleton.vue';
import { widgetHtml, widgetPrompt, type GeneratedBlock } from '~~/shared/workspace-chat-home/generated';
import { controlKeys, initialWidgetMemory, readMemory, updateMemory, widgetChange, type WidgetMemory } from './widget-memory';

const HomeTools = defineAsyncComponent(() => import('./HomeTools.vue'));
const HomeConnector = defineAsyncComponent(() => import('./HomeConnector.vue'));
const props = defineProps<{ block: GeneratedBlock; html?: string; inGrid?: boolean; preview?: boolean; previewWorkspaceId?: string; weatherReadScope?: string; canEdit?: boolean }>();
const emit = defineEmits<{ prompt: [text: string]; ready: [value: boolean]; city: [value: string] }>();
const session = useSessionContext({ autoLoad: false });
const identity = computed(() => {
    const current = session.data.value?.session;
    if (!current?.user?.id || !current.workspace?.id) return;
    if (props.preview && (current.role !== 'owner' || props.previewWorkspaceId !== current.workspace.id)) return;
    return { userId: current.user.id, workspaceId: current.workspace.id };
});
const scope = computed(() => {
    const current = session.data.value?.session;
    return !props.preview && current?.user?.id && current.workspace?.id
        ? JSON.stringify([current.user.id, current.workspace.id, props.block.id]) : undefined;
});
const root = ref<HTMLElement>();
const visible = useElementVisibility(root);
const viewActive = useCachedViewActivity();
const budget = useToolCardFrameBudget();
const activeId = Symbol('home-widget');
const admitted = ref(false);
const registered = ref(false);
function acquireSlot(show: boolean) {
    registered.value = true;
    admitted.value = budget?.acquire(activeId, () => { admitted.value = false; }, show,
        () => { admitted.value = true; }, true) ?? true;
}
// Reserve Home's slot on the very first render, including SSR. Until the
// intersection is known this is a preload and cannot evict a visible frame.
if (viewActive.value && (!props.preview || visible.value)) acquireSlot(visible.value);
// Grid tiles already own their scroll area. Let the frame fill its content
// there, while keeping a compact, expandable preview in the transcript.
const measuredHeight = ref(initialWidgetHeight);
const expanded = ref(false);
const height = computed(() => props.inGrid || expanded.value ? measuredHeight.value : Math.min(480, measuredHeight.value));
const failed = ref('');
const weather = ref<'static' | 'animated'>();
const storageError = ref(false);
const hasMemory = ref(false);
const ready = ref(false);
const rendered = ref(false);
const destination = ref('');
const liveValues = ref<BindingValues>();
const reading = computed(() => admitted.value && visible.value && viewActive.value && !failed.value);
const revision = computed(() => props.preview ? undefined : session.data.value?.workspaceHome?.revision);
const heightKey = computed(() => scope.value && JSON.stringify(['home', scope.value, revision.value, props.block.assetId]));
watch([() => identity.value?.userId, () => identity.value?.workspaceId, () => props.block.id,
    () => JSON.stringify(props.block.source), () => JSON.stringify(props.block.connector),
    () => JSON.stringify(props.block.tools), () => (props.block.connector || props.block.tools) && props.block.assetId, () => props.preview],
    () => { liveValues.value = undefined; }, { flush: 'sync' });
watch([viewActive, liveValues], () => { destination.value = ''; });
// One sandbox document per design. A change of user or design must discard
// the old port, while geometry, theme and visibility only update it in place.
const documentKey = ref(0);
const serializedFields = computed(() => props.block.fields?.length ? JSON.stringify(props.block.fields) : '');
watch([scope, revision, () => identity.value?.userId, () => identity.value?.workspaceId,
    () => props.html, () => props.block.id, () => props.block.assetId, serializedFields], () => {
    documentKey.value++;
    ready.value = false;
    measuredHeight.value = initialWidgetHeight;
    expanded.value = false;
    rendered.value = false;
    weather.value = undefined;
    failed.value = '';
});
watch(ready, value => emit('ready', value));
const prompt = computed(() => widgetPrompt(props.block));
const theme = useNuxtApp().$theme;
const weatherKey = computed(() => scope.value ?? JSON.stringify([
    session.data.value?.session?.user?.id, props.previewWorkspaceId, props.block.id,
]));
// Keep a scrolled-out widget warm until another visible frame needs its slot.
// Intersection alone cannot tell whether a cached tab is active.
watch([visible, viewActive, failed, () => props.preview], ([inView, active, failure, preview], previous) => {
    const show = inView && active;
    if (failure || (preview && !previous[3] && !show)) {
        budget?.release(activeId);
        registered.value = admitted.value = false;
        return;
    }
    if (registered.value) budget?.touch(activeId, show);
    else if (active && (!preview || inView)) acquireSlot(show);
});
onBeforeUnmount(() => budget?.release(activeId));
let frame: ReturnType<typeof startFrame> | undefined;
// Vue has applied sandbox and referrerpolicy by beforeMount. Start navigation
// before insertion (or during hydration), without putting srcdoc in SSR HTML.
// Mounted runs after the whole sibling batch is in the DOM, even in Suspense.
const vWidgetFrame: ObjectDirective<HTMLIFrameElement> = {
    beforeMount(host) { frame = startFrame(host); },
    mounted() { frame?.measure(); },
    beforeUnmount() {
        frame?.dispose();
        frame = undefined;
        ready.value = false;
    },
};
function startFrame(host: HTMLIFrameElement, loaded = false) {
    ready.value = false;
    const epoch = privateCacheEpoch();
    const key = scope.value;
    const sizeKey = heightKey.value;
    const controller = new AbortController();
    const channel = new MessageChannel();
    const port = channel.port1;
    const stale = () => controller.signal.aborted || epoch !== privateCacheEpoch() || key !== scope.value;
    let html: string | undefined;
    // Sandboxed frames can report device pixels as their viewport width
    // when the browser window moves between different display scales.
    let connected = false;
    let width = 0;
    let colors: ReturnType<typeof widgetColors> | undefined;
    function reserveHeight() {
        if (sizeKey) measuredHeight.value = previousHeight(sizeKey + ':' + width, width) ?? measuredHeight.value;
    }
    function measure() {
        if (stale()) return;
        width = host.clientWidth;
        colors = widgetColors(host);
        reserveHeight();
        connect();
    }
    const resize = new ResizeObserver(([entry]) => {
        if (!entry) return;
        const next = Math.round(entry.contentRect.width);
        if (!next || width === next) return;
        width = next;
        if (!ready.value) reserveHeight();
        if (connected) port.postMessage({ width });
    });
    storageError.value = hasMemory.value = false;
    function syncColors() {
        if (!colors) return; // Initial layout still owns the first palette read.
        colors = widgetColors(host);
        if (connected) port.postMessage(colors);
    }
    // Include cached bindings in the first measurement. Otherwise the
    // preview briefly shrinks to its empty template on every remount.
    resize.observe(host);
    const snapshot = () => liveValues.value ? JSON.parse(JSON.stringify(liveValues.value)) : {};
    const stopValues = watch(liveValues, () => {
        if (connected) port.postMessage({ values: snapshot() });
    });
    const stopTheme = watch(() => theme.current.value, syncColors, { flush: 'post' });
    const stopColors = observeWidgetColors(syncColors);
    const timeout = setTimeout(() => { failed.value = 'Widget took too long to load.'; }, 8000);
    function dispose() {
        clearTimeout(timeout);
        resize.disconnect();
        stopColors();
        stopValues();
        stopTheme();
        controller.abort();
        port.close();
        channel.port2.close();
    }
    let state: WidgetMemory = {};
    let keys: string[] | undefined;
    function deliver(saved: WidgetMemory) {
        if (stale()) return;
        state = saved;
        hasMemory.value = !!Object.keys(state).length;
        port.postMessage({ state });
    }
    let observing = false;
    async function change(input: ReturnType<typeof widgetChange.parse> | null) {
        try {
            const saved = key ? await updateMemory(key, input, keys) : input ? { ...state, [input.key]: input.value } : {};
            if (stale()) return;
            storageError.value = false;
            if (!observing) deliver(saved);
        } catch { if (!stale()) storageError.value = true; }
    }
    function reset() {
        if (window.confirm('Reset your saved progress for this widget on this device?')) void change(null);
    }
    port.onmessage = event => {
        if (stale()) return;
        if (!keys) {
            keys = controlKeys.safeParse(event.data?.keys).data;
            if (!keys) {
                failed.value = 'Could not render this design.';
                return;
            }
            const legacy = !Number.isFinite(event.data.height);
            if (key && keys.length) {
                const controls = keys;
                observing = true;
                // Reconcile archived keys and observe future commits without
                // making first paint wait for a second database transaction.
                const subscription = liveQuery(() => readMemory(key, controls)).subscribe({
                    next(saved) {
                        if (legacy || JSON.stringify(saved) !== JSON.stringify(state)) deliver(saved);
                    },
                    error() {
                        observing = false;
                        if (stale()) return;
                        storageError.value = true;
                        if (legacy) deliver({});
                    },
                });
                controller.signal.addEventListener('abort', () => subscription.unsubscribe(), { once: true });
            } else hasMemory.value = false;
            // A cached older renderer reports keys first and awaits state.
            if (legacy) {
                port.postMessage({ state, values: snapshot() });
                return;
            }
        } else if (typeof event.data?.link === 'string') {
            const url = publicWidgetUrl(event.data.link);
            if (url && visible.value && viewActive.value && props.block.source?.bindings?.some(b =>
                b.link && liveValues.value?.[(b.repeat ?? '') + ':' + b.path]?.includes(url))) destination.value = url;
            return;
        }
        if (Number.isFinite(event.data?.height)) {
            weather.value = ['animated', 'static'].includes(event.data.weather) ? event.data.weather : undefined;
            measuredHeight.value = Math.max(weather.value ? 0 : 40, Math.min(4096, event.data.height));
            if (sizeKey) rememberHeight(sizeKey + ':' + width, width, measuredHeight.value);
            rendered.value = ready.value = true;
            clearTimeout(timeout);
        } else {
            const parsed = widgetChange.safeParse(event.data);
            if (parsed.success) void change(parsed.data);
            else failed.value = 'Could not render this design.';
        }
    };
    function fail() {
        if (!stale()) failed.value = 'Could not load the widget design.';
    }
    // Moving a keyed row can reload the same DOM node. Its new document
    // needs a fresh port and the current values, without another navigation.
    function reconnect() {
        if (stale()) return;
        dispose();
        frame = startFrame(host, true);
        frame.measure();
    }
    // Navigation, the batched layout read and any design/progress I/O run
    // concurrently. The last one to finish transfers the port in the same turn.
    function connect() {
        if (!loaded || !colors || html === undefined || connected || stale()) return;
        try {
            hasMemory.value = !!Object.keys(state).length;
            host.addEventListener('load', reconnect, { once: true, signal: controller.signal });
            host.contentWindow?.postMessage('widget', '*', [channel.port2]);
            const fields = serializedFields.value ? JSON.parse(serializedFields.value) : [];
            port.postMessage({ html, width, state, values: snapshot(), fields, ...colors });
            connected = true;
        } catch { fail(); }
    }
    async function prepare() {
        if (!loaded) {
            host.addEventListener('load', () => { loaded = true; connect(); }, { once: true, signal: controller.signal });
            host.srcdoc = widgetRendererDocument();
        }
        const design = props.html !== undefined ? widgetHtml.parse(props.html) : readDesign(
            session.data.value?.workspaceHome, identity.value?.userId, identity.value?.workspaceId,
            props.block.assetId, controller.signal);
        const parsed = typeof design === 'string' ? design : await design;
        if (stale()) return;
        if (key && mayHaveWidgetControls(parsed)) {
            try { state = await initialWidgetMemory(key); }
            catch { if (!stale()) storageError.value = true; }
        }
        html = parsed;
        connect();
    }
    void prepare().catch(fail);
    return { measure, reset, dispose };
}
</script>

<template>
    <section ref="root" class="home-design not-prose relative w-full min-w-0 text-start" :aria-label="block.title"
        :data-widget-ready="ready || !!failed || undefined">
        <div v-if="failed" role="status" class="text-sm">
            {{ failed }}
            <UButton size="xs" color="neutral" variant="soft" @click="failed = ''">Retry</UButton>
        </div>
        <div v-else class="relative" :aria-busy="!ready">
            <div v-if="!admitted || (!preview && !scope && html === undefined)" class="flex items-center justify-center" :style="{ minHeight: 'calc(' + height + 'px / var(--app-ui-zoom, 1))' }">
                <UButton v-if="!admitted && registered && visible" size="sm" variant="soft" @click="budget?.activate(activeId)">Activate {{ block.title }}</UButton>
            </div>
            <!-- A ready frame must still inherit visibility from its cached tab. -->
            <iframe v-else :key="documentKey" v-widget-frame sandbox="allow-scripts" referrerpolicy="no-referrer"
                :title="block.title" class="block w-full border-0" style="zoom: calc(1 / var(--app-ui-zoom, 1))"
                :style="{ height: height + 'px', visibility: ready && height ? 'inherit' : 'hidden' }" />
            <WidgetSkeleton v-if="!ready && (admitted || !registered || !visible)" class="absolute inset-0" style="min-height: 0" />
        </div>
        <UButton v-if="!inGrid && ready && measuredHeight > 480" size="xs" variant="ghost"
            :aria-expanded="expanded" @click="expanded = !expanded">{{ expanded ? 'Collapse widget' : 'Expand widget' }}</UButton>
        <div v-if="destination" class="flex flex-wrap items-center gap-2 text-sm" role="status">
            <a class="break-all underline" :href="destination" target="_blank" rel="noopener noreferrer"
                @click="destination = ''">Open {{ destination }} ↗</a>
            <button type="button" @click="destination = ''">Cancel</button>
        </div>
        <!-- Start approved data reads alongside the frame. Keep the source
             mounted during eviction, and reveal its controls with the design. -->
        <div v-if="rendered || (admitted && !failed)" v-show="ready" :inert="!ready || undefined">
            <HomeTools v-if="block.tools && identity" v-bind="identity" :block-id="block.id"
                :asset-id="block.assetId" :tools="block.tools" :preview="!!preview"
                :visible="reading" :loading="!ready" @values="liveValues = $event" />
            <HomeConnector v-else-if="block.connector && identity" v-bind="identity" :block-id="block.id"
                :asset-id="block.assetId" :connector="block.connector" :preview="!!preview"
                :visible="reading" @values="liveValues = $event" />
            <HomeSource v-else-if="block.source && identity" v-bind="identity" :id="block.id"
                :source="block.source" @values="liveValues = $event" :preview="!!preview" :visible="reading" />
            <HomeWeather v-if="weather && !block.tools && !block.connector" :visible="visible && viewActive && !failed" :key="weatherKey" :scope="scope" :read-scope="weatherReadScope" :animated="weather === 'animated'" @city="emit('city', $event)" />
        </div>
        <div v-if="ready || failed || (preview && $slots.tools)" class="home-design-tools absolute right-2 top-2">
            <slot v-if="preview" name="tools" />
            <UPopover v-else-if="canEdit || hasMemory || prompt">
                <UButton size="xs" color="neutral" variant="subtle" icon="i-lucide-ellipsis" :aria-label="'Options for ' + block.title" />
                <template #content="{ close }">
                    <div class="flex flex-col p-1">
                        <UButton v-if="block.action && prompt" color="neutral" variant="ghost" icon="i-lucide-message-square"
                            :title="prompt" @click="close(); emit('prompt', prompt)">{{ block.action.label }}</UButton>
                        <SaveHomeWidget v-if="canEdit" :block="block" />
                        <UButton v-if="canEdit" color="neutral" variant="ghost" @click="close(); emit('prompt', 'Edit the home widget “' + block.title + '” (' + block.id + '). I’d like to ')">Edit in chat</UButton>
                        <UButton v-if="hasMemory" color="neutral" variant="ghost" @click="close(); frame?.reset()">Reset my data</UButton>
                    </div>
                </template>
            </UPopover>
        </div>
        <p v-if="storageError" role="alert" class="text-xs">Couldn’t save or load progress on this device.</p>
    </section>
</template>

<style scoped>
.home-design-tools {
    z-index: 1;
    border-radius: var(--md-border-radius-full, 999px);
    background: linear-gradient(var(--md-surface, Canvas), var(--md-surface, Canvas)), Canvas;
    color: var(--md-on-surface, CanvasText);
    box-shadow: 0 1px 5px rgb(0 0 0 / .2), 0 0 0 1px rgb(128 128 128 / .32);
}
.home-design-tools:empty { display: none; }
.home-design-tools :deep(button) {
    display: grid;
    place-items: center;
    min-width: 32px;
    min-height: 32px;
    padding: 0;
    border-radius: inherit;
    background: inherit;
    color: inherit;
}
@media (hover: hover) and (pointer: fine) {
    .home-design:not(:hover, :focus-within) .home-design-tools:not(:has([aria-expanded="true"])) {
        opacity: 0;
        pointer-events: none;
    }
}
</style>
