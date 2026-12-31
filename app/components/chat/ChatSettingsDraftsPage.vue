<template>
    <p class="text-sm text-muted">
        These copies may include unsent messages from other tabs in this workspace.
        Copy anything you need before discarding a version.
    </p>
    <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
    <p v-if="loading" role="status" class="text-sm">Loading saved drafts…</p>
    <p v-else-if="!rows.length && !error" role="status" class="text-sm">No older drafts saved.</p>
    <ul v-else class="space-y-3" aria-label="Saved draft versions">
        <li v-for="row in rows" :key="row.id" class="rounded-lg border border-default p-3 text-sm">
            <p class="mb-1 text-xs text-muted">{{ new Date(row.updated_at).toLocaleString() }}</p>
            <p v-if="row.memoryOnly" class="mb-1 text-xs text-muted">{{ row.retryable ? 'Temporary copy. Free space and retry or download before leaving.' : 'Too large to save. Download before leaving this page.' }} Attachments are listed by reference only.</p>
            <details v-if="row.draft" class="group">
                <summary class="cursor-pointer wrap-anywhere">
                    <span class="group-open:hidden">
                        {{ row.draft.text.slice(0, 96) || row.draft.attachments[0]?.name || row.draft.largeTextBlocks[0]?.text.slice(0, 96) || row.draft.quotes?.[0]?.text.slice(0, 96) || 'Draft without message text' }}{{ row.draft.text.length > 96 ? '…' : '' }}
                    </span>
                    <span class="hidden group-open:inline">Hide details</span>
                </summary>
                <div class="mt-2 max-h-48 space-y-2 overflow-y-auto whitespace-pre-wrap wrap-anywhere select-text">
                    <p v-if="row.draft.text">{{ row.draft.text }}</p>
                    <p v-for="file in row.draft.attachments" :key="file.hash">{{ file.name }}</p>
                    <p v-for="block in row.draft.largeTextBlocks" :key="block.id">{{ block.text }}</p>
                    <blockquote v-for="quote in row.draft.quotes" :key="quote.id">{{ quote.text }} {{ quote.comment }}</blockquote>
                    <p v-if="row.draft.composer?.pendingPromptId">Includes a selected system prompt</p>
                </div>
            </details>
            <div class="mt-2 flex flex-wrap gap-2">
                <template v-if="confirming === row">
                    <p class="w-full">Permanently discard this saved copy?</p>
                    <UButton size="sm" variant="outline" color="neutral" :disabled="busy" @click="confirming = null">Cancel</UButton>
                    <UButton size="sm" color="error" :loading="busy" @click="discard(row)">Confirm discard</UButton>
                </template>
                <UButton v-if="row.retryable && confirming !== row" size="sm" :disabled="busy" @click="retry(row)">Retry save</UButton>
                <UButton v-if="row.memoryOnly && confirming !== row" size="sm" :disabled="busy" @click="download(row)">Download draft</UButton>
                <UButton v-else-if="props.restoreVersion && confirming !== row" size="sm" :disabled="busy" @click="restore(row)">Restore</UButton>
                <UButton v-if="confirming !== row" size="sm" color="error" variant="soft" :disabled="busy" @click="confirming = row">Discard copy</UButton>
            </div>
        </li>
    </ul>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, shallowRef, watch } from 'vue';
import { downloadBlob } from '~/utils/download-blob';
import { useWorkspaceTabDrafts, type SavedDraftVersion } from '~/composables/core/useWorkspaceTabDrafts';
import { subscribeActiveWorkspaceDb, type WorkspaceDraftVersionRow } from '~/db/client';

const props = defineProps<{ restoreVersion?: (row: WorkspaceDraftVersionRow) => Promise<void> }>();
async function restore(row: WorkspaceDraftVersionRow) {
    if (!current() || busy.value || !props.restoreVersion) return;
    const origin = scope;
    busy.value = true;
    error.value = '';
    try { await props.restoreVersion(row); }
    catch {
        if (origin === scope && current()) error.value = 'Could not restore this copy. Check that your current draft has finished saving and try again.';
    } finally { busy.value = false; }
}

const drafts = useWorkspaceTabDrafts();
const rows = shallowRef<SavedDraftVersion[]>([]);
const confirming = shallowRef<SavedDraftVersion | null>(null);
const busy = ref(false);
const loading = ref(false);
const error = ref('');
const workspaceRevision = ref(0);
onScopeDispose(subscribeActiveWorkspaceDb(() => { workspaceRevision.value++; }));

let scope = drafts.scope();
function current() {
    const active = drafts.scope();
    return active.key === scope.key && active.db === scope.db;
}

watch([workspaceRevision, () => drafts.scope().key, drafts.versionsRevision], async (_, __, onCleanup) => {
    let cancelled = false;
    onCleanup(() => { cancelled = true; });
    if (!current()) {
        rows.value = [];
        confirming.value = null;
        error.value = '';
        scope = drafts.scope();
    }
    loading.value = !rows.value.length;
    try {
        const versions = await drafts.listVersions(scope);
        if (cancelled || !current()) return;
        rows.value = versions.filter(row => row.draft && !drafts.isComposerVersion(row, scope));
        error.value = '';
        // Other tabs also broadcast unrelated edits. Only reset confirmation
        // when this exact version changed or is no longer available.
        const pending = confirming.value;
        if (pending) {
            const next = rows.value.find(row => row.id === pending.id);
            confirming.value = next && JSON.stringify(next) === JSON.stringify(pending) ? next : null;
        }
    } catch {
        if (!cancelled && current()) error.value = 'Could not read saved drafts. Reopen Saved drafts to retry.';
    } finally {
        if (!cancelled) loading.value = false;
    }
}, { immediate: true });

async function retry(row: SavedDraftVersion) {
    if (!current() || busy.value) return;
    const owner = scope;
    busy.value = true;
    error.value = '';
    try { await drafts.retryUnsent(row); }
    catch {
        if (owner === scope && current()) error.value = 'Could not save this copy. Check browser storage and available draft space.';
    } finally { busy.value = false; }
}

function download(row: SavedDraftVersion) {
    if (!current() || busy.value || !row.memoryOnly || !row.draft || !rows.value.includes(row)) return;
    try {
        downloadBlob(new Blob([JSON.stringify(row.draft)], { type: 'application/json' }), 'unsent-draft.json');
        error.value = '';
    } catch {
        error.value = 'Could not download this draft. Open its details and copy the text.';
    }
}

async function discard(row: SavedDraftVersion) {
    if (!current() || busy.value || confirming.value !== row) return;
    const owner = scope;
    busy.value = true;
    error.value = '';
    try {
        await drafts.discardVersion(row, owner);
    } catch (cause) {
        if (owner === scope && current()) error.value = cause instanceof Error ? cause.message : 'Could not discard this copy.';
    } finally {
        busy.value = false;
        confirming.value = null;
    }
}
</script>
