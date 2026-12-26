<script setup lang="ts">
import {
    computed,
    onMounted,
    onBeforeUnmount,
    reactive,
    shallowReactive,
    watch,
    ref,
} from 'vue';
import type { FileMeta } from '../../db/schema';
import { getFileBlob } from '../../db/files';
import { getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { liveQuery } from 'dexie';
import { reportError } from '../../utils/errors';
import { useSharedPreviewCache } from '~/composables/core/usePreviewCache';
import { useThemeOverrides } from '~/composables/useThemeResolver';
import { useIcon } from '#imports';
import { imagePreview } from '~/utils/files/image-previews';
import { isGeneratedImage } from './image-library';

const iconDownload = useIcon('image.download');
const iconCopy = useIcon('image.copy');
const iconCheck = useIcon('ui.check');
const iconPlus = useIcon('ui.plus');

const props = defineProps<{
    items: FileMeta[];
    selectionMode?: boolean;
    selectedHashes?: Set<string>;
    isDeleting?: boolean;
    trashMode?: boolean;
    /** The first page is loading; reserve the grid with placeholder tiles. */
    loading?: boolean;
}>();

// Varied ratios like a real library, so the masonry columns keep their shape
// when the first images replace the placeholders.
const placeholderRatios = ['4 / 3', '1', '3 / 4', '16 / 10', '4 / 5', '1'];

const emit = defineEmits<{
    (e: 'view', meta: FileMeta): void;
    (e: 'download', meta: FileMeta): void;
    (e: 'copy', meta: FileMeta): void;
    (e: 'rename', meta: FileMeta): void;
    (e: 'toggle-select', hash: string): void;
    (e: 'delete', meta: FileMeta): void;
}>();

type State = {
    urlByHash: Record<string, string | undefined>;
    errorByHash: Record<string, boolean | undefined>;
    /** The preview image has decoded; it fades in over the placeholder. */
    loadedByHash: Record<string, boolean | undefined>;
};

const state = reactive<State>({ urlByHash: {}, errorByHash: {}, loadedByHash: {} });
const container = ref<HTMLElement | null>(null);
let io: IntersectionObserver | null = null;
const cache = useSharedPreviewCache();
const tileKey = (hash: string) => `gallery-tile:${hash}`;
const tileHash = (key: string) => key.startsWith('gallery-tile:') ? key.slice(13) : '';
const visibleHashes = new Set<string>();
const queuedHashes = new Set<string>();
const activeHashes = shallowReactive(new Map<string, object>());
const tileOwners = new Map<string, ReturnType<NonNullable<typeof cache>['acquireTile']>>();
let disposed = false;
let backgrounded = false;
let previewEpoch = 0;
const tileEpoch = new Map<string, number>();
const waitingForSync = new Map<string, () => void>();

function cancelRetry(hash: string) {
    waitingForSync.get(hash)?.();
    waitingForSync.delete(hash);
}

function retryVisible(hash: string) {
    if (!state.errorByHash[hash] || !visibleHashes.has(hash)) return;
    cancelRetry(hash);
    clearUrlState(hash);
    queuePreview(hash);
}

function retryOnline() {
    for (const hash of visibleHashes) retryVisible(hash);
}

// A direct upload may commit before its metadata is visible to the server.
// Listen only while a failed tile is visible. A transition permits one fresh
// authorized read, never polling or treating a missing operation as success.
function retryAfterSync(meta: FileMeta) {
    if (!meta.storage_id || meta.deleted || waitingForSync.has(meta.hash)) return;
    const db = getDb();
    let wasPending = false;
    const subscription = liveQuery(() => db.pending_ops.where('[tableName+pk]')
        .equals(['file_meta', meta.hash]).count()).subscribe({
        next(count) {
            if (wasPending && !count) retryVisible(meta.hash);
            wasPending = count > 0;
        },
        error: () => cancelRetry(meta.hash),
    });
    waitingForSync.set(meta.hash, () => subscription.unsubscribe());
}

function queuePreview(hash: string) {
    if (disposed || backgrounded || !visibleHashes.has(hash)) return;
    if (!tileOwners.has(hash) && cache) tileOwners.set(hash, cache.acquireTile(tileKey(hash)));
    queuedHashes.add(hash);
    drainPreviews();
}

function drainPreviews() {
    if (disposed || backgrounded) return;
    for (const hash of queuedHashes) {
        if (activeHashes.has(hash)) continue;
        queuedHashes.delete(hash);
        const meta = props.items.find((item) => item.hash === hash);
        if (!meta || !visibleHashes.has(hash)) continue;
        const task = {};
        activeHashes.set(hash, task);
        const epoch = previewEpoch;
        const tileVersion = tileEpoch.get(hash) ?? 0;
        const current = () => !disposed && !backgrounded && visibleHashes.has(hash)
            && previewEpoch === epoch && (tileEpoch.get(hash) ?? 0) === tileVersion;
        const sharedCurrent = tileOwners.get(hash)?.current ?? current;
        void ensureUrl(meta, current, sharedCurrent).finally(() => {
            if (activeHashes.get(hash) === task) activeHashes.delete(hash);
            drainPreviews();
        });
    }
}
function detachWaiting(hash: string) {
    cancelRetry(hash);
    delete state.errorByHash[hash];
    activeHashes.delete(hash);
    const owner = tileOwners.get(hash);
    tileOwners.delete(hash);
    return owner?.release() ?? false;
}

function detachAllWaiting() {
    for (const hash of tileOwners.keys()) detachWaiting(hash);
}
let previousHashes = new Set<string>();
let idleHandle: number | null = null;
let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
let visibilityHandler: (() => void) | null = null;
const stopWorkspace = subscribeActiveWorkspaceDb(() => {
    previewEpoch++;
    detachAllWaiting();
    for (const hash of Object.keys(state.urlByHash)) clearUrlState(hash);
    for (const hash of Object.keys(state.errorByHash)) clearUrlState(hash);
    visibleHashes.clear();
    queuedHashes.clear();
    previousHashes.clear();
    io?.disconnect();
    io = null;
    cancelScheduledObserve();
    scheduleObserve();
});

function isSelected(hash: string): boolean {
    return props.selectedHashes?.has?.(hash) ?? false;
}

function clearUrlState(hash: string) {
    delete state.urlByHash[hash];
    delete state.errorByHash[hash];
    delete state.loadedByHash[hash];
}

function dropHash(hash: string) {
    clearUrlState(hash);
    visibleHashes.delete(hash);
    queuedHashes.delete(hash);
}

function pruneStaleState() {
    for (const hash of Object.keys(state.urlByHash)) {
        if (!cache?.peek(tileKey(hash))) {
            clearUrlState(hash);
        }
    }
}

async function ensureUrl(meta: FileMeta, current: () => boolean = () => true, sharedCurrent: () => boolean = current) {
    const generation = getWorkspaceGeneration();
    const isCurrent = () => generation === getWorkspaceGeneration() && sharedCurrent();
    if (!cache) return;
    if (state.errorByHash[meta.hash]) return;
    try {
        const url = await cache.ensure(
            tileKey(meta.hash),
            async () => {
                const preview = await imagePreview(meta.hash, 960, () => getFileBlob(meta.hash), {
                    current: isCurrent, trash: props.trashMode,
                });
                if (!isCurrent()) return;
                if (!preview) throw new Error('Preview unavailable');
                const url = URL.createObjectURL(preview);
                return { url, bytes: preview.size };
            },
            1
        );
        if (generation === getWorkspaceGeneration() && url && current()) {
            state.urlByHash[meta.hash] = url;
            state.errorByHash[meta.hash] = undefined;
        } else if (url && generation === getWorkspaceGeneration()
            && !visibleHashes.has(meta.hash) && cache.peek(tileKey(meta.hash)) === url) {
            releaseHash(meta.hash);
        }
    } catch (error) {
        if (generation !== getWorkspaceGeneration() || !current()) return;
        state.errorByHash[meta.hash] = true;
        retryAfterSync(meta);
        reportError(error, {
            code: 'ERR_DB_READ_FAILED',
            message: `Couldn't load preview for "${meta.name || meta.hash}".`,
            silent: true,
            tags: {
                domain: 'images',
                action: 'preview',
                hash: meta.hash,
            },
        });
    } finally {
        pruneStaleState();
    }
}

function releaseHash(hash: string) {
    if (!cache) return;
    cache.release(tileKey(hash));
}

function reloadVisiblePreviews() {
    for (const hash of visibleHashes) {
        const meta = props.items.find((m) => m.hash === hash);
        if (meta) queuePreview(hash);
    }
}

function handleVisibilityChange() {
    if (!cache || typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
        backgrounded = true;
        previewEpoch++;
        detachAllWaiting();
        queuedHashes.clear();
        // Free blob URLs while backgrounded, but keep visibleHashes so we can
        // reload the on-screen tiles when the tab becomes visible again.
        // IntersectionObserver often will not re-fire for already-visible tiles.
        const removed = cache.flushAll();
        removed.forEach((key) => { const hash = tileHash(key); if (hash) clearUrlState(hash); });
        return;
    }
    backgrounded = false;
    reloadVisiblePreviews();
    // Rebind in case the browser cleared intersection state while hidden.
    scheduleObserve();
}

function ensureObserver(): IntersectionObserver | null {
    if (typeof IntersectionObserver === 'undefined') return null;
    if (!io) {
        const generation = getWorkspaceGeneration();
        io = new IntersectionObserver(
            (entries) => {
                if (disposed || generation !== getWorkspaceGeneration()) return;
                for (const e of entries) {
                    const hash = (e.target as HTMLElement).dataset['hash'];
                    if (!hash) continue;
                    if (e.isIntersecting) {
                        visibleHashes.add(hash);
                        const meta = props.items.find((m) => m.hash === hash);
                        if (meta) {
                            queuePreview(hash);
                            cache?.promote(tileKey(hash), 1);
                        }
                    } else {
                        visibleHashes.delete(hash);
                        tileEpoch.set(hash, (tileEpoch.get(hash) ?? 0) + 1);
                        queuedHashes.delete(hash);
                        detachWaiting(hash);
                        releaseHash(hash);
                    }
                }
                drainPreviews();
                const removed = cache?.evictIfNeeded('intersection') ?? [];
                removed.forEach((key) => { const hash = tileHash(key); if (hash) dropHash(hash); });
                pruneStaleState();
            },
            { root: null, rootMargin: '200px 0px', threshold: 0.01 }
        );
    }
    return io;
}

function bindTiles() {
    const observer = ensureObserver();
    if (!observer) return;
    const root = container.value;
    if (!root) return;

    observer.disconnect();

    const run = () => {
        if (disposed || observer !== io) return;
        root?.querySelectorAll('[data-hash]')?.forEach((el) =>
            observer.observe(el)
        );
    };

    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
    } else {
        setTimeout(run, 16);
    }
}

