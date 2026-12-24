<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useToast } from '#imports';
import ChatModelMenu from '~/components/chat/ChatModelMenu.vue';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { agentModelRows } from './agent-model-name';

const props = defineProps<{ threadId: string; sending: boolean }>();
const { session, binding, readiness, turn } = useAgentThreadIsolation(() => props.threadId);
const toast = useToast();
const linked = useLinkedDevice();
const theme = useThemeOverrides({
    component: 'popover', context: 'chat', identifier: 'chat.agent-model', isNuxtUI: true,
});
const catalog = computed(() => session.state.modelCatalogs[props.threadId]);
const loading = ref(false);
const busy = computed(() => loading.value || session.state.modelBusy[props.threadId]);
const available = computed(() => readiness.value.ready && !turn.value && !props.sending && !linked?.locked);
/** A channel agent can say what it uses while it replies. Changing it still waits. */
const readable = computed(() => available.value || (binding.value?.protocol === 'channel' &&
    session.state.status === 'ready' && binding.value.status === 'connected'));
const failed = ref(false);
const open = ref(false);
const query = ref('');
const list = ref<HTMLElement>();
const models = computed(() => agentModelRows(catalog.value?.models ?? []));
const menuItems = computed(() => models.value.map(({ id, label, group }) => ({
    value: id, label, description: group,
})));
const current = computed(() => catalog.value?.currentModelId);
const title = computed(() => models.value.find(m => m.id === current.value)?.label || current.value || 'Agent default');
const effort = computed(() => catalog.value?.effort);
const levels = computed(() => (effort.value?.options ?? []).map(item => ({
    id: item.id, label: /^xhigh$/i.test(item.label) ? 'Extra high' : item.label.replace(/^./, c => c.toUpperCase()),
})));
const level = computed(() => levels.value.find(item => item.id === effort.value?.current)?.label);
const label = computed(() => [title.value, level.value].filter(Boolean).join(' · '));
const filtered = computed(() => {
    const q = query.value.trim().toLowerCase();
    return q ? models.value.filter(m => [m.label, m.group, m.id].some(s => s?.toLowerCase().includes(q))) : models.value;
});

async function load() {
    if (!readable.value || busy.value) return;
    failed.value = false;
    loading.value = true;
    const result = await session.sessionModels(props.threadId);
    loading.value = false;
    failed.value = !result.ok && !!result.error;
}
watch([available, readable, () => binding.value?.bindingGeneration], () => {
    if (!available.value) open.value = false;
    if (available.value || !catalog.value) void load();
}, { immediate: true });
watch(open, value => { if (!value) query.value = ''; });
watch(list, async el => {
    await nextTick();
    const selected = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && selected) el.scrollTop = selected.offsetTop - el.clientHeight / 2 + selected.offsetHeight / 2;
});

async function select(kind: 'model' | 'effort', id: string) {
    if (!available.value || busy.value) return;
    const model = kind === 'model';
    if (id !== (model ? current.value : effort.value?.current)) {
        const result = await session.sessionModels(props.threadId, model ? { modelId: id } : { effortId: id });
        if (!result.ok) {
            if (result.error) toast.add({ title: result.error, color: 'warning' });
            await load();
            return;
        }
    }
    if (!model || !levels.value.length) open.value = false;
}

