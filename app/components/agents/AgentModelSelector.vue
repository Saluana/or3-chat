<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useToast } from '#imports';
import ChatModelMenu from '~/components/chat/ChatModelMenu.vue';
import { useAgentThreadIsolation } from '~/composables/agents/useAgentThreadIsolation';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { useIcon } from '~/composables/useIcon';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { agentName } from '~~/shared/agents/names';
import { agentModelRows } from './agent-model-name';
import './agent-rows.css';

const props = defineProps<{ threadId: string; sending: boolean; settings?: boolean }>();
const { session, binding, readiness, turn } = useAgentThreadIsolation(() => props.threadId);
const toast = useToast();
const linked = useLinkedDevice();
const theme = useThemeOverrides({
    component: 'popover', context: 'chat', identifier: 'chat.agent-model', isNuxtUI: true,
});
const checkIcon = useIcon('ui.check');
const chevron = useIcon('ui.chevron.down');
const loadingIcon = useIcon('chat.tool.loader');
const searchIcon = useIcon('ui.search');
const retryIcon = useIcon('ui.refresh');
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
/** The provider only tells models apart when there is more than one. */
const grouped = computed(() => new Set(models.value.map(model => model.group)).size > 1);
const menuItems = computed(() => models.value.map(({ id, label, group }) => ({
    value: id, label, description: grouped.value ? group : undefined,
})));
/** What was just chosen shows at once, while the agent confirms it. */
const chosen = ref<{ kind: 'model' | 'effort'; id: string }>();
const current = computed(() => chosen.value?.kind === 'model' ? chosen.value.id : catalog.value?.currentModelId);
const currentLevel = computed(() => chosen.value?.kind === 'effort' ? chosen.value.id : effort.value?.current);
const title = computed(() => models.value.find(m => m.id === current.value)?.label || current.value || 'Agent default');
const effort = computed(() => catalog.value?.effort);
const levels = computed(() => (effort.value?.options ?? []).map(item => ({
    id: item.id, label: /^xhigh$/i.test(item.label) ? 'Extra high' : item.label.replace(/^./, c => c.toUpperCase()),
})));
const level = computed(() => levels.value.find(item => item.id === currentLevel.value)?.label);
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
    // The composer owns discovery. Settings shares the same per-thread catalog.
    if (!props.settings && (available.value || !catalog.value)) void load();
}, { immediate: true });
watch(open, value => { if (!value) query.value = ''; });
watch(query, () => { if (list.value) list.value.scrollTop = 0; });
watch(list, async el => {
    await nextTick();
    const selected = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (el && selected) el.scrollTop = selected.offsetTop - el.clientHeight / 2 + selected.offsetHeight / 2;
});

