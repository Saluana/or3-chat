<template>
    <div v-theme="'document.history'" class="history-panel" data-context="document">
        <div class="history-heading">
            <strong>Saved versions</strong>
            <UButton
                v-if="!readOnly && createCheckpoint"
                :icon="plusIcon"
                color="neutral"
                variant="outline"
                size="sm"
                block
                class="checkpoint-button"
                :label="checkpointFailed ? 'Retry save' : 'Save version'"
                :loading="busy"
                @click="checkpoint"
            />
        </div>

        <p v-if="checkpointFailed" class="history-error" role="alert">This version could not be saved. Retry to save the original title and text.</p>
        <div v-if="loading && !revisions.length" role="status" class="or3-loading-delay space-y-2">
            <span class="sr-only">Loading revision history…</span>
            <USkeleton v-for="i in 4" :key="i" class="h-[4.5rem]" />
        </div>
        <div v-else-if="!error && !revisions.length" class="empty-state">
            <UIcon :name="historyIcon" />
            <strong>No saved versions yet</strong>
            <span>Versions are saved after 30 seconds without edits.</span>
        </div>
        <div v-else-if="revisions.length" class="revision-list">
            <UButton
                v-for="revision in revisions"
                :key="revision.manifest.revisionId"
                color="neutral"
                variant="ghost"
                class="revision-item h-auto! min-h-[4.5rem]! px-3! py-2.5!"
                :class="{ selected: selected?.manifest.revisionId === revision.manifest.revisionId }"
                @click="openPreview(revision)"
            >
                <span class="revision-icon"><UIcon :name="historyIcon" /></span>
                <span class="revision-copy">
                    <strong>{{ sourceLabel(revision.manifest.source) }}</strong>
                    <span class="revision-meta">
                        <small>{{ formatDate(revision.manifest.createdAt) }}</small>
                        <UBadge color="neutral" variant="soft" size="xs">{{ formatSize(revision.manifest.encodedBytes) }}</UBadge>
                    </span>
                </span>
                <UIcon :name="chevronIcon" class="revision-chevron" />
            </UButton>
        </div>
        <p v-if="error" class="history-error" role="alert">{{ error }}</p>
        <UButton v-if="error" label="Retry history" color="neutral" variant="soft" @click="load" />

        <AppModal
            v-model:open="previewOpen"
            @after:leave="!previewOpen && (selected = null)"
            :title="previewTitle"
            :description="previewDescription"
        >
            <template #default>
                <p v-if="restoreFailed" class="history-error" role="alert">This version could not be restored. Review the current document or try again.</p>
                <div v-if="selected" class="preview-body">
                    <p v-for="(line, index) in selectedPreviewLines" :key="index">{{ line }}</p>
                    <p v-if="!selectedPreviewLines.length" class="preview-empty">This version has no readable text preview.</p>
                </div>
            </template>
            <template #footer>
                <div class="preview-actions">
                    <UButton color="neutral" variant="ghost" size="modal" label="Cancel" @click="closePreview" />
                    <UButton v-if="!readOnly" color="primary" size="modal" :label="restoreFailed ? 'Retry restore' : 'Restore this version'" :disabled="busy || !selected" @click="restoreSelected" />
                </div>
            </template>
        </AppModal>
    </div>
</template>

<script setup lang="ts">
import { liveQuery } from 'dexie';
import AppModal from '~/components/ui/AppModal.vue';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { JSONContent } from '@tiptap/core';
import { useIcon } from '~/composables/useIcon';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { getDb, subscribeActiveWorkspaceDb } from '~/db/client';
import { documentNodeText } from '~/utils/documents/document-content';
import {
    listCompleteDocumentRevisions,
    type CompleteDocumentRevision,
} from '~/db/document-revisions';

