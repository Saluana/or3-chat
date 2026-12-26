<script setup lang="ts">
const hoistedDashboardRestoreIcon = useIcon('dashboard.restore');
const hoistedImageMultipleIcon = useIcon('image.multiple');
const hoistedUiWarningIcon = useIcon('ui.warning');
const hoistedDashboardImagesIcon = useIcon('dashboard.images');

import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import type { ButtonProps } from '@nuxt/ui';
import type { FileMeta } from '../../db/schema';
import { updateFileName } from '../../db/files-select';
import {
    createOrRefFile,
    getFileMeta,
    softDeleteMany,
    fileDeleteError,
    restoreMany,
    hardDeleteMany,
} from '../../db/files';
import {
    consumePendingPaletteImageSelection,
    subscribePaletteImageSelection,
} from '~/core/search/command-palette/image-selection';
import GalleryGrid from './GalleryGrid.vue';
import ImageViewer from './ImageViewer.vue';
import { reportError } from '../../utils/errors';
import { useToast, useIcon } from '#imports';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { captureWorkspaceOwner, useImageFileActions } from './image-file-actions';
import { useImageGallery } from './useImageGallery';
import { imageRestoreFailure, type ImageLibraryView } from './image-library';

const gallery = useImageGallery({
    onWorkspaceChange: () => {
        clearSelection();
        selectionMode.value = false;
        selected.value = null;
        showViewer.value = false;
    },
});
const {
    activeView,
    sortMode,
    searchQuery,
    items,
    loading,
    done,
    pageError,
    counts,
    countsFailed,
    matchingTotal,
    searchPending,
    start: startGallery,
    stop: stopGallery,
    retry: retryGallery,
    refresh: refreshGallery,
    loadMore,
} = gallery;

const showViewer = ref(false);
const selected = ref<FileMeta | null>(null);
const selectionMode = ref(false);
const selectedHashes = ref<Set<string>>(new Set());
const trashMode = computed(() => activeView.value === 'trash');
type MutationState = 'idle' | 'soft-delete' | 'hard-delete' | 'restore';
// Keep this union in sync with the computed helpers below so template logic stays DRY.
const mutationState = ref<MutationState>('idle');
const isMutating = computed(() => mutationState.value !== 'idle');
const isSoftDeleting = computed(() => mutationState.value === 'soft-delete');
const isHardDeleting = computed(() => mutationState.value === 'hard-delete');
const isRestoring = computed(() => mutationState.value === 'restore');
const toast = useToast();
const { download: handleDownload, copy: handleCopy } = useImageFileActions();
const uploadInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
// A quick page load keeps "Load more" instead of flashing "Loading…" for a frame.
const LOAD_MORE_BUSY_LABEL_DELAY_MS = 180;
const showLoadMoreBusyLabel = ref(false);
let loadMoreBusyLabelTimer: ReturnType<typeof setTimeout> | undefined;
watch(loading, (busy) => {
    clearTimeout(loadMoreBusyLabelTimer);
    loadMoreBusyLabelTimer = undefined;
    if (!busy) {
        showLoadMoreBusyLabel.value = false;
        return;
    }
    loadMoreBusyLabelTimer = setTimeout(() => {
        loadMoreBusyLabelTimer = undefined;
        showLoadMoreBusyLabel.value = true;
    }, LOAD_MORE_BUSY_LABEL_DELAY_MS);
}, { immediate: true });
onUnmounted(() => clearTimeout(loadMoreBusyLabelTimer));
let pendingUploadOwner: { assertCurrent(): void } | null = null;

const selectedCount = computed(() => selectedHashes.value.size);
const hasSelection = computed(() => selectedCount.value > 0);
const hasItems = computed(() => items.value.length > 0);
const canSelectAll = computed(
    () =>
        hasItems.value && selectedHashes.value.size < items.value.length
);

const libraryViews: Array<{
    id: ImageLibraryView;
    label: string;
    icon: string;
}> = [
    { id: 'all', label: 'All images', icon: hoistedImageMultipleIcon.value },
    {
        id: 'uploads',
        label: 'Uploads',
        icon: useIcon('dashboard.backup').value,
    },
    {
        id: 'generated',
        label: 'Generated',
        icon: useIcon('dashboard.plugins').value,
    },
    {
        id: 'used-in-docs',
        label: 'Used in docs',
        icon: useIcon('ui.notes').value,
    },
    { id: 'trash', label: 'Trash', icon: useIcon('ui.trash').value },
];

