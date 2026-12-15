<script setup lang="ts">
import type { BindingValues } from '~~/shared/workspace-chat-home/source';
import HomeSource from './HomeSource.vue';
import HomeWeather from './HomeWeather.vue';
import { useNuxtApp } from '#imports';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useElementVisibility } from '@vueuse/core';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import { workspaceHomeAssetPath } from '~~/shared/workspace-chat-home/schema';
import { widgetHtml, widgetPrompt, type GeneratedBlock } from '~~/shared/workspace-chat-home/generated';
import { controlKeys, readMemory, updateMemory, widgetChange, type WidgetMemory } from './widget-memory';

const props = defineProps<{ block: GeneratedBlock; html?: string; preview?: boolean; previewWorkspaceId?: string; weatherReadScope?: string; canEdit?: boolean }>();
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
const frame = ref<HTMLIFrameElement>();
const visible = useElementVisibility(root);
const viewActive = useCachedViewActivity();
const budget = useToolCardFrameBudget();
const admitted = ref(false);
const height = ref(112);
const failed = ref('');
const weather = ref<'static' | 'animated'>();
const storageError = ref(false);
const hasMemory = ref(false);
const ready = ref(false);
const rendered = ref(false);
const liveValues = ref<BindingValues>();
watch([scope, () => props.html, () => props.block.assetId], () => {
    liveValues.value = undefined;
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
const activeId = Symbol('home-widget');
// Keep a scrolled-out widget warm until another visible frame needs its slot.
// Intersection alone cannot tell whether a cached tab is active.
let registered = false;
watch([visible, viewActive, failed], ([inView, active, failure]) => {
    if (failure) {
        budget?.release(activeId);
        registered = admitted.value = false;
        return;
    }
    const show = inView && active;
    if (registered) {
        budget?.touch(activeId, show);
        return;
    }
    // Home is a short, bounded layout. Measure it before the first scroll
    // while keeping chat history lazy and respecting the shared frame cap.
    if (!show && (props.preview || !active || !budget)) return;
    registered = true;
    admitted.value = budget?.acquire(activeId, () => { admitted.value = false; }, show, () => { admitted.value = true; }, true) ?? true;
}, { immediate: true });
onBeforeUnmount(() => budget?.release(activeId));
let reset = () => {};
// Moving a keyed row can reload the same iframe DOM node. Its document
// loses the transferred port, so reconnect and replay the current values.
const reload = ref(0);
watch([reload, frame, scope, () => props.html, () => props.block.assetId, () => JSON.stringify(props.block.fields)], async ([generation, element, key], previous, cleanup) => {
    ready.value = false;
    if (!element) return;
    const host = element;
    const controller = new AbortController();
    const channel = new MessageChannel();
    const port = channel.port1;
    // Sandboxed frames can report device pixels as their viewport width
    // when the browser window moves between different display scales.
    let width = element.clientWidth;
    const resize = new ResizeObserver(() => {
        if (!element.clientWidth || width === element.clientWidth) return;
        width = element.clientWidth;
        port.postMessage({ width });
    });
    storageError.value = hasMemory.value = false;
    function colors() {
        const style = getComputedStyle(host);
        return { color: style.color, primary: style.getPropertyValue('--md-primary') };
    }
    const syncColors = () => port.postMessage(colors());
    // Replay the last snapshot when a suspended frame becomes ready. A
    // disconnect sends an empty snapshot to clear all formerly bound values.
    const stopValues = watch([ready, liveValues], ([loaded, values]) => {
        if (loaded && props.block.source?.bindings)
            port.postMessage({ values: values ? JSON.parse(JSON.stringify(values)) : {} });
    });
    const stopTheme = watch(() => theme.current.value, syncColors, { flush: 'post' });
    const observer = new MutationObserver(syncColors);
    observer.observe(document.documentElement, { attributes: true });
    const timeout = setTimeout(() => { failed.value = 'Widget took too long to load.'; }, 8000);
    cleanup(() => {
        clearTimeout(timeout);
        resize.disconnect();
        observer.disconnect();
        stopValues();
        stopTheme();
        controller.abort();
        port.close();
        channel.port2.close();
        reset = () => {};
    });
    let state: WidgetMemory = {};
    let keys: string[] | undefined;
    async function change(input: ReturnType<typeof widgetChange.parse> | null) {
        try {
            state = key ? await updateMemory(key, input, keys) : input ? { ...state, [input.key]: input.value } : {};
            if (controller.signal.aborted) return;
            hasMemory.value = !!Object.keys(state).length;
            storageError.value = false;
            port.postMessage({ state });
        } catch { if (!controller.signal.aborted) storageError.value = true; }
    }
    reset = () => { if (window.confirm('Reset your saved progress for this widget on this device?')) void change(null); };
    port.onmessage = async event => {
        if (controller.signal.aborted) return;
        if (!keys) {
            keys = controlKeys.safeParse(event.data?.keys).data;
            if (!keys) {
                failed.value = 'Could not render this design.';
                return;
            }
            if (key) state = await readMemory(key, keys).catch(() => {
                if (!controller.signal.aborted) storageError.value = true;
                return {};
            });
            if (controller.signal.aborted) return;
            hasMemory.value = !!Object.keys(state).length;
            port.postMessage({ state });
        } else if (Number.isFinite(event.data?.height)) {
            weather.value = ['animated', 'static'].includes(event.data.weather) ? event.data.weather : undefined;
            height.value = Math.max(weather.value ? 0 : 40, Math.min(480, event.data.height));
            rendered.value = ready.value = true;
            clearTimeout(timeout);
        } else {
            const parsed = widgetChange.safeParse(event.data);
            if (parsed.success) void change(parsed.data);
            else failed.value = 'Could not render this design.';
        }
    };
    try {
        const reloaded = previous?.[1] === element && previous[0] !== generation;
        const loaded = reloaded ? Promise.resolve() : new Promise<void>(resolve => {
            element.addEventListener('load', () => resolve(), { once: true, signal: controller.signal });
            controller.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (!reloaded) element.src = '/or3/home-widget-frame';
        const html = widgetHtml.parse(props.html ?? await $fetch<string, string>(workspaceHomeAssetPath(props.block.assetId), {
            responseType: 'text', signal: controller.signal,
        }));
        await loaded;
        if (controller.signal.aborted) return;
        element.addEventListener('load', () => { reload.value++; }, { once: true, signal: controller.signal });
        element.contentWindow?.postMessage('widget', '*', [channel.port2]);
        width = element.clientWidth;
        resize.observe(element);
        port.postMessage({ html, width, state, fields: JSON.parse(JSON.stringify(props.block.fields)), ...colors() });
    } catch { if (!controller.signal.aborted) failed.value = 'Could not load the widget design.'; }
});
</script>

<template>
    <section ref="root" class="home-design not-prose relative w-full min-w-0 text-start" :aria-label="block.title">
        <div v-if="failed" role="status" class="text-sm">
            {{ failed }}
            <UButton size="xs" color="neutral" variant="soft" @click="failed = ''">Retry</UButton>
        </div>
        <div v-else>
            <div v-if="!admitted" class="flex items-center justify-center" :style="{ minHeight: 'calc(' + height + 'px / var(--app-ui-zoom, 1))' }">
                <UButton size="sm" variant="soft" @click="budget?.activate(activeId)">Activate {{ block.title }}</UButton>
            </div>
            <!-- A ready frame must still inherit visibility from its cached tab. -->
            <iframe v-else ref="frame" sandbox="allow-scripts" referrerpolicy="no-referrer"
                :title="block.title" class="block w-full border-0" style="zoom: calc(1 / var(--app-ui-zoom, 1))"
                :style="{ height: height + 'px', visibility: ready && height ? 'inherit' : 'hidden' }" />
        </div>
        <div v-if="rendered">
            <HomeSource v-if="block.source && identity" v-bind="identity" :id="block.id"
                :source="block.source" @values="liveValues = $event" :preview="!!preview" :visible="visible && viewActive" />
            <HomeWeather v-if="weather" :visible="visible && viewActive" :key="weatherKey" :scope="scope" :read-scope="weatherReadScope" :animated="weather === 'animated'" @city="emit('city', $event)" />
        </div>
        <div v-if="ready || failed" class="home-design-tools absolute right-1 top-1">
            <slot v-if="preview" name="tools" />
            <UPopover v-else-if="canEdit || hasMemory || prompt">
                <UButton size="xs" color="neutral" variant="subtle" icon="i-lucide-ellipsis" :aria-label="'Options for ' + block.title" />
                <template #content="{ close }">
                    <div class="flex flex-col p-1">
                        <UButton v-if="block.action && prompt" color="neutral" variant="ghost" icon="i-lucide-message-square"
                            :title="prompt" @click="close(); emit('prompt', prompt)">{{ block.action.label }}</UButton>
                        <UButton v-if="canEdit" color="neutral" variant="ghost" @click="close(); emit('prompt', 'Edit the home widget “' + block.title + '” (' + block.id + '). I’d like to ')">Edit in chat</UButton>
                        <UButton v-if="hasMemory" color="neutral" variant="ghost" @click="close(); reset()">Reset my data</UButton>
                    </div>
                </template>
            </UPopover>
        </div>
        <p v-if="storageError" role="alert" class="text-xs">Couldn’t save or load progress on this device.</p>
    </section>
</template>

<style scoped>
@media (hover: hover) and (pointer: fine) {
    .home-design:not(:hover, :focus-within) .home-design-tools:not(:has([aria-expanded="true"])) {
        opacity: 0;
    }
}
</style>