const props = defineProps<{
    documentId: string;
    createCheckpoint?: (retry?: boolean) => Promise<void>;
    readOnly?: boolean;
    restoreRevision?: (revision: CompleteDocumentRevision) => Promise<void>;
}>();
const emit = defineEmits<{ restore: [revision: CompleteDocumentRevision] }>();
const historyIcon = useIcon('editor.history');
const plusIcon = useIcon('ui.plus');
const chevronIcon = useIcon('ui.chevron.right');

const revisions = ref<CompleteDocumentRevision[]>([]);
const selected = ref<CompleteDocumentRevision | null>(null);
const previewOpen = ref(false);
// Start loading so the empty state cannot render before the first read.
const loading = ref(true);
const busy = ref(false);
const error = ref('');
// A subscription refresh only acknowledges a read, never a failed write.
const checkpointFailed = ref(false);
const restoreFailed = ref(false);
let generation = 0;
let scopeGeneration = 0;
let didUnmount = false;

const previewTitle = computed(() => selected.value?.snapshot.title || 'Saved version preview');
const previewDescription = computed(() => {
    if (!selected.value) return 'Review this version before restoring it.';
    return `${sourceLabel(selected.value.manifest.source)} · ${formatDate(selected.value.manifest.createdAt)} · ${formatSize(selected.value.manifest.encodedBytes)}`;
});
const selectedPreviewLines = computed(() =>
    selected.value ? previewLines(selected.value.snapshot.content) : []
);

let historySubscription: { unsubscribe(): void } | undefined;
function load() {
    historySubscription?.unsubscribe();
    const db = getDb();
    const id = props.documentId;
    const requestGeneration = ++generation;
    const isCurrent = () => !didUnmount && generation === requestGeneration && getDb() === db && props.documentId === id;
    loading.value = true;
    error.value = '';
    historySubscription = liveQuery(() => listCompleteDocumentRevisions(id, db, {
        current: isCurrent,
        firstPage(page) {
            if (isCurrent() && !revisions.value.length) revisions.value = page;
        },
    })).subscribe({
        next(loaded) {
            if (!isCurrent()) return;
            revisions.value = loaded;
            loading.value = false;
            error.value = '';
            if (selected.value && !loaded.some(item => item.manifest.revisionId === selected.value!.manifest.revisionId)) {
                closePreview();
                selected.value = null;
            }
        },
        error() {
            if (!isCurrent()) return;
            loading.value = false;
            error.value = 'Saved versions could not be loaded. Your document has not been changed.';
        },
    });
}

async function checkpoint() {
    if (busy.value || props.readOnly || !props.createCheckpoint) return;
    const requestScope = scopeGeneration;
    const isCurrent = () => !didUnmount && scopeGeneration === requestScope;
    busy.value = true;
    const retry = checkpointFailed.value;
    checkpointFailed.value = false;
    try {
        await props.createCheckpoint(retry);
    } catch {
        if (isCurrent()) checkpointFailed.value = true;
    } finally {
        if (isCurrent()) busy.value = false;
    }
}

function openPreview(revision: CompleteDocumentRevision) {
    restoreFailed.value = false;
    selected.value = revision;
    previewOpen.value = true;
}

function closePreview() {
    previewOpen.value = false;
}

async function restoreSelected() {
    if (!previewOpen.value || !selected.value || props.readOnly || busy.value) return;
    const revision = selected.value;
    const scope = scopeGeneration;
    busy.value = true;
    restoreFailed.value = false;
    try {
        if (props.restoreRevision) await props.restoreRevision(revision);
        else emit('restore', revision);
        if (scope === scopeGeneration && selected.value === revision) closePreview();
    } catch {
        if (scope === scopeGeneration && previewOpen.value && selected.value === revision) restoreFailed.value = true;
    } finally {
        if (scope === scopeGeneration) busy.value = false;
    }
}

