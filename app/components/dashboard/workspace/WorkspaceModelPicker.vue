<script setup lang="ts">
import { computed, nextTick, onMounted, ref, toRaw, useId, watch } from 'vue';
import { useModelStore } from '~/composables/chat/useModelStore';
import { formatModelName, getProviderInfo, isChatModel } from '~/utils/modelCatalog';
import ModelCatalogProviderLogo from '~/components/modal/model-catalog/ModelCatalogProviderLogo.vue';
import { modelIdentity } from '~~/shared/ai/model-catalog';
import { availableNicknames, isModelHidden, MODEL_NICKNAME_MAX_LENGTH, WorkspaceModelChoicesSchema, type ModelSelection, type WorkspaceModelChoices } from '~~/shared/ai/workspace-models';

const props = defineProps<{ initial: WorkspaceModelChoices; hidden: string[]; action: 'Done' | 'Save changes'; saving?: boolean; catalogReady?: Promise<boolean> }>();
const emit = defineEmits<{ apply: [WorkspaceModelChoices] }>();
const { catalog, ensureCompleteCatalog, refreshModels, platformStatus } = useModelStore();
const defaultId = useId();
const pinnedId = useId();
function initialRules(): ModelSelection {
    return structuredClone(toRaw(props.initial.selection) ?? { platforms: [], makers: [], models: [] });
}
const curated = ref(!!props.initial.selection);
const rules = ref(initialRules());
const defaultModel = ref(props.initial.defaultModel);
const pinned = ref([...props.initial.pinned]);
const nicknames = ref<Record<string, string>>({ ...props.initial.nicknames });
const browseNicknames = ref(false);
const editing = ref('');
const nicknameInputId = useId();
const nicknameDraft = ref('');
let editTrigger: HTMLElement | null = null;
async function editNickname(id: string, event: MouseEvent) {
    editTrigger = event.currentTarget as HTMLElement;
    nicknameDraft.value = nicknames.value[id] ?? '';
    editing.value = id;
    await nextTick();
    document.getElementById(nicknameInputId)?.focus({ preventScroll: true });
}
async function finishNickname(keep: boolean, returnFocus = false) {
    if (!editing.value) return;
    if (keep) {
        const name = nicknameDraft.value.trim();
        if (name) nicknames.value[editing.value] = name;
        else delete nicknames.value[editing.value];
    }
    editing.value = '';
    if (returnFocus) {
        await nextTick();
        if (editTrigger?.isConnected) editTrigger.focus({ preventScroll: true });
        else searchInput.value?.focus({ preventScroll: true });
    }
}
const query = ref('');
const searchInput = ref<HTMLInputElement>();
const term = computed(() => query.value.trim().toLowerCase());
const showAll = ref(false);
function clearSearch() {
    query.value = '';
    searchInput.value?.focus();
}
function highlight(label: string) {
    const index = term.value ? label.toLowerCase().indexOf(term.value) : -1;
    if (index < 0) return [label];
    return [label.slice(0, index), label.slice(index, index + term.value.length), label.slice(index + term.value.length)];
}
const expanded = ref(new Set<string>());
const searchExpansion = ref(new Map<string, boolean>());
watch(query, () => { searchExpansion.value.clear(); editing.value = ''; });
const loading = ref(true);
const failed = ref(false);
async function load(refresh = false) {
    loading.value = true;
    failed.value = false;
    try {
        if (!refresh && props.catalogReady) {
            failed.value = !await props.catalogReady;
            return;
        }
        if (refresh) await refreshModels();
        await ensureCompleteCatalog();
    } catch { failed.value = true; }
    finally { loading.value = false; }
}
onMounted(() => load());
const platforms = ['openrouter', 'openai'] as const;
const policy = computed(() => ({ hidden: props.hidden, selection: curated.value ? rules.value : undefined }));
const options = computed(() => {
    const rows = new Map<string, { name: string; available: boolean }>();
    for (const m of catalog.value) {
        if (isChatModel(m) && !isModelHidden({ hidden: props.hidden }, m.id)) {
            rows.set(m.id, { name: formatModelName(m.name).replace(/^[^:]+:\s+/, ''), available: true });
        }
    }
    // Keep withdrawn selections editable, but exclude them from the member count.
    for (const id of [...rules.value.models, ...Object.keys(nicknames.value), ...pinned.value, ...(defaultModel.value ? [defaultModel.value] : [])]) {
        if (!rows.has(id) && !isModelHidden({ hidden: props.hidden }, id)) rows.set(id, { name: id, available: false });
    }
    const routes = [...rows].map(([id, row]) => ({ id, ...row, ...modelIdentity({ id }) }));
    const services = new Map<string, Set<string>>();
    for (const row of routes) {
        if (!row.available) continue;
        if (!services.has(row.modelId)) services.set(row.modelId, new Set());
        services.get(row.modelId)!.add(row.platform);
    }
    return routes.map(row => ({ ...row, service: (services.get(row.modelId)?.size ?? 0) > 1 ? row.platformName : '' }))
        .sort((a, b) => a.name.localeCompare(b.name));
});
const groups = computed(() => {
    const byMaker = new Map<string, typeof options.value>();
    for (const maker of rules.value.makers) byMaker.set(maker, []);
    for (const row of options.value) {
        if (!byMaker.has(row.maker)) byMaker.set(row.maker, []);
        byMaker.get(row.maker)!.push(row);
    }
    const search = term.value;
    return [...byMaker].map(([maker, rows]) => {
        const brand = getProviderInfo(maker);
        const name = brand.name;
        const match = name.toLowerCase().includes(search) || maker.includes(search);
        const visible = match ? rows : rows.filter(row => row.id === editing.value || [row.id, row.name, nicknames.value[row.id]].join(' ').toLowerCase().includes(search));
        const open = search ? searchExpansion.value.get(maker) ?? true : expanded.value.has(maker);
        const count = rows.filter(row => !isModelHidden(policy.value, row.id)).length;
        const whole = rules.value.makers.includes(maker);
        const checked = whole || (rows.length > 0 && count === rows.length);
        const locked = !whole && rows.length > 0 && rows.every(row => rules.value.platforms.includes(row.platform));
        const picked = (!curated.value && rows.some(row => nicknames.value[row.id])) || whole || rows.some(row => rules.value.models.includes(row.id));
        return { maker, brand, name, rows, visible, open, count, checked, locked, picked };
    }).filter(group => group.visible.length || (!group.rows.length && group.name.toLowerCase().includes(search)))
        .sort((a, b) => Number(b.picked) - Number(a.picked)
            || Number(b.count > 0) - Number(a.count > 0) || a.name.localeCompare(b.name));
});
// Whole services can cover the entire catalog. Keep explicit company and model picks in view.
const previewSize = computed(() => Math.max(8, groups.value.filter(group => group.picked).length));
const visibleGroups = computed(() => term.value || showAll.value ? groups.value : groups.value.slice(0, previewSize.value));
function toggle<T>(values: T[], value: T) {
    return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}
