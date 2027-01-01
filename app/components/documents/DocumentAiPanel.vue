<template>
    <ChatComposerShell
        v-theme="'document.ai'"
        tag="section"
        size="sm"
        class="document-ai-composer"
        :class="{ expanded: customizeOpen, reviewing: Boolean(proposal) }"
        data-context="document"
        aria-label="Document AI"
    >
        <Transition name="or3-reveal" @before-leave="makeLeavingInert">
        <div v-if="proposal" class="review-bar" aria-live="polite">
            <div class="review-bar-top">
                <div class="review-bar-heading">
                    <strong>Review changes</strong>
                    <span class="review-bar-progress">Change {{ activeHunkNumber }} of {{ totalHunkCount }}</span>
                </div>
                <div class="review-bar-legend" aria-hidden="true">
                    <span class="legend-removed">Removed</span>
                    <span class="legend-added">Added</span>
                </div>
                <UButton :icon="icons.close" color="neutral" variant="ghost" size="xs" square aria-label="Discard all changes" :disabled="readOnly || accepting" @click="$emit('reject')" />
            </div>
            <p class="review-bar-title">
                <span class="review-bar-title-num">{{ activeHunkNumber }}</span>
                {{ activeHunk?.label || 'Suggested edit' }}
            </p>
            <div class="review-bar-progress-track" aria-hidden="true">
                <div class="review-bar-progress-fill" :style="{ width: reviewProgressPercent }" />
            </div>
            <div class="review-bar-actions">
                <div class="review-bar-nav">
                    <UButton color="neutral" variant="outline" size="sm" label="Previous" :disabled="readOnly || pendingHunkCount < 2 || accepting" @click="goPrevHunk" />
                    <UButton color="neutral" variant="outline" size="sm" label="Next" :disabled="readOnly || pendingHunkCount < 2 || accepting" @click="goNextHunk" />
                </div>
                <div class="review-bar-decisions">
                    <UButton color="neutral" variant="outline" size="sm" label="Reject" :disabled="readOnly || !activeHunk || accepting" @click="discardActiveHunk" />
                    <UButton class="review-accept" color="primary" size="sm" label="Accept" :disabled="readOnly || stale || !activeHunk || accepting" @click="acceptActiveHunk" />
                    <UButton class="review-accept-all" color="neutral" size="sm" :label="proposal.applied ? 'Retry save' : 'Accept all'" :disabled="readOnly || stale || (!proposal.applied && pendingHunkCount === 0) || accepting" @click="$emit('accept')" />
                </div>
            </div>
            <p v-if="pendingHunkCount && !accepting" class="text-xs leading-snug">
                Refreshing or leaving this document discards unaccepted suggestions.
            </p>
            <p v-if="stale" class="error-message review-bar-error">The document changed. Regenerate from the latest version.</p>
            <p v-else-if="accepting" class="review-bar-error" aria-live="polite">Applying change…</p>
        </div>

        </Transition>

        <template v-if="!proposal">
            <div v-if="selectionAvailable || references.length" class="context-chips" aria-label="AI context">
                <div v-if="selectionAvailable" class="context-chip selection-chip" :title="selectionExcerpt || undefined">
                    <UIcon :name="icons.selection" />
                    <span class="chip-text"><span class="sr-only">Selected text: </span>{{ selectionExcerpt || 'Selected content' }}</span>
                    <UButton :icon="icons.close" color="neutral" variant="ghost" size="xs" square :class="chipRemoveClass" aria-label="Clear selection" @click="clearSelection" />
                </div>
                <div v-for="reference in references" :key="`${reference.source}:${reference.id}`" class="context-chip">
                    <UIcon :name="reference.source === 'document' ? icons.document : icons.chat" />
                    <span class="chip-text">{{ reference.label }}</span>
                    <UButton :icon="icons.close" color="neutral" variant="ghost" size="xs" square :class="chipRemoveClass" :aria-label="`Remove ${reference.label} context`" @click="promptInput?.removeReference(reference)" />
                </div>
            </div>
            <div class="composer-row">
                <input ref="attachmentInput" hidden tabindex="-1" aria-hidden="true" type="file" accept="image/*,application/pdf" multiple @change="onAttachmentInput" />
                <div class="composer-actions composer-actions-leading">
                    <UButton :icon="icons.attach" color="neutral" variant="ghost" size="xs" square class="attachment-button max-md:min-h-8! max-md:min-w-8! max-md:max-h-8! max-md:max-w-8! max-md:h-8! max-md:w-8! max-md:p-0!" aria-label="Add image or PDF" title="Add image or PDF" :disabled="readOnly || working || attachments.length >= MAX_ATTACHMENTS" @click="attachmentInput?.click()" />
                    <ResponsiveSettingsSurface
                        v-model:open="customizeOpen"
                        :mobile="isMobile"
                        title="Document AI settings"
                        description="Customize the model and behavior for document edits."
                    >
                        <UButton :icon="icons.settings" color="neutral" :variant="customizeOpen ? 'soft' : 'ghost'" size="xs" square class="settings-button max-md:min-h-8! max-md:min-w-8! max-md:max-h-8! max-md:max-w-8! max-md:h-8! max-md:w-8! max-md:p-0!" :aria-expanded="customizeOpen" aria-label="Document AI settings" />
                        <template #content>
                            <div ref="settingsPanel" v-theme="'document.ai'" class="document-ai-dialog-settings" :class="{ 'is-sheet': isMobile }">
                                <header class="document-settings-header">
                                    <UButton v-if="settingsPage !== 'main'" ref="settingsBack" :icon="icons.back" square color="neutral" variant="ghost" size="sm"
                                        :aria-label="modelDetailId ? 'Back to models' : 'Back to Document AI settings'" @click="backFromSettingsPage" />
                                    <h2>{{ settingsHeading }}</h2>
                                    <UButton :icon="icons.close" square color="neutral" variant="ghost" size="sm"
                                        aria-label="Close Document AI settings" @click="closeSettings" />
                                </header>

                                <div v-if="settingsPage === 'main'" class="document-settings-content">
                                    <button ref="documentModelRow" type="button" class="document-settings-row" :disabled="readOnly || working"
                                        aria-label="Document AI model" @touchstart.passive="modelPageTouch.onTouchstart" @touchmove.passive="modelPageTouch.onTouchmove"
                                        @touchcancel="modelPageTouch.onTouchcancel" @touchend="modelPageTouch.onTouchend($event, 'models')" @click="showSettingsPage('models')">
                                        <span><strong>Model</strong><small>{{ selectedModelLabel }}</small></span>
                                        <UIcon :name="icons.next" aria-hidden="true" />
                                    </button>
                                    <section class="document-settings-row">
                                        <span><strong>Autocomplete</strong><small>Uses the Fast Model for suggestions.</small></span>
                                        <USwitch :model-value="autocompleteEnabled" :label="autocompleteEnabled ? 'On' : 'Off'" :disabled="readOnly" @update:model-value="setAutocomplete" />
                                    </section>
                                    <button v-for="item in settingsLinks" :key="item.page" type="button" class="document-settings-row" @click="showSettingsPage(item.page)">
                                        <strong>{{ item.label }}</strong>
                                        <UIcon :name="icons.next" aria-hidden="true" />
                                    </button>
                                </div>

                                <div v-else-if="settingsPage === 'models'" class="document-settings-models">
                                    <button v-if="!modelDetailId" type="button" class="document-settings-row" :disabled="readOnly || working"
                                        :aria-pressed="!settings.modelId" @click="selectDocumentModel(INHERIT_MODEL_VALUE)">
                                        <strong>Inherit chat default</strong>
                                        <UIcon v-if="!settings.modelId" :name="icons.check" aria-hidden="true" />
                                    </button>
                                    <ChatSettingsModelsPage :selected-model="settings.modelId ?? undefined" :detail-id="modelDetailId"
                                        :disabled="readOnly || working" :model-filter="documentModelFilter"
                                        @select="selectDocumentModel" @open-detail="modelDetailId = $event" />
                                </div>

                                <div v-else class="document-settings-content">
                                    <section v-if="settingsPage === 'instructions'" class="setting-card instruction-card">
                                        <div class="setting-card-copy">
                                            <strong>System instruction</strong><span>Guide how the AI changes your writing.</span>
                                        </div>
                                        <UTextarea :model-value="instructionDraft ?? settings.systemInstruction" :rows="3" :maxrows="8" autoresize :disabled="readOnly"
                                            aria-label="Document AI system instruction" @update:model-value="draftInstruction" />
                                    </section>
                                    <section v-if="settingsPage === 'actions'" class="quick-action-settings">
                                        <div class="settings-heading">
                                            <div>
                                                <strong>Quick actions</strong>
                                                <span>Create and edit reusable document prompts.</span>
                                            </div>
                                            <UButton :icon="icons.plus" label="Add action" color="neutral" variant="outline" size="sm" :disabled="readOnly || settings.quickActions.length >= maxQuickActions" @click="addQuickAction" />
                                        </div>

                                        <div v-for="action in missingQuickActions" :key="action.id"
                                            class="quick-action-row quick-action-recovery grid gap-2 wrap-anywhere">
                                            <p role="status">“{{ action.label }}” was removed elsewhere. Your draft is still here.</p>
                                            <p class="whitespace-pre-wrap text-sm text-muted">{{ action.prompt }}</p>
                                            <p v-if="settings.quickActions.length >= maxQuickActions" class="text-sm text-muted">Remove another action to make room.</p>
                                            <div class="flex flex-wrap gap-2">
                                                <UButton label="Save as new" color="primary" size="sm"
                                                    :aria-label="'Save ' + action.label + ' as new'"
                                                    :loading="recoveringAction === action.id"
                                                    :disabled="readOnly || !!recoveringAction || settings.quickActions.length >= maxQuickActions"
                                                    @click="recoverActionDraft(action)" />
                                                <UButton label="Discard draft" color="neutral" variant="ghost" size="sm"
                                                    :aria-label="'Discard draft for ' + action.label"
                                                    :disabled="!!recoveringAction" @click="discardActionDraft(action.id)" />
                                            </div>
                                        </div>
                                        <div v-if="settings.quickActions.length" class="action-list" role="list">
                                            <div
                                                v-for="(action, index) in editableQuickActions"
                                                :key="action.id"
                                                class="quick-action-row"
                                                :class="{ 'is-editing': editingActionId === action.id }"
                                                role="listitem"
                                            >
                                                <template v-if="editingActionId === action.id">
                                                    <div class="quick-action-edit">
                                                        <div class="quick-action-edit-header">
                                                            <div class="quick-action-edit-heading">
                                                                <span>Editing action {{ index + 1 }}</span>
                                                                <strong>{{ action.label || 'Untitled action' }}</strong>
                                                            </div>
                                                            <div class="action-buttons">
                                                                <UButton :icon="icons.copy" color="neutral" variant="ghost" size="xs" square :aria-label="`Duplicate ${action.label}`" @click="duplicateQuickAction(action.id)" />
                                                                <UButton :icon="icons.trash" color="error" variant="ghost" size="xs" square :aria-label="`Remove ${action.label}`" @click="removeQuickAction(action.id)" />
                                                            </div>
                                                        </div>

                                                        <div class="quick-action-fields">
                                                            <UFormField label="Button label" class="quick-action-label-field">
                                                                <UInput class="w-full" :model-value="action.label" aria-label="Quick action label" @update:model-value="draftQuickAction(action.id, 'label', $event)" />
                                                            </UFormField>
                                                            <UFormField label="Prompt" description="The instruction sent when this action is used." class="quick-action-prompt-field">
                                                                <UTextarea class="w-full" :model-value="action.prompt" :rows="2" :maxrows="6" autoresize aria-label="Quick action prompt" @update:model-value="draftQuickAction(action.id, 'prompt', $event)" />
                                                            </UFormField>
                                                        </div>

                                                        <div class="quick-action-edit-footer">
                                                            <span>{{ !action.label.trim() || !action.prompt.trim() ? 'Blank fields keep their saved values.' : 'Changes save automatically.' }}</span>
                                                            <UButton label="Done" color="primary" size="sm" @click="finishQuickActionEdit" />
                                                        </div>
                                                    </div>
                                                </template>
                                                <template v-else>
                                                    <div class="quick-action-summary">
                                                        <span class="quick-action-number" aria-hidden="true">{{ index + 1 }}</span>
                                                        <div class="action-copy">
                                                            <strong>{{ action.label }}</strong>
                                                            <span>{{ action.prompt }}</span>
                                                        </div>
                                                        <div class="action-buttons">
                                                            <UButton :label="addToPrompt ? 'Add to prompt' : 'Use'" color="primary" variant="soft" size="xs" @click="runAction(action)" />
                                                            <UButton :icon="icons.edit" color="neutral" variant="ghost" size="xs" square :aria-label="`Edit ${action.label}`" @click="editingActionId = action.id" />
                                                            <UButton :icon="icons.copy" color="neutral" variant="ghost" size="xs" square :aria-label="`Duplicate ${action.label}`" @click="duplicateQuickAction(action.id)" />
                                                            <UButton :icon="icons.trash" color="error" variant="ghost" size="xs" square :aria-label="`Remove ${action.label}`" @click="removeQuickAction(action.id)" />
                                                        </div>
                                                    </div>
                                                </template>
                                            </div>
                                        </div>

                                        <div v-else-if="!missingQuickActions.length" class="quick-action-empty">
                                            <div>
                                                <strong>No quick actions yet</strong>
                                                <span>Add a reusable prompt for edits you make often.</span>
                                            </div>
                                            <UButton :icon="icons.plus" label="Add first action" color="primary" variant="soft" size="sm" @click="addQuickAction" />
                                        </div>

                                        <div v-if="pluginActions.length" class="plugin-actions">
                                            <span>Plugin actions</span>
                                            <UButton v-for="action in pluginActions" :key="action.id" :label="action.label" color="neutral" variant="soft" size="xs" @click="runAction(action)" />
                                        </div>
                                    </section>
                                    <div v-if="settingsPage === 'advanced'" class="advanced-body">
                                        <div class="settings-grid">
                                            <section class="setting-card">
                                                <div class="setting-card-copy">
                                                    <strong>Max steps</strong>
                                                    <span>How many steps the AI can take for one request ({{ MIN_DOCUMENT_AI_MAX_ITERATIONS }}–{{ MAX_DOCUMENT_AI_MAX_ITERATIONS }}).</span>
                                                </div>
                                                <UInput
                                                    type="number"
                                                    :model-value="settings.maxIterations"
                                                    :min="MIN_DOCUMENT_AI_MAX_ITERATIONS"
                                                    :max="MAX_DOCUMENT_AI_MAX_ITERATIONS"
                                                    class="w-full"
                                                    aria-label="Document AI maximum steps"
                                                    @change="setMaxIterations"
                                                />
                                            </section>

                                            <section class="setting-card">
                                                <div class="setting-card-copy">
                                                    <strong>Words per read</strong>
                                                    <span>About how much of the document the AI reads at once (default 5,000 words).</span>
                                                </div>
                                                <UInput
                                                    type="number"
                                                    :model-value="settings.chunkWordLimit"
                                                    :min="MIN_DOCUMENT_AI_CHUNK_WORDS"
                                                    :max="MAX_DOCUMENT_AI_CHUNK_WORDS"
                                                    step="500"
                                                    class="w-full"
                                                    aria-label="Document AI words per read"
                                                    @change="setChunkWordLimit"
                                                />
                                            </section>
                                        </div>

                                        <section class="tool-settings">
                                            <div class="settings-heading">
                                                <div>
                                                    <strong>Tools</strong>
                                                    <span>Choose what the document AI can do. You can also enable tools you use in chat.</span>
                                                </div>
                                            </div>

                                            <div
                                                v-for="group in toolToggleGroups"
                                                :key="group.key"
                                                class="tool-group"
                                            >
                                                <UButton
                                                    color="neutral"
                                                    variant="ghost"
                                                    class="tool-group-header"
                                                    :aria-expanded="!isToolGroupCollapsed(group.key)"
                                                    @click="toggleToolGroup(group.key)"
                                                >
                                                    <div class="tool-group-copy">
                                                        <strong>{{ group.label }}</strong>
                                                        <span>{{ group.hint }}</span>
                                                    </div>
                                                    <span class="tool-group-count">{{ group.tools.length }}</span>
                                                </UButton>
                                                <Transition name="or3-disclosure">
                                                    <div v-show="!isToolGroupCollapsed(group.key)" class="or3-disclosure" :inert="isToolGroupCollapsed(group.key)">
                                                        <div class="tool-group-list">
                                                    <div
                                                        v-for="tool in group.tools"
                                                        :key="tool.name"
                                                        class="tool-row"
                                                    >
                                                        <div class="tool-row-main">
                                                            <USwitch
                                                                :model-value="tool.enabled"
                                                                :label="tool.label"
                                                                :disabled="readOnly || working"
                                                                @update:model-value="(value: boolean) => setToolEnabled(tool.name, value)"
                                                            />
                                                            <UIcon
                                                                v-if="tool.icon"
                                                                :name="tool.icon"
                                                                class="tool-row-icon"
                                                            />
                                                        </div>
                                                        <p v-if="tool.description" class="tool-row-desc">{{ tool.description }}</p>
                                                    </div>
                                                            <p v-if="!group.tools.length" class="tool-group-empty">{{ group.empty }}</p>
                                                        </div>
                                                    </div>
                                                </Transition>
                                            </div>
                                        </section>
                                    </div>
                                </div>
                            </div>
                        </template>
                    </ResponsiveSettingsSurface>
                </div>
                <DocumentAiPromptEditor
                    ref="promptInput"
                    v-model="prompt"
                    class="composer-prompt"
                    :document-id="documentId"
                    :placeholder="selectionAvailable ? 'Describe what to change in the selection…' : 'Describe what you want to change, improve, or create…'"
                    :saved-actions="settings.quickActions"
                    :plugin-actions="pluginActions"
                    :disabled="readOnly || working"
                    @update:references="references = $event"
                    @submit="send"
                />
                <div class="composer-actions composer-actions-trailing">
                    <UButton v-if="working" :icon="icons.stop" color="error" size="xs" square class="send-button max-md:min-h-8! max-md:min-w-8! max-md:max-h-8! max-md:max-w-8! max-md:h-8! max-md:w-8! max-md:p-0!" aria-label="Stop AI" @click="$emit('abort')" />
                    <UButton v-else :icon="icons.send" color="primary" size="xs" square class="send-button max-md:min-h-8! max-md:min-w-8! max-md:max-h-8! max-md:max-w-8! max-md:h-8! max-md:w-8! max-md:p-0!" aria-label="Send to document AI" :disabled="readOnly || !online || !prompt.trim() || attachments.some((attachment) => attachment.loading)" @click="send" />
                </div>
            </div>

            <div v-if="attachments.length" class="attachment-list" aria-label="Document AI attachments">
                <div v-for="attachment in attachments" :key="attachment.id" class="attachment-chip">
                    <img v-if="attachment.kind === 'image' && attachment.dataUrl" :src="attachment.dataUrl" alt="" />
                    <span v-else class="attachment-type">PDF</span>
                    <span class="attachment-name">{{ attachment.name }}</span>
                    <span v-if="attachment.loading" class="attachment-state">Preparing…</span>
                    <UButton :icon="icons.close" color="neutral" variant="ghost" size="xs" square :aria-label="`Remove ${attachment.name}`" @click="removeAttachment(attachment.id)" />
                </div>
            </div>
        </template>



        <p v-if="recoveredRequest && !proposal" role="status">Request restored. Check the selection and reattach any files before sending again.</p>
        <p v-if="!online" class="offline-message" role="status">You're offline. Keep writing or review existing suggestions. Reconnect to send AI requests.</p>
        <p v-if="error" class="error-message" role="alert">{{ error }}</p>
    </ChatComposerShell>