function cancelScheduledObserve() {
    const cancelIdle =
        typeof window !== 'undefined' &&
        typeof window.cancelIdleCallback === 'function'
            ? window.cancelIdleCallback.bind(window)
            : null;
    if (idleHandle !== null && cancelIdle) {
        cancelIdle(idleHandle);
    }
    if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
    }
    idleHandle = null;
    timeoutHandle = null;
}

function scheduleObserve() {
    cancelScheduledObserve();

    const idleScheduler =
        typeof window !== 'undefined' &&
        typeof window.requestIdleCallback === 'function'
            ? window.requestIdleCallback.bind(window)
            : null;

    if (idleScheduler) {
        idleHandle = idleScheduler(
            () => {
                idleHandle = null;
                bindTiles();
            },
            { timeout: 50 }
        );
        return;
    }

    timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        bindTiles();
    }, 0);
}

onMounted(() => {
    window.addEventListener('online', retryOnline);
    previousHashes = new Set(props.items.map((item) => item.hash));
    scheduleObserve();
    if (typeof document !== 'undefined') {
        backgrounded = document.visibilityState === 'hidden';
        visibilityHandler = () => handleVisibilityChange();
        document.addEventListener('visibilitychange', visibilityHandler);
    }
});

watch(
    () => props.items.map((i) => i.hash),
    (hashes) => {
        const next = new Set(hashes);
        for (const hash of previousHashes) {
            if (!next.has(hash)) {
                tileEpoch.set(hash, (tileEpoch.get(hash) ?? 0) + 1);
                detachWaiting(hash);
                cache?.dropIfUnowned(tileKey(hash));
                dropHash(hash);
            }
        }
        drainPreviews();
        previousHashes = next;
        const removed = cache?.evictIfNeeded('items-change') ?? [];
        removed.forEach((key) => { const hash = tileHash(key); if (hash) dropHash(hash); });
        pruneStaleState();
        scheduleObserve();
    }
);