function toggleGroup(maker: string, open: boolean) {
    if (query.value.trim()) { searchExpansion.value.set(maker, !open); return; }
    if (!expanded.value.delete(maker)) expanded.value.add(maker);
}
function toggleCompany(group: (typeof groups.value)[number]) {
    if (!group.checked) {
        rules.value.makers = [...rules.value.makers, group.maker];
        return;
    }
    rules.value.makers = rules.value.makers.filter(maker => maker !== group.maker);
    const companyIds = new Set(group.rows.map(row => row.id));
    rules.value.models = rules.value.models.filter(id => !companyIds.has(id));
}
const selected = computed(() => options.value.filter(row => !isModelHidden(policy.value, row.id)));
const eligible = computed(() => selected.value.map(row => ({ value: row.id, label: row.service ? row.name + ' · ' + row.service : row.name })));
const choices = computed<WorkspaceModelChoices>(() => ({
    ...(curated.value && { selection: rules.value }),
    nicknames: availableNicknames(editing.value ? { ...nicknames.value, [editing.value]: nicknameDraft.value } : nicknames.value, policy.value),
    pinned: pinned.value.filter(id => !isModelHidden(policy.value, id)),
    defaultModel: defaultModel.value && !isModelHidden(policy.value, defaultModel.value) ? defaultModel.value : null,
}));
function signature(value: WorkspaceModelChoices) {
    const s = value.selection;
    return JSON.stringify([value.defaultModel, value.pinned, Object.entries(value.nicknames ?? {}).sort(([a], [b]) => a.localeCompare(b)), s && [[...s.platforms].sort(), [...s.makers].sort(), [...s.models].sort()]]);
}
const dirty = computed(() => signature(choices.value) !== signature(props.initial));
function discard() {
    curated.value = !!props.initial.selection;
    rules.value = initialRules();
    nicknames.value = { ...props.initial.nicknames };
    editing.value = '';
    defaultModel.value = props.initial.defaultModel;
    pinned.value = [...props.initial.pinned];
}
const summaryCount = computed(() => {
    if (loading.value && !catalog.value.length) return 'Loading catalog…';
    if (failed.value && !catalog.value.length) return 'Catalog unavailable';
    const count = selected.value.filter(row => row.available).length;
    return count + (count === 1 ? ' model' : ' models');
});
const summaryDetail = computed(() => curated.value ? [
    ...rules.value.platforms.map(id => 'All ' + getProviderInfo(id).name),
    ...rules.value.makers.map(id => 'All ' + getProviderInfo(id).name),
    ...selected.value.filter(row => rules.value.models.includes(row.id) && row.available
        && !rules.value.makers.includes(row.maker) && !rules.value.platforms.includes(row.platform))
        .map(row => row.service ? row.name + ' (' + row.service + ')' : row.name),
].join(', ') : 'Full catalog');
const valid = computed(() => WorkspaceModelChoicesSchema.safeParse(choices.value).success);
const canApply = computed(() => valid.value && !props.saving && (dirty.value || props.action === 'Done'));
const fieldUi = { base: 'border-default! border! ring-0! shadow-none! h-[44px]! min-h-[44px]!' };
const unavailable = computed(() => platforms.filter(id => platformStatus.value[id] === 'unavailable').map(id => getProviderInfo(id).name));
</script>

