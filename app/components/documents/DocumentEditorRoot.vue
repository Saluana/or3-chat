<template>
    <div ref="rootElement" v-theme="'document.editor'" class="document-editor-root" data-context="document" :inert="externalWrite || switchingDocument || undefined">
        <div v-if="documentLoaded && (paneConflict || state.status === 'error' && (state.pendingTitle !== undefined || state.pendingContent !== undefined))" class="document-status-banner" role="alert">
            <p>{{ paneConflict || state.lastError instanceof DocumentConflictError ? 'This document changed in another tab or pane. The original keeps the latest saved version. Save a local copy to keep your edits in a separate document.' : 'Your changes have not been saved locally.' }}</p>
            <UButton color="neutral" variant="soft" label="Discard local edits" :disabled="restoring || !!state.flushPromise" @click="discardLocalEdits" />
            <UButton color="neutral" variant="soft" label="Retry document save" :disabled="restoring" @click="retryLocalSave" />
            <UButton color="neutral" variant="soft" label="Save local copy and reload" :loading="restoring" @click="recoverLocalCopy" />
        </div>
        <div v-if="availabilityFailed" class="document-status-banner" role="alert">
            <p>Couldn’t check this document. Editing is paused.</p>
            <UButton color="neutral" variant="soft" label="Try again" @click="availabilityRetry++" />
        </div>
        <div v-if="documentLoaded && checkpointError" class="document-status-banner" role="alert">
            <p>Saved version could not be created. Retry to save this version.</p>
            <UButton color="neutral" variant="soft" label="Retry saved version" :loading="checkpointBusy" @click="retryAutomaticRevision" />
        </div>
        <div v-if="documentLoaded && tooLargeToSync" class="document-status-banner" role="status">
            <p>The saved document is too large to sync. It is preserved on this device. Download a copy or split it into smaller documents.</p>
            <UButton color="neutral" variant="soft" label="Download Markdown" @click="downloadMarkdown" />
        </div>
        <div v-if="exportError" class="document-status-banner" role="alert">{{ exportError }}</div>
        <div v-if="documentLoaded && imageIntakeFailed" class="document-status-banner" role="alert">
            Image could not be added. Try attaching it again.
        </div>
        <div v-if="documentLoaded && !switchingDocument && availability !== 'loading' && itemReadOnly" class="document-status-banner" role="status">
            <UIcon :name="icons.inspector" class="document-status-icon" aria-hidden="true" />
            <p>{{ availabilityMessage }}</p>
        </div>
        <div v-if="!documentLoaded" class="document-unavailable" :class="{ 'or3-loading-delay': loadingDocument }" role="status">
            <UIcon :name="icons.inspector" class="document-status-icon" aria-hidden="true" />
            <h2>{{ loadingDocument ? 'Loading document…' : availability === 'trashed' ? 'Document in Trash' : 'Document unavailable' }}</h2>
            <p>{{ loadingDocument ? 'Your saved content is loading.' : availabilityMessage }}</p>
            <UButton v-if="state.status === 'error' || loadError" color="neutral" variant="soft" label="Try again" @click="loadActiveDocument(documentId)" />
            <UButton v-if="state.status === 'error' || loadError" color="neutral" variant="soft" label="Download original document" @click="downloadOriginalDocument" />
        </div>
        <div v-if="recoveryMessage" class="document-status-banner" role="status">
            <span>{{ recoveryMessage }}</span>
            <a v-if="recoveredId" :href="'/docs/' + encodeURIComponent(recoveredId)" target="_blank" rel="noopener" class="underline">Open recovered copy</a>
        </div>
        <div v-if="restoreError" class="document-status-banner" role="alert">{{ restoreError }}</div>
        <template v-if="documentLoaded">
        <div
            v-theme="'document.toolbar'"
            class="editor-toolbar document-editor-toolbar document-toolbar-surface"
            :class="{
                'editor-toolbar--compact': isCompactToolbar,
                'editor-toolbar--mobile': isMobile,
                'editor-toolbar--with-inspector': inspectorOpen && !isCompactToolbar,
            }"
            role="toolbar"
            :inert="editorLocked"
            aria-label="Document formatting"
            @touchstart.passive="onToolbarTouchStart"
            @touchmove="onToolbarTouchMove"
        >
            <div class="toolbar-primary-rail">
                <USelect
                    v-if="!isCompactToolbar"
                    :model-value="activeBlock"
                    :items="blockTypeItems"
                    value-key="value"
                    label-key="label"
                    size="sm"
                    class="block-type-select"
                    :content="{ align: 'start', sideOffset: 6 }"
                    :ui="{
                        content: 'w-max! min-w-44!',
                        item: 'min-h-9 px-3',
                        itemLabel: 'whitespace-nowrap overflow-visible! text-clip!',
                    }"
                    aria-label="Text style"
                    @update:model-value="setBlockType"
                />
                <UDropdownMenu
                    v-else
                    :items="mobileHeadingMenuItems"
                    :content="{ align: 'start', sideOffset: 6 }"
                >
                    <UButton
                        v-theme="'document.toolbar'"
                        color="neutral"
                        variant="ghost"
                        size="sm"
                        square
                        class="document-toolbar-button retro-document-toolbar-button heading-style-button"
                        :class="
                            activeBlock !== 'paragraph'
                                ? 'bg-primary/40'
                                : 'opacity-80 hover:opacity-100'
                        "
                        :aria-label="`Text style: ${mobileHeadingLabel}`"
                        :aria-pressed="activeBlock !== 'paragraph' ? 'true' : 'false'"
                        :title="`Text style: ${mobileHeadingLabel}`"
                    >
                        {{ mobileHeadingShortLabel }}
                    </UButton>
                </UDropdownMenu>
                <span v-if="!isCompactToolbar" class="toolbar-separator" />
                <ToolbarButton
                    v-for="button in visibleFormatButtons"
                    :key="button.id"
                    v-bind="button"
                    :active="button.active?.()"
                    @activate="runToolbarAction(button.run)"
                />
                <template v-if="!isCompactToolbar">
                    <span class="toolbar-separator toolbar-secondary" />
                    <ToolbarButton
                        v-for="button in insertButtons"
                        :key="button.id"
                        v-bind="button"
                        class="toolbar-secondary"
                        :active="button.active?.()"
                        @activate="runToolbarAction(button.run)"
                    />
                </template>
                <template v-else>
                    <span class="toolbar-separator" />
                    <ToolbarButton
                        v-for="button in compactQuickInsertButtons"
                        :key="button.id"
                        v-bind="button"
                        :active="button.active?.()"
                        @activate="runToolbarAction(button.run)"
                    />
                </template>
            </div>
            <div class="toolbar-trailing">
                <ToolbarButton
                    v-if="!isCompactToolbar"
                    :icon="icons.undo"
                    :label="`Undo (${shortcut('z')})`"
                    @activate="runToolbarAction(() => editor?.chain().focus().undo().run())"
                />
                <ToolbarButton
                    v-if="!isCompactToolbar"
                    :icon="icons.redo"
                    :label="`Redo (${shortcut('z', true)})`"
                    @activate="runToolbarAction(() => editor?.chain().focus().redo().run())"
                />
                <UDropdownMenu
                    v-model:open="overflowOpen"
                    :items="toolbarOverflowItems"
                    :content="{ align: 'end' }"
                >
                    <UButton
                        v-theme="'document.toolbar-more'"
                        :icon="icons.more"
                        color="neutral"
                        variant="ghost"
                        size="sm"
                        square
                        class="more-button"
                        aria-label="More editor tools"
                        :aria-expanded="overflowOpen"
                    />
                </UDropdownMenu>
                <UButton
                    v-if="!isMobile"
                    v-theme="'document.find'"
                    :icon="icons.search"
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    square
                    class="find-toggle-button"
                    aria-label="Find in document"
                    :aria-pressed="findOpen"
                    title="Find in document"
                    @click="findOpen = !findOpen"
                />
                <UButton
                    v-theme="'document.inspector-toggle'"
                    :icon="icons.inspector"
                    color="neutral"
                    variant="ghost"
                    size="sm"
                    square
                    class="inspector-toggle-button"
                    aria-label="Outline & info"
                    :aria-pressed="inspectorOpen"
                    title="Outline & info"
                    @click="toggleInspector()"
                />
            </div>
        </div>

        <Transition name="or3-disclosure" @before-leave="makeLeavingInert">
        <div v-if="findOpen" class="or3-disclosure document-find-disclosure">
            <div v-theme="'document.find-bar'" class="find-bar" role="search" @keydown.esc="closeFindOnEscape">
                <div class="find-row">
                    <UInput ref="findInput" v-model="findQuery" class="find-input" size="sm" placeholder="Find" aria-label="Find text" @keydown.enter="onFindEnter" />
                    <span class="find-status" role="status">{{ findStatus }}</span>
                    <UButton :icon="icons.previous" color="neutral" variant="ghost" size="sm" square aria-label="Previous match" @click="findPrevious" />
                    <UButton :icon="icons.next" color="neutral" variant="ghost" size="sm" square aria-label="Next match" @click="findNext" />
                </div>
                <div class="find-row">
                    <UInput v-model="replaceQuery" :disabled="editorLocked" class="find-input" size="sm" placeholder="Replace" aria-label="Replacement text" />
                    <UButton :disabled="editorLocked || !searchMatches.length" color="neutral" variant="soft" size="sm" label="Replace" @click="replaceCurrent" />
                    <UButton :disabled="editorLocked || !searchMatches.length" color="neutral" variant="soft" size="sm" label="All" @click="replaceAll" />
                </div>
                <UButton class="find-close" :icon="icons.close" color="neutral" variant="ghost" size="sm" square aria-label="Close find" @click="findOpen = false" />
            </div>
        </div>
        </Transition>

        <Transition name="table-toolbar">
            <DocumentTableToolbar
                v-if="tableActive && editor && !editorLocked"
                :editor="editor"
                :table-icon="icons.table"
                @deleted="editorStateVersion += 1"
            />
        </Transition>

        <div class="editor-layout or3-new-content">
            <main ref="editorScroll" class="editor-scroll" :class="{ 'editor-scroll--idle-agent': aiPanelState.status === 'idle' && !aiPanelState.proposal }" @mousedown="focusCanvas">
                <article v-theme="'document.canvas'" class="document-canvas">
                    <UTextarea :disabled="editorLocked" id="document-title" :model-value="titleFieldValue" name="document-title" class="document-title-field" :ui="{ base: 'max-lg:text-[length:inherit]!' }" :rows="1" :maxrows="3" autoresize variant="none" maxlength="300" placeholder="Untitled" aria-label="Document title" @update:model-value="onTitleInput" @blur="titleInput = undefined" @keydown.enter="onTitleEnter" />
                    <p class="document-byline">
                        <span>{{ stats.words.toLocaleString() }} {{ stats.words === 1 ? 'word' : 'words' }}</span>
                        <span v-if="stats.readingMinutes">{{ stats.readingMinutes }} min read</span>
                    </p>

                    <EditorContent v-if="editor" :editor="editor" @change.capture="onTaskCheckboxChange" class="document-content or3-prose" :class="{ 'document-content--readonly': editorLocked, 'document-content--ai-working': aiWorking }" />

                    <!-- TipTap detaches the menu; keep its conditional stable and position it outside the inverse-zoomed prose. -->
                    <div v-if="editor && !editorLocked">
                        <BubbleMenu v-theme="'document.selection-menu'" :editor="editor" :should-show="shouldShowTextSelection" :append-to="() => editorScroll!" :options="{ placement: 'top', scrollTarget: editorScroll }" class="selection-menu">
                            <UButton :icon="icons.bold" color="neutral" variant="ghost" size="sm" square :class="{ active: editor.isActive('bold') }" :aria-pressed="editor.isActive('bold')" aria-label="Bold" @click="runToolbarAction(() => editor?.chain().focus().toggleBold().run())" />
                            <UButton :icon="icons.italic" color="neutral" variant="ghost" size="sm" square :class="{ active: editor.isActive('italic') }" :aria-pressed="editor.isActive('italic')" aria-label="Italic" @click="runToolbarAction(() => editor?.chain().focus().toggleItalic().run())" />
                            <UButton :icon="icons.underline" color="neutral" variant="ghost" size="sm" square :class="{ active: editor.isActive('underline') }" :aria-pressed="editor.isActive('underline')" aria-label="Underline" @click="runToolbarAction(() => editor?.chain().focus().toggleUnderline().run())" />
                            <UButton :icon="icons.ai" color="primary" variant="ghost" size="sm" square aria-label="Edit selection with AI" @click="openAiForSelection" />
                        </BubbleMenu>
                    </div>

                    <Teleport v-if="slashOpen && !editorLocked && editorViewActive" to="body" :disabled="!phoneMenuFrame">
                        <div ref="slashMenu" v-theme="'document.insert-menu'" class="slash-menu" :class="{ 'slash-menu--viewport': phoneMenuFrame }" :style="phoneMenuStyle" role="listbox" aria-label="Insert block">
                            <div class="slash-menu-header">
                                <div class="slash-menu-label">Insert</div>
                                <UButton :icon="icons.close" color="neutral" variant="ghost" size="xs" square aria-label="Close insert menu" @click="closeSlashMenu()" />
                            </div>
                            <UButton v-for="command in filteredSlashCommands" :key="command.id" color="neutral" variant="ghost" class="slash-command" role="option" @mousedown.prevent @click="runSlashCommand(command)">
                                <span class="slash-command-icon"><UIcon :name="command.icon" /></span>
                                <span class="slash-command-label">{{ command.label }}</span>
                            </UButton>
                        </div>
                    </Teleport>
                </article>

                <div class="ai-composer-fade" aria-hidden="true" />
                <div ref="aiComposerDock" class="ai-composer-dock" @focusin="aiComposerFocused = true" @focusout="onAiComposerFocusOut">
                    <div class="document-ai-status" role="status" aria-atomic="true">
                        <span v-if="aiWorking || aiEditingLocked" class="document-ai-status-pill">
                            <span v-if="aiWorking || ai.accepting.value" class="document-ai-status-spinner" aria-hidden="true" />
                            <span>
                                <template v-if="aiWorking">{{ ai.agentStatus.value || (ai.status.value === 'preparing' ? 'Preparing your request…' : 'Working on your document…') }}</template>
                                <span v-if="aiEditingLocked" class="block">{{ aiLockHint }}</span>
                            </span>
                        </span>
                    </div>
                    <Suspense>
                        <DocumentAiPanel
                            :key="JSON.stringify([editorDb.name, displayedDocumentId])"
                            v-bind="aiPanelState"
                            :document-id="displayedDocumentId"
                            :selection-available="selectionAvailable"
                            :selected-text="selectedText"
                            :plugin-actions="documentAiActions"
                            :focus-nonce="aiFocusNonce"
                            :autocomplete-enabled="AutocompleteState.isEnabled"
                            @submit="runAi"
                            @estimate="estimateAi"
                            @accept="acceptAi"
                            @accept-hunk="acceptAiHunk"
                            @discard-hunk="ai.discardHunk"
                            @focus-hunk="ai.focusHunk"
                            @focus-next-hunk="ai.focusNextHunk(1)"
                            @focus-prev-hunk="ai.focusNextHunk(-1)"
                            @reject="ai.reject"
                            @abort="ai.abort"
                            @toggle-autocomplete="toggleAutocomplete"
                            @clear-selection="clearAiSelection"
                        />
                        <template #fallback><div class="ai-composer-loading or3-loading-delay">Loading document AI…</div></template>
                    </Suspense>
                </div>
            </main>

            <Transition name="inspector-backdrop">
                <div v-if="inspectorOpen" class="inspector-backdrop" @click="inspectorOpen = false" />
            </Transition>
            <div
                v-if="!inspectorDefaultApplied"
                class="document-inspector document-inspector-placeholder"
                aria-hidden="true"
            />
            <Transition
                name="document-inspector"
                :css="inspectorTransitionsReady"
                @after-leave="onInspectorClosed"
            >
                <DocumentInspector v-if="inspectorOpen" :editor="editor" :document-id="displayedDocumentId" :create-checkpoint="createManualCheckpoint" :read-only="editorLocked" :restore-revision="onInspectorRestore" :outline="outline" :active-outline-id="activeOutlineId" :stats="stats" :saved-at="state.record?.updated_at" :plugin-panels="inspectorPanels" :initial-tab="inspectorTab" @update:active-tab="inspectorTab = $event" @close="inspectorOpen = false" @outline-select="onOutlineSelect" @restore="(revision) => void onInspectorRestore(revision).catch(() => {})" />
            </Transition>
        </div>

        <input ref="imageInput" hidden tabindex="-1" aria-hidden="true" type="file" accept="image/*" multiple @change="onImageInput" @cancel="cancelImagePicker" />

        <AppModal v-model:open="linkDialogOpen" title="Edit link" description="Add a safe web address to the selected text.">
            <template #default>
                <UFormField label="Link URL" :error="linkError">
                    <UInput v-model="linkHref" variant="modal" type="url" placeholder="https://example.com" class="w-full" autofocus @keydown.enter.prevent="applyLink" />
                </UFormField>
            </template>
            <template #footer>
                <div class="link-dialog-actions">
                    <UButton v-if="editor?.isActive('link')" color="error" variant="ghost" size="modal" label="Remove link" @click="removeLink" />
                    <span />
                    <UButton color="neutral" variant="ghost" size="modal" label="Cancel" @click="linkDialogOpen = false" />
                    <UButton color="primary" size="modal" label="Apply" @click="applyLink" />
                </div>
            </template>
        </AppModal>

        <AppModal v-model:open="tableDialogOpen" title="Insert table" description="Choose the starting size. You can add or remove rows and columns later.">
            <template #default>
                <div class="table-dialog-fields">
                    <UFormField label="Rows">
                        <UInput v-model.number="tableRows" variant="modal" type="number" inputmode="numeric" :min="1" :max="20" aria-label="Table rows" />
                    </UFormField>
                    <UFormField label="Columns">
                        <UInput v-model.number="tableColumns" variant="modal" type="number" inputmode="numeric" :min="1" :max="20" aria-label="Table columns" />
                    </UFormField>
                    <USwitch v-model="tableHeaderRow" label="Header row" class="table-header-switch" />
                    <p>Tables can start between 1 × 1 and 20 × 20.</p>
                </div>
            </template>
            <template #footer>
                <div class="table-dialog-actions">
                    <UButton color="neutral" variant="ghost" size="modal" label="Cancel" @click="tableDialogOpen = false" />
                    <UButton color="primary" size="modal" label="Insert table" @click="insertTable" />
                </div>
            </template>
        </AppModal>
        </template>
    </div>
