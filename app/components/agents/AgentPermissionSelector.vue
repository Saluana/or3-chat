<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { agentName } from '~~/shared/agents/names';
import './agent-rows.css';

const props = defineProps<{ threadId: string; disabled?: boolean; settings?: boolean }>();
const { thread, binding, session, readiness } = useAgentThreadIsolation(() => props.threadId);
const theme = useThemeOverrides({
    component: 'popover', context: 'chat', identifier: 'chat.agent-permission', isNuxtUI: true,
});
const checkIcon = useIcon('ui.check');
const chevron = useIcon('ui.chevron.down');
const open = ref(false);
const candidate = ref('');
const error = ref('');
const panel = ref<HTMLElement>();
const permission = computed(() => session.state.modelCatalogs[props.threadId]?.permission);
const current = computed(() => permission.value?.options.find(item => item.id === permission.value?.current));
const pending = computed(() => permission.value?.options.find(item => item.id === candidate.value));
const title = computed(() => binding.value?.agentKey === 'hermes' ? 'Edit permissions' : 'Permissions');
const busy = computed(() => session.state.modelBusy[props.threadId]);
const disabled = computed(() => props.disabled || !readiness.value.ready);
const fullAccess = (id: string) => id === 'agent-full-access' || id === 'session';
const icon = (id: string) => fullAccess(id) ? 'i-lucide-shield-alert' : 'i-lucide-shield-check';

watch([open, () => props.threadId, () => thread.value?.workingDirectory?.path, () => permission.value?.current, () => binding.value?.bindingGeneration], () => {
    candidate.value = '';
    error.value = '';
});
watch(disabled, value => { if (value) open.value = false; });
async function choose(id: string) {
    if (id === current.value?.id) {
        open.value = false;
        return;
    }
    candidate.value = id;
    error.value = '';
    await nextTick();
    panel.value?.querySelector<HTMLElement>('[data-cancel]')?.focus();
}
async function cancel() {
    if (busy.value) return;
    const index = permission.value?.options.findIndex(option => option.id === candidate.value);
    candidate.value = '';
    await nextTick();
    if (index !== undefined) panel.value?.querySelectorAll<HTMLElement>('[aria-pressed]')[index]?.focus();
}
async function apply() {
    const id = pending.value?.id;
    if (!id || disabled.value || busy.value) return;
    const threadId = props.threadId;
    const result = await session.sessionModels(threadId, { permissionId: id, confirmed: true });
    if (threadId !== props.threadId || !open.value) return;
    if (result.ok) open.value = false;
    else {
        await session.sessionModels(threadId);
        candidate.value = '';
        error.value = result.error;
    }
}
</script>

<template>
    <UPopover v-if="current" v-bind="theme" v-model:open="open"
        :content="{ side: 'top', align: 'start', sideOffset: 10, collisionPadding: 12 }"
        :ui="{ content: 'overflow-hidden' }">
        <button type="button" :aria-label="title + ', ' + current.label" :title="title + ' · ' + current.label"
            :disabled="disabled || busy" class="mode flex min-w-0 items-center gap-1.5 px-2 py-1.5 text-sm"
            :class="{ 'mode--compact': !settings, 'text-warning': fullAccess(current.id) }">
            <UIcon :name="icon(current.id)" class="size-4 shrink-0" />
            <span class="truncate">{{ current.label }}</span>
            <UIcon :name="chevron" class="size-3.5 shrink-0" />
        </button>
        <template #content>
            <div ref="panel" :class="{ 'or3-action-menu': !pending }" class="agent-menu w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain wrap-anywhere"
                style="max-height: min(72dvh, var(--reka-popover-content-available-height, 72dvh))">
                <template v-if="!pending">
                    <p class="agent-menu__title">{{ title }} for this session</p>
                    <button v-for="mode in permission?.options" :key="mode.id" type="button"
                        :aria-pressed="mode.id === current.id" :disabled="busy" @click="choose(mode.id)"
                        class="agent-menu__row items-start!">
                        <UIcon :name="icon(mode.id)" class="mt-0.5 size-4 shrink-0" :class="fullAccess(mode.id) ? 'text-warning' : 'text-(--md-on-surface-variant)'" />
                        <span class="min-w-0 flex-1">
                            <span class="block font-medium">{{ mode.label }}</span>
                            <span v-if="mode.description" class="agent-menu__note mt-0.5 block">{{ mode.description }}</span>
                        </span>
                        <UIcon :class="{ invisible: mode.id !== current.id }" aria-hidden="true" :name="checkIcon" class="mt-0.5 size-4 shrink-0" />
                    </button>
                    <p v-if="error" role="alert" class="px-2.5 py-2 text-xs text-error">{{ error }}</p>
                </template>
                <div v-else class="space-y-3 p-3" @keydown.esc.prevent.stop="cancel">
                    <h3 class="font-medium">Switch to {{ pending.label }}?</h3>
                    <p class="text-(--md-on-surface-variant)">{{ pending.description || 'This changes what the agent can do in this session.' }}</p>
                    <p class="wrap-anywhere text-xs text-(--md-on-surface-variant)">
                        {{ binding && agentName(binding) }}
                        <span class="block font-mono">{{ thread?.workingDirectory?.path ?? binding?.workingDirectory.path }}</span>
                    </p>
                    <div class="flex flex-wrap justify-end gap-2">
                        <UButton type="button" size="sm" color="neutral" variant="ghost" data-cancel
                            :disabled="busy" @click="cancel">Cancel</UButton>
                        <UButton size="sm" :color="fullAccess(pending.id) ? 'error' : 'primary'" :loading="busy"
                            @click="apply">Change permissions</UButton>
                    </div>
                </div>
            </div>
        </template>
    </UPopover>
</template>

<style scoped>
.mode { max-width: 58%; border-radius: var(--md-border-radius-small); }
.mode:hover:enabled, .mode[aria-expanded=true] { background: var(--md-surface-hover); }
.mode:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); }
.mode--compact { max-width: 42%; flex-shrink: 0; }
@container chat-pane (width < 590px) {
    .mode--compact { padding-inline: .375rem; }
    .mode--compact > :not(:first-child) { display: none; }
}
</style>
