<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useIntersectionObserver } from '@vueuse/core';
import { previewType } from '~~/packages/agent-connector/src/contracts/reply-files';
import type { AgentMedia } from '~~/packages/agent-connector/src/contracts';
import { findDesktopBridge } from '~~/packages/agent-link/src/contract';
import { agentClientKind } from '~/composables/agents/agentTransport';
import { useAgentSession } from '~/composables/agents/useAgentSession';
import { useIcon } from '~/composables/useIcon';

const props = defineProps<{ threadId: string; file: AgentMedia; compact: boolean; load?: () => Promise<Blob> }>();
const session = props.load ? undefined : useAgentSession();
const finder = session && agentClientKind() === 'desktop' ? findDesktopBridge(window)?.finder : undefined;
const previewFailed = ref(false);
const canPreview = computed(() => finder && /^(image\/(png|jpeg|webp|gif)|application\/(pdf|json)|text\/(plain|markdown|csv)|audio\/(mpeg|wav)|video\/mp4)$/.test(props.file.mimeType));
async function quickLook() {
    const { threadId, file } = props;
    previewFailed.value = false;
    try {
        await finder?.({ threadId, mediaId: file.id, mimeType: file.mimeType });
    } catch {
        if (props.threadId === threadId && props.file.id === file.id) previewFailed.value = true;
    }
}
const container = ref<HTMLElement>();
const ImagePreviewDialog = defineAsyncComponent(() => import('~/components/chat/ImagePreviewDialog.vue'));
const viewerOpen = ref(false);
const download = ref<HTMLAnchorElement>();
const visible = ref(false);
const url = ref('');
const failed = ref(false);
const attempt = ref(0);
const media = computed(() => previewType(props.file.mimeType).split('/')[0]);
const image = computed(() => media.value === 'image');
const fileIcon = useIcon('external-agent.file');
const textIcon = useIcon('external-agent.file.text');
const pdfIcon = useIcon('external-agent.file.pdf');
const retryIcon = useIcon('ui.refresh');
const downloadIcon = useIcon('ui.download');
const icon = computed(() => /^text\/|json$/.test(props.file.mimeType) ? textIcon.value
    : props.file.mimeType === 'application/pdf' ? pdfIcon.value : fileIcon.value);
const size = computed(() => props.file.sizeBytes >= 1048576
    ? (props.file.sizeBytes / 1048576).toFixed(1) + ' MB' : Math.ceil(props.file.sizeBytes / 1024) + ' KB');

useIntersectionObserver(container, ([entry]) => {
    if (entry?.isIntersecting) visible.value = true;
}, { rootMargin: '300px' });

watch([visible, () => props.threadId, () => props.file.id, attempt], async (_, __, onCleanup) => {
    if (!visible.value) return;
    let stale = false;
    failed.value = false;
    previewFailed.value = false;
    onCleanup(() => {
        stale = true;
        viewerOpen.value = false;
        if (url.value) URL.revokeObjectURL(url.value);
        url.value = '';
    });
    try {
        const blob = props.load ? await props.load() : await session?.loadMedia(props.threadId, props.file);
        if (stale) return;
        if (blob) url.value = URL.createObjectURL(blob);
        else failed.value = true;
    } catch {
        if (!stale) failed.value = true;
    }
});
</script>