</template>

<script setup lang="ts">
import { documentRecoveryScope, readDocumentDraft, writeDocumentDraft } from '~/utils/documents/document-recovery';
import { makeLeavingInert } from '~/utils/motion';
import { policyNumber } from '~~/shared/config/operator-policy';
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useToast } from '#imports';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { useOnline } from '@vueuse/core';
import ResponsiveSettingsSurface from '~/components/ui/ResponsiveSettingsSurface.vue';
import ChatSettingsModelsPage from '~/components/chat/ChatSettingsModelsPage.vue';
import { useTouchActivation } from '~/composables/ui/useTouchActivation';
import type { OpenRouterModel } from '~/core/auth/models-service';
import { formatModelName } from '~/utils/modelCatalog';
import ChatComposerShell from '~/components/chat/ChatComposerShell.vue';
import type { DocumentAiAction, DocumentAiScope } from '~/composables/editor/useDocumentAiActions';
import { useIcon } from '~/composables/useIcon';
import { useResponsiveState } from '~/composables/core/useResponsiveState';
import {
    MAX_DOCUMENT_AI_MAX_ITERATIONS,
    MIN_DOCUMENT_AI_MAX_ITERATIONS,
    type DocumentAiQuickActionSetting,
    useDocumentAiSettings,
} from '~/composables/documents/useDocumentAiSettings';
import type {
    DocumentAiAttachment,
    DocumentAiEstimateRequest,
    DocumentAiSubmission,
} from '~/composables/documents/useDocumentAiAgent';
import { useModelStore } from '~/composables/chat/useModelStore';
import { validateFile } from '~/components/chat/file-upload-utils';
import { MAX_DOCUMENT_AI_ATTACHMENTS } from '~/utils/documents/document-ai-attachments';
import DocumentAiPromptEditor from './DocumentAiPromptEditor.vue';
import type { DocumentAiContextReference } from '~/utils/documents/document-ai-context';
import {
    MAX_DOCUMENT_AI_CHUNK_WORDS,
    MIN_DOCUMENT_AI_CHUNK_WORDS,
} from '~/utils/documents/document-ai-index';
import type { DocumentAiHunk } from '~/utils/documents/document-ai-hunks';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { buildDocumentAiToolToggleRows } from '~/utils/documents/document-ai-registry-tools';
import { createRuntimeUuid } from '~~/shared/runtime-id';