const sortOptions = [
    { label: 'Newest first', value: 'newest' },
    { label: 'Oldest first', value: 'oldest' },
    { label: 'Name A–Z', value: 'name-asc' },
    { label: 'Name Z–A', value: 'name-desc' },
    { label: 'Largest first', value: 'largest' },
    { label: 'Smallest first', value: 'smallest' },
];

function formatCount(value: number | null | undefined): string {
    if (typeof value === 'number') return String(value);
    return countsFailed.value ? '—' : '…';
}

/**
 * Open the viewer for a hash requested by the command palette. The image may
 * live outside the first page, so the meta is read directly.
 */
async function openPaletteSelection(hash: string) {
    if (!hash) return;
    const owner = captureWorkspaceOwner();
    let meta = items.value.find((item) => item.hash === hash);
    if (!meta) {
        const fetched = await getFileMeta(hash);
        if (!owner.isCurrent()) return;
        meta = fetched;
    }
    if (!meta || meta.deleted) return;
    selected.value = meta;
    showViewer.value = true;
}

let stopPaletteSelection: (() => void) | null = null;

onMounted(() => {
    startGallery();
    stopPaletteSelection = subscribePaletteImageSelection((hash) => {
        consumePendingPaletteImageSelection();
        if (hash) void openPaletteSelection(hash);
    });
    // The request is queued before this page mounts on a cold open.
    const pending = consumePendingPaletteImageSelection();
    if (pending) void openPaletteSelection(pending);
});

onUnmounted(() => {
    stopGallery();
    stopPaletteSelection?.();
});

async function handleRename(meta: FileMeta) {
    const next = prompt('Rename image', meta.name);
    if (!next || next === meta.name) return;
    const old = meta.name;
    meta.name = next;
    try {
        await updateFileName(meta.hash, next);
        refreshGallery();
    } catch (error) {
        meta.name = old;
        reportError(error, {
            code: 'ERR_DB_WRITE_FAILED',
            message: `Couldn't rename "${old}".`,
            tags: { domain: 'images', action: 'rename', hash: meta.hash },
        });
    }
}

function openUploadPicker() {
    pendingUploadOwner = captureWorkspaceOwner();
    uploadInput.value?.click();
}

function cancelUploadPicker() {
    pendingUploadOwner = null;
}

async function handleUpload(event: Event) {
    const owner = pendingUploadOwner ?? captureWorkspaceOwner();
    pendingUploadOwner = null;
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []).filter((file) =>
        file.type.startsWith('image/')
    );
    if (!files.length) return;
    uploading.value = true;
    try {
        for (const file of files) {
            await createOrRefFile(file, file.name || 'Uploaded image', owner);
            owner.assertCurrent();
        }
        refreshGallery();
        setActiveView('uploads');
        toast.add({
            title: files.length === 1 ? 'Image uploaded' : 'Images uploaded',
            description: `${files.length} image${files.length === 1 ? '' : 's'} added to your library.`,
            color: 'success',
        });
    } catch (error) {
        reportError(error, {
            code: 'ERR_DB_WRITE_FAILED',
            message: 'Could not add the selected images.',
            tags: { domain: 'images', action: 'upload' },
        });
    } finally {
        uploading.value = false;
        input.value = '';
    }
}

function handleView(meta: FileMeta) {
    selected.value = meta;
    showViewer.value = true;
}

function setActiveView(view: ImageLibraryView) {
    if (isMutating.value || activeView.value === view) return;
    activeView.value = view;
    selectionMode.value = false;
    clearSelection();
    showViewer.value = false;
}

function toggleSelectionMode() {
    if (isMutating.value) return;
    const next = !selectionMode.value;
    selectionMode.value = next;
    if (!next) clearSelection();
}

function clearSelection() {
    selectedHashes.value = new Set();
}

function selectAllVisible() {
    if (!items.value.length) return;
    selectedHashes.value = new Set(items.value.map((item) => item.hash));
    if (selectedHashes.value.size > 0) {
        selectionMode.value = true;
    }
}

function toggleSelect(hash: string) {
    if (!hash) return;
    const next = new Set(selectedHashes.value);
    if (next.has(hash)) {
        next.delete(hash);
    } else {
        next.add(hash);
    }
    selectedHashes.value = next;
    if (next.size > 0) selectionMode.value = true;
}

