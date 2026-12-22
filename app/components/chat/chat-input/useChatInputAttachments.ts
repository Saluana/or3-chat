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

const LARGE_TEXT_WORD_THRESHOLD = policyNumber('workspaceDefaults.composer.largePasteThresholdWords', 600);

function makeId() {
    return Math.random().toString(36).slice(2, 9);
}

function makePreviewUrl(file: File): string {
    try {
        return URL.createObjectURL(file);
    } catch {
        return '';
    }
}

export function releaseAttachment(attachment: UploadedImage) {
    try {
        if (attachment.url && attachment.url.startsWith('blob:')) {
            URL.revokeObjectURL(attachment.url);
        }
    } catch {
        // noop
    }
}

// Revoke a removed preview only after its thumbnail has faded out; a fallback
// covers leaves that never report back (hidden composer, interrupted motion).
const DEFERRED_RELEASE_SLACK_MS = 500;

interface UseChatInputAttachmentsOptions {
    maxFiles: number;
    onImageAdd: (attachment: UploadedImage) => void;
    onImageRemove: (index: number) => void;
    onTextFile?: (file: File, owner: AttachmentIntakeOwner) => Promise<void>;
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
    const attachmentControllers = new WeakMap<UploadedImage, AbortController>();
    function invalidateIntake() {
        intakeController.abort();
        pendingTextImports.value = 0;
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

        if (attachments.value.length >= options.maxFiles) {
            toast.add({
                title: 'Attachment limit reached',
                description: `Maximum ${options.maxFiles} files per message.`,
                color: 'warning',
            });
            return;
        }

        // Persistence completes after the initial draft capture; its ready/error
        // updates must reach the same reactive object watched by the composer.
        const attachment = reactive<UploadedImage>({
            file,
            url: makePreviewUrl(file),
            name: name || file.name,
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

    async function processStoredAttachment(reference: StoredAttachmentSource) {
        const owner = captureIntake();
        const stored = await loadStoredAttachment(reference, owner);
        owner.assertCurrent();
        return processAttachment(stored.file, stored.meta.name, owner, stored);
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
            if (attachments.value.length >= options.maxFiles) {
                toast.add({
                    title: 'Attachment limit reached',
                    description: `Maximum ${options.maxFiles} files per message.`,
                    color: 'warning',
                });
                break;
            }
            pending.push(processAttachment(file, undefined, owner, undefined, (run, ordered) => {
                // Text references modify the same editor. Keep their selection order.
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
        const cd = event.clipboardData;
        if (!cd) return;

        const text = cd.getData('text/plain');
        const clipboardItems = Array.from(cd.items, (item) => ({
            type: item.type,
            file: item.getAsFile(),
        }));
        // Prefer editable text over a rendered picture of it. A file copied
        // from a file manager also carries its name as text, which is a label.
        const names = new Set(
            clipboardItems.map((item) => item.file?.name.normalize())
        );
        const onlyNames = text
            .split(/[\r\n]+/)
            .every((line) => !line.trim() || names.has(line.trim().normalize()));
        const items = onlyNames ? clipboardItems : [];
        const owner = captureIntake();
        let handled = false;
        for (let i = 0; i < items.length; i++) {
            try {
                owner.assertCurrent();
            } catch {
                return;
            }
            const it = items[i];
            if (!it) continue;
            const mime = it.type || '';
            if (classifyKind(mime)) {
                event.preventDefault();
                handled = true;
                const file = it.file;
                if (!file) continue;
                await processAttachment(
                    file,
                    file.name ||
                        `pasted-${Date.now()}.${mime.split('/')[1]}`,
                    owner
                );
            }
        }
        if (handled) return;

        if (!text) return;

        const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
        if (wordCount < LARGE_TEXT_WORD_THRESHOLD) return;

        event.preventDefault();
        event.stopPropagation();

        const previewFull = text.slice(0, 800).trim();
        const preview =
            previewFull.split(/\s+/).slice(0, 12).join(' ') +
            (wordCount > 12 ? '…' : '');

        largeTextBlocks.value.push({
            id: makeId(),
            text,
            wordCount,
            preview,
            previewFull,
        });

        // preventDefault tells the editor's handlePaste prop to skip insertion,
        // so mentions, formatting and selection stay intact without restoration.
    }

    const {
        files: selectedFiles,
        open: openFileDialog,
        reset: resetFileDialog,
    } = useFileDialog({
        accept: options.onTextFile
            ? 'image/*,video/mp4,video/webm,application/pdf,audio/wav,audio/x-wav,audio/mpeg,.wav,.mp3,.txt,.md,.csv'
            : 'image/*,video/mp4,video/webm,application/pdf,audio/wav,audio/x-wav,audio/mpeg,.wav,.mp3',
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
            void processFiles(files);
        },
        dataTypes: (types) =>
            types.some(
                (type) =>
                    type.startsWith('image/') ||
                    type === 'application/pdf' || type.startsWith('audio/') || type.startsWith('video/') ||
                    type === 'Files'
            ),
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
        attachments,
        uploadedImages,
        largeTextBlocks,
        dropZoneRef,
        isDragging,
        processAttachment,
        processFiles,
        processStoredAttachment,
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