onBeforeUnmount(() => {
    window.removeEventListener('online', retryOnline);
    disposed = true;
    detachAllWaiting();
    queuedHashes.clear();
    visibleHashes.clear();
    stopWorkspace();
    if (io) io.disconnect();
    cancelScheduledObserve();
    if (typeof document !== 'undefined' && visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
    }
    for (const hash of previousHashes) cache?.dropIfUnowned(tileKey(hash));
    pruneStaleState();
});

function view(meta: FileMeta) {
    emit('view', meta);
}

function download(meta: FileMeta) {
    emit('download', meta);
}

function copy(meta: FileMeta) {
    emit('copy', meta);
}

function toggleSelect(hash: string) {
    if (!hash || props.isDeleting) return;
    emit('toggle-select', hash);
}

function imageRatio(meta: FileMeta): string | undefined {
    const { width, height } = meta;
    if (
        typeof width !== 'number' || typeof height !== 'number' ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0
    ) return;
    return `${width} / ${height}`;
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function formatDate(timestamp: number): string {
    const date = new Date(timestamp * 1000);
    return (date.getFullYear() === new Date().getFullYear() ? shortDate : fullDate).format(date);
}

const downloadButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'images.gallery',
        identifier: 'images.gallery.download',
        isNuxtUI: true,
    });
    return {
        size: 'sm' as const,
        variant: 'solid' as const,
        color: 'neutral' as const,
        square: true as const,
        class: 'flex items-center justify-center',
        icon: iconDownload.value,
        ...overrides.value,
    };
});