</template>

<script setup lang="ts">
import { makeLeavingInert, motionScrollBehavior } from '~/utils/motion';
import { presentError } from '~~/shared/errors';
import { shouldLockDocumentAiEditor } from '~/composables/documents/documentAiLifecycle';
import AppModal from '~/components/ui/AppModal.vue';
import { formatShortcut, isApplePlatform } from '~/utils/keyboard-shortcuts';
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRef, watch } from 'vue';
import { useCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import { useVisibleDialogFrame } from '~/composables/ui/useDialogViewport';
import { onClickOutside, useDebounceFn, useMediaQuery } from '@vueuse/core';
import { getSchema, isTextSelection, type ChainedCommands, type EditorEvents } from '@tiptap/core';
import type { BubbleMenuPluginProps } from '@tiptap/extension-bubble-menu';
import { downloadBlob } from '~/utils/download-blob';
import { MAX_SYNC_PAYLOAD_BYTES, sanitizePayloadForSync } from '~~/shared/sync/sanitize';
import { isSyncPayloadTooLarge } from '~/core/sync/sync-payload-size';
import { Editor, EditorContent } from '@tiptap/vue-3';
import { EditorState, NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { BubbleMenu } from '@tiptap/vue-3/menus';
import { VIEW_ONLY_NOTICE, useViewOnlyAccess } from '~/composables/auth/useViewOnlyAccess';
import ToolbarButton from './ToolbarButton.vue';
import DocumentInspector from './DocumentInspector.vue';
import DocumentTableToolbar from './DocumentTableToolbar.vue';
import { useIcon } from '~/composables/useIcon';
import { useResponsiveState } from '~/composables/core/useResponsiveState';
import AutocompleteState from '~/plugins/EditorAutocomplete/state';
import { acceptCommittedDocument, discardDocumentDraft, flush, loadDocument, refreshDocument, registerDocumentIntake, retainDocumentEditor, saveDocumentRecoveryCopy, setDocumentContent, setDocumentEditorConflict, setDocumentTitle, useDocumentState } from '~/composables/documents/useDocumentsStore';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { retryLiveQuery } from '~/utils/db/live-query-retry';
import { isVisibleWorkspaceItem, workspaceItemMetadata } from '~~/shared/posts/workspace-item';
import {
    registerDocumentEditorSession,
    type DocumentEditorFocusedRegion,
    type DocumentEditorViewState,
} from '~/composables/documents/useDocumentEditorSessions';
import {
    useDocumentInsights,
    type DocumentOutlineItem,
} from '~/composables/documents/useDocumentInsights';
import {
    useDocumentAiAgent,
    type DocumentAiEstimateRequest,
    type DocumentAiSubmission,
} from '~/composables/documents/useDocumentAiAgent';
import {
    useDocumentAiActions,
    type DocumentAiScope,
} from '~/composables/editor/useDocumentAiActions';
import { useEditorInspectorPanels } from '~/composables/editor/useEditorInspectorPanels';
import {
    useEditorToolbarButtons,
    type EditorToolbarButton,
} from '~/composables/editor/useEditorToolbar';
import { useHooks } from '~/core/hooks/useHooks';
import { loadDocumentEditorExtensions } from '~/utils/documents/document-editor-schema';
import { DEFAULT_DOCUMENT_TITLE, DocumentConflictError, normalizeDocumentTitle } from '~/db/documents';
import { changeRefCount, createOrRefFile } from '~/db/files';
import { flushClosingRevisions } from '~/utils/documents/closing-revisions';
import { createDocumentRevision, type CompleteDocumentRevision } from '~/db/document-revisions';
import { emptyDocument, normalizedContent, withoutDisallowedLinks } from '~/utils/documents/document-content';
import { parseNativeDocumentContent, validateDocumentContent } from '~/utils/documents/validate-document-content';
import type { TipTapDocument } from '~/types/database';
import { isAllowedDocumentHref } from '~/utils/documents/document-href';
import {
    DOCUMENT_BLOCK_TYPE_ITEMS,
    isDocumentCompactToolbar,
    isDocumentMobilePrimaryToolId,
    type DocumentToolbarItem,
} from '~/core/documents/editor-toolbar';

const props = defineProps<{
    documentId: string;
    paneId?: string;
    tabId?: string;
}>();
const emit = defineEmits<{ ready: [documentId: string] }>();
const DocumentAiPanel = defineAsyncComponent(() => import('./DocumentAiPanel.vue'));
const icons = reactive({
    search: useIcon('editor.search'),
    inspector: useIcon('editor.inspector'),
    outline: useIcon('editor.outline'),
    more: useIcon('editor.more'),
    close: useIcon('editor.close'),
    download: useIcon('ui.download'),
    previous: useIcon('editor.previous'),
    next: useIcon('editor.next'),
    ai: useIcon('editor.ai'),
    plugin: useIcon('editor.plugin'),
    bold: useIcon('editor.format.bold'),
    italic: useIcon('editor.format.italic'),
    underline: useIcon('editor.format.underline'),
    strike: useIcon('editor.format.strike'),
    link: useIcon('editor.format.link'),
    quote: useIcon('editor.format.quote'),
    bulletList: useIcon('editor.format.bullet-list'),
    orderedList: useIcon('editor.format.ordered-list'),
    taskList: useIcon('editor.format.task-list'),
    text: useIcon('editor.insert.text'),
    heading1: useIcon('editor.insert.heading-1'),
    heading2: useIcon('editor.insert.heading-2'),
    heading3: useIcon('editor.insert.heading-3'),
    code: useIcon('editor.code'),
    codeBlock: useIcon('editor.insert.code-block'),
    divider: useIcon('editor.insert.divider'),
    table: useIcon('editor.insert.table'),
    image: useIcon('editor.insert.image'),
    undo: useIcon('editor.undo'),
    redo: useIcon('editor.redo'),
});
const documentId = toRef(props, 'documentId');
const hooks = useHooks();
const editor = shallowRef<Editor | null>(null);
const editorDb = shallowRef(getDb());
const imageIntakeFailed = ref(false);
const rootElement = ref<HTMLElement>();
const editorScroll = ref<HTMLElement>();
const aiComposerDock = ref<HTMLElement>();
const state = computed(() => useDocumentState(props.documentId, editorDb.value));
const titleDraft = ref('');
// Autosave normalizes the stored title while the user may still be between words.
const titleInput = ref<string>();
const titleFieldValue = computed(() =>
    titleInput.value ?? (titleDraft.value === DEFAULT_DOCUMENT_TITLE ? '' : titleDraft.value)
);
watch(titleDraft, (title) => {
    if (titleInput.value !== undefined && normalizeDocumentTitle(titleInput.value) !== normalizeDocumentTitle(title)) {
        titleInput.value = undefined;
    }
});
let capturedTitle = '';
let capturedEditorDocument: Editor['state']['doc'] | undefined;
let documentOwnership: { id: string; db: ReturnType<typeof getDb>; release: () => Promise<void> } | undefined;
const paneConflict = ref(false);
const conflictKey = () => props.tabId ?? props.paneId ?? 'legacy';
const externalWrite = ref(false);
const capturedContent = ref<TipTapDocument>({
    type: 'doc',
    content: [{ type: 'paragraph' }],
});
const contentVersion = ref(0);
const editorStateVersion = ref(0);
const selectionAvailable = ref(false);
const selectedText = ref('');
const { isMobile, hydrated: responsiveHydrated } = useResponsiveState();
/** Pane/container width — drives compact toolbar independently of viewport. */
const paneWidthPx = ref(0);
const isCompactToolbar = computed(() =>
    isDocumentCompactToolbar(paneWidthPx.value, isMobile.value)
);
let paneResizeObserver: ResizeObserver | undefined;
const inspectorOpen = ref(false);
const inspectorTab = ref('outline');
const aiFocusNonce = ref(0);
const aiComposerFocused = ref(false);
const overflowOpen = ref(false);
const slashMenu = ref<HTMLElement>();
const touchPhone = useMediaQuery('(pointer: coarse) and (max-width: 959px)');
const visibleFrame = useVisibleDialogFrame();
const phoneMenuFrame = computed(() => {
    const frame = visibleFrame.value;
    return touchPhone.value && frame && frame.layoutHeight - frame.height > 120 ? frame : null;
});
const phoneMenuStyle = computed(() => {
    const frame = phoneMenuFrame.value;
    return frame ? {
        '--menu-visible-top': `calc(${frame.top}px / var(--app-ui-zoom, 1))`,
        '--menu-visible-height': `calc(${frame.height}px / var(--app-ui-zoom, 1))`,
    } : undefined;
});
const imageInput = ref<HTMLInputElement>();
const findInput = ref<{ inputRef?: HTMLInputElement | null }>();
const findOpen = ref(false);
const findQuery = ref('');
const replaceQuery = ref('');
const findIndex = ref(-1);
let keyboardFindSelection: Selection | undefined;
const slashOpen = ref(false);
const slashQuery = ref('');
const slashDismissed = ref(false);
const linkDialogOpen = ref(false);
const linkHref = ref('');
const linkError = ref('');
const tableDialogOpen = ref(false);
const tableRows = ref(3);
const tableColumns = ref(3);
const tableHeaderRow = ref(true);
const restoreOwner = ref<symbol>();
const restoring = computed(() => restoreOwner.value !== undefined);
const restoreError = ref('');
watch([documentId, editorDb], () => {
    restoreOwner.value = undefined;
    restoreError.value = '';
}, { flush: 'sync' });
function beginRestore() {
    const owner = Symbol();
    restoreOwner.value = owner;
    return () => {
        if (restoreOwner.value === owner) restoreOwner.value = undefined;
    };
}
const recoveryMessage = ref('');
const recoveredId = ref<string>();
const loadError = ref('');
const exportError = ref('');
const tooLargeToSync = ref(false);
const checkpointError = ref(false);
const checkpointBusy = ref(false);
let revisionGeneration = 0;
let automaticRetryCount = 0;
let localEditVersion = 0;
interface AutomaticRevision {
    origin: ReturnType<typeof revisionOrigin>;
    document: Editor['state']['doc'];
    title: string;
    version: number;
    write?: ReturnType<typeof createDocumentRevision>;
    displaced?: boolean;
}
const pendingAutomaticRevisions: AutomaticRevision[] = [];
let didUnmount = false;
const captureSave = useDebounceFn((origin: ReturnType<typeof revisionOrigin>) => {
    if (!origin.isCurrent()) return;
    return ensureLocalDurability(origin.id, origin.db).catch((caught) => {
        console.error('[DocumentEditor] Scheduled save failed', caught);
    });
}, 750, { maxWait: 5_000 });
let revisionTimer: ReturnType<typeof setTimeout> | undefined;
let unregisterSession: (() => void) | undefined;
let lastAutomaticRevisionAt = 0;
const inspectorDefaultApplied = ref(false);
const inspectorTransitionsReady = ref(false);
let suppressFindAutofocus = false;
let loadedDocumentId: string | undefined;
let loadGeneration = 0;
const documentLoaded = ref(false);
const loadingDocument = ref(true);
const switchingDocument = ref(false);
const displayedDocumentId = computed(() => switchingDocument.value && loadedDocumentId ? loadedDocumentId : documentId.value);
const availability = ref<'loading' | 'active' | 'trashed' | 'unavailable'>('loading');
const viewOnly = useViewOnlyAccess();
const itemReadOnly = computed(() => viewOnly.value || availability.value !== 'active' || !!loadError.value);
const availabilityMessage = computed(() => {
    if (viewOnly.value) return VIEW_ONLY_NOTICE;
    if (availability.value === 'trashed') return 'This document is read-only. Restore it from Files Trash to edit it.';
    if ((state.value.status === 'error' || loadError.value) && !documentLoaded.value) return 'This document could not be read. Its original content has been preserved. Download the original or try again.';
    return 'This document is unavailable in this workspace.';
});
let itemSubscription: { unsubscribe(): void } | undefined;
const availabilityFailed = ref(false);
const availabilityRetry = ref(0);
watch([documentId, editorDb, availabilityRetry], ([id, db]) => {
    availabilityFailed.value = false;
    itemSubscription?.unsubscribe();
    availability.value = 'loading';
    tooLargeToSync.value = false;
    const current = () => !didUnmount && editorDb.value === db && getDb() === db && props.documentId === id;
    itemSubscription = retryLiveQuery(() => db.posts.get(id), db, current).subscribe({ next: row => {
        if (!current()) return;
        tooLargeToSync.value = !!row && isSyncPayloadTooLarge(JSON.stringify(sanitizePayloadForSync('posts', row, 'put')), MAX_SYNC_PAYLOAD_BYTES);
        const previous = availability.value;
        availability.value = row?.postType === 'doc' && isVisibleWorkspaceItem(row) ? 'active'
            : row?.postType === 'doc' && !row.deleted && workspaceItemMetadata(row.meta)?.trashed_at != null ? 'trashed' : 'unavailable';
        if (availability.value === 'active' && (previous === 'trashed' || previous === 'unavailable')
            && !documentLoaded.value && state.value.status !== 'loading') {
            void loadActiveDocument(id);
        } else if (availability.value === 'active' && documentLoaded.value && !loadingDocument.value) {
            // Sync writes bypass document CRUD hooks. Refresh the shared record;
            // the store and syncCleanBuffers retain dirty buffers and baselines.
            void refreshDocument(id, db);
        }
        if (itemReadOnly.value) ai.abort();
    }, error: () => {
        // Keep the draft mounted until we can verify the document again.
        availability.value = 'loading';
        availabilityFailed.value = true;
        ai.abort();
    } });
}, { immediate: true });

const pluginButtons = useEditorToolbarButtons(editor);
const inspectorPanels = useEditorInspectorPanels();
const documentAiActions = useDocumentAiActions();
const editorViewActive = useCachedViewActivity();
const { outline, activeOutlineId, stats, scrollTo, setSerializedSize, refresh, flush: flushInsights } = useDocumentInsights(editor, editorViewActive, editorScroll);

function captureContent(id = props.documentId, db = editorDb.value): void {
    // Capture edits made before the item became read-only; storage still refuses
    // writes to Trash, and the pending buffer must keep navigation blocked.
    if (switchingDocument.value || db !== editorDb.value || loadedDocumentId !== id) return;
    const current = editor.value;
    if (!current || current.isDestroyed) return;
    captureSave.cancel();
    const currentState = useDocumentState(id, db);
    if (!currentState.record) return;
    const sharedTitle = currentState.pendingTitle ?? currentState.record.title;
    // ProseMirror documents are immutable. A title-only edit needs no body
    // serialization, schema normalization, or byte-size calculation.
    if (current.state.doc === capturedEditorDocument) {
        paneConflict.value = titleDraft.value !== capturedTitle && sharedTitle !== capturedTitle && titleDraft.value !== sharedTitle;
        setDocumentEditorConflict(id, conflictKey(), paneConflict.value
            ? { title: titleDraft.value, content: capturedContent.value,
                baselineTitle: capturedTitle, baselineContent: capturedContent.value }
            : undefined, db);
        if (paneConflict.value) return;
        if (titleDraft.value !== capturedTitle && titleDraft.value !== sharedTitle) setDocumentTitle(id, titleDraft.value, db);
        capturedTitle = titleDraft.value;
        return;
    }
    const json = current.getJSON();
    const serialized = JSON.stringify(json);
    const baseline = JSON.stringify(capturedContent.value);
    const sharedContent = JSON.stringify(current.schema.nodeFromJSON(normalizedContent(currentState.pendingContent !== undefined
        ? currentState.pendingContent : currentState.record.content)).toJSON());
    // Shared pending state is not permission for an independently edited pane
    // to rebase its old body/title over another pane's newer draft.
    paneConflict.value = (serialized !== baseline && sharedContent !== baseline && serialized !== sharedContent)
        || (titleDraft.value !== capturedTitle && sharedTitle !== capturedTitle && titleDraft.value !== sharedTitle);
    if (paneConflict.value) {
        setDocumentEditorConflict(id, conflictKey(), { title: titleDraft.value, content: json,
            baselineTitle: capturedTitle, baselineContent: capturedContent.value }, db);
        return;
    }
    setDocumentEditorConflict(id, conflictKey(), undefined, db);
    if (titleDraft.value !== capturedTitle && titleDraft.value !== sharedTitle) {
        setDocumentTitle(id, titleDraft.value, db);
    }
    capturedTitle = titleDraft.value;
    if (serialized !== baseline && serialized !== sharedContent) setDocumentContent(id, json, db);
    capturedContent.value = json;
    capturedEditorDocument = current.state.doc;
    setSerializedSize(new TextEncoder().encode(serialized).byteLength);
    syncCleanBuffers();
}

async function ensureLocalDurability(id = props.documentId, db = editorDb.value): Promise<void> {
    captureContent(id, db);
    if (db === editorDb.value && loadedDocumentId === id && paneConflict.value) {
        throw new DocumentConflictError('This document changed in another tab or pane. Your draft is retained; reconcile it before saving.');
    }
    await flush(id, db);
    const currentState = useDocumentState(id, db);
    // A failed read is not a failed save. Only staged edits can block navigation.
    if (currentState.pendingTitle !== undefined || currentState.pendingContent !== undefined) {
        throw currentState.lastError instanceof Error
            ? currentState.lastError
            : new Error('Document could not be saved locally.');
    }
}

async function recoverLocalCopy() {
    if (restoring.value || externalWrite.value) return;
    const origin = revisionOrigin();
    const current = origin.current;
    if (!current || !origin.isCurrent()) return;
    captureContent(origin.id, origin.db);
    const document = current.state.doc;
    const title = titleDraft.value;
    const owner = paneConflict.value ? conflictKey() : undefined;
    const isCurrent = () => origin.isCurrent() && current.state.doc === document && titleDraft.value === title;
    const finishRestore = beginRestore();
    // A retry can invalidate a previously committed copy. An uncommitted
    // write failure leaves this undefined.
    let committed: { id: string; title: string } | 'unverified' | null | undefined;
    try {
        const copy = await saveDocumentRecoveryCopy(origin.id, { title, content: document.toJSON() }, {
            conflictOwner: owner, schema: current.schema, isCurrent,
            onRecoveryCopy(saved) { committed = saved; },
        }, origin.db);
        if (!origin.isCurrent()) return;
        captureSave.cancel();
        ai.reset();
        if (owner) {
            if (!isCurrent()) return;
            paneConflict.value = false;
            await loadActiveDocument(origin.id, true);
        } else {
            // The shared store acknowledgement refreshes clean buffers. Do not
            // mistake that owned refresh for intervening user typing.
            await nextTick();
        }
        if (origin.inScope() && documentLoaded.value && !switchingDocument.value) {
            recoveredId.value = copy.id;
            recoveryMessage.value = `Your local edits were saved as “${copy.title}” in Files. The original has been reloaded.`;
        }
    } catch (caught) {
        if (!origin.isCurrent()) return;
        if (committed === 'unverified') {
            recoveredId.value = undefined;
            recoveryMessage.value = 'The recovered copy could not be verified. Your draft is still retained. Try again to check the copy.';
        } else if (committed) {
            recoveredId.value = committed.id;
            recoveryMessage.value = `Your local edits were saved as “${committed.title}” in Files. The original could not be reloaded. Your draft is still retained.`;
        } else {
            recoveredId.value = undefined;
            recoveryMessage.value = committed === null
                ? 'The recovered copy changed or is unavailable. Your draft is still retained. Save a local copy again to keep your edits.'
                : presentError(caught, { fallbackMessage: 'The copy could not be saved. Your draft is still retained.' }).message;
        }
    } finally {
        finishRestore();
    }
}

function discardLocalEdits() {
    if (restoring.value || externalWrite.value || state.value.flushPromise) return;
    if (!window.confirm('Discard your unsaved edits and reload the saved document?')) return;
    if (revisionTimer) clearTimeout(revisionTimer);
    revisionTimer = undefined;
    revisionGeneration++;
    pendingAutomaticRevisions.length = 0;
    discardDocumentDraft(props.documentId, paneConflict.value ? conflictKey() : undefined, editorDb.value);
    void loadActiveDocument(props.documentId);
}

function retryLocalSave(): void {
    void ensureLocalDurability().catch((caught) => {
        console.error('[DocumentEditor] Local save failed', caught);
    });
}

function onBeforePageUnload(event: BeforeUnloadEvent): void {
    // Capture synchronously: the debounce may still hold the only copy. An
    // unload-time IndexedDB write alone is not a durability acknowledgement.
    captureContent();
    const currentState = useDocumentState(props.documentId, editorDb.value);
    const needsSave = paneConflict.value || currentState.pendingTitle !== undefined || currentState.pendingContent !== undefined;
    // Pending suggestions belong to the review session, never the saved document.
    if (!needsSave && !ai.pendingHunkCount.value) return;
    event.preventDefault();
    event.returnValue = '';
    if (needsSave) retryLocalSave();
}

function onDocumentVisibilityChange(): void {
    if (document.visibilityState === 'hidden') retryLocalSave();
}

const documentReadOnly = computed(() => itemReadOnly.value || externalWrite.value || switchingDocument.value);
const ai = useDocumentAiAgent({
    editor,
    documentId,
    title: titleDraft,
    contentVersion,
    persistCurrent: () => ensureLocalDurability(),
    revealHunk: revealAiHunk,
    readOnly: computed(() => documentReadOnly.value || restoring.value),
});

const editorLocked = computed(() => shouldLockDocumentAiEditor({
    readOnly: documentReadOnly.value || restoring.value, status: ai.status.value, accepting: ai.accepting.value,
}));
watch([editor, editorLocked], () => editor.value?.setEditable(!editorLocked.value, false), { flush: 'sync' });
const aiEditingLocked = computed(() => editorLocked.value && !documentReadOnly.value && !restoring.value);
const aiLockHint = computed(() => {
    if (ai.accepting.value) return 'Read-only while applying changes.';
    if (ai.status.value === 'preview') return 'Read-only until you accept or reject all changes.';
    return 'Read-only until you stop AI or finish reviewing changes.';
});
const aiWorking = computed(() => ai.status.value === 'preparing' || ai.status.value === 'streaming');
const aiPanelState = computed(() => ({
    status: ai.status.value,
    readOnly: documentReadOnly.value || restoring.value,
    error: ai.error.value,
    tokenEstimate: ai.tokenEstimate.value,
    proposal: ai.proposal.value,
    resolvedReview: ai.resolvedReview?.value,
    stale: ai.stale.value,
    accepting: ai.accepting.value,
    pendingHunkCount: ai.pendingHunkCount.value,
    focusedHunkId: ai.focusedHunkId.value,
}));

onClickOutside(slashMenu, () => closeSlashMenu(false));

function scheduleCapture() {
    void captureSave(revisionOrigin());
}

function revisionOrigin() {
    const db = editorDb.value;
    const id = props.documentId;
    const current = editor.value;
    const generation = getWorkspaceGeneration();
    const account = getLocalWorkspaceSession()?.user?.id;
    const load = loadGeneration;
    const inScope = () => !didUnmount && editorDb.value === db && getDb() === db && props.documentId === id
        && getWorkspaceGeneration() === generation && getLocalWorkspaceSession()?.user?.id === account;
    return { db, id, current, inScope, isCurrent: () => inScope() && editor.value === current && !current?.isDestroyed
        && load === loadGeneration && !switchingDocument.value };
}

async function saveAutomaticRevision(token: number) {
    const retained = pendingAutomaticRevisions[0];
    const origin = retained?.origin ?? revisionOrigin();
    const { current, db, id } = origin;
    if (!current || !origin.isCurrent() || token !== revisionGeneration || itemReadOnly.value || externalWrite.value) return;
    const candidate: AutomaticRevision = retained ?? {
        origin, document: current.state.doc, title: titleDraft.value, version: localEditVersion, write: undefined,
    };
    if (!retained) pendingAutomaticRevisions.push(candidate);
    checkpointBusy.value = true;
    try {
        await ensureLocalDurability(id, db);
        if (!origin.isCurrent() || token !== revisionGeneration) return;
        if (!retained && !candidate.displaced && (current.state.doc !== candidate.document || titleDraft.value !== candidate.title)) {
            pendingAutomaticRevisions.shift();
            if (pendingAutomaticRevisions.length) return await saveAutomaticRevision(token);
            scheduleAutomaticRevision();
            return;
        }
        candidate.write = createDocumentRevision({ documentId: id, title: candidate.title, content: candidate.document.toJSON(), source: 'auto' }, db);
        await candidate.write;
        if (!origin.isCurrent() || token !== revisionGeneration) return;
        pendingAutomaticRevisions.shift();
        checkpointError.value = false;
        automaticRetryCount = 0;
        lastAutomaticRevisionAt = Date.now();
        if (pendingAutomaticRevisions.length) return await saveAutomaticRevision(token);
        if (localEditVersion !== candidate.version) scheduleAutomaticRevision();
    } catch {
        if (!origin.isCurrent() || token !== revisionGeneration) return;
        candidate.write = undefined;
        checkpointError.value = true;
        const delay = [5_000, 30_000, 60_000][automaticRetryCount++];
        if (delay !== undefined) revisionTimer = setTimeout(() => { revisionTimer = undefined; void saveAutomaticRevision(token); }, delay);
    } finally {
        if (origin.isCurrent() && token === revisionGeneration) checkpointBusy.value = false;
    }
}

function retryAutomaticRevision() {
    if (revisionTimer) clearTimeout(revisionTimer);
    automaticRetryCount = 0;
    void saveAutomaticRevision(++revisionGeneration);
}

function scheduleAutomaticRevision() {
    localEditVersion++;
    // Keep the failed immutable snapshot and its existing retry deadline while
    // typing continues. Only a sync displacement queues another snapshot.
    if (pendingAutomaticRevisions.length && (checkpointBusy.value || revisionTimer !== undefined)) return;
    if (revisionTimer) clearTimeout(revisionTimer);
    const token = ++revisionGeneration;
    automaticRetryCount = 0;
    checkpointBusy.value = false;
    const fiveMinutes = 5 * 60 * 1000;
    const earliest = lastAutomaticRevisionAt ? Math.max(30_000, lastAutomaticRevisionAt + fiveMinutes - Date.now()) : 30_000;
    revisionTimer = setTimeout(() => { revisionTimer = undefined; void saveAutomaticRevision(token); }, earliest);
}

async function downloadOriginalDocument() {
    const origin = revisionOrigin();
    exportError.value = '';
    try {
        const row = await origin.db.posts.get(origin.id);
        if (!origin.isCurrent()) return;
        if (!row || row.postType !== 'doc' || !isVisibleWorkspaceItem(row)) throw new Error('Unavailable');
        downloadBlob(new Blob([row.content], { type: 'application/json' }), `${row.title || 'Document'}.json`);
    } catch {
        if (origin.isCurrent()) exportError.value = 'The original document could not be downloaded. Try again.';
    }
}

async function downloadMarkdown() {
    const origin = revisionOrigin();
    exportError.value = '';
    const current = origin.current;
    if (!current) return;
    const document = current.state.doc;
    const title = titleDraft.value;
    try {
        const { documentToMarkdown } = await import('~/utils/documents/document-to-markdown');
        const markdown = await documentToMarkdown(document.toJSON(), origin.db);
        if (!origin.isCurrent()) return;
        downloadBlob(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }), `${title || 'Document'}.md`);
    } catch {
        if (origin.isCurrent()) exportError.value = 'The document could not be exported completely. Check that its images are available and try again.';
    }
}

