<template>
    <section ref="card" aria-label="Conversation memory" class="chat-memory-card">
        <div class="chat-memory-header">
            <button type="button" class="chat-memory-toggle" :aria-expanded="expanded" :aria-controls="detailsId" @click="toggle">
                <span class="chat-memory-icon" aria-hidden="true"><UIcon :name="memoryIcon" class="size-4" /></span>
                <span class="min-w-0 flex-1">
                    <span class="chat-memory-title block truncate">Conversation memory</span>
                    <span v-if="!expanded" class="chat-memory-description block truncate">{{ usageLabel }}</span>
                </span>
            </button>
            <UButton v-if="inProgress" size="xs" color="neutral" variant="soft" class="chat-memory-compact shrink-0 w-auto! max-md:min-h-0! max-md:px-2! max-md:text-xs! max-md:leading-4!" @click="emit('cancel')">Cancel</UButton>
            <UButton v-else size="xs" color="neutral" variant="soft" class="chat-memory-compact shrink-0 w-auto! max-md:min-h-0! max-md:px-2! max-md:text-xs! max-md:leading-4!" :disabled="Boolean(blockedReason)" :title="blockedReason" @click="emit('compact')">Summarize</UButton>
        </div>
        <div ref="reveal" class="chat-memory-reveal" :data-expanded="expanded || undefined" :inert="!expanded" @transitionend.self="onRevealEnd">
            <div class="chat-memory-clip">
                <div :id="detailsId" class="chat-memory-details">
                    <div data-context-indicator :aria-busy="state.pending">
                        <div class="mb-1.5 flex items-center justify-between gap-3 text-xs">
                            <span>Context usage</span><span class="text-(--md-on-surface-variant)">{{ usageLabel }}</span>
                        </div>
                        <div role="meter" aria-label="Estimated context used" :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="percent" :aria-valuetext="meterDescription" class="h-1.5 overflow-hidden rounded-full bg-(--md-surface-container)">
                            <div class="h-full rounded-full transition-[width]" :class="percent >= 90 ? 'bg-error' : percent >= 70 ? 'bg-warning' : 'bg-(--md-primary)'" :style="{ width: `${percent}%` }" />
                        </div>
                    </div>
                    <div class="mt-3 flex items-center justify-between gap-3">
                        <label :for="switchId" class="text-[0.8125rem]">Summarize automatically</label>
                        <USwitch :id="switchId" class="chat-settings-control" :model-value="settings.autoCompactContext" color="primary" size="sm" aria-label="Summarize automatically" :disabled="saving" @update:model-value="setAutomatic" />
                    </div>
                    <div v-if="settings.autoCompactContext" class="chat-memory-threshold">
                        <div class="mb-3 flex items-center justify-between gap-3">
                            <span :id="thresholdLabelId" class="text-xs">Summarize when memory reaches</span>
                            <span class="chat-memory-threshold-value">{{ thresholdPercent }}%</span>
                        </div>
                        <USlider
                            v-model="thresholdPercent"
                            :min="10"
                            :max="100"
                            :step="10"
                            size="sm"
                            color="primary"
                            :ui="{ track: 'rounded-full! bg-(--md-surface-container)!', range: 'rounded-full!', thumb: 'rounded-full!' }"
                            :aria-labelledby="thresholdLabelId"
                            :aria-valuetext="`${thresholdPercent}% context usage`"
                            :disabled="saving"
                            @change="saveThreshold"
                        />
                        <div class="mt-2 flex justify-between text-[0.6875rem] text-(--md-on-surface-variant)" aria-hidden="true"><span>10%</span><span>100%</span></div>
                    </div>
                    <div class="chat-memory-history-section">
                        <UPopover v-model:open="historyOpen" :content="{ align: 'start', sideOffset: 8 }" @update:open="(open: boolean) => open && loadVersions()">
                            <button type="button" class="chat-memory-history" :disabled="!threadId" aria-label="Version history">
                                <span class="chat-memory-icon" aria-hidden="true"><UIcon :name="historyIcon" class="size-4" /></span>
                                <span class="min-w-0 flex-1 text-left">
                                    <span class="chat-memory-title block">Version history</span>
                                    <span class="chat-memory-description block">View earlier conversation summaries.</span>
                                </span>
                                <UIcon :name="chevronIcon" class="size-4 shrink-0" aria-hidden="true" />
                            </button>
                            <template #content>
                                <div class="chat-memory-versions">
                                    <h4 class="chat-memory-versions-heading">Version history</h4>
                                    <p v-if="historyLoading" class="chat-memory-version-notice or3-loading-delay" role="status">Loading versions…</p>
                                    <p v-if="historyError" class="chat-memory-version-notice text-error" role="alert">{{ historyError }}</p>
                                    <div class="chat-memory-version-list">
                                        <button v-for="version in versions" :key="version.id" type="button" class="chat-memory-version" :aria-current="version.id === threadId ? 'page' : undefined" @click="openVersion(version.id)">
                                            <UIcon :name="version.id === rootId ? chatIcon : summaryIcon" class="chat-memory-version-icon" aria-hidden="true" />
                                            <span class="min-w-0 flex-1">
                                                <span class="chat-memory-version-title block truncate">{{ version.title || 'Untitled chat' }}</span>
                                                <span class="chat-memory-version-description block">{{ version.id === rootId ? 'Original conversation' : version.branch_mode === 'compacted' ? version.id === latestId ? 'Latest summary' : 'Earlier summary' : 'Branch' }}</span>
                                            </span>
                                            <UIcon v-if="version.id === threadId" :name="checkIcon" class="size-3.5 shrink-0 text-(--md-primary)" aria-hidden="true" />
                                        </button>
                                        <button v-if="historyHasMore" type="button" class="chat-memory-version-more" @click="loadVersions(historyLimit + 50)">Load more versions</button>
                                    </div>
                                </div>
                            </template>
                        </UPopover>
                    </div>
                    <p v-if="saveError" role="alert" class="mt-2 text-xs text-error">{{ saveError }}</p>
                </div>
            </div>
        </div>
        <p v-if="inProgress" role="status" aria-live="polite" class="chat-memory-progress">Summarizing…</p>
    </section>