/** Drop hashes from loaded pages and clear selection/viewer references. */
function removeHashesFromState(hashes: string[]): void {
    if (!hashes.length) return;
    const removal = new Set(hashes);
    items.value = items.value.filter((item) => !removal.has(item.hash));
    const nextSelected = new Set<string>();
    for (const hash of selectedHashes.value) {
        if (!removal.has(hash)) nextSelected.add(hash);
    }
    selectedHashes.value = nextSelected;
    if (selected.value && removal.has(selected.value.hash)) {
        showViewer.value = false;
    }
}

const imageMutations = {
    'soft-delete': {
        apply: softDeleteMany, title: 'Images deleted', color: 'success', failedTitle: 'Delete failed',
        success: (count: number, name?: string) => name ? `Removed "${name}".` : `${imageCount(count)} removed.`,
    },
    'hard-delete': {
        apply: hardDeleteMany, title: 'Images permanently deleted', color: 'error', failedTitle: 'Permanent delete failed',
        success: (count: number, name?: string) => name ? `Permanently deleted "${name}".` : `${imageCount(count)} permanently deleted.`,
    },
    restore: {
        apply: restoreMany, title: 'Images restored', color: 'success', failedTitle: 'Restore failed',
        success: (count: number, name?: string) => name ? `Restored "${name}".` : `${imageCount(count)} restored.`,
    },
} as const;

function imageCount(count: number) {
    return `${count} image${count === 1 ? '' : 's'}`;
}

function confirmImageDeletion(permanent: boolean, count: number, name?: string) {
    if (typeof window === 'undefined') return true;
    const subject = name ? `"${name}"` : imageCount(count);
    return window.confirm(permanent
        ? `Permanently delete ${subject}? This cannot be undone.`
        : `Move ${subject} to Trash? You can restore ${name ? 'it' : 'them'} from Image trash.`);
}

async function applyImageMutation(mode: keyof typeof imageMutations, attempted: string[], name?: string) {
    const operation = imageMutations[mode];
    const restoring = mode === 'restore';
    mutationState.value = mode;
    try {
        const affected = await operation.apply(attempted);
        const affectedSet = new Set(affected);
        const changed = restoring ? affected : attempted.filter(hash => affectedSet.has(hash));
        const partial = attempted.some(hash => !affectedSet.has(hash));
        removeHashesFromState(changed);
        refreshGallery();
        if (changed.length) {
            toast.add({ title: operation.title, description: operation.success(changed.length, name), color: operation.color });
        }
        if (partial) {
            toast.add({
                title: restoring ? 'Some images were not restored' : 'Some images remain',
                description: restoring ? 'A few selected items are still in the trash. Please retry.' : 'A few selected items are still present. Please retry.',
                color: 'warning',
            });
        }
        return { changed: changed.length > 0, partial };
    } catch (error) {
        if (restoring) {
            reportError(error, { silent: true, code: 'ERR_DB_WRITE_FAILED', message: 'Failed to restore images.', tags: { domain: 'images', action: 'restore' } });
        } else {
            reportError(fileDeleteError(mode === 'hard-delete' ? 'Failed to permanently delete images' : 'Failed to delete images', error));
        }
        toast.add({
            title: operation.failedTitle,
            description: restoring ? imageRestoreFailure(error) : 'We could not remove the selected images.',
            color: 'error',
        });
        return { changed: false, partial: true };
    } finally {
        mutationState.value = 'idle';
    }
}

async function changeImages(mode: keyof typeof imageMutations, hashes: string[], name?: string) {
    const attempted = [...new Set(hashes.filter(Boolean))];
    if (!attempted.length || (mode !== 'restore' && !confirmImageDeletion(mode === 'hard-delete', hashes.length, name))) {
        return false;
    }
    const outcome = await applyImageMutation(mode, attempted, name);
    if (outcome.changed && !outcome.partial) {
        clearSelection();
        selectionMode.value = false;
    }
    return outcome.changed;
}

const deleteMode = computed(() => trashMode.value ? 'hard-delete' : 'soft-delete');
function deleteSingle(meta: FileMeta | null) {
    return meta ? changeImages(deleteMode.value, [meta.hash], meta.name || 'this image') : Promise.resolve(false);
}
function restoreSingle(meta: FileMeta | null) {
    return meta ? changeImages('restore', [meta.hash], meta.name || 'this image') : Promise.resolve(false);
}