function onTaskCheckboxChange(event: Event) {
    const current = editor.value;
    const checkbox = event.target;
    if (!current?.isEditable || editorLocked.value || !(checkbox instanceof HTMLInputElement)
        || !checkbox.matches('li[data-checked] > label > input[type="checkbox"]')) return;
    const item = checkbox.closest('li');
    if (!item) return;
    const pos = current.view.posAtDOM(item, 0) - 1;
    if (current.state.doc.nodeAt(pos)?.type.name !== 'taskItem') return;
    // The default task node view focuses the writing surface even for a
    // checkbox activated from outside it, which can summon a touch keyboard.
    event.stopPropagation();
    current.view.dispatch(current.state.tr.setNodeAttribute(pos, 'checked', checkbox.checked));
}

function updateSlashMenu() {
    const current = editor.value;
    if (!current) return;
    const { empty, $from } = current.state.selection;
    const parent = $from.parent;
    const text = parent.isTextblock ? parent.textContent : '';
    const match = !parent.type.spec.code && empty && $from.parentOffset === parent.content.size
        ? /^\/([^\s]*)$/u.exec(text) : null;
    if (!match) slashDismissed.value = false;
    slashOpen.value = Boolean(match) && !slashDismissed.value;
    slashQuery.value = match?.[1]?.toLowerCase() ?? '';
}