<template>
    <div ref="container" class="min-w-0 max-w-full">
        <div :class="{ 'agent-preview-frame': image, 'agent-preview-frame--compact': image && compact }">
            <button v-if="!url" type="button" class="agent-file" :disabled="!failed"
                :aria-label="(failed ? 'Retry loading ' : 'Loading ') + file.name" @click="attempt++">
                <span class="agent-file__icon"><UIcon :name="failed ? retryIcon : icon" class="size-4.5" aria-hidden="true" /></span>
                <span class="agent-file__copy">
                    <span class="agent-file__name">{{ file.name }}</span>
                    <span class="agent-file__size">{{ failed ? 'Couldn’t load. Try again' : 'Loading…' }}</span>
                </span>
            </button>
            <template v-else>
                <button v-if="image && !failed" type="button" class="agent-image" :aria-label="'Enlarge ' + file.name" :title="file.name" @click="viewerOpen = true">
                    <img :src="url" :alt="file.name" @error="failed = true" />
                </button>
                <audio v-else-if="media === 'audio' && !failed" class="max-w-full" :aria-label="file.name" controls preload="metadata" :src="url" @error="failed = true" />
                <video v-else-if="media === 'video' && !failed" class="agent-video" :aria-label="file.name" controls playsinline preload="metadata" :src="url" @error="failed = true" />
                <a v-else :href="url" :download="file.name" :aria-label="'Download ' + file.name" :title="'Download ' + file.name" class="agent-file">
                    <span class="agent-file__icon"><UIcon :name="icon" class="size-4.5" aria-hidden="true" /></span>
                    <span class="agent-file__copy">
                        <span class="agent-file__name">{{ file.name }}</span>
                        <span class="agent-file__size">{{ size }}</span>
                    </span>
                    <UIcon :name="downloadIcon" class="ms-auto size-4 shrink-0 text-(--md-on-surface-variant)" aria-hidden="true" />
                </a>
            </template>
        </div>
        <div v-if="url" class="agent-file-actions">
            <a v-if="!failed && (image || media === 'audio' || media === 'video')" ref="download"
                :href="url" :download="file.name" :aria-label="'Download ' + file.name"
                :title="'Download ' + file.name + ' (' + size + ')'" class="agent-download"
                :hidden="image && compact">
                <UIcon :name="downloadIcon" class="size-4 shrink-0" aria-hidden="true" />
                <span class="agent-file__name">{{ file.name }}</span>
            </a>
            <div v-if="canPreview" class="agent-quick-look">
                <UButton type="button" size="xs" color="neutral" variant="soft" :aria-label="'Quick Look ' + file.name"
                    @click="quickLook">Quick Look</UButton>
                <span v-if="previewFailed" role="alert" class="text-xs text-error">Preview unavailable</span>
            </div>
            <ImagePreviewDialog
                v-if="image && !failed && viewerOpen"
                v-model="viewerOpen"
                :url="url"
                :meta="{ name: file.name, mime_type: file.mimeType, size_bytes: file.sizeBytes }"
                hide-delete hide-copy
                @download="download?.click()"
            />
        </div>
    </div>
</template>

<style scoped>
.agent-file {
    display: flex;
    width: 15rem;
    max-width: 100%;
    align-items: center;
    gap: 0.625rem;
    padding: 0.5rem;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: var(--md-surface);
    color: var(--md-on-surface);
    text-align: start;
    text-decoration: none;
}
.agent-file:hover:not(:disabled) { background: var(--md-surface-hover); }
.agent-file:focus-visible, .agent-image:focus-visible, .agent-download:focus-visible { outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring); outline-offset: 2px; }
.agent-file__icon {
    display: grid;
    flex: none;
    width: 2.25rem;
    height: 2.25rem;
    place-items: center;
    border-radius: var(--md-border-radius-small);
    background: color-mix(in srgb, var(--md-on-surface) 3%, var(--md-surface));
    color: var(--md-on-surface-variant);
}
.agent-file__copy { display: flex; min-width: 0; flex-direction: column; line-height: 1.35; }
.agent-file__name { overflow: hidden; font-size: 0.8125rem; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.agent-file__size { font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-quick-look { display: flex; align-items: center; gap: 0.25rem; margin-top: 0.25rem; }
.agent-file-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.agent-download:not([hidden]) {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    max-width: min(18rem, 100%);
    min-height: 2rem;
    font-size: 0.8125rem;
    color: var(--md-on-surface-variant);
    text-decoration: none;
}
.agent-download:hover { color: var(--md-on-surface); text-decoration: underline; }
/* Attachments lack dimensions until fetched. Keep a stable frame during loading and retries. */
.agent-preview-frame {
    display: grid;
    max-width: 100%;
    width: min(32rem, 52dvh);
    aspect-ratio: 1;
    place-items: center;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}
.agent-preview-frame--compact { width: 10rem; }
.agent-preview-frame .agent-file { width: 100%; height: 100%; justify-content: center; }
.agent-preview-frame--compact .agent-file { flex-direction: column; text-align: center; }
.agent-preview-frame--compact .agent-file__copy { max-width: 100%; }
.agent-image {
    display: grid;
    width: 100%;
    height: 100%;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    overflow: hidden;
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius);
    background: color-mix(in srgb, var(--md-on-surface) 3%, var(--md-surface));
    cursor: zoom-in;
}
.agent-image img { display: block; width: 100%; height: 100%; object-fit: contain; }
.agent-video { max-width: 100%; max-height: 52dvh; border-radius: var(--md-border-radius); }
</style>