const copyButtonProps = computed(() => {
    const overrides = useThemeOverrides({
        component: 'button',
        context: 'images.gallery',
        identifier: 'images.gallery.copy',
        isNuxtUI: true,
    });
    return {
        size: 'sm' as const,
        variant: 'solid' as const,
        color: 'neutral' as const,
        square: true as const,
        class: 'flex items-center justify-center',
        icon: iconCopy.value,
        ...overrides.value,
    };
});

defineExpose({ ensureUrl });
</script>

<template>
    <div
        ref="container"
        class="columns-1 sm:columns-2 lg:columns-3 gap-4 max-w-[1400px] mx-auto"
    >
        <template v-if="loading && !items.length">
            <span class="sr-only" role="status">Loading images…</span>
            <div
                v-for="(ratio, index) in placeholderRatios"
                :key="`placeholder-${index}`"
                class="or3-loading-delay mb-4 break-inside-avoid"
                aria-hidden="true"
                data-test="gallery-placeholder"
            >
                <div class="w-full overflow-hidden rounded-[var(--md-border-radius)] border-(length:--md-border-width) border-(--md-border-color) bg-[var(--md-surface)]">
                    <div class="min-h-40 w-full animate-pulse bg-(--md-surface-container) motion-reduce:animate-none" :style="{ aspectRatio: ratio }" />
                    <div class="image-card-meta">
                        <div class="flex h-[1.05rem] items-center gap-2">
                            <span class="h-3 w-8 rounded-[var(--md-border-radius)] bg-(--md-surface-container-high)" />
                            <span class="h-3 w-2/3 rounded bg-(--md-surface-container-high)" />
                        </div>
                        <div class="flex h-[0.95rem] items-center">
                            <span class="h-2 w-1/2 rounded bg-(--md-surface-container-high)" />
                        </div>
                    </div>
                </div>
            </div>
        </template>
        <div
            v-for="m in items"
            :key="m.hash"
            :data-hash="m.hash"
            class="mb-4 break-inside-avoid"
        >
            <div
                class="w-full overflow-hidden rounded-[var(--md-border-radius)] border-(length:--md-border-width) bg-[var(--md-surface)] transition duration-150"
                :class="
                    props.selectionMode && isSelected(m.hash)
                        ? 'border-(--md-primary)'
                        : 'border-(--md-border-color)'
                "
            >
                <div
                    class="group relative overflow-hidden bg-[var(--md-surface-container)]"
                >
                    <UButton
                        v-if="props.selectionMode"
                        type="button"
                        size="sm"
                        color="primary"
                        square
                        class="absolute! z-11 top-2 left-2 flex items-center justify-center backdrop-blur"
                        :aria-pressed="isSelected(m.hash)"
                        role="checkbox"
                        :aria-checked="isSelected(m.hash)"
                        :title="
                            isSelected(m.hash)
                                ? `Deselect ${m.name}`
                                : `Select ${m.name}`
                        "
                        @click.stop="toggleSelect(m.hash)"
                    >
                        <UIcon
                            :name="isSelected(m.hash) ? iconCheck : iconPlus"
                            class="h-5 w-5"
                        />
                    </UButton>
                    <button
                        v-if="
                            state.urlByHash[m.hash] &&
                            !state.errorByHash[m.hash]
                        "
                        type="button"
                        class="block w-full cursor-pointer bg-(--md-surface-container) focus-visible:outline focus-visible:outline-offset-2 focus-visible:outline-(--md-primary)"
                        :aria-label="`View ${m.name}`"
                        @click="view(m)"
                    >
                        <img
                            class="w-full h-auto [transition:opacity_300ms_ease-out,filter_400ms_ease-out,scale_200ms_var(--ease-out)] motion-reduce:transition-none group-hover:scale-[1.02] group-focus-within:scale-[1.02]"
                            :class="state.loadedByHash[m.hash] ? 'opacity-100 blur-none' : 'opacity-0 blur-md'"
                            :src="state.urlByHash[m.hash]"
                            :alt="m.name"
                            :width="imageRatio(m) ? m.width : undefined"
                            :height="imageRatio(m) ? m.height : undefined"
                            :style="{ aspectRatio: imageRatio(m) ? `auto ${imageRatio(m)}` : undefined }"
                            decoding="async"
                            loading="lazy"
                            @load="state.loadedByHash[m.hash] = true"
                        />
                    </button>
                    <button
                        v-else
                        type="button"
                        class="relative flex min-h-40 w-full items-center justify-center bg-(--md-surface-container) text-xs focus-visible:outline focus-visible:outline-offset-2 focus-visible:outline-(--md-primary)"
                        :style="{ aspectRatio: imageRatio(m) }"
                        :aria-label="`View ${m.name}`"
                        @click="view(m)"
                    >
                        <span v-if="state.errorByHash[m.hash]" class="opacity-80"
                            >Preview unavailable</span
                        >
                        <template v-else>
                            <span class="sr-only">Loading preview…</span>
                            <span v-if="activeHashes.has(m.hash)" class="or3-loading-delay absolute inset-0" aria-hidden="true">
                                <span class="block size-full animate-pulse bg-(--md-surface-container-high) motion-reduce:animate-none" />
                            </span>
                        </template>
                    </button>

                    <div
                        class="pointer-events-none absolute inset-0 bg-black/55 opacity-0 transition-opacity duration-200 group-hover:opacity-60 group-focus-within:opacity-60"
                    ></div>
                    <div
                        v-if="!props.trashMode"
                        class="pointer-events-none absolute inset-0 flex items-end justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                        <div class="pointer-events-auto mb-3 flex gap-1.5">
                            <UButton
                                v-bind="downloadButtonProps"
                                :disabled="props.isDeleting"
                                aria-label="Download image"
                                @click.stop="download(m)"
                            />
                            <UButton
                                v-bind="copyButtonProps"
                                :disabled="props.isDeleting"
                                aria-label="Copy image"
                                @click.stop="copy(m)"
                            />
                        </div>
                    </div>
                </div>
                <div class="image-card-meta">
                    <div class="flex min-w-0 items-center gap-2">
                        <span class="image-card-type">{{
                            m.mime_type.split('/')[1]?.toUpperCase() || 'IMAGE'
                        }}</span>
                        <strong
                            class="min-w-0 flex-1 truncate"
                            :title="m.name"
                            >{{ m.name }}</strong
                        >
                    </div>
                    <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                        <span>{{ formatBytes(m.size_bytes) }}</span>
                        <span aria-hidden="true">•</span>
                        <span>{{
                            isGeneratedImage(m) ? 'Generated' : 'Uploaded'
                        }}</span>
                        <span aria-hidden="true">•</span>
                        <span>{{ formatDate(m.created_at) }}</span>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.image-card-meta {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.65rem 0.7rem 0.7rem;
    color: var(--md-on-surface);
    font-size: 0.7rem;
}
.image-card-meta > :last-child {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 0.62rem;
    opacity: 0.68;
}
.image-card-type {
    padding: 0.1rem 0.3rem;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    background: var(--md-surface-container-high);
    border-radius: var(--md-border-radius);
    font-size: 0.56rem;
    line-height: 1.3;
}
</style>
