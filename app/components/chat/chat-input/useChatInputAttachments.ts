import { policyNumber } from '../../../../shared/config/operator-policy';
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import {
    getActiveWorkspaceId,
    getDb,
    getWorkspaceGeneration,
    subscribeActiveWorkspaceDb,
} from '~/db/client';
import { useDropZone, useFileDialog } from '@vueuse/core';
import { useToast } from '#imports';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import { err, reportError } from '~/utils/errors';
import { disclosureMotionDuration } from '~/utils/motion';
import {
    getMaxFileBytes,
    validateFile,
    classifyKind,
    persistAttachment,
    loadStoredAttachment,
} from '~/components/chat/file-upload-utils';
import type { LargeTextBlock, UploadedImage } from './types';
import type { AttachmentIntakeOwner, StoredAttachment, StoredAttachmentSource } from '../file-upload-utils';
import { primeSentAttachmentThumbnails } from '~/composables/chat/useMessageThumbnails';

import { clipboardDraft, makePreviewUrl, releaseAttachment } from './attachment-preview';
export { releaseAttachment } from './attachment-preview';

const MEDIA_ACCEPT = 'image/*,video/mp4,video/webm,application/pdf,audio/wav,audio/x-wav,audio/mpeg,.wav,.mp3';
const LARGE_TEXT_WORD_THRESHOLD = policyNumber('workspaceDefaults.composer.largePasteThresholdWords', 600);

// Revoke a removed preview only after its thumbnail has faded out; a fallback
// covers leaves that never report back (hidden composer, interrupted motion).
const DEFERRED_RELEASE_SLACK_MS = 500;

interface UseChatInputAttachmentsOptions {
    maxFiles: number;
    onImageAdd: (attachment: UploadedImage) => void;
    onImageRemove: (index: number) => void;
    onTextFile?: (file: File, owner: AttachmentIntakeOwner) => Promise<void>;
    /** Private conversations supply an in-memory destination for drops. */
    privateIntake?: () => ((files: File[]) => Promise<void>) | undefined;
    ownerKey?: () => string | undefined;
}