function updateSelectionContext() {
    const current = editor.value;
    if (!current) return;
    const { from, to, empty } = current.state.selection;
    selectionAvailable.value = !empty;
    selectedText.value = empty ? '' : current.state.doc.textBetween(from, to, ' ', ' ').trim();
    // Refresh caret-relative scope chrome only while the composer has it active.
    ai.syncScopeHighlight(undefined, 'refresh');
}

function onEditorUpdate(payload?: { transaction?: { docChanged?: boolean } }) {
    if (switchingDocument.value || itemReadOnly.value) return;
    // Ignore soft updates (e.g. TipTap setEditable) that do not change the doc.
    if (payload?.transaction && payload.transaction.docChanged === false) return;
    contentVersion.value += 1;
    editorStateVersion.value += 1;
    updateSelectionContext();
    scheduleCapture();
    scheduleAutomaticRevision();
    updateSlashMenu();
    hooks.doActionSync('editor.updated:action:after', { editor: editor.value });
}

/** Inserting over a selected block (an image selects itself when added, or when it opens the document) would replace it. */
function chainAfterSelectedBlock(current: Editor) {
    const { selection } = current.state;
    const chain = current.chain().focus();
    if (!(selection instanceof NodeSelection) || !selection.node.isBlock) return chain;
    // The next inserted block takes the place of this empty paragraph.
    return chain.insertContentAt(selection.to, { type: 'paragraph' }).setTextSelection(selection.to + 1);
}

async function insertFiles(files: File[]) {
    const current = editor.value;
    const db = editorDb.value;
    const id = props.documentId;
    const generation = getWorkspaceGeneration();
    const account = getLocalWorkspaceSession()?.user?.id ?? null;
    const load = loadGeneration;
    const isCurrent = () => !didUnmount && current === editor.value && !!current &&
        !current.isDestroyed && current.isEditable && !documentReadOnly.value && load === loadGeneration &&
        documentLoaded.value && loadedDocumentId === id && props.documentId === id &&
        editorDb.value === db && getDb() === db && getWorkspaceGeneration() === generation &&
        (getLocalWorkspaceSession()?.user?.id ?? null) === account;
    if (!current || !isCurrent()) return;
    imageIntakeFailed.value = false;
    const owner = { assertCurrent() {
        if (!isCurrent()) throw new Error('Document editor changed while attaching image');
    } };
    // A later selection is never a replacement target for an earlier paste.
    // Map the insertion point through typing while storage is pending.
    let anchor = current.state.selection.to;
    let preserveSelection = false;
    let anchorDeleted = false;
    const trackAnchor = ({ transaction, appendedTransactions }: EditorEvents['transaction']) => {
        for (const tr of [transaction, ...appendedTransactions]) {
            if (tr.selectionSet || tr.docChanged) preserveSelection = true;
            if (!tr.docChanged) continue;
            const mapped = tr.mapping.mapResult(anchor, -1);
            anchorDeleted ||= mapped.deletedAcross;
            anchor = mapped.pos;
        }
    };
    for (const file of files.filter((item) => item.type.startsWith('image/'))) {
        try {
            owner.assertCurrent();
            let stored;
            current.on('transaction', trackAnchor);
            try {
                stored = await createOrRefFile(file, file.name || 'Document image', owner);
            } finally {
                current.off('transaction', trackAnchor);
            }
            let transferred = false;
            try {
                owner.assertCurrent();
                if (anchorDeleted) throw new Error('Document image insertion point was removed.');
                const attrs = { hash: stored.hash, alt: file.name.replace(/\.[^.]+$/u, ''), width: 100 };
                if (preserveSelection) {
                    const tr = current.state.tr.insert(anchor, current.schema.node('or3Image', attrs));
                    if (!tr.docChanged) throw new Error('Document image insertion failed.');
                    anchor = tr.mapping.map(anchor);
                    current.view.dispatch(tr);
                } else {
                    const inserted = chainAfterSelectedBlock(current).insertContent({ type: 'or3Image', attrs }).run();
                    if (!inserted) throw new Error('Document image insertion failed.');
                    anchor = current.state.selection.to;
                }
                captureContent(id, db);
                if (!paneConflict.value) transferred = registerDocumentIntake(id, stored.hash, db);
            } finally {
                if (!transferred) await changeRefCount(stored.hash, -1, db);
            }
        } catch {
            if (isCurrent()) imageIntakeFailed.value = true;
            return;
        }
    }
}