async function select(kind: 'model' | 'effort', id: string) {
    if (!available.value || busy.value) return;
    const model = kind === 'model';
    // Nothing more to choose, so it closes at once. A new model may bring other levels.
    if (!model || !levels.value.length) open.value = false;
    if (id !== (model ? current.value : currentLevel.value)) {
        chosen.value = { kind, id };
        const result = await session.sessionModels(props.threadId, model ? { modelId: id } : { effortId: id })
            .finally(() => { chosen.value = undefined; });
        if (!result.ok) {
            if (result.error) toast.add({ title: result.error, color: 'warning' });
            await load();
        }
    }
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
        :icon="retryIcon" aria-label="Retry loading models" @click="load">Models</UButton>
    <ChatModelMenu v-else-if="models.length && !levels.length" data-agent-model
        :items="menuItems" :model-value="current" :disabled="!available || !!busy"
        :placeholder="title" class="min-w-0! max-w-48" @update:model-value="select('model', $event)" />
    <UPopover v-else-if="levels.length" v-bind="theme" v-model:open="open"
        :content="{ side: 'top', align: 'end', sideOffset: 10, collisionPadding: 12, onOpenAutoFocus: focusPicker }"
        :ui="{ content: 'overflow-hidden' }">
        <button type="button" data-agent-model :aria-label="(binding ? agentName(binding) + ' model, ' : 'Model, ') + label"
            :title="label" :disabled="!available" class="trigger flex min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-sm">
            <span class="truncate font-medium">{{ title }}</span>
            <span v-if="level" class="effort max-w-32 truncate text-(--md-on-surface-variant)">{{ level }}</span>
            <UIcon :name="busy ? loadingIcon : chevron"
                class="size-3.5 shrink-0 text-(--md-on-surface-variant)" :class="{ 'animate-spin motion-reduce:animate-none': busy }" />
        </button>
        <template #content>
            <div class="picker or3-action-menu flex text-sm" :aria-busy="!!busy">
                <section v-if="models.length" aria-label="Model" class="choices min-w-0 flex-1"
                    @keydown.down.prevent="navigate" @keydown.up.prevent="navigate">
                    <div v-if="models.length > 7" class="search mx-2 flex items-center gap-2 px-2 py-3">
                        <UIcon :name="searchIcon" class="size-4 shrink-0 text-(--md-on-surface-variant)" />
                        <input v-model="query" type="search" placeholder="Search models…" aria-label="Search models"
                            class="min-w-0 flex-1 bg-transparent text-base outline-none sm:text-sm"
                            @keydown.enter.prevent="filtered[0] && select('model', filtered[0].id)" />
                    </div>
                    <p v-else class="agent-menu__title">Model</p>
                    <div ref="list" class="relative max-h-[min(21rem,45dvh)] overflow-y-auto overscroll-contain p-1.5">
                        <button v-for="m in filtered" :key="m.id" type="button" class="agent-menu__row" :aria-pressed="current === m.id"
                            :aria-disabled="!!busy" :title="m.id" @click="select('model', m.id)">
                            <span class="min-w-0 flex-1 truncate">{{ m.label }}</span>
                            <span v-if="grouped && m.group" class="agent-menu__note max-w-[38%] truncate">{{ m.group }}</span>
                            <UIcon :class="{ invisible: current !== m.id }" aria-hidden="true" :name="checkIcon" class="size-4 shrink-0" />
                        </button>
                        <p v-if="!filtered.length" role="status" class="px-3 py-4 text-(--md-on-surface-variant)">No matching models</p>
                    </div>
                </section>
                <section v-if="levels.length" aria-label="Reasoning effort" class="levels"
                    @keydown.down.prevent="navigate" @keydown.up.prevent="navigate">
                    <p class="agent-menu__title">Reasoning effort</p>
                    <div class="p-1.5">
                        <button v-for="item in levels" :key="item.id" type="button" class="agent-menu__row" :aria-disabled="!!busy"
                            :aria-pressed="currentLevel === item.id" @click="select('effort', item.id)">
                            <span class="min-w-0 flex-1 wrap-anywhere">{{ item.label }}</span>
                            <UIcon :class="{ invisible: currentLevel !== item.id }" aria-hidden="true" :name="checkIcon" class="size-4 shrink-0" />
                        </button>
                    </div>
                </section>
            </div>
        </template>
    </UPopover>
    <span v-else-if="busy" role="status" class="or3-loading-delay truncate text-xs text-(--md-on-surface-variant)">Loading models…</span>
    <span v-else-if="catalog" class="truncate text-xs text-(--md-on-surface-variant)">{{ title }}</span>
</template>

<style scoped>
.trigger { margin-inline-start: auto; border-radius: var(--app-radius-pill, 9999px); }
.trigger:hover:enabled, .trigger[aria-expanded=true] { background: var(--md-surface-hover); }
.trigger:focus-visible { outline: var(--app-focus-ring-width) solid var(--md-focus-ring); outline-offset: -2px; }
.picker { max-width: calc(100vw - 1.5rem); max-height: min(75dvh, var(--reka-popover-content-available-height, 75dvh)); overflow-y: auto; overscroll-behavior: contain; color: var(--md-on-surface); }
.choices { flex: 1 1 18rem; width: 18rem; }
.levels { flex: none; width: 11rem; }
.search { border-bottom: var(--md-border-width) solid var(--md-outline-variant); }
.search:focus-within { border-color: var(--md-primary); }
.picker .agent-menu__title { padding: .75rem 1rem .25rem; }
.trigger:disabled { opacity: 0.6; }
@container chat-pane (width < 420px) {
    .trigger { padding-inline: 0.25rem; }
    .trigger .effort { display: none; }
}
.picker button[aria-disabled=true] { cursor: progress; }
@media (max-width: 520px) {
    .picker { flex-direction: column; width: 22rem; }
    .choices, .levels { width: 100%; flex: none; }
    .levels div { display: flex; flex-wrap: wrap; gap: .25rem; }
    .levels button { flex: 1 1 auto; width: auto; max-width: 100%; }
    .choices > div:last-child { max-height: 32dvh; }
}
</style>