</template>

<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import { computed, ref, shallowRef, watch, useId, nextTick } from 'vue';
import { getDb, getWorkspaceGeneration } from '~/db/client';
import type { Thread } from '~/db/schema';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import type { useContextPreview } from '~/composables/chat/useContextPreview';
import type { ThreadCompactionState } from '~/composables/chat/useThreadCompaction';
import { readFamilyMembers, resolveSidebarFamilyId, latestFamilyCompaction } from '~/utils/sidebar/thread-families';
import { getWorkspaceResourceNavigationApi } from '~/utils/workspaceResourceNavigation';

const memoryIcon = useIcon('sidebar.project.memory');
const historyIcon = useIcon('editor.history');
const chevronIcon = useIcon('ui.chevron.right');
const chatIcon = useIcon('ui.chat');
const summaryIcon = useIcon('ui.notes');
const checkIcon = useIcon('ui.check');
const props = defineProps<{ state: ReturnType<typeof useContextPreview>['state']['value']; threadId?: string; blockedReason?: string; compactionState?: ThreadCompactionState }>();
const emit = defineEmits<{ (e: 'compact' | 'cancel' | 'close' | 'expand' | 'collapsed'): void }>();
const { settings, set } = useAiSettings();
const expanded = ref(false);
const card = ref<HTMLElement | null>(null);
const reveal = ref<HTMLElement | null>(null);

// Opening asks the popover to hold its height so its body scrolls instead of
// the popover growing; it lets go once the details have closed again.
function toggle() {
    expanded.value = !expanded.value;
    if (expanded.value) emit('expand');
    // Reduced motion zeroes the transition, so no transitionend will follow.
    const el = reveal.value;
    if (el && parseFloat(getComputedStyle(el).transitionDuration) === 0) onRevealEnd();
}

function onRevealEnd(event?: TransitionEvent) {
    if (event && event.propertyName !== 'grid-template-rows') return;
    if (expanded.value) card.value?.scrollIntoView({ block: 'nearest', behavior: event ? 'smooth' : 'auto' });
    else emit('collapsed');
}
const detailsId = useId();
const thresholdLabelId = useId();
const thresholdPercent = ref(settings.value.autoCompactThresholdPercent);
watch(() => settings.value.autoCompactThresholdPercent, value => { thresholdPercent.value = value; });
const switchId = useId(); const saving = ref(false); const saveError = ref('');
const known = computed(() => Boolean(props.state.admission && 'budget' in props.state.admission));
const percent = computed(() => props.state.admission && 'budget' in props.state.admission
    ? Math.min(100, Math.round(props.state.admission.estimate.input_tokens / props.state.admission.budget.effective_context_tokens * 100)) : 0);
