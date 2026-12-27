<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { shopBannerImageSrc, type ShopBannerArtwork } from '~~/shared/shop/storefront';

/** An uploaded image, or bundled artwork. Its colors are part of the picture, so they stay the same in every theme. */
const props = defineProps<{ artwork: ShopBannerArtwork; image?: string; headline?: string; adminPreview?: boolean; eager?: boolean }>();
const imageFailed = ref(false);
const imageSrc = computed(() => shopBannerImageSrc(props.image, props.adminPreview));
watch(imageSrc, () => { imageFailed.value = false; });
const showImage = computed(() => Boolean(imageSrc.value) && !imageFailed.value);
const BACKGROUNDS: Record<ShopBannerArtwork, string> = { shapes: '#f7f0eb', sunrise: '#fbe9d0', blocks: '#e6efe6', orbit: '#ebe8f7' };
</script>

<template>
    <div class="shop-banner" :class="{ 'has-image': showImage }" :style="showImage ? undefined : { background: BACKGROUNDS[artwork] }">
        <img v-if="showImage" :key="imageSrc" :src="imageSrc" alt="" class="shop-banner-image" :loading="eager ? 'eager' : 'lazy'" decoding="async" @error="imageFailed = true">
        <svg v-else viewBox="0 0 400 200" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" focusable="false">
            <template v-if="artwork === 'shapes'">
                <path d="M96 0h304v196c-60-4-92-46-158-76C176 92 100 78 96 0Z" fill="#1247d3" />
                <path d="M-40 200C0 142 64 112 128 118c84 8 130 68 196 82Z" fill="#fa8d74" />
                <path d="M140 200C176 96 264 28 400 44" fill="none" stroke="#fff" stroke-width="6" />
            </template>
            <template v-else-if="artwork === 'sunrise'">
                <circle cx="270" cy="128" r="92" fill="#f26a3d" />
                <circle cx="270" cy="128" r="58" fill="#ffc44d" />
                <path d="M40 200c60-62 130-74 190-44 60 30 110 22 170-22v66Z" fill="#17594a" />
                <path d="M150 200c60-34 150-30 250-4v4Z" fill="#8fc0a0" />
            </template>
            <template v-else-if="artwork === 'blocks'">
                <path d="M200 0h100v100H200z" fill="#1f6f54" />
                <path d="M300 0h100a100 100 0 0 1-100 100Z" fill="#f4b942" />
                <path d="M300 100h100v100H300z" fill="#e2603f" />
                <path d="M300 200a100 100 0 0 0-100-100v100Z" fill="#7fb7e6" />
                <circle cx="350" cy="150" r="26" fill="#e6efe6" />
                <path d="M100 200a100 100 0 0 1 100-100v100Z" fill="#163d35" />
            </template>
            <template v-else>
                <circle cx="290" cy="104" r="128" fill="none" stroke="#b9aef0" stroke-width="3" />
                <circle cx="290" cy="104" r="92" fill="none" stroke="#8a78e0" stroke-width="3" />
                <circle cx="290" cy="104" r="54" fill="#4b36b8" />
                <circle cx="204" cy="72" r="17" fill="#ff8f6b" />
                <circle cx="372" cy="202" r="24" fill="#23b5a0" />
                <circle cx="356" cy="40" r="9" fill="#f4b942" />
            </template>
        </svg>
        <h3 v-if="headline" class="shop-banner-headline">{{ headline }}</h3>
    </div>
</template>

<style scoped>
.shop-banner {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 9rem;
    overflow: hidden;
    border-radius: var(--md-border-radius);
}

.shop-banner svg {
    position: absolute;
    inset-block: 0;
    right: 0;
    width: 50%;
    height: 100%;
    overflow: visible;
}

.shop-banner:has(.shop-banner-headline) svg {
    width: 38%;
    overflow: hidden;
}

.shop-banner-headline {
    position: relative;
    width: 62%;
    padding: 1.25rem 0 1.25rem 1.25rem;
    color: #0b0b0c;
    font-size: clamp(1.25rem, 4.6cqw, 2.5rem);
    font-weight: 700;
    line-height: 1.15;
    letter-spacing: -0.01em;
    overflow-wrap: break-word;
    text-wrap: balance;
}

.shop-banner.has-image {
    isolation: isolate;
    background: #1c1c1f;
}

.shop-banner-image {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
}

/* Dark enough behind the headline for white text to stay readable on a pure white image. */
.has-image:has(.shop-banner-headline)::after {
    position: absolute;
    inset: 0;
    background: linear-gradient(to right, rgb(0 0 0 / 0.7), rgb(0 0 0 / 0.6) 56%, transparent);
    content: '';
}

.has-image .shop-banner-headline {
    z-index: 1;
    color: #fff;
}

@container shop (min-width: 640px) {
    .shop-banner {
        min-height: 13rem;
    }

    .shop-banner:has(.shop-banner-headline) svg { width: 46%; }

    .shop-banner-headline {
        width: 54%;
        padding-left: 2.25rem;
    }
}
</style>
