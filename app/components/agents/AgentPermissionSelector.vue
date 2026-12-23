<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { useThemeOverrides } from '~/composables/useThemeResolver';

const props = defineProps<{ threadId: string; disabled?: boolean; settings?: boolean }>();
const { binding, session, readiness } = useAgentThreadIsolation(() => props.threadId);
const theme = useThemeOverrides({
    component: 'popover', context: 'chat', identifier: 'chat.agent-permission', isNuxtUI: true,
});
const open = ref(false);
const candidate = ref('');
const error = ref('');
const cancel = ref<HTMLButtonElement>();
const permission = computed(() => session.state.modelCatalogs[props.threadId]?.permission);
const current = computed(() => permission.value?.options.find(item => item.id === permission.value?.current));
const pending = computed(() => permission.value?.options.find(item => item.id === candidate.value));
const title = computed(() => binding.value?.agentKey === 'hermes' ? 'Edit permissions' : 'Permissions');
const busy = computed(() => session.state.modelBusy[props.threadId]);
const disabled = computed(() => props.disabled || !readiness.value.ready);
const fullAccess = (id: string) => id === 'agent-full-access' || id === 'session';
const icon = (id: string) => fullAccess(id) ? 'i-lucide-shield-alert' : 'i-lucide-shield-check';

watch([open, () => props.threadId, () => permission.value?.current, () => binding.value?.bindingGeneration], () => {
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
    cancel.value?.focus();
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
        :ui="{ content: 'rounded-2xl shadow-lg overflow-hidden' }">
        <button type="button" :aria-label="title + ', ' + current.label" :title="title + ' · ' + current.label"
            :disabled="disabled || busy" class="mode flex min-w-0 items-center gap-1.5 rounded-xl px-2 py-1.5 text-sm hover:bg-current/5 focus-visible:outline-primary"
            :class="{ 'mode--compact': !settings, 'text-warning': fullAccess(current.id) }">
            <UIcon :name="icon(current.id)" class="size-4 shrink-0" />
            <span class="truncate">{{ current.label }}</span>
            <UIcon name="i-lucide-chevron-down" class="size-3.5 shrink-0 opacity-60" />
        </button>
        <template #content>
            <div class="w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto bg-(--md-surface) p-1.5 text-sm text-(--md-on-surface)"
                style="max-height: min(72dvh, var(--reka-popover-content-available-height, 72dvh))">
                <template v-if="!pending">
                    <div class="px-2.5 py-2 text-xs font-medium text-(--md-on-surface-variant)">{{ title }} · This session</div>
                    <button v-for="mode in permission?.options" :key="mode.id" type="button"
                        :aria-pressed="mode.id === current.id" :disabled="busy" @click="choose(mode.id)"
                        class="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left hover:bg-current/5 focus-visible:outline-primary aria-pressed:bg-primary/10">
                        <UIcon :name="icon(mode.id)" class="mt-0.5 size-4 shrink-0" :class="fullAccess(mode.id) ? 'text-warning' : 'opacity-65'" />
                        <span class="min-w-0 flex-1">
                            <span class="block font-medium">{{ mode.label }}</span>
                            <span v-if="mode.description" class="mt-0.5 block text-xs leading-4 text-(--md-on-surface-variant)">{{ mode.description }}</span>
                        </span>
                        <UIcon v-if="mode.id === current.id" name="i-lucide-check" class="mt-0.5 size-4 shrink-0" />
                    </button>
                    <p v-if="error" role="alert" class="p-2 text-xs text-error">{{ error }}</p>
                </template>
                <div v-else class="space-y-3 p-3" @keydown.esc.prevent.stop="candidate = ''">
                    <h3 class="font-medium">Switch to {{ pending.label }}?</h3>
                    <p class="text-sm text-(--md-on-surface-variant)">{{ pending.description || 'This changes what the agent can do in this session.' }}</p>
                    <p class="wrap-anywhere text-xs text-(--md-on-surface-variant)">{{ binding?.displayName }} · {{ binding?.workingDirectory.path }}</p>
                    <div class="flex justify-end gap-2">
                        <button ref="cancel" type="button" class="rounded-lg px-3 py-1 hover:bg-current/5 focus-visible:outline-primary"
                            :disabled="busy" @click="candidate = ''">Cancel</button>
                        <UButton size="sm" :color="fullAccess(pending.id) ? 'error' : 'primary'" :loading="busy"
                            @click="apply">Change permissions</UButton>
                    </div>
                </div>
            </div>
        </template>
    </UPopover>
</template>

<style scoped>
.mode[aria-expanded=true] { background: color-mix(in srgb, currentColor 7%, transparent); }
.mode--compact { max-width: 42%; flex-shrink: 0; }
@container chat-pane (width < 590px) {
    .mode--compact { padding-inline: .375rem; }
    .mode--compact > :not(:first-child) { display: none; }
}
</style>