const meterDescription = computed(() => props.state.admission && 'budget' in props.state.admission
    ? `${percent.value}% estimated input; ${props.state.admission.budget.available_completion_tokens.toLocaleString()} reply tokens available${props.state.admission.estimate.media_cost === 'unknown' ? '; attachment cost unknown' : ''}` : 'Context unavailable');
const usageLabel = computed(() => known.value ? `${percent.value}% used` : props.state.pending ? 'Checking…' : 'Context unavailable');
const inProgress = computed(() => props.compactionState && ['capturing', 'generating', 'correcting', 'committing'].includes(props.compactionState.status));
async function setAutomatic(enabled: boolean) {
    saving.value = true; saveError.value = '';
    try { await set({ autoCompactContext: enabled }); } catch { saveError.value = 'Could not save this setting. Try again.'; }
    finally { saving.value = false; }
}
async function saveThreshold() {
    // Keyboard commits precede the slider model update.
    await nextTick();
    saving.value = true; saveError.value = '';
    try { await set({ autoCompactThresholdPercent: thresholdPercent.value }); }
    catch { thresholdPercent.value = settings.value.autoCompactThresholdPercent; saveError.value = 'Could not save this setting. Try again.'; }
    finally { saving.value = false; }
}
const historyOpen = ref(false); const historyLoading = ref(false); const historyError = ref('');
const versions = shallowRef<Thread[]>([]); const rootId = ref(''); const latestId = ref<string>();
const historyHasMore = ref(false); let historyLimit = 50; let revision = 0;
watch(() => props.threadId, () => { revision++; historyOpen.value = false; versions.value = []; });
async function loadVersions(limit = 50) {
    const id = props.threadId; if (!id) return;
    const db = getDb(); const generation = getWorkspaceGeneration(); const token = ++revision;
    const current = () => token === revision && id === props.threadId && db === getDb() && generation === getWorkspaceGeneration();
    historyLoading.value = true; historyError.value = '';
    try {
        const thread = await db.threads.get(id); if (!thread) throw new Error('Unavailable');
        const root = await resolveSidebarFamilyId(db, thread);
        const page = await readFamilyMembers(db, root, limit, {}); const latest = await latestFamilyCompaction(db, root, {});
        if (!current()) return;
        rootId.value = root; latestId.value = latest; historyLimit = limit; historyHasMore.value = page.hasMore;
        versions.value = page.members.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
    } catch { if (current()) historyError.value = 'Could not load version history.'; }
    finally { if (current()) historyLoading.value = false; }
}
async function openVersion(id: string) {
    const opened = await getWorkspaceResourceNavigationApi()?.openResource({ kind: 'chat', threadId: id }, 'new-tab', { reuseExisting: true });
    if (opened?.status === 'superseded') return;
    if (opened?.status === 'activated') { historyOpen.value = false; emit('close'); } else historyError.value = 'Could not open this version.';
}
</script>

<style scoped>
.chat-memory-card {
    flex-shrink: 0;
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    overflow: hidden;
}
.chat-memory-header { display: flex; align-items: center; gap: 0.875rem; padding-right: 0.875rem; }
.chat-memory-toggle {
    display: flex; align-items: center; gap: 0.875rem; flex: 1; min-width: 0;
    min-height: 2.75rem; padding: 0.4375rem 0 0.4375rem 0.875rem;
    text-align: left; color: var(--md-on-surface); cursor: pointer;
}
.chat-memory-header:hover { background: var(--md-surface-hover); }
.chat-memory-toggle { background: transparent; }
.chat-memory-toggle:focus-visible { outline: 2px solid var(--md-focus-ring, var(--md-primary)); outline-offset: -2px; border-radius: var(--md-border-radius-small, var(--md-border-radius)); }
.chat-memory-reveal {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transition:
        grid-template-rows var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, ease-in-out),
        opacity var(--app-motion-duration-medium, 200ms) var(--app-motion-easing-standard, ease-in-out);
}
.chat-memory-reveal[data-expanded] { grid-template-rows: 1fr; opacity: 1; }
.chat-memory-clip { min-height: 0; overflow: hidden; }
.chat-memory-details { padding: 0.125rem 0.875rem 0.75rem; }
.chat-memory-icon {
    display: grid; place-items: center; width: 2rem; height: 2rem; flex: none;
    color: var(--md-on-surface-variant);
    background: var(--md-surface-container-low);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}