interface PendingDocumentAiAttachment extends DocumentAiAttachment {
    id: string;
    loading: boolean;
}

const toast = useToast();
function useSettingsSaveError() {
    toast.add({ title: 'Document settings weren’t saved', description: 'Your edits are still in settings. Try saving again.', color: 'error' });
}

const maxQuickActions = policyNumber('documents.ai.maxQuickActions', 12);
const MAX_ATTACHMENTS = MAX_DOCUMENT_AI_ATTACHMENTS;
const props = defineProps<{
    status: string;
    resolvedReview?: number;
    readOnly?: boolean;
    error: string;
    tokenEstimate: number;
    pendingHunkCount?: number;
    focusedHunkId?: string | null;
    proposal: {
        readonly applied?: boolean;
        readonly diff: {
            readonly changed: number;
            readonly added: number;
            readonly removed: number;
            readonly entries: readonly {
                readonly kind: 'added' | 'removed' | 'changed';
                readonly before?: string;
                readonly after?: string;
            }[];
        };
        readonly hunks?: ReadonlyArray<{
            readonly id: string;
            readonly number: number;
            readonly label: string;
            readonly status: DocumentAiHunk['status'];
        }>;
    } | null;
    stale: boolean;
    accepting?: boolean;
    selectionAvailable: boolean;
    selectedText: string;
    documentId: string;
    pluginActions: readonly DocumentAiAction[];
    focusNonce: number;
    autocompleteEnabled: boolean;
}>();

