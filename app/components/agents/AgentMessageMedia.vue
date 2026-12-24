<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { useIntersectionObserver } from '@vueuse/core';
import type { AgentMedia } from '~~/packages/agent-connector/src/contracts';
import { useAgentSession } from '~/composables/agents/useAgentSession';

const props = defineProps<{ threadId: string; file: AgentMedia; compact: boolean }>();
const session = useAgentSession();
const container = ref<HTMLElement>();
const ImagePreviewDialog = defineAsyncComponent(() => import('~/components/chat/ImagePreviewDialog.vue'));
const viewerOpen = ref(false);
const download = ref<HTMLAnchorElement>();
const visible = ref(false);
const url = ref('');
const failed = ref(false);
const attempt = ref(0);
const image = computed(() => /^image\/(png|jpeg|webp|gif)$/.test(props.file.mimeType));
const size = computed(() => props.file.sizeBytes >= 1048576
    ? (props.file.sizeBytes / 1048576).toFixed(1) + ' MB' : Math.ceil(props.file.sizeBytes / 1024) + ' KB');

useIntersectionObserver(container, ([entry]) => {
    if (entry?.isIntersecting) visible.value = true;
}, { rootMargin: '300px' });

watch([visible, () => props.threadId, () => props.file.id, attempt], async (_, __, onCleanup) => {
    if (!visible.value) return;
    let stale = false;
    failed.value = false;
    onCleanup(() => {
        stale = true;
        viewerOpen.value = false;
        if (url.value) URL.revokeObjectURL(url.value);
        url.value = '';
    });
    try {
        const blob = await session.loadMedia(props.threadId, props.file);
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
        <button v-if="!url" type="button" class="flex items-center gap-2 rounded-lg bg-current/5 px-3 py-2 text-sm"
            :disabled="!failed" @click="attempt++">
            <UIcon :name="failed ? 'i-lucide-refresh-cw' : 'i-lucide-paperclip'" class="size-4" />
            {{ failed ? 'Retry loading ' : 'Loading ' }}{{ file.name }}
        </button>
        <template v-else>
            <button v-if="image && !failed" type="button" class="block max-w-full cursor-zoom-in"
                :aria-label="'Enlarge ' + file.name" @click="viewerOpen = true">
                <img :src="url" :alt="file.name" class="block max-w-full rounded-2xl object-contain"
                    :class="compact ? 'max-h-40' : 'max-h-[min(52dvh,32rem)]'" @error="failed = true" />
            </button>
            <audio v-else-if="file.mimeType.startsWith('audio/')" class="max-w-full" controls preload="metadata" :src="url" />
            <video v-else-if="file.mimeType.startsWith('video/')" class="max-w-full max-h-[52dvh] rounded-2xl" controls playsinline preload="metadata" :src="url" />
            <a ref="download" :href="url" :download="file.name" :aria-label="'Download ' + file.name"
                class="inline-flex max-w-full items-center gap-1.5 rounded-md py-1.5 text-xs opacity-80 hover:opacity-100 hover:underline">
                <UIcon name="i-lucide-download" class="size-4 shrink-0" />
                <span class="truncate">{{ file.name }}</span><span class="shrink-0">· {{ size }}</span>
            </a>
            <ImagePreviewDialog
                v-if="image && viewerOpen"
                v-model="viewerOpen"
                :url="url"
                :meta="{ name: file.name, mime_type: file.mimeType, size_bytes: file.sizeBytes }"
                hide-delete hide-copy
                @download="download?.click()"
            />
        </template>
    </div>
</template>