.chat-memory-title { margin: 0; font-size: 0.8125rem; font-weight: 500; line-height: 1.3; }
.chat-memory-description { margin: 0.125rem 0 0; color: var(--md-on-surface-variant); font-size: 0.6875rem; line-height: 1.35; }
.chat-memory-compact {
    background: var(--md-surface-container) !important;
    color: var(--md-on-surface) !important;
    font-size: 0.75rem !important;
    font-weight: 500 !important;
}
.chat-memory-compact:hover:not(:disabled) { background: var(--md-surface-container-high) !important; }
.chat-memory-threshold {
    margin-top: 0.75rem; padding: 0.75rem;
    background: var(--md-surface-container-low);
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
}
.chat-memory-threshold-value {
    padding: 0.125rem 0.5rem; border-radius: 999px;
    background: var(--md-surface-container);
    font-size: 0.75rem; font-weight: 550; font-variant-numeric: tabular-nums;
}
.chat-memory-history-section {
    margin-top: 0.75rem; padding-top: 0.5rem;
    border-top: 1px solid var(--md-border-color);
}
.chat-memory-history {
    display: flex; align-items: center; gap: 0.75rem;
    width: calc(100% + 0.75rem); margin: 0 -0.375rem; padding: 0.5rem 0.375rem;
    color: var(--md-on-surface); text-align: left; background: transparent;
    border-radius: var(--md-border-radius-small, var(--md-border-radius)); cursor: pointer;
}
.chat-memory-history:hover:not(:disabled), .chat-memory-history[data-state="open"] {
    background: var(--md-surface-hover);
}
.chat-memory-history:disabled { opacity: 0.5; cursor: default; }
.chat-memory-history:focus-visible, .chat-memory-version:focus-visible, .chat-memory-version-more:focus-visible {
    outline: 2px solid var(--md-focus-ring, var(--md-primary)); outline-offset: -2px;
}
.chat-memory-versions { width: 18rem; max-width: calc(100vw - 2rem); padding: 0.375rem; color: var(--md-on-surface); }
.chat-memory-versions-heading { margin: 0; padding: 0.375rem 0.5rem 0.625rem; font-size: 0.75rem; font-weight: 550; }
.chat-memory-version-list { max-height: 16rem; overflow-y: auto; }
.chat-memory-version {
    display: flex; align-items: center; gap: 0.625rem; width: 100%; padding: 0.625rem 0.5rem;
    text-align: left; background: transparent; border-radius: var(--md-border-radius-small, var(--md-border-radius)); cursor: pointer;
}
.chat-memory-version:hover, .chat-memory-version[aria-current="page"] {
    background: var(--md-surface-hover);
}
.chat-memory-version-icon { width: 0.875rem; height: 0.875rem; flex: none; color: var(--md-on-surface-variant); }
.chat-memory-version-title { font-size: 0.75rem; font-weight: 400; line-height: 1.35; }
.chat-memory-version-description { margin-top: 0.125rem; font-size: 0.6875rem; line-height: 1.35; color: var(--md-on-surface-variant); }
.chat-memory-version-notice { margin: 0; padding: 0.5rem; font-size: 0.75rem; }
.chat-memory-version-more { width: 100%; padding: 0.5rem; color: var(--md-on-surface-variant); font-size: 0.6875rem; border-radius: var(--md-border-radius-small, var(--md-border-radius)); cursor: pointer; }
.chat-memory-version-more:hover { background: var(--md-surface-hover); }
.chat-memory-progress { margin: 0; padding: 0 0.875rem 0.625rem; color: var(--md-on-surface-variant); font-size: 0.6875rem; }
</style>