function formatDate(timestamp: number) {
    return new Intl.DateTimeFormat(undefined, {
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(timestamp * 1000);
}

function formatSize(bytes: number) {
    return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function sourceLabel(source: string) {
    return source === 'ai' ? 'Before AI edit'
        : source === 'restore' ? 'Before restore'
        : source === 'manual' ? 'Manually saved'
        : 'Automatically saved';
}

function previewLines(content: JSONContent) {
    return (content.content ?? []).slice(0, 12)
        .flatMap((node) => documentNodeText(node, '\n').split('\n'))
        .map((line) => line.trim())
        .filter(Boolean);
}

function invalidateScope() {
    historySubscription?.unsubscribe();
    scopeGeneration += 1;
    generation += 1;
    revisions.value = [];
    checkpointFailed.value = false;
    restoreFailed.value = false;
    busy.value = false;
    closePreview();
    selected.value = null;
    loading.value = true;
    error.value = '';
}
watch(() => {
    const owner = getLocalWorkspaceSession();
    return JSON.stringify([owner?.user?.id, owner?.workspace?.id, owner?.role, owner?.authorizationRevision]);
}, invalidateScope, { flush: 'sync' });
function resetScope() {
    invalidateScope();
    load();
}
watch(() => props.documentId, resetScope, { flush: 'sync' });
const stopWorkspaceSubscription = subscribeActiveWorkspaceDb(resetScope);
onBeforeUnmount(() => {
    didUnmount = true;
    generation += 1;
    historySubscription?.unsubscribe();
    stopWorkspaceSubscription();
});
onMounted(load);
</script>

<style scoped>
.history-panel { display: grid; gap: 1.1rem; }
.history-heading { display: grid; gap: .85rem; }
.history-heading strong { font-size: 1.05rem; line-height: 1.25; }
.checkpoint-button { justify-content: center; }
.empty-state { min-height: 12rem; display: grid; place-content: center; justify-items: center; gap: .45rem; text-align: center; color: var(--md-on-surface-variant); font-size: .875rem; }
.empty-state svg { width: 1.5rem; height: 1.5rem; }
.revision-list { display: grid; gap: .65rem; }
.revision-item {
    width: 100%;
    height: auto;
    min-height: 4.5rem;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    justify-content: stretch;
    gap: .65rem;
    padding: .65rem .75rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container-low) !important;
    text-align: left;
    white-space: normal;
}
.revision-item:hover {
    border-color: color-mix(in oklab, var(--md-primary), var(--md-border-color) 55%);
    background: var(--md-surface-container) !important;
}
.revision-item.selected {
    border-width: var(--md-border-width-strong, var(--md-border-width));
    border-color: var(--md-primary);
    background: color-mix(in oklab, var(--md-primary-container), transparent 60%) !important;
}
.revision-icon {
    width: 2rem;
    height: 2rem;
    display: grid;
    place-items: center;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    color: var(--md-primary);
    background: color-mix(in oklab, var(--md-primary-container), transparent 38%);
}
.revision-icon svg { width: 1rem; height: 1rem; }
.revision-copy { min-width: 0; display: grid; gap: .28rem; }
.revision-copy strong { overflow: hidden; font-size: .875rem; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
.revision-meta { display: flex; align-items: center; gap: .4rem; min-width: 0; }
.revision-copy small { min-width: 0; overflow: hidden; color: var(--md-on-surface-variant); font-size: .875rem; text-overflow: ellipsis; white-space: nowrap; }
.revision-chevron { width: .9rem; height: .9rem; color: var(--md-on-surface-variant); }
.preview-body {
    min-height: 4rem;
    max-height: min(50vh, 22rem);
    overflow: auto;
    padding: .85rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container-low);
}
.preview-body p { margin: 0 0 .45rem; font-size: .875rem; line-height: 1.45; }
.preview-empty { color: var(--md-on-surface-variant); }
.preview-actions { display: flex; justify-content: flex-end; gap: .625rem; width: 100%; }
.history-error { color: var(--md-error); font-size: .875rem; }
</style>
