<template>
    <div
        :id="`message-attachments-gallery-root-${idPrefix}`"
        v-if="hashes.length"
        class="mt-3"
    >
        <div
            class="message-attachments-gallery-grid grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2"
        >
            <div
                v-for="(h, index) in hashes"
                :key="`${h}-${index}`"
                :id="`${idPrefix}-attachment-item-${index}`"
                :class="[
                    'message-attachment-item relative aspect-square overflow-hidden flex items-center justify-center bg-[var(--md-surface-container-lowest)]',
                    attachmentItemProps?.class || '',
                ]"
                :data-theme-target="attachmentItemProps?.['data-theme-target']"
                :data-theme-matches="
                    attachmentItemProps?.['data-theme-matches']
                "
            >
                <!-- PDF Placeholder if mime/kind indicates pdf -->
                <template v-if="meta[h]?.kind === 'pdf'">
                    <div
                        class="message-attachment-pdf-placeholder w-full h-full flex flex-col items-center justify-center gap-1 bg-[var(--md-surface-container-low)] text-center p-1"
                    >
                        <span
                            class="message-attachment-pdf-label text-[10px] font-semibold tracking-wide uppercase bg-(--md-inverse-surface) text-(--md-inverse-on-surface) px-1 py-0.5 rounded"
                            >PDF</span
                        >
                        <span
                            class="message-attachment-pdf-name text-[9px] leading-snug line-clamp-3 break-words px-1"
                            :title="fileName(h, index) || h.slice(0, 8)"
                            >{{ fileName(h, index) || 'document.pdf' }}</span
                        >
                        <button
                            type="button"
                            class="message-attachment-file-download text-[10px] underline"
                            :disabled="downloading[h] === true"
                            @click="downloadAttachment(h, index)"
                        >
                            {{ downloading[h] ? 'Downloading…' : 'Download' }}
                        </button>
                    </div>
                </template>
                <template v-else-if="meta[h]?.kind === 'file'">
                    <div
                        class="message-attachment-file-placeholder w-full h-full flex flex-col items-center justify-center gap-2 bg-[var(--md-surface-container-low)] text-center p-2"
                    >
                        <span
                            class="message-attachment-file-label text-[10px] font-semibold tracking-wide uppercase"
                            >FILE</span
                        >
                        <span
                            class="message-attachment-file-name text-[9px] leading-snug line-clamp-3 break-words px-1"
                            :title="fileName(h, index) || h.slice(0, 8)"
                            >{{ fileName(h, index) || 'Attachment' }}</span
                        >
                        <button
                            type="button"
                            class="message-attachment-file-download text-[10px] underline"
                            :disabled="downloading[h] === true"
                            @click="downloadAttachment(h, index)"
                        >
                            {{ downloading[h] ? 'Downloading…' : 'Download' }}
                        </button>
                    </div>
                </template>
                <template
                    v-else-if="
                        meta[h]?.kind === 'image' &&
                        thumbs[h]?.status === 'ready'
                    "
                >
                    <div class="flex flex-col items-center w-full h-full">
                        <img
                            :id="`${idPrefix}-attachment-image-${index}`"
                            :src="thumbs[h].url"
                            :data-file-hash="h"
                            :width="thumbs[h].width"
                            :height="thumbs[h].height"
                            :style="
                                thumbs[h].width && thumbs[h].height
                                    ? {
                                          aspectRatio: `${thumbs[h].width} / ${thumbs[h].height}`,
                                      }
                                    : undefined
                            "
                            :alt="fileName(h, index) || 'file ' + h.slice(0, 8)"
                            class="message-attachment-image object-contain w-full min-h-0 flex-1"
                            draggable="false"
                        />
                        <button
                            type="button"
                            class="shrink-0 underline underline-offset-2 px-1 py-1.5 text-xs font-medium"
                            :disabled="downloading[h]"
                            @click.stop="downloadAttachment(h, index)"
                        >
                            {{ downloading[h] ? 'Downloading…' : 'Download original' }}
                        </button>
                    </div>
                </template>
                <template v-else-if="thumbs[h]?.status === 'error'">
                    <div
                        :id="`${idPrefix}-attachment-error-${index}`"
                        class="message-attachment-error text-[10px] text-center px-1 text-error"
                    >
                        failed
                    </div>
                </template>
                <template v-else>
                    <div
                        :id="`${idPrefix}-attachment-loading-${index}`"
                        class="message-attachment-loading or3-loading-delay animate-pulse text-[10px] opacity-70"
                    >
                        loading
                    </div>
                </template>
            </div>
        </div>
        <button
            :id="`btn-collapse-attachments-${idPrefix}`"
            v-bind="collapseButtonProps"
            :class="[
                'btn-collapse-attachments col-span-full mt-1 justify-self-start text-xs underline text-[var(--md-primary)]',
                collapseButtonProps?.class ?? '',
            ]"
            type="button"
            @click="$emit('collapse')"
            aria-label="Hide attachments"
        >
            Hide attachments
        </button>
    </div>
</template>