async function makeEditor(
    content: TipTapDocument,
    isCurrent: () => boolean,
    extensions: Awaited<ReturnType<typeof loadDocumentEditorExtensions>>,
) {
    if (!isCurrent()) return;
    const native = parseNativeDocumentContent(getSchema(extensions), content);
    editor.value?.destroy();
    editor.value = new Editor({
        extensions,
        content: native,
        autofocus: false,
        editorProps: {
            attributes: {
                role: 'textbox',
                'aria-label': 'Document body',
                'aria-multiline': 'true',
            },
            // A native selection is invisible while typing in the Find field.
            decorations: ({ doc, selection }) => selection === keyboardFindSelection
                ? DecorationSet.create(doc, [Decoration.inline(selection.from, selection.to, { class: 'document-find-match' })])
                : null,
            handlePaste: (_view, event) => {
                const files = [...(event.clipboardData?.files ?? [])];
                if (!files.some((file) => file.type.startsWith('image/'))) return false;
                void insertFiles(files);
                return true;
            },
            handleDrop: (_view, event) => {
                const files = [...(event.dataTransfer?.files ?? [])];
                if (!files.some((file) => file.type.startsWith('image/'))) return false;
                event.preventDefault();
                void insertFiles(files);
                return true;
            },
            handleKeyDown: (_view, event) => {
                if (event.key !== 'Escape') return false;
                if (slashOpen.value) {
                    closeSlashMenu();
                    return true;
                }
                if (overflowOpen.value) {
                    overflowOpen.value = false;
                    return true;
                }
                return false;
            },
        },
        onUpdate: onEditorUpdate,
        onSelectionUpdate: () => {
            editorStateVersion.value += 1;
            updateSelectionContext();
            refresh();
            updateSlashMenu();
        },
    });
    hooks.doActionSync('editor.created:action:after', { editor: editor.value });
    updateSelectionContext();
    refresh();
}

function focusedDocumentRegion(): DocumentEditorFocusedRegion | undefined {
    if (typeof document === 'undefined') return undefined;
    const active = document.activeElement;
    const root = rootElement.value;
    if (!(active instanceof HTMLElement) || !root?.contains(active)) {
        return undefined;
    }
    if (active.closest('.document-title-field')) return 'title';
    if (active.closest('.document-inspector')) return 'inspector';
    if (active.closest('.document-content')) return 'content';
    return undefined;
}