const online = useOnline();
const working = computed(() => props.status === 'preparing' || props.status === 'streaming');

const icons = reactive({
    close: useIcon('editor.close'),
    back: useIcon('ui.chevron.left'),
    next: useIcon('ui.chevron.right'),
    check: useIcon('ui.check'),
    stop: useIcon('editor.stop'),
    send: useIcon('editor.send'),
    settings: useIcon('editor.settings'),
    attach: useIcon('chat.attach'),
    selection: useIcon('editor.selection'),
    document: useIcon('ui.notes'),
    chat: useIcon('ui.chat'),
    plus: useIcon('ui.plus'),
    edit: useIcon('ui.edit'),
    copy: useIcon('ui.copy'),
    trash: useIcon('ui.trash'),
});

const emit = defineEmits<{
    submit: [payload: DocumentAiSubmission];
    estimate: [payload: DocumentAiEstimateRequest];
    accept: [];
    'accept-hunk': [hunkId: string];
    'discard-hunk': [hunkId: string];
    'focus-hunk': [hunkId: string];
    'focus-next-hunk': [];
    'focus-prev-hunk': [];
    reject: [];
    abort: [];
    'toggle-autocomplete': [];
    'clear-selection': [];
}>();

const promptInput = ref<{ focus: () => void; appendAction: (text: string) => void; removeReference: (reference: DocumentAiContextReference) => void }>();
const attachmentInput = ref<HTMLInputElement>();
const draftKey = computed(() => `or3:document-ai:v1:${documentRecoveryScope(getDb().name)}:${props.documentId}`);
const prompt = ref('');
const recoveredRequest = ref(false);
let submittedPrompt = '';
let draftRevision: string | undefined;
let activeDraftKey = '';
watch(draftKey, key => {
    const draft = readDocumentDraft(key) as { prompt?: unknown; submitted?: unknown; revision?: unknown } | undefined;
    draftRevision = typeof draft?.revision === 'string' ? draft.revision : undefined;
    prompt.value = typeof draft?.prompt === 'string' ? draft.prompt : '';
    submittedPrompt = draft?.submitted === true ? prompt.value : '';
    recoveredRequest.value = !!submittedPrompt;
    activeDraftKey = key;
}, { immediate: true, flush: 'sync' });
function persistPrompt(value: string, previous: string, submitted = false) {
    // Two panes can use the same saved action for different selections. Text
    // alone cannot identify which request a review is acknowledging.
    const previousRevision = draftRevision;
    draftRevision = value ? createRuntimeUuid() : undefined;
    writeDocumentDraft(draftKey.value, value ? { prompt: value, submitted, revision: draftRevision } : undefined, stored => {
        const draft = stored as { prompt?: unknown; revision?: unknown } | undefined;
        return draft?.prompt === previous && draft.revision === previousRevision;
    });
}
watch(prompt, (value, previous) => {
    if (activeDraftKey !== draftKey.value) return;
    recoveredRequest.value = false;
    submittedPrompt = '';
    persistPrompt(value, previous);
}, { flush: 'sync' });
watch(() => props.resolvedReview, () => {
    if (submittedPrompt && prompt.value === submittedPrompt) prompt.value = '';
    submittedPrompt = '';
});
const references = ref<DocumentAiContextReference[]>([]);
const attachments = ref<PendingDocumentAiAttachment[]>([]);
const customizeOpen = ref(false);
type SettingsPage = 'main' | 'models' | 'instructions' | 'actions' | 'advanced';
const settingsPage = ref<SettingsPage>('main');
const modelDetailId = ref<string | null>(null);
const settingsPanel = ref<HTMLElement>();
const settingsBack = ref<{ $el?: HTMLElement }>();
const documentModelRow = ref<HTMLButtonElement>();
const settingsLinks = [
    { page: 'instructions', label: 'Instructions' },
    { page: 'actions', label: 'Quick actions' },
    { page: 'advanced', label: 'Advanced' },
] as const;
const settingsHeading = computed(() => ({
    main: 'Document AI settings', models: 'Models', instructions: 'Instructions',
    actions: 'Quick actions', advanced: 'Advanced',
})[settingsPage.value]);
let settingsPageTrigger: HTMLElement | null = null;
const instructionDraft = ref<string | null>(null);
// Switching rows must not throw away earlier edits or stage untouched
// fields that another tab may have changed since this panel opened.
type QuickActionDraft = Partial<Pick<DocumentAiQuickActionSetting, 'label' | 'prompt'>>;
const quickActionDrafts = reactive(new Map<string, { base: DocumentAiQuickActionSetting; edits: QuickActionDraft }>());
const recoveringAction = ref<string>();
function mergeQuickAction(action: DocumentAiQuickActionSetting, draft?: QuickActionDraft) {
    // The storage sanitizer drops incomplete actions. A temporarily empty
    // field is not a request to delete the entire saved action.
    return {
        ...action,
        label: draft?.label?.trim() ? draft.label : action.label,
        prompt: draft?.prompt?.trim() ? draft.prompt : action.prompt,
    };
}
function settingsOrigin() {
    return { db: getDb(), generation: getWorkspaceGeneration(),
        account: getCachedSessionContext()?.user?.id ?? null };
}
let draftOrigin: ReturnType<typeof settingsOrigin> | undefined;
function draftInstruction(value: string) {
    draftOrigin ??= settingsOrigin();
    instructionDraft.value = value;
}
function draftQuickAction(id: string, field: 'label' | 'prompt', value: string | number) {
    const previous = quickActionDrafts.get(id);
    const base = previous?.base ?? settings.value.quickActions.find(item => item.id === id);
    if (!base) return;
    draftOrigin ??= settingsOrigin();
    quickActionDrafts.set(id, { base, edits: { ...previous?.edits, [field]: String(value) } });
}
let panelAlive = true;
function clearSettingsDrafts() {
    instructionDraft.value = null;
    quickActionDrafts.clear();
    recoveringAction.value = undefined;
    draftOrigin = undefined;
    editingActionId.value = null;
}
const stopSettingsScope = subscribeActiveWorkspaceDb(clearSettingsDrafts);
function currentSettingsOrigin(origin: ReturnType<typeof settingsOrigin>) {
    const current = settingsOrigin();
    return panelAlive && origin.db === current.db && origin.generation === current.generation && origin.account === current.account;
}
type QuickActionChange = (items: DocumentAiQuickActionSetting[]) => DocumentAiQuickActionSetting[];
async function saveSettingsDrafts(change?: QuickActionChange) {
    const instruction = instructionDraft.value;
    const actions = new Map(quickActionDrafts);
    const applied = new Set<string>();
    if (!draftOrigin && !change) return true;
    const origin = draftOrigin ?? settingsOrigin();
    if (!currentSettingsOrigin(origin)) {
        clearSettingsDrafts();
        return false;
    }
    if (props.readOnly) return false;
    try {
        // One guarded write owns both the drafts and the clicked operation.
        // A post-commit hook can outlive the panel or switch workspaces.
        await update(previous => {
            const items = previous.quickActions.map(item => {
                const draft = actions.get(item.id);
                if (draft) applied.add(item.id);
                return mergeQuickAction(item, draft?.edits);
            });
            return {
                ...(instruction !== null ? { systemInstruction: instruction } : {}),
                ...(actions.size || change ? { quickActions: change ? change(items) : items } : {}),
            };
        });
    } catch {
        if (currentSettingsOrigin(origin)) useSettingsSaveError();
        return false;
    }
    if (!currentSettingsOrigin(origin)) return false;
    if (instructionDraft.value === instruction) instructionDraft.value = null;
    for (const [id, draft] of actions) {
        // A peer can delete a row before this write. Only acknowledge fields
        // actually merged into the fresh list, leaving the missing draft visible.
        if (applied.has(id) && quickActionDrafts.get(id) === draft) quickActionDrafts.delete(id);
    }
    if (instructionDraft.value === null && !quickActionDrafts.size) draftOrigin = undefined;
    return !draftOrigin;
}
function showSettingsPage(page: SettingsPage) {
    const focused = document.activeElement;
    settingsPageTrigger = page === 'models' ? documentModelRow.value ?? null
        : focused instanceof HTMLElement ? focused : null;
    settingsPage.value = page;
    void nextTick(() => settingsBack.value?.$el?.focus({ preventScroll: true }));
}
const modelPageTouch = useTouchActivation(showSettingsPage);
async function backFromSettingsPage() {
    if (modelDetailId.value) {
        modelDetailId.value = null;
        return;
    }
    if (!(await saveSettingsDrafts())) return;
    settingsPage.value = 'main';
    void nextTick(() => settingsPageTrigger?.focus({ preventScroll: true }));
}
async function closeSettings() {
    if (!(await saveSettingsDrafts())) return;
    customizeOpen.value = false;
}
async function finishQuickActionEdit() {
    const editing = editingActionId.value;
    if (await saveSettingsDrafts() && editingActionId.value === editing) editingActionId.value = null;
}
watch(customizeOpen, (isOpen) => {
    if (isOpen) {
        settingsPage.value = 'main';
        modelDetailId.value = null;
        editingActionId.value = null;
    } else {
        void saveSettingsDrafts();
    }
});
const editingActionId = ref<string | null>(null);
const { isMobile } = useResponsiveState();
const selectionExcerpt = computed(() => props.selectedText.replace(/\s+/gu, ' ').trim().slice(0, 200));
// Keep the chip's close button chip-sized on phones; ::before restores the 44px hit area.
const chipRemoveClass = 'chip-remove max-md:min-h-6! max-md:min-w-6! max-md:h-6! max-md:w-6! max-md:p-0!';
const automaticScope = computed<DocumentAiScope>(() =>
    props.selectionAvailable ? 'selection' : 'document'
);
const INHERIT_MODEL_VALUE = 'inherit';
const { settings, update } = useDocumentAiSettings();
const editableQuickActions = computed(() => settings.value.quickActions.map(action => {
    const draft = quickActionDrafts.get(action.id)?.edits;
    return editingActionId.value === action.id ? { ...action, ...draft } : mergeQuickAction(action, draft);
}));
const missingQuickActions = computed(() => [...quickActionDrafts.values()]
    .filter(({ base }) => !settings.value.quickActions.some(item => item.id === base.id))
    .map(({ base, edits }) => mergeQuickAction(base, edits)));
