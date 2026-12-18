<script setup lang="ts">
import { computed, ref, shallowRef, watch, onBeforeUnmount } from 'vue';
import { useDocumentVisibility } from '@vueuse/core';
import { useLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { widgetTarget, readWidgetTool, runWidgetAction } from '~/utils/chat/widget-tools';
import type { BindingValues } from '~~/shared/workspace-chat-home/source';
import type { WidgetTools, WidgetCall } from '~~/shared/workspace-chat-home/tools';
import { useWidgetReadAccess } from './widget-read-access';
import { subscribeSource } from './widget-source-runtime';

const props = defineProps<{
    userId: string; workspaceId: string; blockId: string; assetId: string;
    tools: WidgetTools; preview: boolean; visible: boolean; loading?: boolean;
}>();
const emit = defineEmits<{ values: [values: BindingValues | undefined] }>();
const session = useLocalWorkspaceSession();
const visibility = useDocumentVisibility();
const active = computed(() => props.visible && visibility.value === 'visible');
const interactive = computed(() => active.value && !props.loading);
const booted = ref(false);
const finishBoot = () => { booted.value = true; };
void ensureDeferredBootGroup('tools').then(finishBoot, finishBoot);
const access = computed(() => {
    const current = session.value?.session;
    if (!session.value?.appAccessAllowed || !current?.authenticated ||
        current.workspace?.id !== props.workspaceId || current.user?.id !== props.userId) return;
    return { role: current.role, revision: current.authorizationRevision };
});
const read = computed(() => props.tools.read);
const reader = computed(() => {
    const target = read.value && widgetTarget(read.value, props.workspaceId);
    if (target?.widget.mode === 'read' && access.value) return target;
});
const readLabel = computed(() => {
    const target = reader.value;
    if (!target) return '';
    return (target.ownerPluginId ?? 'OR3') + ' · ' + (target.definition.ui?.label || target.definition.function.name);
});
const minutes = computed(() => read.value?.refreshMinutes ?? 15);
const storage = computed(() => 'or3:widget-tool:' + JSON.stringify([
    props.userId, props.workspaceId, props.blockId, props.assetId,
]));
const signature = computed(() => {
    const target = reader.value;
    return target && JSON.stringify([storage.value, access.value, props.tools, target.definition.function,
        target.widget, target.widgetRevision]);
});
const { digest, allowed, issue, restore, permit } = useWidgetReadAccess(storage, signature);
const subscription = shallowRef<ReturnType<typeof subscribeSource>>();
watch([allowed, signature, reader, () => props.preview], ([enabled, key, target, preview], _, cleanup) => {
    const spec = read.value;
    if (!enabled || !key || !target || !spec || target.manualWidget) return;
    const { userId, workspaceId } = props;
    const current = () => {
        restore();
        return allowed.value && signature.value === key && reader.value === target;
    };
    const run = subscribeSource('tool:' + digest.value + ':' + preview, async signal => ({
        rows: [], values: await readWidgetTool(target, spec, { userId, workspaceId }, signal, current),
    }), undefined, minutes.value);
    subscription.value = run;
    const stop = watch(active, visible => run.visible(visible), { immediate: true });
    cleanup(() => {
        stop();
        run.dispose();
        subscription.value = undefined;
    });
}, { flush: 'sync' });
const manualValues = shallowRef<BindingValues>();
const manual = computed(() => !!reader.value?.manualWidget);
const values = computed(() => manual.value ? manualValues.value : subscription.value?.state.values);
const empty = computed(() => values.value && !Object.values(values.value).some(items =>
    items.some(item => item !== null)));
watch(values, snapshot => emit('values', snapshot), { flush: 'sync' });

type Button = { call: WidgetCall; target: NonNullable<ReturnType<typeof widgetTarget>>; label: string };
const buttons = computed(() => {
    const list: Button[] = [];
    for (const { row, ...call } of props.tools.actions ?? []) {
        const target = widgetTarget(call, props.workspaceId);
        if (!target || target.widget.mode === 'read') continue;
        const label = target.definition.ui?.label || call.tool;
        const details = Object.entries(call.args).map(([key, value]) => {
            if (value && typeof value === 'object' && target.widget.mode === 'confirm') return key;
            return key + ': ' + (typeof value === 'string' ? value : JSON.stringify(value));
        }).join(', ');
        const caption = details ? label + ' · ' + details : label;
        if (!row) {
            list.push({ target, call, label: caption });
            continue;
        }
        if (!call.pluginId || call.pluginId !== read.value?.pluginId) continue;
        const ids = values.value?.[row.repeat + ':' + row.path] ?? [];
        ids.forEach((id, index) => {
            const name = values.value?.[row.repeat + ':' + row.label]?.[index];
            // Never act on a display string that may have been truncated.
            if (!name || !(typeof id === 'number' || (typeof id === 'string' && id && id.length < 512))) return;
            list.push({ target, label: caption + ' · ' + name, call: {
                ...call, args: { ...call.args, [row.argument]: id },
            } });
        });
    }
    return list;
});
const unavailable = computed(() => props.tools.actions?.some(call => {
    const target = widgetTarget(call, props.workspaceId);
    return !target || target.widget.mode === 'read';
}));
const busy = ref(false);
const status = ref('');
let request: AbortController | undefined;
const pending = shallowRef<Button>();
const confirmOpen = computed({
    get: () => !!pending.value,
    set: value => { if (!value) pending.value = undefined; },
});
function cancel() {
    request?.abort();
    request = undefined;
    pending.value = undefined;
    manualValues.value = undefined;
    busy.value = false;
    status.value = '';
}
// Session refreshes replace the payload even when authorization is unchanged.
watch([storage, () => access.value?.role, () => access.value?.revision, signature,
    () => JSON.stringify(props.tools), () => props.preview], cancel, { flush: 'sync' });
watch(interactive, shown => { if (!shown) pending.value = undefined; });
onBeforeUnmount(cancel);
function review(event: MouseEvent, button: Button) {
    if (!event.isTrusted || busy.value || props.preview || !interactive.value || !access.value || access.value.role === 'viewer') return;
    if (button.target.widget.mode === 'interactive') void act(event, button);
    else pending.value = button;
}
async function act(event: MouseEvent, button: Button) {
    if (!event.isTrusted || busy.value || props.preview || !interactive.value || !access.value || access.value.role === 'viewer') return;
    const confirmed = pending.value === button;
    pending.value = undefined;
    const reading = button.target.widget.mode === 'read';
    // Recheck the row before dispatch, then keep the immutable arguments even
    // when a periodic refresh rebuilds every row during a slow operation.
    if (reading ? !confirmed || !manual.value || reader.value !== button.target || !read.value :
        !buttons.value.some(item => item.target === button.target && item.label === button.label &&
            JSON.stringify(item.call) === JSON.stringify(button.call))) {
        status.value = 'This item changed. Review it again.';
        return;
    }
    const controller = request = new AbortController();
    busy.value = true;
    status.value = '';
    const current = () => request === controller;
    try {
        if (reading && read.value) {
            manualValues.value = undefined;
            const result = await readWidgetTool(button.target, read.value, props, controller.signal, current, event);
            if (current()) manualValues.value = result;
            return;
        }
        const done = await runWidgetAction(event, button.target, button.call, props, controller.signal, current, confirmed);
        if (done && current()) {
            manualValues.value = undefined;
            status.value = manual.value ? 'Done. Run the tool again to refresh.' : 'Done';
            subscription.value?.retry();
        }
    } catch {
        if (!controller.signal.aborted) status.value = 'Couldn’t confirm the result. Check before trying again.';
    } finally {
        if (controller === request) {
            request = undefined;
            busy.value = false;
        }
    }
}
</script>

<template>
    <div class="space-y-2 text-xs text-muted" :data-widget-pending="subscription?.state.busy || undefined">
        <p v-if="booted && (!access || (read && !reader) || unavailable)" role="status">A required Home tool is unavailable.</p>
        <template v-if="reader && read && manual">
            <p v-if="preview">Run this plugin on Home after publishing.</p>
            <p v-else-if="access?.role === 'viewer'">This plugin requires editor access.</p>
            <UButton v-else size="sm" variant="soft" :disabled="busy || !active"
                @click="review($event, { call: read!, target: reader!, label: readLabel })">Run {{ readLabel }}</UButton>
            <p v-if="empty" role="status">No matching items.</p>
        </template>
        <template v-else-if="reader && read && !allowed">
            <p class="break-words">Allow {{ readLabel }} every {{ minutes }} min while visible?</p>
            <pre v-if="Object.keys(read.args).length" class="max-h-36 overflow-auto whitespace-pre-wrap break-all">{{ JSON.stringify(read.args, null, 2) }}</pre>
            <UButton size="xs" variant="soft" :disabled="!digest" @click="permit(true)">Allow automatic reads</UButton>
        </template>
        <template v-if="reader && read && !manual && allowed">
            <div class="flex flex-wrap items-center justify-between gap-1">
                <span class="min-w-0 truncate" :title="read.tool">{{ readLabel }}</span>
                <UButton size="xs" variant="ghost" color="neutral" @click="permit(false)">Stop automatic reads</UButton>
            </div>
            <p v-if="subscription?.state.error" role="status">
                {{ subscription.state.error }}
                <UButton size="xs" variant="ghost" @click="subscription.retry()">Retry</UButton>
            </p>
            <p v-else-if="empty" role="status">No matching items.</p>
        </template>
        <div v-if="buttons.length && access && access.role !== 'viewer'" class="flex flex-wrap gap-2">
            <UButton v-for="(button, index) in buttons" :key="index + JSON.stringify(button.call)" size="sm" variant="soft"
                class="max-w-full" :title="button.label" :disabled="busy || preview || !active" @click="review($event, button)">
                <span class="truncate">{{ button.call.pluginId ? button.call.pluginId + ' · ' : '' }}{{ button.label }}</span>
            </UButton>
        </div>
        <p v-if="preview && tools.actions?.length">Actions are available after publishing.</p>
        <p v-if="(!manual && issue) || status" role="status">{{ (!manual && issue) || status }}</p>
        <UModal v-if="pending" v-model:open="confirmOpen" :title="pending.target.definition.ui?.label || pending.call.tool"
            :description="(pending.call.pluginId || 'OR3') + ' · ' + pending.call.tool">
            <template #body>
                <div v-if="pending" class="space-y-3 text-sm">
                    <p v-if="pending.target.manualWidget">This plugin can make changes. Run it once with these settings?</p>
                    <p v-else>Run this action with these settings?</p>
                    <dl class="max-h-[40dvh] space-y-2 overflow-auto">
                        <div v-for="(value, name) in pending.call.args" :key="name">
                            <dt class="font-medium break-all">{{ name }}</dt>
                            <dd class="whitespace-pre-wrap break-all text-muted">{{ typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value) }}</dd>
                        </div>
                    </dl>
                </div>
            </template>
            <template #footer>
                <UButton color="neutral" variant="ghost" @click="confirmOpen = false">Cancel</UButton>
                <UButton @click="pending && act($event, pending)">Run once</UButton>
            </template>
        </UModal>
    </div>
</template>