function contentRevisionFor(current: Editor): number {
    const serialized = JSON.stringify(current.getJSON());
    let hash = 2166136261;
    for (let index = 0; index < serialized.length; index += 1) {
        hash ^= serialized.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function captureDocumentViewState(id: string): DocumentEditorViewState {
    const current = editor.value;
    return {
        version: 1,
        documentId: id,
        contentRevision:
            current && !current.isDestroyed
                ? contentRevisionFor(current)
                : undefined,
        scrollTop: editorScroll.value?.scrollTop ?? 0,
        selectionJson:
            current && !current.isDestroyed
                ? current.state.selection.toJSON()
                : undefined,
        inspectorOpen: inspectorOpen.value,
        inspectorTab: inspectorTab.value,
        findOpen: findOpen.value,
        focusedRegion: focusedDocumentRegion(),
    };
}

function restoreEditorSelection(saved: DocumentEditorViewState): void {
    const current = editor.value;
    if (!current || current.isDestroyed || !saved.selectionJson) return;

    const currentRevision = contentRevisionFor(current);
    if (
        saved.contentRevision !== undefined &&
        saved.contentRevision !== currentRevision
    ) {
        return;
    }

    try {
        const selection = Selection.fromJSON(
            current.state.doc,
            saved.selectionJson
        );
        current.view.dispatch(current.state.tr.setSelection(selection));
    } catch {
        // The document changed or the saved selection is no longer legal.
        // Scroll/UI restoration remains useful and tab activation must continue.
    }
}

async function restoreDocumentViewState(
    id: string,
    saved: DocumentEditorViewState,
    options?: { focus?: boolean }
): Promise<void> {
    if (
        saved.version !== 1 ||
        saved.documentId !== id ||
        props.documentId !== id
    ) {
        return;
    }

    suppressFindAutofocus = true;
    inspectorTab.value = saved.inspectorTab ?? 'outline';
    // Narrow panes use a full-stage inspector — don't restore it open over the doc.
    inspectorOpen.value =
        Boolean(saved.inspectorOpen) && !isCompactToolbar.value;
    findOpen.value = Boolean(saved.findOpen);
    await nextTick();
    suppressFindAutofocus = false;

    if (props.documentId !== id) return;
    // Jump: the scroller's CSS smooth scrolling would animate from the top.
    editorScroll.value?.scrollTo({ top: Math.max(0, saved.scrollTop), behavior: 'instant' });
    restoreEditorSelection(saved);
    if (!options?.focus || props.documentId !== id) return;

    if (saved.focusedRegion === 'title') {
        rootElement.value
            ?.querySelector<HTMLTextAreaElement>(
                '.document-title-field textarea'
            )
            ?.focus();
    } else if (saved.focusedRegion === 'inspector') {
        rootElement.value
            ?.querySelector<HTMLElement>(
                '.document-inspector button, .document-inspector [tabindex]'
            )
            ?.focus();
    } else {
        editor.value?.commands.focus();
    }
}

function registerActiveSession(id: string): void {
    unregisterSession?.();
    const db = editorDb.value;
    const generation = loadGeneration;
    const isCurrent = () => !didUnmount && editorDb.value === db && props.documentId === id && loadGeneration === generation;
    unregisterSession = registerDocumentEditorSession({
        documentId: id,
        originDb: db,
        paneId: props.paneId,
        tabId: props.tabId,
        captureContent: () => captureContent(id, db),
        ensureLocalDurability: () => ensureLocalDurability(id, db),
        captureViewState: () => captureDocumentViewState(id),
        restoreViewState: (saved, options) =>
            restoreDocumentViewState(id, saved, options),
        getChatContext: (requestId) => ai.getChatContext(requestId),
        getDocumentSnapshot: () => ({ title: titleDraft.value, content: normalizedContent(editor.value?.getJSON() ?? capturedContent.value) }),
        beginExternalWrite: (expected) => {
            if (!isCurrent() || externalWrite.value
                || JSON.stringify({ title: titleDraft.value, content: normalizedContent(editor.value?.getJSON() ?? capturedContent.value) }) !== JSON.stringify(expected)) {
                throw new Error('This document changed. Update the proposal from a new read.');
            }
            externalWrite.value = true;
            editor.value?.setEditable(false, false);
            captureSave.cancel();
            return () => {
                if (isCurrent()) externalWrite.value = false;
            };
        },
        acceptExternalWrite: (row) => {
            if (!isCurrent()) return;
            const content = normalizedContent(JSON.parse(row.content) as TipTapDocument);
            acceptCommittedDocument({ id: row.id, title: row.title, content, created_at: row.created_at,
                updated_at: row.updated_at, deleted: row.deleted, file_hashes: row.file_hashes }, db);
            titleDraft.value = row.title;
            capturedTitle = row.title;
            paneConflict.value = false;
            capturedContent.value = content;
            editor.value?.commands.setContent(content, { emitUpdate: false, errorOnInvalidContent: true });
            capturedContent.value = normalizedContent(editor.value?.getJSON() ?? content);
            capturedEditorDocument = editor.value?.state.doc;
            setDocumentEditorConflict(id, conflictKey(), undefined, db);
            contentVersion.value += 1;
            setSerializedSize(new TextEncoder().encode(row.content).byteLength);
            refresh();
        },
        executeChatTool: (name, argsJson, requestId) =>
            ai.executeChatTool(name, argsJson, requestId),
    });
}

async function loadActiveDocument(id: string, alreadyRead = false) {
    captureSave.cancel();
    const db = editorDb.value;
    if (documentOwnership?.id !== id || documentOwnership.db !== db) {
        const previous = documentOwnership;
        documentOwnership = { id, db, release: retainDocumentEditor(id, db) };
        void previous?.release();
    }
    const generation = ++loadGeneration;
    const current = editor.value;
    const warm = documentLoaded.value && !!current && !current.isDestroyed;
    switchingDocument.value = warm;
    if (!warm) documentLoaded.value = false;
    loadingDocument.value = true;
    unregisterSession?.();
    unregisterSession = undefined;
    externalWrite.value = false;
    const isCurrent = () => !didUnmount && props.documentId === id &&
        editorDb.value === db && loadGeneration === generation;
    try {
        const [record, extensions] = await Promise.all([
            alreadyRead ? state.value.record : loadDocument(id, db),
            warm ? undefined : loadDocumentEditorExtensions(),
        ]);
        if (!isCurrent()) return;
        const initialBuffer = state.value.pendingContent !== undefined ? state.value.pendingContent : state.value.record?.content;
        let initialContent: TipTapDocument | undefined;
        if (record && extensions) {
            initialContent = normalizedContent(initialBuffer);
            await makeEditor(initialContent, isCurrent, extensions);
        }
        if (!isCurrent()) return;

        imageIntakeFailed.value = false;
        loadError.value = '';
        exportError.value = '';
        recoveredId.value = undefined;
        recoveryMessage.value = '';
        // Read the latest buffer after lazy extension loading, which can cross a committed Apply.
        titleDraft.value = state.value.pendingTitle ?? state.value.record?.title ?? '';
        capturedTitle = titleDraft.value;
        const latestBuffer = state.value.pendingContent !== undefined ? state.value.pendingContent : state.value.record?.content;
        const content = initialContent && latestBuffer === initialBuffer ? initialContent : normalizedContent(latestBuffer);
        capturedContent.value = content;
        capturedEditorDocument = undefined;
        paneConflict.value = false;
        contentVersion.value = 0;
        loadedDocumentId = id;
        inspectorTab.value = 'outline';

        const active = editor.value;
        if (!record || !active) {
            documentLoaded.value = false;
            inspectorOpen.value = false;
            active?.destroy();
            editor.value = null;
        } else {
            const conflicts = state.value.editorConflicts;
            // A newly opened tab may have a different id after a reload.
            const previousOwner = state.value.editorOwners === 1 && !conflicts?.has(conflictKey())
                ? conflicts?.keys().next().value : undefined;
            if (previousOwner && conflicts) {
                setDocumentEditorConflict(id, conflictKey(), conflicts.get(previousOwner), db);
                setDocumentEditorConflict(id, previousOwner, undefined, db);
            }
            const conflict = conflicts?.get(conflictKey());
            if (warm || conflict || content !== initialContent) {
                const native = parseNativeDocumentContent(active.schema, conflict?.content ?? content);
                if (warm) {
                    // Keep the view mounted while resetting selection, undo history, and decorations.
                    active.view.updateState(EditorState.create({
                        doc: active.schema.nodeFromJSON(native),
                        plugins: active.state.plugins,
                    }));
                    editorScroll.value?.scrollTo?.({ top: 0, behavior: 'instant' });
                    editorStateVersion.value += 1;
                    updateSelectionContext();
                } else {
                    active.commands.setContent(native, { emitUpdate: false, errorOnInvalidContent: true });
                }
            }
            if (conflict) {
                titleDraft.value = conflict.title;
                capturedTitle = conflict.baselineTitle;
                capturedContent.value = conflict.baselineContent;
                paneConflict.value = true;
            } else {
                capturedContent.value = normalizedContent(active.getJSON());
                capturedEditorDocument = active.state.doc;
            }
            inspectorOpen.value = inspectorDefaultApplied.value && inspectorOpensByDefault();
            flushInsights();
            documentLoaded.value = true;
        }
        registerActiveSession(id);
    } catch {
        if (!isCurrent()) return;
        editor.value?.destroy();
        editor.value = null;
        documentLoaded.value = false;
        inspectorOpen.value = false;
        paneConflict.value = false;
        loadError.value = 'The document could not be loaded. Original content was preserved.';
    }
    loadingDocument.value = false;
    switchingDocument.value = false;
    if (documentLoaded.value) void focusIfJustCreated();
    emit('ready', id);
}

// The outline only earns its width once there is a structure to navigate;
// a short note with one heading reads better without it.
const INSPECTOR_DEFAULT_MIN_HEADINGS = 3;
function inspectorOpensByDefault(): boolean {
    const current = editor.value;
    if (!current || isCompactToolbar.value) return false;
    let headings = 0;
    current.state.doc.descendants((node) => {
        if (node.type.name === 'heading' && Number(node.attrs.level) <= 3) headings += 1;
        return headings < INSPECTOR_DEFAULT_MIN_HEADINGS;
    });
    return headings >= INSPECTOR_DEFAULT_MIN_HEADINGS;
}

// A document created moments ago with nothing in it: let the user start typing,
// unless they're already typing somewhere else. A still-untitled document puts
// the caret in the empty title; a named one puts the caret in the body.
async function focusIfJustCreated(): Promise<void> {
    const record = state.value.record;
    const origin = revisionOrigin();
    const current = origin.current;
    if (!record || !current || itemReadOnly.value || !current.isEmpty) return;
    if (Date.now() / 1000 - record.created_at > 10) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.isContentEditable || active?.matches?.('input, textarea, select')) return;
    if (record.title !== DEFAULT_DOCUMENT_TITLE) {
        current.commands.focus('start');
        return;
    }
    await nextTick();
    if (!origin.isCurrent()) return;
    const title = rootElement.value?.querySelector<HTMLTextAreaElement>('.document-title-field textarea');
    title?.focus();
    title?.setSelectionRange(0, 0);
}

function onTitleEnter(event: KeyboardEvent) {
    if (event.isComposing) return;
    event.preventDefault();
    editor.value?.commands.focus('start');
}

// Snapshot before the editor is destroyed or reused. The history writer
// checks the latest complete revision's title/content hash before inserting.
async function flushClosingEditor(id: string, db = editorDb.value) {
    const current = editor.value;
    const snapshots = pendingAutomaticRevisions.splice(0);
    const last = snapshots.at(-1);
    if (current && loadedDocumentId === id && !switchingDocument.value
        && (last ? last.version !== localEditVersion : revisionTimer !== undefined)) {
        snapshots.push({ origin: revisionOrigin(), title: titleDraft.value, document: current.state.doc, version: localEditVersion });
    }
    await flushClosingRevisions(db, id, snapshots.map(snapshot => ({
        title: snapshot.title, content: snapshot.document.toJSON(),
        write: snapshot.write, displaced: snapshot.displaced,
    })), ensureLocalDurability(id, db));
}

watch([documentLoaded, documentReadOnly], ([loaded, locked]) => {
    if (!loaded || locked || loadedDocumentId !== props.documentId) return;
    void flushClosingRevisions(editorDb.value, props.documentId).catch((caught) => {
        console.error('[DocumentEditor] Failed to retry History on reopen', caught);
    });
});

watch(documentId, async (id, previous) => {
    if (previous && editor.value) {
        void flushClosingEditor(previous).catch((caught) => {
            console.error('[DocumentEditor] Failed to save before switch', caught);
        });
    }
    if (revisionTimer) clearTimeout(revisionTimer);
    revisionTimer = undefined;
    lastAutomaticRevisionAt = 0;
    revisionGeneration++;
    pendingAutomaticRevisions.length = 0;
    checkpointError.value = false;
    checkpointBusy.value = false;
    findOpen.value = false;
    findQuery.value = '';
    replaceQuery.value = '';
    findIndex.value = -1;
    slashOpen.value = false;
    overflowOpen.value = false;
    linkDialogOpen.value = false;
    tableDialogOpen.value = false;
    ai.reset();
    await loadActiveDocument(id);
});

const stopWorkspaceSubscription = subscribeActiveWorkspaceDb(() => {
    // The active DB has already changed. Capture the old editor against its
    // own DB before clearing it, including when PageShell unmounts next tick.
    void flushClosingEditor(props.documentId, editorDb.value).catch((caught) => {
        console.error('[DocumentEditor] Failed to save before workspace switch', caught);
    });
    unregisterSession?.();
    unregisterSession = undefined;
    captureSave.cancel();
    if (revisionTimer) clearTimeout(revisionTimer);
    revisionTimer = undefined;
    editor.value?.destroy();
    editor.value = null;
    documentLoaded.value = false;
    switchingDocument.value = false;
    loadedDocumentId = undefined;
    const generation = ++loadGeneration;
    lastAutomaticRevisionAt = 0;
    revisionGeneration++;
    pendingAutomaticRevisions.length = 0;
    checkpointError.value = false;
    checkpointBusy.value = false;
    editorDb.value = getDb();
    titleInput.value = undefined;
    titleDraft.value = '';
    capturedTitle = '';
    paneConflict.value = false;
    capturedContent.value = emptyDocument();
    closeSlashMenu(false);
    findOpen.value = false;
    findQuery.value = '';
    replaceQuery.value = '';
    overflowOpen.value = false;
    ai.reset();
    const db = editorDb.value;
    const id = props.documentId;
    // Workspace tabs may remove this pane on the same Vue update. Only a
    // retained pane should reload, avoiding a missing-doc toast on teardown.
    void nextTick().then(() => {
        if (!didUnmount && editorDb.value === db && loadGeneration === generation && props.documentId === id) {
            void loadActiveDocument(id);
        }
    });
});

watch(
    [() => props.paneId, () => props.tabId],
    () => {
        if (
            !loadingDocument.value && loadedDocumentId === props.documentId &&
            editor.value &&
            !editor.value.isDestroyed
        ) {
            registerActiveSession(props.documentId);
        }
    }
);

watch(
    [responsiveHydrated, paneWidthPx, isMobile],
    async () => {
        if (!responsiveHydrated.value || inspectorDefaultApplied.value) return;
        // Wait for a real pane measurement on desktop so narrow split panes
        // don't inherit the wide-layout "inspector open" default.
        if (!isMobile.value && paneWidthPx.value <= 0) return;
        inspectorDefaultApplied.value = true;
        inspectorOpen.value = inspectorOpensByDefault();
        await nextTick();
        inspectorTransitionsReady.value = true;
    },
    { immediate: true },
);

watch(isCompactToolbar, (compact) => {
    if (compact) inspectorOpen.value = false;
});

function retainDisplacedRevision(current: Editor) {
    const last = pendingAutomaticRevisions.at(-1);
    if (!last && revisionTimer === undefined) return false;
    // The title and body can both refresh for one row. Retain each local
    // edit once, even if an earlier checkpoint is still writing or retrying.
    if (last?.version === localEditVersion) {
        last.displaced = true;
        return false;
    }
    pendingAutomaticRevisions.push({ origin: revisionOrigin(), document: current.state.doc,
        title: titleDraft.value, version: localEditVersion, displaced: true });
    if (last) return false;
    clearTimeout(revisionTimer);
    revisionTimer = undefined;
    return true;
}

function syncCleanTitle(): void {
    const record = state.value.record;
    if (!documentLoaded.value || switchingDocument.value || loadedDocumentId !== props.documentId || !record) return;
    const title = state.value.pendingTitle ?? record.title;
    if (titleDraft.value === capturedTitle || titleDraft.value === title) {
        const displaced = normalizeDocumentTitle(titleDraft.value) !== normalizeDocumentTitle(title)
            && editor.value && retainDisplacedRevision(editor.value);
        titleDraft.value = title;
        capturedTitle = title;
        if (displaced) void saveAutomaticRevision(revisionGeneration);
    }
}

function syncCleanBuffers(): void {
    const current = editor.value;
    const record = state.value.record;
    if (!documentLoaded.value || switchingDocument.value || loadedDocumentId !== props.documentId || !current || current.isDestroyed || !record) return;
    const title = state.value.pendingTitle ?? record.title;
    syncCleanTitle();
    let content: TipTapDocument;
    try {
        content = parseNativeDocumentContent(current.schema, normalizedContent(state.value.pendingContent !== undefined
            ? state.value.pendingContent : record.content));
    } catch {
        loadError.value = 'The document schema is unavailable. Original content was preserved.';
        documentLoaded.value = false;
        current.setEditable(false, false);
        return;
    }
    const serialized = JSON.stringify(content);
    const buffer = JSON.stringify(current.getJSON());
    if (buffer === JSON.stringify(capturedContent.value) || buffer === serialized) {
        // Local durability is not a Cloud acknowledgement. A newer remote row
        // can replace an offline edit before its periodic checkpoint runs.
        // Retain that immutable editor snapshot in the existing History flow.
        const checkpointDisplacedEdit = buffer !== serialized && retainDisplacedRevision(current);
        capturedContent.value = content;
        if (buffer !== serialized) {
            const view = captureDocumentViewState(props.documentId);
            current.chain().setContent(content, { emitUpdate: false, errorOnInvalidContent: true })
                .setMeta('addToHistory', false).run();
            restoreEditorSelection({ ...view, contentRevision: undefined });
            contentVersion.value += 1;
            editorStateVersion.value += 1;
            setSerializedSize(new TextEncoder().encode(serialized).byteLength);
            refresh();
        }
        if (titleDraft.value === title) {
            paneConflict.value = false;
            setDocumentEditorConflict(props.documentId, conflictKey(), undefined, editorDb.value);
        }
        capturedEditorDocument = current.state.doc;
        if (checkpointDisplacedEdit) void saveAutomaticRevision(revisionGeneration);
    }
}

watch(() => [state.value.record?.title, state.value.pendingTitle], syncCleanTitle);
watch(() => [state.value.record?.content, state.value.pendingContent], syncCleanBuffers);

watch(findOpen, async (open) => {
    if (!open) clearFindHighlight();
    if (open && !suppressFindAutofocus) {
        await nextTick();
        findInput.value?.inputRef?.focus();
    }
});

watch(findQuery, () => {
    clearFindHighlight();
    findIndex.value = -1;
});

// Safari can pass a vertical drag on the horizontal rail to the page viewport.
let toolbarTouch: { x: number; y: number } | undefined;
function onToolbarTouchStart(event: TouchEvent) {
    const touch = event.touches[0];
    toolbarTouch = event.touches.length === 1 && touch
        ? { x: touch.clientX, y: touch.clientY } : undefined;
}
function onToolbarTouchMove(event: TouchEvent) {
    const touch = event.touches[0];
    if (!toolbarTouch || event.touches.length !== 1 || !touch || !event.cancelable) return;
    if (Math.abs(touch.clientY - toolbarTouch.y) > Math.abs(touch.clientX - toolbarTouch.x)) {
        event.preventDefault();
    }
}

function updateSlashMenuLimit(pane: HTMLElement) {
    // Measure the scroll area without changing which container sets editor breakpoints.
    pane.style.setProperty('--document-pane-height', `${pane.clientHeight}px`);
}

let caretResizeStart: { pane: HTMLElement; height: number } | undefined;
const keepCaretInShrinkingPane = useDebounceFn(() => {
    const start = caretResizeStart;
    caretResizeStart = undefined;
    if (!start) return;
    const { pane, height: previousHeight } = start;
    const current = editor.value;
    if (pane !== editorScroll.value || pane.clientHeight >= previousHeight || !current?.view.hasFocus() ||
        !current.state.selection.empty || !window.matchMedia('(pointer: coarse)').matches) return;

    const bounds = pane.getBoundingClientRect();
    const scale = bounds.height / pane.clientHeight;
    if (!Number.isFinite(scale) || scale <= 0) return;
    const caret = current.view.coordsAtPos(current.state.selection.head);
    // Leave the reader's scroll position alone if the caret was already offscreen.
    if (caret.bottom <= bounds.bottom || caret.bottom > bounds.top + previousHeight * scale) return;
    const obstruction = (phoneMenuFrame.value ? null : slashMenu.value) ?? pane.querySelector('.ai-composer-dock');
    const rect = obstruction?.getBoundingClientRect();
    const bottom = rect?.height ? Math.min(bounds.bottom, rect.top) : bounds.bottom;
    const target = Math.max(bounds.top, bottom - (caret.bottom - caret.top) - 4 * scale);
    pane.scrollTop += (caret.top - target) / scale;
}, 100);

watch(editorScroll, (pane, previousPane) => {
    if (previousPane) paneResizeObserver?.unobserve(previousPane);
    keepCaretInShrinkingPane.cancel();
    caretResizeStart = undefined;
    if (!pane) return;
    updateSlashMenuLimit(pane);
    paneResizeObserver?.observe(pane);
}, { flush: 'post' });

onMounted(() => {
    window.addEventListener('beforeunload', onBeforePageUnload);
    document.addEventListener('visibilitychange', onDocumentVisibilityChange);
    void loadActiveDocument(props.documentId);
    const root = rootElement.value;
    if (root && typeof ResizeObserver !== 'undefined') {
        const syncPaneWidth = () => {
            paneWidthPx.value = root.getBoundingClientRect().width;
        };
        syncPaneWidth();
        let previousPane: HTMLElement | undefined;
        let previousHeight = 0;
        paneResizeObserver = new ResizeObserver((entries) => {
            if (entries.some(({ target }) => target === root)) syncPaneWidth();
            const pane = editorScroll.value;
            if (pane && entries.some(({ target }) => target === pane)) {
                updateSlashMenuLimit(pane);
                if (pane === previousPane && pane.clientHeight < previousHeight) {
                    // A rotation or keyboard resize can report several intermediate heights.
                    caretResizeStart ??= { pane, height: previousHeight };
                    void keepCaretInShrinkingPane();
                }
                previousPane = pane;
                previousHeight = pane.clientHeight;
            }
        });
        paneResizeObserver.observe(root);
        if (editorScroll.value) paneResizeObserver.observe(editorScroll.value);
    } else if (root) {
        paneWidthPx.value = root.getBoundingClientRect().width;
    }
});
onBeforeUnmount(() => {
    window.removeEventListener('beforeunload', onBeforePageUnload);
    document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
    const pending = flushClosingEditor(props.documentId).catch((caught) => {
        console.error('[DocumentEditor] Failed to save during teardown', caught);
    });
    didUnmount = true;
    revisionGeneration++;
    pendingAutomaticRevisions.length = 0;
    stopWorkspaceSubscription();
    itemSubscription?.unsubscribe();
    keepCaretInShrinkingPane.cancel();
    paneResizeObserver?.disconnect();
    paneResizeObserver = undefined;
    ai.abort();
    unregisterSession?.();
    captureSave.cancel();
    if (revisionTimer) clearTimeout(revisionTimer);
    editor.value?.destroy();
    const ownership = documentOwnership;
    documentOwnership = undefined;
    void pending.then(() => ownership?.release());
});

function onTitleInput(value: string | number | null) {
    if (editorLocked.value) return;
    const title = String(value ?? '');
    titleInput.value = title;
    if (title === titleDraft.value) return;
    titleDraft.value = title;
    scheduleAutomaticRevision();
    captureContent();
}

const activeBlock = computed(() => {
    void editorStateVersion.value;
    if (editor.value?.isActive('heading', { level: 1 })) return 'heading-1';
    if (editor.value?.isActive('heading', { level: 2 })) return 'heading-2';
    if (editor.value?.isActive('heading', { level: 3 })) return 'heading-3';
    return 'paragraph';
});
const tableActive = computed(() => {
    void editorStateVersion.value;
    return editor.value?.isActive('table') ?? false;
});
const blockTypeItems = DOCUMENT_BLOCK_TYPE_ITEMS;

function runToolbarAction(action: () => boolean | void) {
    const current = editor.value;
    if (editorLocked.value || !current) return;
    // Tiptap can wait until the next animation frame to focus. Restore the
    // editor's focus now so typing immediately after formatting reaches it.
    if (action() === true && !current.isDestroyed && !current.view.hasFocus()) {
        current.view.focus();
    }
}

function shouldShowTextSelection({ state, view, element }: Parameters<NonNullable<BubbleMenuPluginProps['shouldShow']>>[0]) {
    const { selection } = state;
    return !editorLocked.value && isTextSelection(selection) && !selection.empty
        && !!state.doc.textBetween(selection.from, selection.to).length
        && (view.hasFocus() || element.contains(document.activeElement));
}

function setBlockType(value: string | number | undefined) {
    if (editorLocked.value) return;
    if (typeof value !== 'string') return;
    const chain = editor.value?.chain().focus();
    if (!chain) return;
    if (value === 'paragraph') chain.setParagraph().run();
    else chain.toggleHeading({ level: Number(value.slice(-1)) as 1 | 2 | 3 }).run();
}

// Resolved after mount so server and first client render agree (Apple glyphs).
const appleShortcuts = ref(true);
onMounted(() => { appleShortcuts.value = isApplePlatform(); });
function shortcut(key: string, shift = false): string {
    return formatShortcut(key, { shift, apple: appleShortcuts.value });
}

function editorCommand(apply: (chain: ChainedCommands) => ChainedCommands) {
    return () => {
        const current = editor.value;
        if (current) return apply(current.chain().focus()).run();
    };
}

function toggleTool(
    id: string, label: string, icon: string, activeName: string,
    apply: (chain: ChainedCommands) => ChainedCommands
) {
    return {
        id, label, icon,
        active: () => editor.value?.isActive(activeName) ?? false,
        run: editorCommand(apply),
    };
}

const formatButtons = computed<DocumentToolbarItem[]>(() => [
    toggleTool('bold', `Bold (${shortcut('b')})`, icons.bold, 'bold', chain => chain.toggleBold()),
    toggleTool('italic', `Italic (${shortcut('i')})`, icons.italic, 'italic', chain => chain.toggleItalic()),
    toggleTool('underline', `Underline (${shortcut('u')})`, icons.underline, 'underline', chain => chain.toggleUnderline()),
    toggleTool('strike', 'Strikethrough', icons.strike, 'strike', chain => chain.toggleStrike()),
    toggleTool('code', 'Inline code', icons.code, 'code', chain => chain.toggleCode()),
    { id: 'link', label: 'Link', icon: icons.link, active: () => editor.value?.isActive('link') ?? false, run: editLink },
]);
/** Compact panes keep B/I/U in the scroll rail; advanced marks stay in overflow. */
const visibleFormatButtons = computed(() =>
    isCompactToolbar.value ? formatButtons.value.slice(0, 3) : formatButtons.value
);

// The toolbar and slash menu invoke the same insert actions in different orders.
const insertTools = computed(() => ({
    bullet: toggleTool('bullet', 'Bullet list', icons.bulletList, 'bulletList', chain => chain.toggleBulletList()),
    ordered: toggleTool('ordered', 'Numbered list', icons.orderedList, 'orderedList', chain => chain.toggleOrderedList()),
    tasks: toggleTool('tasks', 'Task list', icons.taskList, 'taskList', chain => chain.toggleTaskList()),
    quote: toggleTool('quote', 'Quote', icons.quote, 'blockquote', chain => chain.toggleBlockquote()),
    image: { id: 'image', label: 'Image', icon: icons.image, run: openImagePicker },
    codeBlock: { id: 'codeblock', label: 'Code block', icon: icons.codeBlock, run: editorCommand(chain => chain.toggleCodeBlock()) },
    divider: { id: 'divider', label: 'Divider', icon: icons.divider, run: editorCommand(chain => chain.setHorizontalRule()) },
    table: { id: 'table', label: 'Table', icon: icons.table, run: openTableDialog },
}));
const insertButtons = computed(() => {
    const { bullet, ordered, tasks, quote } = insertTools.value;
    return [bullet, ordered, tasks, quote];
});
const compactQuickInsertButtons = computed<DocumentToolbarItem[]>(() => {
    const { bullet, ordered, image } = insertTools.value;
    return [bullet, ordered, image];
});
const overflowButtons = computed<DocumentToolbarItem[]>(() => {
    const { codeBlock, divider, table, image } = insertTools.value;
    return [codeBlock, divider, table, image];
});
const mobileHeadingLabel = computed(() => {
    const current = DOCUMENT_BLOCK_TYPE_ITEMS.find(
        (item) => item.value === activeBlock.value
    );
    return current?.label ?? 'Text';
});
const mobileHeadingShortLabel = computed(() => {
    if (activeBlock.value === 'heading-1') return 'H1';
    if (activeBlock.value === 'heading-2') return 'H2';
    if (activeBlock.value === 'heading-3') return 'H3';
    return 'T';
});
const mobileHeadingMenuItems = computed(() => [
    DOCUMENT_BLOCK_TYPE_ITEMS.map((item) => ({
        label: item.label,
        icon:
            item.value === 'heading-1'
                ? icons.heading1
                : item.value === 'heading-2'
                  ? icons.heading2
                  : item.value === 'heading-3'
                    ? icons.heading3
                    : icons.text,
        onSelect: () => setBlockType(item.value),
    })),
]);
const toolbarOverflowItems = computed(() => {
    const compactButtons = isCompactToolbar.value
        ? [
              // Find stays in overflow on true mobile (no trailing find button).
              ...(isMobile.value
                  ? [
                        {
                            id: 'find',
                            icon: icons.search,
                            label: 'Find in document',
                            run: () => {
                                findOpen.value = true;
                            },
                        },
                    ]
                  : []),
              ...formatButtons.value.filter(
                  (button) => !isDocumentMobilePrimaryToolId(button.id)
              ),
              ...insertButtons.value.filter(
                  (button) => !isDocumentMobilePrimaryToolId(button.id)
              ),
              ...overflowButtons.value.filter(
                  (button) => !isDocumentMobilePrimaryToolId(button.id)
              ),
              {
                  id: 'undo',
                  icon: icons.undo,
                  label: `Undo (${shortcut('z')})`,
                  run: () => editor.value?.chain().focus().undo().run(),
              },
              {
                  id: 'redo',
                  icon: icons.redo,
                  label: `Redo (${shortcut('z', true)})`,
                  run: () => editor.value?.chain().focus().redo().run(),
              },
          ]
        : overflowButtons.value;
    const actionItems = compactButtons.map((button) => ({
        label: button.label,
        icon: button.icon || icons.plugin,
        onSelect: () => runToolbarAction(button.run),
    }));
    return [
        // Desktop overflow holds only insert actions; compact mode mixes in formatting.
        isCompactToolbar.value ? actionItems : [{ type: 'label' as const, label: 'Insert' }, ...actionItems],
        ...(pluginButtons.value.length
            ? [
                  pluginButtons.value.map((button) => {
                      const label = button.tooltip || button.id;
                      const icon = button.icon || icons.plugin;
                      // Toggles show their on/off state instead of a bare "Toggle …" action.
                      if (button.isActive && editor.value) {
                          return {
                              type: 'checkbox' as const,
                              label,
                              icon,
                              checked: button.isActive(editor.value),
                              onUpdateChecked: () => handlePluginButton(button),
                          };
                      }
                      return { label, icon, onSelect: () => handlePluginButton(button) };
                  }),
              ]
            : []),
        [{ label: 'Download Markdown', icon: icons.download, onSelect: () => void downloadMarkdown() }],
    ];
});

function handlePluginButton(button: EditorToolbarButton) {
    if (editorLocked.value) return;
    if (editor.value) void button.onClick(editor.value);
}

function editLink() {
    if (editorLocked.value) return;
    const current = editor.value;
    if (!current) return;
    linkHref.value = (current.getAttributes('link').href as string | undefined) || 'https://';
    linkError.value = '';
    linkDialogOpen.value = true;
}

function applyLink() {
    if (editorLocked.value) return;
    const current = editor.value;
    if (!current) return;
    const href = linkHref.value.trim();
    if (!href) {
        removeLink();
        return;
    }
    if (!isAllowedDocumentHref(href)) {
        linkError.value = 'Use an http, https, mailto, or relative link.';
        return;
    }
    current.chain().focus().extendMarkRange('link').setLink({ href }).run();
    linkDialogOpen.value = false;
}

function removeLink() {
    if (editorLocked.value) return;
    editor.value?.chain().focus().extendMarkRange('link').unsetLink().run();
    linkDialogOpen.value = false;
}

function normalizeTableDimension(value: number) {
    const numericValue = Number(value);
    const finiteValue = Number.isFinite(numericValue) ? Math.round(numericValue) : 3;
    return Math.min(20, Math.max(1, finiteValue));
}

function openTableDialog() {
    if (editorLocked.value) return;
    tableRows.value = 3;
    tableColumns.value = 3;
    tableHeaderRow.value = true;
    tableDialogOpen.value = true;
}

function insertTable() {
    if (editorLocked.value) return;
    const rows = normalizeTableDimension(tableRows.value);
    const cols = normalizeTableDimension(tableColumns.value);
    tableRows.value = rows;
    tableColumns.value = cols;
    if (editor.value) chainAfterSelectedBlock(editor.value).insertTable({ rows, cols, withHeaderRow: tableHeaderRow.value }).run();
    tableDialogOpen.value = false;
    editorStateVersion.value += 1;
}

// The native chooser can outlive a document or workspace switch. Capture
// its owner before the picker opens, not when file storage starts.
let imagePickerCurrent: (() => boolean) | undefined;
function openImagePicker() {
    imagePickerCurrent = revisionOrigin().isCurrent;
    imageInput.value?.click();
}
function cancelImagePicker() {
    imagePickerCurrent = undefined;
}
function onImageInput(event: Event) {
    const input = event.target as HTMLInputElement;
    const current = imagePickerCurrent;
    cancelImagePicker();
    if (!current || current()) void insertFiles([...(input.files ?? [])]);
    input.value = '';
}

const slashCommands = computed(() => {
    const tools = insertTools.value;
    return [
        { id: 'text', label: 'Text', description: 'Plain paragraph', icon: icons.text, run: editorCommand(chain => chain.setParagraph()) },
        { id: 'h1', label: 'Heading 1', description: 'Large section heading', icon: icons.heading1, run: editorCommand(chain => chain.setHeading({ level: 1 })) },
        { id: 'h2', label: 'Heading 2', description: 'Medium section heading', icon: icons.heading2, run: editorCommand(chain => chain.setHeading({ level: 2 })) },
        { ...tools.tasks, id: 'task', description: 'Track action items' },
        { ...tools.bullet, description: 'Create a simple list' },
        { ...tools.quote, description: 'Emphasize a passage' },
        { ...tools.codeBlock, id: 'code', description: 'Write formatted code' },
        { ...tools.table, description: 'Insert a custom-size table' },
        { ...tools.image, description: 'Upload an offline-first image' },
        { ...tools.divider, description: 'Separate sections' },
    ];
});
const filteredSlashCommands = computed(() => slashCommands.value.filter((command) => `${command.label} ${command.description}`.toLowerCase().includes(slashQuery.value)).slice(0, 8));

function runSlashCommand(command: (typeof slashCommands.value)[number]) {
    const current = editor.value;
    if (!current || editorLocked.value) return;
    updateSlashMenu();
    if (!slashOpen.value) return;
    const from = current.state.selection.$from.start();
    current.chain().focus().deleteRange({ from, to: current.state.selection.from }).run();
    command.run();
    slashOpen.value = false;
    slashDismissed.value = false;
}

function closeSlashMenu(restoreFocus = true) {
    slashDismissed.value = true;
    slashOpen.value = false;
    if (restoreFocus) editor.value?.commands.focus();
}

// ProseMirror nodes are immutable. Reuse flattened, offset-preserving text
// across queries and across edits to other blocks.
const findText = new WeakMap<object, string>();
const searchMatches = computed(() => {
    void contentVersion.value;
    const current = editor.value;
    const needle = findQuery.value;
    if (!current || !needle) return [] as Array<{ from: number; to: number }>;
    const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu');
    const results: Array<{ from: number; to: number }> = [];
    current.state.doc.descendants((node, position) => {
        if (!node.isTextblock) return;
        // Inline marks split text nodes; atom placeholders preserve document offsets.
        let text = findText.get(node);
        if (text === undefined) {
            text = node.textBetween(0, node.content.size, '', '\ufffc');
            findText.set(node, text);
        }
        for (const match of text.matchAll(pattern)) {
            results.push({
                from: position + 1 + match.index,
                to: position + 1 + match.index + match[0].length,
            });
        }
        return false;
    });
    return results;
});
const findStatus = computed(() => {
    const count = searchMatches.value.length;
    return count ? `${Math.min(count, Math.max(1, findIndex.value + 1))} / ${count}` : 'No results';
});
function clearFindHighlight() {
    if (!keyboardFindSelection) return;
    keyboardFindSelection = undefined;
    const current = editor.value;
    if (current && !current.isDestroyed) current.view.updateState(current.state);
}
function closeFindOnEscape(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    findOpen.value = false;
    const root = rootElement.value;
    const trigger = root?.querySelector<HTMLElement>('.find-toggle-button') ?? root?.querySelector<HTMLElement>('.more-button');
    trigger?.focus({ preventScroll: true });
}
function onFindEnter(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    const index = findIndex.value;
    selectMatch(event.shiftKey ? (index < 0 ? -1 : index - 1) : index + 1, true);
}
function selectMatch(index: number, keepFindFocus = false) {
    const results = searchMatches.value;
    if (!results.length) return;
    findIndex.value = (index + results.length) % results.length;
    const current = editor.value;
    if (!current) return;
    const match = results[findIndex.value]!;
    if (!keepFindFocus) {
        keyboardFindSelection = undefined;
        current.chain().focus().setTextSelection(match).scrollIntoView().run();
        return;
    }
    keyboardFindSelection = TextSelection.create(current.state.doc, match.from, match.to);
    current.view.dispatch(current.state.tr.setSelection(keyboardFindSelection));
    // ProseMirror skips scrolling when the DOM selection is outside the editor.
    current.view.dom.querySelector('.document-find-match')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
function findNext() {
    selectMatch(findIndex.value + 1);
}
function findPrevious() {
    selectMatch(findIndex.value < 0 ? -1 : findIndex.value - 1);
}
function replaceCurrent() {
    const current = editor.value;
    const index = Math.max(0, findIndex.value);
    const match = searchMatches.value[index];
    if (!current || editorLocked.value || !match) return;
    current.view.dispatch(current.state.tr.insertText(replaceQuery.value, match.from, match.to));
    // Continue after the replacement: it may contain the query itself.
    const end = match.from + replaceQuery.value.length;
    findIndex.value = -1;
    selectMatch(Math.max(0, searchMatches.value.findIndex((candidate) => candidate.from >= end)));
}
function replaceAll() {
    const current = editor.value;
    if (!current || editorLocked.value || !searchMatches.value.length) return;
    const tr = current.state.tr;
    for (const match of [...searchMatches.value].reverse()) tr.insertText(replaceQuery.value, match.from, match.to);
    current.view.dispatch(tr);
    findIndex.value = -1;
}

function focusCanvas(event: MouseEvent) {
    if (event.target === event.currentTarget) editor.value?.commands.focus('end');
}

function toggleInspector(tab = inspectorTab.value) {
    inspectorTab.value = tab;
    inspectorOpen.value = !inspectorOpen.value;
}

let pendingOutlineSelection: DocumentOutlineItem | undefined;
async function onOutlineSelect(item: DocumentOutlineItem) {
    if (isCompactToolbar.value && inspectorOpen.value) {
        pendingOutlineSelection = item;
        inspectorOpen.value = false;
        return;
    }
    await nextTick();
    scrollTo(item, editorScroll.value);
}

async function onInspectorClosed() {
    const item = pendingOutlineSelection;
    pendingOutlineSelection = undefined;
    if (!item) return;
    await nextTick();
    scrollTo(item, editorScroll.value);
}

async function onInspectorRestore(revision: CompleteDocumentRevision) {
    const origin = revisionOrigin();
    restoreError.value = '';
    try {
        await restoreRevision(revision);
        if (origin.isCurrent() && isCompactToolbar.value) inspectorOpen.value = false;
    } catch (caught) {
        if (!origin.isCurrent()) throw caught;
        restoreError.value = 'This version could not be restored. Your current document is retained. Review it and try again.';
        console.error('[DocumentEditor] Restore failed', caught);
        throw new Error(restoreError.value);
    }
}

function openAiForSelection() {
    if (touchPhone.value && editor.value?.view.hasFocus()) editor.value.view.dom.blur();
    aiFocusNonce.value += 1;
}

function onAiComposerFocusOut(event: FocusEvent) {
    const dock = event.currentTarget as HTMLElement;
    if (!dock.contains(event.relatedTarget as Node | null)) aiComposerFocused.value = false;
}

// The browser drops its selection highlight once focus moves to the AI input,
// so tint the text the AI will edit while the composer has focus.
const aiBusy = computed(() =>
    ai.status.value === 'preparing' || ai.status.value === 'streaming' || ai.status.value === 'preview' || Boolean(ai.proposal.value)
);
watch([aiComposerFocused, selectionAvailable, aiBusy], ([focused, hasSelection]) => {
    if (focused && hasSelection) ai.syncScopeHighlight('selection', 'show');
    else ai.syncScopeHighlight(undefined, 'clear');
}, { flush: 'post' });

function clearAiSelection() {
    const current = editor.value;
    if (!current || current.state.selection.empty) return;
    current.commands.setTextSelection(current.state.selection.to);
}

function toggleAutocomplete() {
    AutocompleteState.value.isEnabled = !AutocompleteState.value.isEnabled;
    editor.value?.commands.focus();
}

function revealAiHunk(node: HTMLElement) {
    const pane = editorScroll.value;
    if (!pane?.contains(node) || !pane.clientHeight) return;
    const frame = pane.getBoundingClientRect();
    const scale = frame.height / pane.clientHeight;
    if (!Number.isFinite(scale) || scale <= 0) return;

    const dock = aiComposerDock.value?.getBoundingClientRect();
    const card = node.getBoundingClientRect();
    const top = frame.top + 8 * scale;
    const bottom = Math.min(frame.bottom, dock?.height ? dock.top : frame.bottom) - 8 * scale;
    if (bottom <= top) return;

    // Center within the unobstructed pane, not behind the sticky review dock.
    // For a tall edit, reveal its beginning and let the reader scroll down.
    const target = top + Math.max(0, (bottom - top - card.height) / 2);
    pane.scrollBy({ top: (card.top - target) / scale, behavior: motionScrollBehavior() });
}

async function runAi(payload: DocumentAiSubmission) {
    if (documentReadOnly.value) return;
    const pane = editorScroll.value;
    const prompt = document.activeElement;
    const scrollTop = touchPhone.value && pane && prompt instanceof HTMLElement &&
        prompt.isContentEditable && aiComposerDock.value?.contains(prompt) ? pane.scrollTop : undefined;
    const documentIdAtSend = props.documentId;
    try {
        const request = ai.submit(payload);
        if (scrollTop !== undefined && prompt instanceof HTMLElement && aiWorking.value) {
            // Blur explicitly before WebKit drops the editable prompt during the
            // rendering update. Keep the reading position during that handoff.
            prompt.blur();
            await nextTick();
            if (pane === editorScroll.value && props.documentId === documentIdAtSend && aiWorking.value) {
                pane?.scrollTo({ top: scrollTop, behavior: 'instant' });
            }
        }
        await request;
    } catch (caught) {
        console.error('[DocumentAI] submit failed', caught);
    }
}
async function estimateAi(payload: DocumentAiEstimateRequest) {
    if (documentReadOnly.value) return;
    await ai.estimate(payload).catch(() => 0);
}
async function acceptAi() {
    if (documentReadOnly.value) return;
    try {
        await ai.accept();
    } catch (caught) {
        console.error('[DocumentAI] accept failed', caught);
    }
}
async function acceptAiHunk(id: string) {
    if (documentReadOnly.value) return;
    try {
        await ai.acceptHunk(id);
    } catch (caught) {
        console.error('[DocumentAI] accept hunk failed', caught);
    }
}

async function restoreRevision(revision: CompleteDocumentRevision) {
    const origin = revisionOrigin();
    const { current, db, id } = origin;
    if (!current || editorLocked.value || revision.manifest.documentId !== id) throw new Error('This document is not available for restore.');
    const before = current.state.doc;
    const version = contentVersion.value;
    const title = titleDraft.value;
    const assertCurrent = () => {
        if (!origin.isCurrent() || documentReadOnly.value || current.state.doc !== before
            || contentVersion.value !== version || titleDraft.value !== title) {
            throw new Error('The document changed while preparing the restore.');
        }
    };
    const finishRestore = beginRestore();
    try {
        const replacement = await validateDocumentContent(current.schema, withoutDisallowedLinks(revision.snapshot.content), db);
        assertCurrent();
        await createDocumentRevision({
            documentId: id, title, content: before.toJSON(), source: 'restore',
            preserveRevisionId: revision.manifest.revisionId,
        }, db);
        const row = await db.posts.get(id);
        assertCurrent();
        if (!row || row.postType !== 'doc' || !isVisibleWorkspaceItem(row)) throw new Error('This document is unavailable.');
        // A dirty pane does not adopt a peer's pending body. Comparing only
        // the visible editor to "before" would miss that conflict and stage
        // a historical title alongside the peer's body before the flush fails.
        captureContent(id, db);
        if (paneConflict.value) throw new DocumentConflictError('Resolve the local draft before restoring this version.');
        assertCurrent();
        current.commands.setContent(replacement, { emitUpdate: true, errorOnInvalidContent: true });
        titleDraft.value = revision.snapshot.title;
        setDocumentTitle(id, titleDraft.value, db);
        await ensureLocalDurability(id, db);
    } finally {
        finishRestore();
    }
}

// A manual retry is for the version the user selected, even if they have
// continued editing. Keep only the immutable node and title for this panel.
let manualCheckpoint: { title: string; document: Editor['state']['doc'] } | undefined;
watch([documentId, editorDb, inspectorOpen, inspectorTab], () => {
    manualCheckpoint = undefined;
}, { flush: 'sync' });

async function createManualCheckpoint(retry = false) {
    const current = editor.value;
    if (!current || editorLocked.value) throw new Error('The document is unavailable.');
    const snapshot = retry ? manualCheckpoint : { title: titleDraft.value, document: current.state.doc };
    if (!snapshot) throw new Error('This version is no longer available.');
    manualCheckpoint = snapshot;
    await createDocumentRevision({
        documentId: props.documentId,
        title: snapshot.title,
        content: snapshot.document.toJSON(),
        source: 'manual',
    }, editorDb.value);
    if (manualCheckpoint === snapshot) manualCheckpoint = undefined;
}
</script>

<style scoped src="./DocumentEditorRoot.css"></style>
<style scoped src="../../assets/css/or3-prose.css"></style>