const selectionStyle = { variant: 'outline', class: 'px-3 py-1 text-sm' } as const;

function imageButton(identifier: string, defaults: Pick<ButtonProps, 'variant' | 'class' | 'color'> = selectionStyle) {
    const overrides = useThemeOverrides({ component: 'button', context: 'images', identifier, isNuxtUI: true });
    return computed(() => ({ size: 'sm' as const, type: 'button' as const, ...defaults, ...overrides.value }));
}
const selectionToggleButtonProps = imageButton('images.selection-toggle');
const selectAllButtonProps = imageButton('images.select-all');
const restoreSelectedButtonProps = imageButton('images.restore', { ...selectionStyle, color: 'success' });
const deletePermanentlyButtonProps = imageButton('images.delete', { ...selectionStyle, color: 'error' });
const clearSelectionButtonProps = imageButton('images.clear-selection');
const deleteSelectionButtonProps = imageButton('images.delete-selection', { ...selectionStyle, color: 'error' });
const loadMoreButtonProps = imageButton('images.load-more', { variant: 'outline', class: 'px-3 py-1' });
const uploadButtonProps = imageButton('images.upload', { variant: 'solid', color: 'primary' });

const searchIcon = useIcon('palette.search');
const searchOverrides = useThemeOverrides({
    component: 'input', context: 'images', identifier: 'images.search', isNuxtUI: true,
});
const searchInputProps = computed(() => ({
    icon: searchIcon.value, size: 'md' as const, ...searchOverrides.value,
}));
</script>