<template>
    <form class="model-picker" @submit.prevent="canApply && emit('apply', choices)">
        <div class="model-content">
            <div role="group" aria-label="Model availability" class="mode-control">
                <button v-for="mode in [false, true]" :key="String(mode)" type="button"
                    :aria-pressed="curated === mode" @click="curated = mode">{{ mode ? 'Choose models' : 'Full catalog' }}</button>
            </div>
            <button v-if="!curated" type="button" class="nickname-disclosure" :aria-expanded="browseNicknames" @click="browseNicknames = !browseNicknames">
                Model nicknames <UIcon name="i-lucide-chevron-down" class="disclosure" :class="{ 'rotate-180': browseNicknames }" />
            </button>
            <template v-if="curated || browseNicknames">
                <div class="model-section">
                    <div class="search-field">
                        <UIcon name="i-lucide-search" class="size-4 shrink-0" />
                        <input ref="searchInput" v-model="query" type="search" placeholder="Search companies or models" aria-label="Search companies or models">
                        <button v-if="query" type="button" class="clear-search" aria-label="Clear search" @click="clearSearch">
                            <UIcon name="i-lucide-x" class="size-4" />
                        </button>
                    </div>
                    <ul v-if="groups.length" class="model-list" aria-label="Companies and models">
                        <li v-for="group in visibleGroups" :key="group.maker">
                            <div class="company-row">
                                <button type="button" class="company-name" :aria-label="'Models by ' + group.name" :aria-expanded="group.open" @click="toggleGroup(group.maker, group.open)">
                                    <ModelCatalogProviderLogo v-if="group.brand.icon" :slug="group.maker" :size="24" tile />
                                    <span v-else class="monogram" aria-hidden="true">{{ group.brand.monogram || group.name.charAt(0) }}</span>
                                    <span class="truncate">
                                        <template v-for="(part, index) in highlight(group.name)" :key="index"><mark v-if="index === 1">{{ part }}</mark><template v-else>{{ part }}</template></template>
                                    </span>
                                    <UIcon name="i-lucide-chevron-down" class="disclosure" :class="{ 'rotate-180': group.open }" />
                                </button>
                                <label v-if="curated" class="check-target" :title="group.locked ? 'Included through a service' : 'Include current and future models from ' + group.name">
                                    <span v-if="group.checked || group.count" class="secondary">{{ group.checked ? 'All ' + group.rows.length : group.count + ' of ' + group.rows.length }}</span>
                                    <input type="checkbox" :aria-label="'All ' + group.name + ' models'" :checked="group.checked" :disabled="group.locked"
                                        :indeterminate.prop="!group.checked && group.count > 0" @change="toggleCompany(group)">
                                </label>
                            </div>
                            <div v-for="row in group.open ? group.visible : []" :key="row.id" class="model-row">
                                <button v-if="!isModelHidden(policy, row.id)" v-show="editing !== row.id" type="button"
                                    class="model-name" :aria-label="'Edit nickname for ' + row.name" @click="editNickname(row.id, $event)">
                                    <span class="truncate" :title="nicknames[row.id] ? nicknames[row.id] + ' · ' + row.name : row.name">
                                        <template v-for="(name, i) in nicknames[row.id] ? [nicknames[row.id]!, row.name] : [row.name]" :key="i">
                                            <span :class="{ 'original-name': i > 0 }"><template v-if="i > 0"> · </template><template v-for="(part, index) in highlight(name)" :key="index"><mark v-if="index === 1">{{ part }}</mark><template v-else>{{ part }}</template></template></span>
                                        </template>
                                    </span>
                                </button>
                                <label v-else :for="nicknameInputId + row.id" class="model-name">
                                    <span class="truncate"><template v-for="(part, index) in highlight(row.name)" :key="index"><mark v-if="index === 1">{{ part }}</mark><template v-else>{{ part }}</template></template></span>
                                </label>
                                <div v-if="editing === row.id" class="model-name is-editing">
                                    <input :id="nicknameInputId" v-model="nicknameDraft" class="inline-model-name" type="text" :maxlength="MODEL_NICKNAME_MAX_LENGTH"
                                        :aria-label="'Nickname for ' + row.name" :placeholder="row.name" autocomplete="off"
                                        @blur="finishNickname(true)" @keydown.enter.stop.prevent="!$event.isComposing && finishNickname(true, true)"
                                        @keydown.esc.stop.prevent="!$event.isComposing && finishNickname(false, true)">
                                </div>
                                <span v-if="row.service" class="secondary">{{ row.service }}</span>
                                <input v-if="curated" :id="nicknameInputId + row.id" type="checkbox" :aria-label="row.service ? row.name + ' · ' + row.service : row.name"
                                    :checked="!isModelHidden(policy, row.id)" :disabled="rules.makers.includes(row.maker) || rules.platforms.includes(row.platform)"
                                    @change="rules.models = toggle(rules.models, row.id)">
                            </div>
                        </li>
                        <li v-if="!term && groups.length > previewSize">
                            <button type="button" class="show-companies" :aria-expanded="showAll" @click="showAll = !showAll">
                                {{ showAll ? 'Show fewer companies' : 'Show all ' + groups.length + ' companies' }}
                                <UIcon :name="showAll ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" class="size-4" />
                            </button>
                        </li>
                    </ul>
                    <p v-else-if="!failed || loading || catalog.length" class="secondary" :class="{ 'or3-loading-delay': loading }" role="status">{{ loading ? 'Loading models…' : term ? 'No models match “' + query.trim() + '”.' : 'No models in the catalog.' }}</p>
                </div>
                <fieldset v-if="curated" class="model-section">
                    <legend>Include a whole service</legend>
                    <div class="model-list">
                        <label v-for="platform in platforms" :key="platform" class="service-row">
                            <ModelCatalogProviderLogo :slug="platform" :size="24" tile />
                            <span class="grow">{{ getProviderInfo(platform).name }}</span>
                            <USwitch size="sm" color="neutral" :aria-label="'Include whole ' + getProviderInfo(platform).name + ' service'"
                                :model-value="rules.platforms.includes(platform)" @update:model-value="rules.platforms = toggle(rules.platforms, platform)" />
                        </label>
                    </div>
                    <p class="secondary">Whole companies and services include future models.</p>
                </fieldset>
            </template>
            <p v-if="failed || unavailable.length" class="secondary" role="status">
                {{ unavailable.length ? unavailable.join(' and ') + ' catalog unavailable.' : 'Could not load the catalog.' }}
                <UButton type="button" size="xs" variant="link" @click="load(true)">Retry</UButton>
            </p>
            <div class="model-defaults">
                <div class="model-section">
                    <label :for="defaultId">Default for new chats</label>
                    <USelectMenu :id="defaultId" :model-value="choices.defaultModel" :items="[{ value: null, label: 'Each member’s choice' }, ...eligible]"
                        value-key="value" class="model-field" :ui="fieldUi" aria-label="Default for new chats" @update:model-value="defaultModel = $event" />
                </div>
                <div class="model-section">
                    <label :for="pinnedId">Pinned models</label>
                    <USelectMenu :id="pinnedId" :model-value="choices.pinned" :items="eligible" value-key="value" multiple placeholder="Choose models"
                        class="model-field" :ui="fieldUi" aria-label="Pinned models" @update:model-value="pinned = $event" />
                    <p class="secondary">Shown in Workspace picks in chat.</p>
                </div>
            </div>
        </div>
        <footer class="model-footer">
            <p role="status" aria-label="Selection summary" class="member-summary">
                <strong :class="{ 'or3-loading-delay': loading && !catalog.length }">{{ summaryCount }}</strong>
                <span v-if="summaryDetail" class="secondary truncate" :title="summaryDetail">{{ summaryDetail }}</span>
            </p>
            <div class="footer-actions">
                <span v-if="!valid" class="secondary">{{ choices.pinned.length > 30 ? 'Choose up to 30 pinned models.' : 'Choose a service, company or model.' }}</span>
                <button v-if="dirty" type="button" class="discard" :disabled="saving" @click="discard">Discard</button>
                <UButton type="submit" :disabled="!canApply" :loading="saving">{{ action }}</UButton>
            </div>
        </footer>
    </form>