function discardActionDraft(id: string) {
    quickActionDrafts.delete(id);
    if (editingActionId.value === id) editingActionId.value = null;
    if (!quickActionDrafts.size && instructionDraft.value === null) draftOrigin = undefined;
}
async function recoverActionDraft(action: DocumentAiQuickActionSetting) {
    const origin = draftOrigin;
    const draft = quickActionDrafts.get(action.id);
    if (!origin || !draft || !currentSettingsOrigin(origin) || props.readOnly || recoveringAction.value) return;
    recoveringAction.value = action.id;
    try {
        const id = createRuntimeUuid();
        await update(current => {
            if (current.quickActions.length >= maxQuickActions) return {};
            return { quickActions: [...current.quickActions, { ...action, id }] };
        });
        if (currentSettingsOrigin(origin) && settings.value.quickActions.some(item => item.id === id)
            && quickActionDrafts.get(action.id) === draft) discardActionDraft(action.id);
    } catch {
        if (currentSettingsOrigin(origin)) useSettingsSaveError();
    } finally {
        if (currentSettingsOrigin(origin)) recoveringAction.value = undefined;
    }
}
const toolRegistry = useToolRegistry();
const { catalog, favoriteModels, fetchModels, loadCachedModels, getFavoriteModels } = useModelStore();
const toolToggleRows = computed(() =>
    buildDocumentAiToolToggleRows(settings.value.enabledTools, toolRegistry.listTools.value),
);
const toolToggleGroups = computed(() => {
    const documentTools = toolToggleRows.value.filter((tool) => tool.source === 'document');
    const chatTools = toolToggleRows.value.filter((tool) => tool.source === 'chat');
    return [
        {
            key: 'document',
            label: 'Document tools',
            hint: 'Built-in reading and editing tools for this document.',
            empty: 'No document tools available.',
            tools: documentTools,
        },
        {
            key: 'chat',
            label: 'Chat tools',
            hint: 'Use the tools already available in chat.',
            empty: 'No chat tools registered yet.',
            tools: chatTools,
        },
    ];
});
const collapsedToolGroups = ref(new Set<string>(['chat']));
function isToolGroupCollapsed(key: string) {
    return collapsedToolGroups.value.has(key);
}
function toggleToolGroup(key: string) {
    const next = new Set(collapsedToolGroups.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    collapsedToolGroups.value = next;
}
async function setToolEnabled(name: string, enabled: boolean) {
    await update({
        enabledTools: {
            ...settings.value.enabledTools,
            [name]: enabled,
        },
    });
}
function documentModelFilter(model: OpenRouterModel) {
    return model.supported_parameters?.includes('tools') === true;
}
const selectedModelLabel = computed(() => {
    const id = settings.value.modelId;
    if (!id) return 'Inherit chat default';
    return catalog.value.find(model => model.id === id)?.name
        || favoriteModels.value.find(model => model.id === id)?.name || formatModelName(id);
});
function selectDocumentModel(id: string) {
    if (props.readOnly || working.value) return;
    if (id !== INHERIT_MODEL_VALUE && ![...catalog.value, ...favoriteModels.value].some(model => model.id === id && documentModelFilter(model))) return;
    setModel(id);
    modelDetailId.value = null;
    backFromSettingsPage();
}
const pendingHunks = computed(() =>
    (props.proposal?.hunks ?? []).filter((hunk) => hunk.status === 'pending'),
);
const pendingHunkCount = computed(() => props.pendingHunkCount ?? pendingHunks.value.length);
const totalHunkCount = computed(() => props.proposal?.hunks?.length ?? pendingHunkCount.value);
const acceptedHunkCount = computed(() =>
    (props.proposal?.hunks ?? []).filter((hunk) => hunk.status === 'accepted').length,
);
const accepting = computed(() => Boolean(props.accepting));
const activeHunk = computed(() =>
    pendingHunks.value.find((hunk) => hunk.id === props.focusedHunkId) ?? pendingHunks.value[0] ?? null,
);
const activeHunkNumber = computed(() => activeHunk.value?.number ?? 0);
const reviewProgressPercent = computed(() => {
    if (!totalHunkCount.value) return '0%';
    return `${Math.round((acceptedHunkCount.value / totalHunkCount.value) * 100)}%`;
});
let estimateTimer: ReturnType<typeof setTimeout> | undefined;

watch(
    () => props.focusNonce,
    async () => {
        await nextTick();
        promptInput.value?.focus();
    },
);
watch(
    () => props.proposal,
    (proposal) => {
        if (proposal) {
            attachments.value = [];
            customizeOpen.value = false;
        }
    },
);
watch(automaticScope, scheduleEstimate);
watch(prompt, scheduleEstimate);
watch(references, scheduleEstimate, { deep: true });
onMounted(() => {
    void Promise.all([
        (online.value ? fetchModels() : loadCachedModels()).catch(() => []),
        getFavoriteModels().catch(() => []),
    ]);
});
watch(online, (connected) => {
    if (connected) void fetchModels().catch(() => []);
});
onBeforeUnmount(() => {
    panelAlive = false;
    stopSettingsScope();
    if (estimateTimer) clearTimeout(estimateTimer);
});

function goPrevHunk() {
    emit('focus-prev-hunk');
}
function goNextHunk() {
    emit('focus-next-hunk');
}
function acceptActiveHunk() {
    if (!activeHunk.value) return;
    emit('accept-hunk', activeHunk.value.id);
}
function discardActiveHunk() {
    if (!activeHunk.value) return;
    emit('discard-hunk', activeHunk.value.id);
}
function scheduleEstimate() {
    if (estimateTimer) clearTimeout(estimateTimer);
    if (props.readOnly || working.value || props.proposal || !prompt.value.trim()) return;
    estimateTimer = setTimeout(() => {
        if (props.readOnly || working.value || props.proposal) return;
        emit('estimate', {
            prompt: prompt.value,
            scope: automaticScope.value,
            references: references.value,
        });
    }, 250);
}
// Focus the prompt first; the chip (and its button) unmounts once cleared.
function clearSelection() {
    promptInput.value?.focus();
    emit('clear-selection');
}
function send() {
    if (props.readOnly || !online.value || working.value) return;
    if (!prompt.value.trim() || attachments.value.some((attachment) => attachment.loading)) return;
    const payload = {
        prompt: prompt.value,
        scope: automaticScope.value,
        references: references.value,
        attachments: attachments.value.map(({ id: _id, loading: _loading, ...attachment }) => attachment),
    };
    // Never serialize attachments, provider errors or executable edits tied
    // to a previous selection. Recover the request for an explicit retry.
    submittedPrompt = prompt.value;
    recoveredRequest.value = false;
    persistPrompt(submittedPrompt, submittedPrompt, true);
    emit('submit', payload);
}

watch(
    () => props.status,
    (next, previous) => {
        if (next === 'preview' && previous !== 'preview') {
            references.value = [];
            attachments.value = [];
        }
    },
);
const addToPrompt = computed(() => !!prompt.value.trim() || !!references.value.length
    || !!attachments.value.length || !online.value);
function runAction(action: DocumentAiAction) {
    if (props.readOnly || working.value) return;
    customizeOpen.value = false;
    if (addToPrompt.value) {
        // Never overwrite an unsent request or implicitly submit its context.
        if (prompt.value.trim()) promptInput.value?.appendAction(action.prompt);
        else prompt.value = action.prompt;
        return;
    }
    prompt.value = action.prompt;
    send();
}
function setModel(value: string) {
    void update({ modelId: !value || value === INHERIT_MODEL_VALUE ? null : value });
}
function setMaxIterations(event: Event) {
    void update({
        maxIterations: Number((event.target as HTMLInputElement).value),
    });
}
function setChunkWordLimit(event: Event) {
    void update({
        chunkWordLimit: Number((event.target as HTMLInputElement).value),
    });
}
function setAutocomplete(value: boolean) {
    if (props.readOnly) return;
    if (value !== props.autocompleteEnabled) emit('toggle-autocomplete');
}
function addQuickAction() {
    if (settings.value.quickActions.length >= maxQuickActions) return;
    const id = createRuntimeUuid();
    void update(current => ({ quickActions: current.quickActions.length >= maxQuickActions ? current.quickActions : [
        ...current.quickActions,
        { id, label: 'Custom action', prompt: 'Describe the edit to make.', defaultScope: 'document' },
    ] }));
    editingActionId.value = id;
}
async function duplicateQuickAction(sourceId: string) {
    const id = createRuntimeUuid();
    const editing = editingActionId.value;
    const saved = await saveSettingsDrafts(items => {
        const sourceIndex = items.findIndex(action => action.id === sourceId);
        const source = items[sourceIndex];
        if (source && items.length < maxQuickActions) {
            items.splice(sourceIndex + 1, 0, { ...source, id, label: `${source.label} copy`.slice(0, 60) });
        }
        return items;
    });
    if (saved && editingActionId.value === editing && settings.value.quickActions.some(action => action.id === id)) {
        editingActionId.value = id;
    }
}
async function removeQuickAction(id: string) {
    const saved = await saveSettingsDrafts(items => items.filter(action => action.id !== id));
    if (saved && id === editingActionId.value) editingActionId.value = null;
}

function fileToDataUrl(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error('Could not read attachment.'));
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.readAsDataURL(file);
    });
}
async function addAttachment(file: File) {
    const validation = validateFile(file);
    if (!validation.ok || validation.kind === 'audio' || validation.kind === 'video') {
        toast.add({
            title: 'Could not add file',
            description: validation.ok ? 'Choose an image or PDF for this document.' : validation.message,
            color: 'warning',
        });
        return;
    }
    if (attachments.value.length >= MAX_ATTACHMENTS) {
        toast.add({
            title: 'Attachment limit reached',
            description: `Add up to ${MAX_ATTACHMENTS} files.`,
            color: 'warning',
        });
        return;
    }
    const id = createRuntimeUuid();
    attachments.value.push({
        id,
        name: file.name || (validation.kind === 'pdf' ? 'document.pdf' : 'image'),
        mime: file.type,
        kind: validation.kind,
        dataUrl: '',
        loading: true,
    });
    try {
        const dataUrl = await fileToDataUrl(file);
        const attachment = attachments.value.find((item) => item.id === id);
        if (attachment) {
            attachment.dataUrl = dataUrl;
            attachment.loading = false;
        }
    } catch (caught) {
        attachments.value = attachments.value.filter((item) => item.id !== id);
        toast.add({
            title: 'Could not read file',
            description: caught instanceof Error ? caught.message : String(caught),
            color: 'error',
        });
    }
}
function onAttachmentInput(event: Event) {
    const input = event.target as HTMLInputElement;
    for (const file of input.files ?? []) void addAttachment(file);
    input.value = '';
}
function removeAttachment(id: string) {
    attachments.value = attachments.value.filter((attachment) => attachment.id !== id);
}
</script>

<style scoped src="./DocumentAiPanel.css"></style>