<template>
    <div
        class="image-library-page relative"
        :class="{ 'pb-24': selectionMode }"
    >
        <input
            ref="uploadInput"
            hidden tabindex="-1" aria-hidden="true"
            type="file"
            accept="image/*"
            multiple
            @change="handleUpload"
            @cancel="cancelUploadPicker"
        />

        <header class="image-library-header">
            <div>
                <h1 :class="['dashboard-page-title', { 'sr-only': !trashMode }]">
                    {{ trashMode ? 'Image trash' : 'Image library' }}
                </h1>
                <p class="dashboard-page-description">
                    {{
                        trashMode
                            ? 'Restore deleted images or remove them permanently.'
                            : 'Search, manage, and reuse generated and uploaded images.'
                    }}
                </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
                <UButton
                    v-if="!trashMode"
                    v-bind="uploadButtonProps"
                    :loading="uploading"
                    :disabled="isMutating"
                    @click="openUploadPicker"
                >
                    <UIcon
                        :name="hoistedDashboardRestoreIcon"
                        class="mr-0.5"
                    />
                    Upload images
                </UButton>
                <UButton
                    v-bind="selectionToggleButtonProps"
                    data-test="multi-toggle"
                    @click="toggleSelectionMode"
                    :disabled="isMutating"
                >
                    <UIcon
                        :name="hoistedImageMultipleIcon"
                        class="mr-0.5"
                    />
                    {{ selectionMode ? 'Cancel' : 'Select' }}
                </UButton>
            </div>
        </header>

        <div class="image-library-shell">
            <aside class="image-library-nav" aria-label="Image library views">
                <button
                    v-for="view in libraryViews"
                    :key="view.id"
                    type="button"
                    class="image-library-nav-item"
                    :class="{
                        'image-library-nav-item--active':
                            activeView === view.id,
                    }"
                    :aria-current="activeView === view.id ? 'page' : undefined"
                    :data-test="
                        view.id === 'trash' ? 'trash-toggle' : undefined
                    "
                    @click="setActiveView(view.id)"
                >
                    <UIcon :name="view.icon" class="h-4 w-4 shrink-0" />
                    <span>{{ view.label }}</span>
                    <span class="ml-auto tabular-nums opacity-60">{{
                        formatCount(counts[view.id])
                    }}</span>
                </button>

                <div class="image-library-summary">
                    <strong>{{ formatCount(counts.all) }} {{ counts.all === 1 ? 'image' : 'images' }}</strong>
                </div>
            </aside>

            <main class="min-w-0">
                <div class="image-library-toolbar">
                    <UInput
                        v-model="searchQuery"
                        v-bind="searchInputProps"
                        class="min-w-0 flex-1"
                        placeholder="Search by file name or type"
                        aria-label="Search images"
                    />
                    <USelect
                        v-model="sortMode"
                        :items="sortOptions"
                        value-key="value"
                        label-key="label"
                        class="w-full sm:w-44"
                        aria-label="Sort images"
                    />
                </div>

                <div
                    v-if="pageError || countsFailed"
                    class="image-library-error"
                    role="alert"
                >
                    <UIcon :name="hoistedUiWarningIcon" class="h-4 w-4 shrink-0" />
                    <span class="min-w-0 flex-1">
                        {{
                            pageError
                                ? "Couldn't load the image library."
                                : "Couldn't load image counts."
                        }}
                    </span>
                    <UButton
                        v-bind="loadMoreButtonProps"
                        :disabled="loading || isMutating"
                        @click="retryGallery"
                    >
                        Retry
                    </UButton>
                </div>

                <div class="image-library-results-meta">
                    <span v-if="matchingTotal === null">
                        <span v-if="searchPending">Searching…</span>
                        <span v-else>Counting…</span>
                    </span>
                    <span v-else>
                        {{ matchingTotal }}
                        {{ matchingTotal === 1 ? 'image' : 'images' }}
                    </span>
                    <span v-if="searchQuery" class="truncate">
                        matching “{{ searchQuery }}”
                    </span>
                </div>

                <div
                    v-if="selectionMode"
                    class="fixed inset-x-0 bottom-0 z-[1000] border-t-[length:var(--md-border-width-subtle,var(--md-border-width,1px))] border-[var(--md-outline-variant)] bg-[var(--md-surface-container-high)]/80 backdrop-blur-md"
                >
                    <div
                        class="mx-auto flex max-w-[1400px] flex-wrap items-center gap-2 px-4 py-2"
                    >
                        <UButton
                            v-bind="selectionToggleButtonProps"
                            data-test="multi-toggle"
                            @click="toggleSelectionMode"
                            :disabled="isMutating"
                        >
                            {{ selectionMode ? 'Cancel' : 'Select' }}
                        </UButton>
                        <template v-if="trashMode">
                            <UButton
                                v-bind="selectAllButtonProps"
                                :disabled="!canSelectAll || isMutating"
                                @click="selectAllVisible"
                            >
                                {{
                                    canSelectAll
                                        ? `Select visible (${items.length})`
                                        : 'All selected'
                                }}
                            </UButton>
                            <UButton
                                v-bind="restoreSelectedButtonProps"
                                :disabled="!hasSelection || isMutating"
                                @click="changeImages('restore', [...selectedHashes])"
                            >
                                {{
                                    isRestoring
                                        ? 'Restoring…'
                                        : `Restore (${selectedCount})`
                                }}
                            </UButton>
                            <UButton
                                v-bind="deletePermanentlyButtonProps"
                                :disabled="!hasSelection || isMutating"
                                data-test="delete-selected"
                                @click="changeImages(deleteMode, [...selectedHashes])"
                            >
                                {{
                                    isHardDeleting
                                        ? 'Deleting…'
                                        : `Delete permanently (${selectedCount})`
                                }}
                            </UButton>
                        </template>
                        <template v-else>
                            <UButton
                                v-bind="clearSelectionButtonProps"
                                :disabled="!hasSelection || isMutating"
                                @click="clearSelection"
                            >
                                Clear
                            </UButton>
                            <UButton
                                v-bind="deleteSelectionButtonProps"
                                :disabled="!hasSelection || isMutating"
                                data-test="delete-selected"
                                @click="changeImages(deleteMode, [...selectedHashes])"
                            >
                                {{
                                    isSoftDeleting
                                        ? 'Deleting…'
                                        : `Delete (${selectedCount})`
                                }}
                            </UButton>
                        </template>
                        <span
                            class="ml-auto text-sm opacity-80 hidden sm:inline"
                            data-test="selected-count"
                        >
                            Selected: {{ selectedCount }}
                        </span>
                    </div>
                </div>
                <GalleryGrid
                    :items="items"
                    :loading="loading && !pageError"
                    :selection-mode="selectionMode"
                    :selected-hashes="selectedHashes"
                    :is-deleting="isMutating"
                    :trash-mode="trashMode"
                    @view="handleView"
                    @download="handleDownload"
                    @copy="handleCopy"
                    @rename="handleRename"
                    @delete="deleteSingle"
                    @toggle-select="toggleSelect"
                />
                <div
                    v-if="!loading && !pageError && matchingTotal === 0"
                    class="image-library-empty"
                >
                    <UIcon
                        :name="hoistedDashboardImagesIcon"
                        class="h-8 w-8"
                    />
                    <strong>{{ searchQuery ? 'No images found' : trashMode ? 'Trash is empty' : 'No images yet' }}</strong>
                    <span>
                        {{
                            searchQuery
                                ? 'Try another search or library view.'
                                : trashMode ? 'Deleted images will appear here.' : 'Add an image to get started.'
                        }}
                    </span>
                </div>
                <div
                    v-if="items.length > 0 && !done"
                    class="mt-5 flex justify-center"
                >
                    <UButton
                        v-bind="loadMoreButtonProps"
                        :disabled="loading || isMutating"
                        @click="loadMore"
                    >
                        <span>{{ showLoadMoreBusyLabel ? 'Loading…' : 'Load more' }}</span>
                    </UButton>
                </div>
            </main>
        </div>
        <ImageViewer
            v-model="showViewer"
            :meta="selected"
            :trash-mode="trashMode"
            @download="handleDownload"
            @copy="handleCopy"
            @rename="handleRename"
            @delete="deleteSingle"
            @restore="restoreSingle"
            @after-leave="selected = null"
        />
    </div>
