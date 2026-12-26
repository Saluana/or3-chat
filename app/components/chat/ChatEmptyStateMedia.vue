<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ThemeBackgroundLayer } from '~/theme/_shared/types';
import { createThemeBackgroundTokenResolver } from '~/core/theme/backgrounds';
import { getEmptyStateArtwork } from '~/utils/chat/empty-state-artwork';
import { subscribePrivateCacheReset } from '~/utils/private-cache-reset';
defineOptions({ inheritAttrs: false });
const props = defineProps<{
    src?: string | null;
    width?: number;
    height?: number;
    alt?: string;
    background?: ThemeBackgroundLayer;
    loading?: 'lazy' | 'eager';
    fetchpriority?: 'high' | 'low' | 'auto';
}>();
const mounted = ref(false);
const url = ref<string | null>(null);
const failed = ref(false);
const responsiveFailed = ref(false);
const resolveToken = createThemeBackgroundTokenResolver();
let revision = 0;
onMounted(() => {
    mounted.value = true;
});
function showUrl(next: string | null) {
    failed.value = false;
    responsiveFailed.value = false;
    url.value = next;
}
/** Best effort: the element still reports its own load error. */
async function decodeImage(src: string) {
    if (typeof Image === 'undefined') return;
    const image = new Image();
    image.src = src;
    try {
        if (typeof image.decode === 'function') await image.decode();
    } catch {
        // onImageError handles a source that cannot load.
    }
}
async function resolveSource(src: string | null | undefined, ready: boolean) {
    const current = ++revision;
    if (!src) {
        showUrl(null);
        return;
    }
    if (!src.startsWith('internal-file://')) {
        showUrl(src);
        return;
    }
    // Keep the artwork on screen until its replacement is resolved and decoded,
    // so changing it never blanks the media first. The shared token cache owns
    // and revokes these URLs; a workspace change clears them below.
    if (!ready) {
        showUrl(null);
        return;
    }
    const resolved = await resolveToken(src);
    if (current !== revision) return;
    if (resolved && resolved !== url.value) await decodeImage(resolved);
    if (current === revision) showUrl(resolved);
}
watch(
    [() => props.src, mounted],
    ([src, ready]) => { void resolveSource(src, ready); },
    { immediate: true, flush: 'sync' },
);
// Another workspace's (now revoked) file must not stay on screen while the
// replacement resolves.
const stopPrivateReset = subscribePrivateCacheReset(() => {
    if (!props.src?.startsWith('internal-file://')) return;
    revision++;
    showUrl(null);
    void resolveSource(props.src, mounted.value);
});
onBeforeUnmount(stopPrivateReset);
const bundled = computed(() => getEmptyStateArtwork(url.value));
const artwork = computed(() => responsiveFailed.value ? null : bundled.value);
const imageSrc = computed(() => responsiveFailed.value ? bundled.value?.fallback : url.value ?? undefined);
function onImageError() {
    // High-DPR variants and the full originals are optional. Retry the installed WebP.
    if (artwork.value) responsiveFailed.value = true;
    else failed.value = true;
}
const backgroundStyle = computed(() => ({
    '--chat-empty-wide-image': !failed.value ? artwork.value?.background?.wide : undefined,
    '--chat-empty-mobile-image': !failed.value ? artwork.value?.background?.mobile : undefined,
    backgroundColor: props.background?.color,
    backgroundImage:
        !failed.value && imageSrc.value
            ? 'url(' + JSON.stringify(imageSrc.value) + ')'
            : undefined,
    backgroundSize: props.background?.fit ?? props.background?.size ?? 'cover',
    backgroundRepeat: props.background?.repeat ?? 'no-repeat',
    backgroundPosition: 'center',
    opacity: props.background?.opacity ?? 1,
}));
</script>

<template>
    <div
        v-if="background"
        v-bind="$attrs"
        :style="backgroundStyle"
        :class="{ 'chat-empty-background-responsive': !failed && artwork?.background }"
        aria-hidden="true"
    >
        <picture v-if="url && !failed" :key="url + String(responsiveFailed)">
            <source v-if="artwork?.avifSrcset" type="image/avif"
                :srcset="artwork.avifSrcset" :sizes="artwork.sizes" />
            <img
                :src="imageSrc"
                :srcset="artwork?.srcset"
                :sizes="artwork?.sizes"
                :loading="loading"
                :fetchpriority="fetchpriority"
                class="chat-empty-background-image"
                alt=""
                @error="onImageError"
            />
        </picture>
    </div>
    <picture v-else-if="url && !failed" :key="url + String(responsiveFailed)" class="contents">
        <source v-if="artwork?.avifSrcset" type="image/avif"
            :srcset="artwork.avifSrcset" :sizes="artwork.sizes" />
        <img
            v-bind="$attrs"
            :src="imageSrc"
            :srcset="artwork?.srcset"
            :sizes="artwork?.sizes"
            :loading="loading"
            :fetchpriority="fetchpriority"
            :width="width"
            :height="height"
            :alt="alt ?? ''"
            :aria-hidden="!alt ? true : undefined"
            decoding="async"
            draggable="false"
            @error="onImageError"
        />
    </picture>
</template>

<style scoped>
@supports (background-image: image-set(url("") type("image/webp"))) {
    .chat-empty-background-responsive {
        background-image: var(--chat-empty-wide-image) !important;
    }
    @media (max-width: 767px) {
        .chat-empty-background-responsive {
            background-image: var(--chat-empty-mobile-image) !important;
        }
    }
}
.chat-empty-background-image {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
}
</style>