export function useChatInputAttachments(
    options: UseChatInputAttachmentsOptions
) {
    const toast = useToast();
    const attachments = ref<UploadedImage[]>([]);
    const uploadedImages = computed(() => attachments.value);
    const largeTextBlocks = ref<LargeTextBlock[]>([]);
    const dropZoneRef = ref<HTMLElement | null>(null);
    const isDragging = ref(false);

    let disposed = false;
    let intakeController = new AbortController();
    const pendingTextImports = ref(0);
    const pendingProgrammaticFiles = ref(0);
    const pendingImports = computed(() => pendingTextImports.value + pendingProgrammaticFiles.value);
    const attachmentControllers = new WeakMap<UploadedImage, AbortController>();
    function invalidateIntake() {
        intakeController.abort();
        pendingTextImports.value = 0;
        pendingProgrammaticFiles.value = 0;
        intakeController = new AbortController();
    }
    // Removed thumbnails keep their image while they fade out, so their blob
    // URLs are revoked after the leave (releaseLeftPreviews), on a fallback
    // timer, or at once on disposal and workspace changes.
    const deferredReleases = new Set<UploadedImage>();
    let deferredReleaseTimer: ReturnType<typeof setTimeout> | undefined;
    function releaseLeftPreviews() {
        if (deferredReleaseTimer !== undefined) clearTimeout(deferredReleaseTimer);
        deferredReleaseTimer = undefined;
        for (const attachment of deferredReleases) releaseAttachment(attachment);
        deferredReleases.clear();
    }
    function releaseAfterLeave(attachment: UploadedImage) {
        if (disposed || !attachment.url.startsWith('blob:')) {
            releaseAttachment(attachment);
            return;
        }
        deferredReleases.add(attachment);
        if (deferredReleaseTimer !== undefined) clearTimeout(deferredReleaseTimer);
        deferredReleaseTimer = setTimeout(
            releaseLeftPreviews,
            disclosureMotionDuration() + DEFERRED_RELEASE_SLACK_MS
        );
    }
    function dispose() {
        disposed = true;
        invalidateIntake();
        releaseLeftPreviews();
    }
    const unsubscribeWorkspace = subscribeActiveWorkspaceDb(() => {
        invalidateIntake();
        releaseLeftPreviews();
    });
    if (options.ownerKey)
        watch(options.ownerKey, invalidateIntake, { flush: 'sync' });
    onScopeDispose(() => {
        dispose();
        unsubscribeWorkspace();
    });

    function captureIntake(): AttachmentIntakeOwner {
        const db = getDb();
        const generation = getWorkspaceGeneration();
        const workspaceId = getActiveWorkspaceId();
        const ownerKey = options.ownerKey?.();
        const userId = getLocalWorkspaceSession()?.user?.id ?? null;
        const signal = intakeController.signal;
        return {
            signal,
            assertCurrent() {
                signal.throwIfAborted();
                if (
                    disposed ||
                    db !== getDb() ||
                    generation !== getWorkspaceGeneration() ||
                    workspaceId !== getActiveWorkspaceId() ||
                    userId !== (getLocalWorkspaceSession()?.user?.id ?? null) ||
                    ownerKey !== options.ownerKey?.()
                ) {
                    throw new DOMException(
                        'Attachment intake owner changed',
                        'AbortError'
                    );
                }
            },
        };
    }

    function warnIfAttachmentLimitReached() {
        const full = attachments.value.length + pendingImports.value +
            largeTextBlocks.value.filter(block => block.fileId).length >= options.maxFiles;
        if (full) {
            toast.add({
                title: 'Attachment limit reached',
                description: `Maximum ${options.maxFiles} files per message.`,
                color: 'warning',
            });
        }
        return full;
    }

    async function processAttachment(
        file: File,
        name?: string,
        owner = captureIntake(),
        stored?: StoredAttachment,
        enqueue: (run: () => Promise<void>, ordered?: boolean) => Promise<void> = run => run()
    ) {
        try {
            owner.assertCurrent();
        } catch {
            return;
        }
        if (warnIfAttachmentLimitReached()) return;
        const mime = file.type || '';
        if (
            options.onTextFile &&
            !mime.startsWith('image/') &&
            mime !== 'application/pdf' &&
            /\.(txt|md|csv)$/iu.test(file.name)
        ) {
            pendingTextImports.value++;
            try {
                if (file.size > getMaxFileBytes())
                    throw err('ERR_FILE_TOO_LARGE', 'File exceeds the configured upload limit.', { source: 'storage' });
                const importText = options.onTextFile;
                await enqueue(async () => {
                    owner.assertCurrent();
                    await importText(file, owner);
                }, true);
            } catch (error) {
                if (owner.signal.aborted) return;
                reportError(error, {
                    code: 'ERR_FILE_PERSIST',
                    toast: true,
                    tags: { domain: 'files', stage: 'text-upload' },
                });
            } finally {
                if (!owner.signal.aborted) pendingTextImports.value--;
            }
            return;
        }
        const validation = validateFile(file);
        if (!validation.ok) {
            toast.add({
                title: 'Attachment not accepted',
                description: validation.message,
                color: 'warning',
            });
            return;
        }

        // Persistence completes after the initial draft capture; its ready/error
        // updates must reach the same reactive object watched by the composer.
        const attachment = reactive<UploadedImage>({
            file,
            url: makePreviewUrl(file),
            name: name || file.name || `pasted-${Date.now()}.${mime.split('/')[1]}`,
            status: 'pending',
            mime,
            kind: validation.kind,
        });

        const controller = new AbortController();
        attachmentControllers.set(attachment, controller);
        // The draft retains this object even after disposal. Settle it immediately,
        // including when persistence is still waiting to start.
        const cancelPending = () => {
            if (attachment.status !== 'pending') return;
            attachment.error = 'Upload cancelled. Remove this file and attach it again.';
            attachment.status = 'error';
        };
        controller.signal.addEventListener('abort', cancelPending, { once: true });
        const abort = () => controller.abort();
        owner.signal.addEventListener('abort', abort, { once: true });
        const attachmentOwner: AttachmentIntakeOwner = {
            signal: controller.signal,
            assertCurrent() {
                controller.signal.throwIfAborted();
                owner.assertCurrent();
            },
        };
        try {
            attachments.value.push(attachment);
            options.onImageAdd(attachment);
            await enqueue(async () => {
                attachmentOwner.assertCurrent();
                await persistAttachment(attachment, attachmentOwner, stored);
            });
            attachmentOwner.assertCurrent();
            if (attachment.status === 'ready' && attachment.kind === 'image') {
                primeSentAttachmentThumbnails([attachment]);
            }
            return attachment;
        } catch (error) {
            cancelPending();
            if (!controller.signal.aborted) throw error;
        } finally {
            owner.signal.removeEventListener('abort', abort);
            controller.signal.removeEventListener('abort', cancelPending);
        }
    }

    async function processProgrammaticAttachment(
        source: { file: File } | { reference: StoredAttachmentSource },
        ready: () => Promise<boolean>
    ) {
        const owner = captureIntake();
        if (warnIfAttachmentLimitReached()) return;
        // Resolve the original in parallel with draft loading. Do not insert
        // a placeholder or start a write until the originating draft is ready.
        pendingProgrammaticFiles.value++;
        let stored: StoredAttachment | undefined;
        let file: File;
        try {
            if ('file' in source) file = source.file;
            else {
                stored = await loadStoredAttachment(source.reference, owner);
                file = stored.file;
            }
            if (!await ready()) return;
            owner.assertCurrent();
        } finally {
            if (!owner.signal.aborted) pendingProgrammaticFiles.value--;
        }
        return processAttachment(file, stored?.meta.name, owner, stored);
    }

    async function processFiles(files: FileList | File[] | null) {
        if (!files) return;
        // The dialog resets its input immediately after this call. FileList
        // is live, so capture every selected file before the first await.
        const selected = Array.from(files);
        const owner = captureIntake();
        // Reserve every placeholder synchronously. Keep at most three writes in flight.
        const lanes = Array.from({ length: 3 }, () => Promise.resolve());
        const pending: Promise<unknown>[] = [];
        let index = 0;
        for (const file of selected) {
            try {
                owner.assertCurrent();
            } catch {
                break;
            }
            if (warnIfAttachmentLimitReached()) break;
            pending.push(processAttachment(file, undefined, owner, undefined, (run, ordered) => {
                // Keep text thumbnails in selection order.
                const lane = ordered ? 0 : index++ % lanes.length;
                const next = lanes[lane]!.then(run);
                lanes[lane] = next.catch(() => {});
                return next;
            }));
        }
        await Promise.all(pending);
    }

    function removeImage(index: number) {
        const [removed] = attachments.value.splice(index, 1);
        if (removed) {
            attachmentControllers.get(removed)?.abort();
            releaseAfterLeave(removed);
        }
        options.onImageRemove(index);
    }

    function removeTextBlock(index: number) {
        largeTextBlocks.value.splice(index, 1);
    }

    function clearAll() {
        invalidateIntake();
        attachments.value.forEach(releaseAfterLeave);
        attachments.value = [];
        largeTextBlocks.value = [];
    }

    function releaseAll() {
        invalidateIntake();
        releaseLeftPreviews();
        attachments.value.forEach(releaseAttachment);
    }

    /** Transfer ownership between tab drafts without revoking live blob URLs. */
    function replaceDraft(
        nextAttachments: UploadedImage[],
        nextLargeTextBlocks: LargeTextBlock[]
    ) {
        invalidateIntake();
        attachments.value = nextAttachments;
        largeTextBlocks.value = nextLargeTextBlocks;
    }

    async function handlePaste(event: ClipboardEvent) {
        const { items, block } = clipboardDraft(event, LARGE_TEXT_WORD_THRESHOLD);
        const files = items.flatMap(({ file, type }) =>
            file && classifyKind(type || file.type) ? [file] : []);
        if (files.length) {
            event.preventDefault();
            // Reserve the entire paste before an upload can yield to Send.
            await processFiles(files);
            return;
        }
        if (!block) return;
        event.preventDefault();
        event.stopPropagation();
        largeTextBlocks.value.push(block);

        // preventDefault tells the editor's handlePaste prop to skip insertion,
        // so mentions, formatting and selection stay intact without restoration.
    }

    const {
        files: selectedFiles,
        open: openFileDialog,
        reset: resetFileDialog,
    } = useFileDialog({
        accept: options.onTextFile ? MEDIA_ACCEPT + ',.txt,.md,.csv' : MEDIA_ACCEPT,
        multiple: true,
    });

    watch(selectedFiles, (files) => {
        if (!files) return;
        processFiles(files);
        resetFileDialog();
    });

    const { isOverDropZone } = useDropZone(dropZoneRef, {
        onDrop(files) {
            if (!files?.length) return;
            const intake = options.privateIntake?.() ?? processFiles;
            void intake(files);
        },
        checkValidity(items) {
            // Finder may withhold the MIME type during a drag. Agent intake checks the actual files on drop.
            if (options.privateIntake?.() || options.onTextFile) return Array.from(items).some(item => item.kind === 'file');
            return Array.from(items).some(({ type }) => type.startsWith('image/') ||
                type === 'application/pdf' || type.startsWith('audio/') || type.startsWith('video/') || type === 'Files');
        },
    });

    watch(
        isOverDropZone,
        (value) => {
            isDragging.value = value;
        },
        { immediate: true }
    );

    return {
        pendingTextImports,
        pendingImports,
        attachments,
        uploadedImages,
        largeTextBlocks,
        dropZoneRef,
        isDragging,
        processAttachment,
        processFiles,
        processProgrammaticAttachment,
        removeImage,
        removeTextBlock,
        clearAll,
        releaseAll,
        releaseLeftPreviews,
        dispose,
        replaceDraft,
        handlePaste,
        openFileDialog,
    };
}