</template>

<style scoped>
.model-picker {
    --row-pad: 12px;
    --logo: 24px;
    --gap: 10px;
    display: flex; flex: 1; flex-direction: column; min-width: 0;
    font-size: 14px; line-height: 1.4; color: var(--ui-text-highlighted);
}
.model-content { display: grid; align-content: start; gap: 24px; padding-bottom: 24px; flex: 1; }
.model-section { display: grid; align-content: start; gap: 8px; min-width: 0; }
.model-section legend { padding: 0; margin-bottom: 8px; }
.mode-control { display: inline-flex; justify-self: start; padding: 3px; border-radius: 8px; background: var(--ui-bg-muted); }
.mode-control button { padding: 6px 12px; border-radius: 6px; cursor: pointer; }
.mode-control button[aria-pressed=true] { background: var(--ui-bg); box-shadow: 0 1px 4px rgb(0 0 0 / 14%); }
.secondary, .disclosure { color: var(--ui-text-muted); }
.secondary { font-size: 12px; line-height: 1.45; }
.search-field, .model-picker :deep(.model-field), .model-list {
    border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg); box-shadow: none;
}
.search-field, .model-picker :deep(.model-field) { width: 100%; min-height: 44px; padding-inline: var(--row-pad); }
.model-picker :deep(.model-field) { height: 44px; font: inherit; }
.search-field { display: flex; align-items: center; gap: var(--gap); color: var(--ui-text-muted); }
.search-field input { outline: none; min-width: 0; width: 100%; color: var(--ui-text-highlighted); }
.search-field input:focus-visible { outline: none !important; box-shadow: none !important; }
.search-field:focus-within, :deep(.model-field:focus-visible), button:focus-visible, input[type=checkbox]:focus-visible { outline: 2px solid var(--ui-primary); outline-offset: 1px; }
.search-field input::-webkit-search-cancel-button { -webkit-appearance: none; }
.clear-search { display: grid; place-items: center; min-width: 44px; align-self: stretch; margin-inline-end: calc(0px - var(--row-pad)); cursor: pointer; }
.show-companies { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 44px; cursor: pointer; }
mark { background: color-mix(in srgb, var(--ui-primary) 17%, var(--ui-bg)); color: inherit; border-radius: 2px; }
.model-list > li + li, .model-row, .service-row + .service-row { border-top: 1px solid var(--ui-border); }
.company-row, .model-row, .service-row { display: flex; align-items: center; }
.model-row, .service-row { padding-inline: var(--row-pad); gap: var(--gap); }
.company-name, .check-target { display: flex; min-width: 0; align-items: center; gap: var(--gap); min-height: 44px; cursor: pointer; }
.company-name { flex: 1; text-align: left; padding-inline-start: var(--row-pad); }
.check-target { font-variant-numeric: tabular-nums; min-width: 96px; justify-content: flex-end; padding-inline: var(--row-pad); }
.disclosure { width: 14px; height: 14px; flex-shrink: 0; }
.model-row { padding-left: calc(var(--row-pad) + var(--logo) + var(--gap)); }
.model-name { display: flex; flex: 1; min-width: 0; align-items: center;
    height: 44px; padding: 0; text-align: left; font: inherit; cursor: pointer; }