<script setup lang="ts">
import { imagePreview } from '~/utils/files/image-previews';
import { readImageOriginal } from '~/utils/files/image-originals';
import { reactive, watch, onBeforeUnmount, useId } from 'vue';
import { useToast } from '#imports';
import { getFileBlob, getFileMeta } from '~/db/files';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import type { FileMeta } from '../../../types/chat-internal';
import {
    useThumbnailUrlCache,
    type ThumbState,
} from '~/composables/core/useThumbnailUrlCache';
import { getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { isSupportedRasterMimeType } from '~~/shared/files/file-kind';
import { knownAttachmentMeta, rememberAttachmentMeta } from '~/composables/chat/useMessageThumbnails';

const idPrefix = useId();

type LocalThumbState = ThumbState | { status: 'loading' };

const props = defineProps<{ hashes: string[]; names?: (string | undefined)[] }>();
defineEmits<{ (e: 'collapse'): void }>();

const collapseButtonProps = useThemeOverrides({
    component: 'button',
    context: 'message',
    identifier: 'message.collapse-attachments',
    isNuxtUI: false,
});

const attachmentItemProps = useThemeOverrides({
    component: 'div',
    context: 'message',
    identifier: 'message.attachment-item',
    isNuxtUI: false,
});

// Shared object URL cache across chat surfaces
const cacheKey = (hash: string) => `attachment-grid:${hash}`;
const thumbUrlCache = useThumbnailUrlCache({ graceMs: 30000 });

const thumbs = reactive<Record<string, LocalThumbState>>({});
const meta = reactive<Record<string, FileMeta>>({});
const fileNames = reactive<Record<string, string>>({});
const downloading = reactive<Record<string, boolean>>({});
const toast = useToast();

async function ensure(h: string, owner: object) {
    const generation = getWorkspaceGeneration();
    const current = () => isComponentActive && generation === getWorkspaceGeneration() && currentHashes.get(h) === owner;
    // Always re-read: a warm start (seedFromKnownMeta) is only provisional.
    const m = await getFileMeta(h).catch(() => undefined);
    if (!current()) return;
    rememberAttachmentMeta(h, m);
    if (m) {
        meta[h] = m;
        if (m.name) fileNames[h] = m.name;
    } else {
        delete meta[h];
    }
    if (
        !m || m.deleted ||
        m.kind !== 'image' ||
        !isSupportedRasterMimeType(m.mime_type)
    ) {
        thumbs[h] = { status: 'error' };
        return;
    }

    if (thumbs[h] && thumbs[h].status === 'ready') return;
    const cached = thumbUrlCache.get(cacheKey(h));
    if (cached) {
        thumbs[h] = cached;
        return;
    }

    thumbs[h] = { status: 'loading' };
    const state = await thumbUrlCache.ensure(cacheKey(h), async (cacheCurrent, signal) => {
        thumbUrlCache.setIntrinsicSize(cacheKey(h), m.width, m.height);
        let original: Blob | undefined;
        const preview = await imagePreview(h, 480, () => getFileBlob(h), {
            current: cacheCurrent, signal, onOriginal: blob => { original = blob; },
        });
        return preview && original && original !== preview ? { preview, original } : preview;
    });
    if (!current()) return;
    if (state) {
        thumbs[h] = state;
    } else {
        thumbs[h] = { status: 'error' };
    }
}

/** Paint what this workspace generation already validated; ensure() re-checks it. */
function seedFromKnownMeta(h: string) {
    const known = knownAttachmentMeta(h);
    if (!known) return;
    meta[h] = known;
    if (known.name) fileNames[h] = known.name;
    if (known.deleted || known.kind !== 'image' || !isSupportedRasterMimeType(known.mime_type)) return;
    const cached = thumbUrlCache.get(cacheKey(h));
    if (cached) thumbs[h] = cached;
}

function fileName(hash: string, index: number): string | undefined {
    return props.names?.[index] ?? fileNames[hash];
}

async function downloadAttachment(hash: string, index: number): Promise<void> {
    if (downloading[hash]) return;
    downloading[hash] = true;
    const generation = getWorkspaceGeneration();
    try {
        const blob = await readImageOriginal(hash, () => getFileBlob(hash));
        if (!isComponentActive || generation !== getWorkspaceGeneration()) return;
        if (!blob) throw new Error('This file is not on this device yet. Try again once sync finishes.');
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName(hash, index) || 'attachment';
        anchor.click();
        // Some browsers read the blob after click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
        if (isComponentActive && generation === getWorkspaceGeneration()) {
            toast.add({ title: 'Download failed', description: error instanceof Error ? error.message : String(error), color: 'error' });
        }
    } finally {
        if (generation === getWorkspaceGeneration()) delete downloading[hash];
    }
}

// Track current hashes and manage ref counting/object URL cleanup
const currentHashes = new Map<string, object>();
let isComponentActive = true;

function syncHashes(list: string[]) {
    const next = new Set(list);
    for (const h of currentHashes.keys()) {
        if (!next.has(h)) {
            currentHashes.delete(h);
            thumbUrlCache.release(cacheKey(h));
            delete thumbs[h];
            delete meta[h];
            delete fileNames[h];
        }
    }
    for (const h of next) {
        if (!currentHashes.has(h)) {
            const owner = {};
            currentHashes.set(h, owner);
            thumbUrlCache.retain(cacheKey(h));
            seedFromKnownMeta(h);
            void ensure(h, owner);
        }
    }
}
watch(() => props.hashes, syncHashes, { immediate: true });

const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    for (const record of [thumbs, meta, fileNames, downloading]) {
        for (const key of Object.keys(record)) delete record[key];
    }
    currentHashes.clear();
    void syncHashes(props.hashes);
});

onBeforeUnmount(() => {
    stopWorkspace();
    isComponentActive = false;
    for (const h of currentHashes.keys()) {
        thumbUrlCache.release(cacheKey(h));
        delete thumbs[h];
    }
    currentHashes.clear();
});
defineExpose({ thumbs });
</script>

<style scoped></style>
