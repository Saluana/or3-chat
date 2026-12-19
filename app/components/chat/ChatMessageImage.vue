<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch, useAttrs, type Ref } from 'vue';
import type { FileMeta } from '~/db/schema';
import { getFileMeta } from '~/db/files';
import { reportError } from '~/utils/errors';
import { useImageFileActions } from '~/pages/images/image-file-actions';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '#imports';
import { getWorkspaceGeneration } from '~/db/client';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
import { subscribeFileInvalidation } from '~/db/file-cache-invalidation';
import { knownAttachmentMeta, rememberAttachmentMeta } from '~/composables/chat/useMessageThumbnails';

// Markdown `img` renderer for chat messages. Stored images arrive as
// `![file-hash:<hash>](placeholder)` and ChatMessage hydrates their src.
defineOptions({ inheritAttrs: false });

// Fetched on hover/focus too, so opening never waits on the viewer's chunk.
let imageViewerModule: Promise<typeof import('~/pages/images/ImageViewer.vue')> | undefined;
function loadImageViewer() {
    imageViewerModule ??= import('~/pages/images/ImageViewer.vue').catch((error: unknown) => {
        imageViewerModule = undefined;
        throw error;
    });
    return imageViewerModule;
}
const ImageViewer = defineAsyncComponent(loadImageViewer);
function prefetchImageViewer() {
    loadImageViewer().catch(() => {
        // Opening retries the load.
    });
}

const attrs = useAttrs();
const iconCopy = useIcon('image.copy');
const iconDownload = useIcon('image.download');
const { download, copy } = useImageFileActions();

const hash = computed(() => {
    const alt = attrs.alt;
    return typeof alt === 'string' && alt.startsWith('file-hash:')
        ? alt.slice('file-hash:'.length)
        : null;
});
const viewerMeta = ref<FileMeta | null>(null);
const viewerOpen = ref(false);

let openRevision = 0;
function resetViewer() {
    openRevision++;
    viewerOpen.value = false;
    viewerMeta.value = null;
}
watch(hash, resetViewer, { flush: 'sync' });
const stopReset = subscribePrivateCacheReset(resetViewer);
const stopFiles = typeof window === 'undefined' ? undefined : subscribeFileInvalidation((_db, hashes) => {
    if (hash.value && hashes.has(hash.value)) resetViewer();
});
onBeforeUnmount(() => {
    openRevision++;
    stopFiles?.();
    stopReset();
});

async function withMeta(action: (meta: FileMeta) => unknown) {
    if (!hash.value) return;
    const target = hash.value;
    const revision = openRevision;
    const meta = await getFileMeta(target);
    if (revision !== openRevision || hash.value !== target) return;
    if (meta && !meta.deleted) return action(meta);
    reportError(new Error('file meta missing'), {
        code: 'ERR_DB_READ_FAILED',
        message: "Couldn't find this image.",
        tags: { domain: 'images', action: 'chat-image', hash: hash.value },
    });
}

function reportMissingMeta(target: string) {
    reportError(new Error('file meta missing'), {
        code: 'ERR_DB_READ_FAILED',
        message: "Couldn't find this image.",
        tags: { domain: 'images', action: 'chat-image', hash: target },
    });
}
/**
 * Open at once with metadata this workspace generation already validated
 * (this image's last opening, or its message thumbnail), then refresh the
 * remaining fields in place. Unknown images still wait for their metadata.
 */
function openViewer() {
    const target = hash.value;
    if (!target) return;
    const revision = ++openRevision;
    const generation = getWorkspaceGeneration();
    // The shared memo owns invalidation. A closed viewer may still hold old props.
    const known = knownAttachmentMeta(target);
    if (known) {
        viewerMeta.value = known;
        viewerOpen.value = true;
    }
    const current = () => revision === openRevision && hash.value === target
        && generation === getWorkspaceGeneration();
    getFileMeta(target).then((meta) => {
        if (!current()) return;
        rememberAttachmentMeta(target, meta);
        if (meta && !meta.deleted) {
            viewerMeta.value = meta;
            if (!known) viewerOpen.value = true;
            return;
        }
        resetViewer();
        reportMissingMeta(target);
    }, (error: unknown) => {
        if (!current() || known) return;
        reportError(error, {
            code: 'ERR_DB_READ_FAILED',
            message: "Couldn't find this image.",
            tags: { domain: 'images', action: 'chat-image', hash: target },
        });
    });
}

function actionButtonProps(identifier: string, icon: Readonly<Ref<string>>) {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'chat',
        identifier,
        isNuxtUI: true,
    });
    return computed(() => ({
        size: 'sm' as const,
        variant: 'solid' as const,
        color: 'neutral' as const,
        square: true as const,
        class: 'flex items-center justify-center',
        icon: icon.value,
        ...overrides.value,
    }));
}

const copyButtonProps = actionButtonProps('chat.image.copy', iconCopy);
const downloadButtonProps = actionButtonProps('chat.image.download', iconDownload);
</script>

<template>
    <img v-if="!hash" v-bind="attrs" />
    <span v-else class="group relative inline-block max-w-full align-top">
        <button
            type="button"
            class="block max-w-full cursor-zoom-in focus-visible:outline focus-visible:outline-offset-2 focus-visible:outline-(--md-primary)"
            aria-label="Open image preview"
            @pointerenter="prefetchImageViewer"
            @focus="prefetchImageViewer"
            @click="openViewer"
        >
            <img v-bind="attrs" class="m-0!" />
        </button>
        <span
            class="pointer-events-none absolute top-2 right-2 flex gap-1.5 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100"
        >
            <UButton
                v-bind="copyButtonProps"
                class="pointer-events-auto"
                aria-label="Copy image"
                @click.stop="withMeta(copy)"
            />
            <UButton
                v-bind="downloadButtonProps"
                class="pointer-events-auto"
                aria-label="Download image"
                @click.stop="withMeta(download)"
            />
        </span>
        <ImageViewer
            v-if="viewerMeta"
            v-model="viewerOpen"
            :meta="viewerMeta"
            hide-delete
            @download="download"
            @copy="copy"
        />
    </span>
</template>