.original-name { color: var(--ui-text-muted); }
@media (hover: hover) and (pointer: fine) {
    button.model-name:hover > span { text-decoration: underline; text-decoration-color: var(--ui-text-muted); text-underline-offset: 2px; }
}
.model-name.is-editing { cursor: text; }
.model-name input { width: 100%; min-width: 0; padding: 0; border: 0; border-radius: 0; background: transparent; color: inherit; font: inherit; }
.model-name input:focus { outline: none !important; box-shadow: none !important; text-decoration: underline;
    text-decoration-color: var(--ui-text-muted); text-underline-offset: 4px; }
.model-name input::placeholder { color: var(--ui-text-muted); }
.nickname-disclosure { display: inline-flex; align-items: center; min-height: 44px; justify-self: start; gap: 8px; cursor: pointer; }
.monogram { display: grid; place-items: center; width: var(--logo); height: var(--logo); flex: none; border-radius: 5px; font-weight: 600;
    color: var(--ui-text-toned); background: color-mix(in srgb, #7299c5 22%, var(--ui-bg)); }
.model-picker input[type=checkbox] { width: 16px; height: 16px; flex: none; accent-color: var(--ui-text-highlighted); cursor: pointer; }
.service-row { justify-content: space-between; min-height: 44px; cursor: pointer; }
.model-defaults { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.model-footer { position: sticky; bottom: 0; z-index: 2; background: var(--ui-bg); border-top: 1px solid var(--ui-border);
    display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0 max(12px, env(safe-area-inset-bottom)); }
.member-summary { display: grid; min-width: 0; gap: 2px; }
.member-summary strong { font-weight: 550; }
.discard { color: var(--ui-text-toned); min-height: 44px; padding-inline: 8px; cursor: pointer; }
.discard:hover, .show-companies:hover { color: var(--ui-text-highlighted); text-decoration: underline; }
.service-row :deep([role=switch][data-state=unchecked]) { background-color: color-mix(in srgb, var(--ui-text-highlighted) 49%, var(--ui-bg)); }
@media (prefers-reduced-motion: no-preference) {
    .disclosure { transition: transform 150ms ease; }
    .model-row { animation: reveal-row 140ms ease-out; }
    input[type=checkbox]:checked, input[type=checkbox]:indeterminate { animation: check-in 140ms ease-out; }
    @keyframes reveal-row { from { opacity: 0; transform: translateY(-2px); } }
    @keyframes check-in { from { transform: scale(.85); } }
}
.footer-actions :deep(button:disabled) { background: var(--ui-bg-muted); color: var(--ui-text-muted); opacity: 1; }
.footer-actions { flex: none; display: flex; gap: 12px; justify-content: flex-end; align-items: center; }
@media (max-width: 767px), (pointer: coarse) {
    /* Match the dashboard modal's zoom-adjusted button hit target. */
    .model-name, .search-field { min-height: max(44px, calc(44px / var(--app-ui-zoom, 1))); }
}
@media (max-width: 639px) {
    .model-defaults { grid-template-columns: 1fr; gap: 24px; }
    .model-footer { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
}
</style>