function focusPicker(event: Event) {
    if (window.matchMedia('(pointer: coarse)').matches) {
        event.preventDefault();
        list.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
}

function navigate(event: KeyboardEvent) {
    const buttons = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button'));
    if (!buttons.length) return;
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? buttons.length - 1 : index - 1;
    buttons[(next + buttons.length) % buttons.length]?.focus();
}
</script>

<template>
    <UButton v-if="failed && readable" size="sm" color="neutral" variant="ghost" type="button"
        icon="i-lucide-refresh-cw" aria-label="Retry loading models" @click="load">Models</UButton>
    <ChatModelMenu v-else-if="models.length && !levels.length" data-agent-model
        :items="menuItems" :model-value="current" :disabled="!available || !!busy"
        :placeholder="title" class="max-w-48" @update:model-value="select('model', $event)" />
    <UPopover v-else-if="levels.length" v-bind="theme" v-model:open="open"
        :content="{ side: 'top', align: 'end', sideOffset: 10, collisionPadding: 12, onOpenAutoFocus: focusPicker }"
        :ui="{ content: 'rounded-2xl overflow-hidden shadow-lg' }">
        <button type="button" data-agent-model :aria-label="binding?.displayName + ' model, ' + label"
            :title="label" :disabled="!available" class="trigger flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 text-sm">
            <span class="truncate font-medium">{{ title }}</span>
            <span v-if="level" class="shrink-0 opacity-60">{{ level }}</span>
            <UIcon :name="busy ? 'i-lucide-loader-circle' : 'i-lucide-chevron-down'"
                class="size-3.5 shrink-0 opacity-60" :class="{ 'animate-spin motion-reduce:animate-none': busy }" />
        </button>
        <template #content>
            <div class="picker flex text-sm" :aria-busy="!!busy">
                <section v-if="models.length" aria-label="Model" class="choices min-w-0 flex-1"
                    @keydown.down.prevent="navigate" @keydown.up.prevent="navigate">
                    <div v-if="models.length > 7" class="mx-2 flex items-center gap-2 border-b border-current/10 px-2 py-3 focus-within:border-primary">
                        <UIcon name="i-lucide-search" class="size-4 shrink-0 opacity-60" />
                        <input v-model="query" type="search" placeholder="Search models…" aria-label="Search models"
                            class="min-w-0 flex-1 bg-transparent outline-none"
                            @keydown.enter.prevent="filtered[0] && select('model', filtered[0].id)" />
                    </div>
                    <h3 v-else>Model</h3>
                    <div ref="list" class="relative max-h-[min(21rem,45dvh)] overflow-y-auto overscroll-contain p-1.5">
                        <button v-for="m in filtered" :key="m.id" type="button" :aria-pressed="current === m.id"
                            :aria-disabled="!!busy" :title="m.id" @click="select('model', m.id)">
                            <span class="min-w-0 flex-1 truncate">{{ m.label }}</span>
                            <span v-if="m.group" class="max-w-[38%] truncate text-xs opacity-55">{{ m.group }}</span>
                            <UIcon v-if="current === m.id" name="i-lucide-check" class="size-4 shrink-0" />
                        </button>
                        <p v-if="!filtered.length" class="px-3 py-4 opacity-60">No matching models</p>
                    </div>
                </section>
                <section v-if="levels.length" aria-label="Reasoning effort" class="levels"
                    @keydown.down.prevent="navigate" @keydown.up.prevent="navigate">
                    <h3>Reasoning effort</h3>
                    <div class="p-1.5">
                        <button v-for="item in levels" :key="item.id" type="button" :aria-disabled="!!busy"
                            :aria-pressed="effort?.current === item.id" @click="select('effort', item.id)">
                            {{ item.label }}
                            <UIcon v-if="effort?.current === item.id" name="i-lucide-check" class="size-4 shrink-0" />
                        </button>
                    </div>
                </section>
            </div>
        </template>
    </UPopover>
    <span v-else-if="busy" role="status" class="truncate text-xs opacity-60">Loading models…</span>
    <span v-else-if="catalog" class="truncate text-xs opacity-60">{{ title }}</span>
</template>

<style scoped>
.trigger { margin-left: auto; }
.trigger:hover, .trigger[aria-expanded=true], .picker button:hover, .picker button:focus-visible {
    background: color-mix(in srgb, currentColor 7%, transparent);
}
.trigger:focus-visible, .picker button:focus-visible { outline: 2px solid var(--md-primary); outline-offset: -2px; }
.picker { max-width: calc(100vw - 1.5rem); max-height: min(75dvh, var(--reka-popover-content-available-height, 75dvh)); overflow-y: auto; color: var(--md-on-surface); background: var(--md-surface); }
.choices { width: 18rem; }
.levels { width: 11rem; }
.choices + .levels { border-left: 1px solid color-mix(in srgb, currentColor 10%, transparent); }
.picker h3 { font-size: .8125rem; font-weight: 500; opacity: .65; padding: .85rem 1rem .35rem; }
.picker button { display: flex; align-items: center; text-align: left; justify-content: space-between; gap: .5rem; width: 100%; padding: .55rem .65rem; border-radius: .65rem; }
.picker button[aria-pressed=true] { font-weight: 500; background: color-mix(in srgb, var(--md-primary) 9%, transparent); }
.picker button[aria-disabled=true] { cursor: progress; }
@media (max-width: 520px) {
    .picker { flex-direction: column; width: 22rem; }
    .choices, .levels { width: 100%; flex: none; }
    .choices + .levels { border: 0; border-top: 1px solid color-mix(in srgb, currentColor 10%, transparent); }
    .levels div { display: flex; flex-wrap: wrap; gap: .25rem; }
    .levels button { width: auto; }
    .choices > div:last-child { max-height: 32dvh; }
}
</style>