</template>

<style scoped>
.image-library-page {
    width: min(100%, 1120px);
    min-height: 100%;
    margin-inline: auto;
    padding: 1.25rem;
}
.image-library-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1rem;
}
.image-library-shell {
    display: grid;
    gap: 1rem;
}
.image-library-nav {
    display: flex;
    gap: 0.4rem;
    overflow-x: auto;
    padding-bottom: 0.2rem;
}
.image-library-nav-item {
    display: flex;
    flex: 0 0 auto;
    min-width: max-content;
    min-height: 2.5rem;
    align-items: center;
    gap: 0.55rem;
    padding: 0.55rem 0.7rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    background: transparent;
    border: var(--md-border-width) solid transparent;
    border-radius: var(--md-border-radius);
    cursor: pointer;
    font-size: 0.74rem;
    text-align: left;
    white-space: nowrap;
}
.image-library-nav-item:hover {
    color: var(--md-on-surface);
    background: var(--md-surface-hover);
}
.image-library-nav-item--active {
    color: var(--md-on-primary-container);
    background: var(--md-primary-container);
    border-color: var(--md-outline-variant);
}
.image-library-summary {
    display: none;
}
.image-library-toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    padding: 0.7rem;
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
}
.image-library-results-meta {
    display: flex;
    gap: 0.35rem;
    padding: 0.65rem 0.15rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.68rem;
    opacity: 0.72;
}
.image-library-empty {
    display: flex;
    min-height: 14rem;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    background: var(--md-surface);
    border: var(--md-border-width) dashed var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    text-align: center;
}
.image-library-error {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
    padding: 0.6rem 0.7rem;
    color: var(--md-on-error-container, var(--md-on-surface));
    background: var(--md-error-container, var(--md-surface));
    border: var(--md-border-width) solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    font-size: 0.72rem;
}
.image-library-empty span {
    font-size: 0.72rem;
    opacity: 0.7;
}
@media (min-width: 760px) {
    .image-library-page {
        padding: 1.5rem 1.75rem;
    }
    .image-library-shell {
        grid-template-columns: 10.5rem minmax(0, 1fr);
        align-items: start;
    }
    .image-library-nav {
        position: sticky;
        top: 0;
        flex-direction: column;
        overflow: visible;
        padding: 0.65rem;
        background: var(--md-surface);
        border: var(--md-border-width) solid var(--md-border-color);
        border-radius: var(--md-border-radius);
    }
    .image-library-nav-item {
        width: 100%;
        min-width: 0;
    }
    .image-library-summary {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
        margin-top: 0.4rem;
        padding: 0.8rem 0.7rem 0.2rem;
        border-top: var(--md-border-width-subtle, var(--md-border-width, 1px)) solid var(--md-outline-variant);
    }
    .image-library-summary strong {
        font-size: 0.875rem;
    }
}
</style>
