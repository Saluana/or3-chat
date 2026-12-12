<template>
    <div class="mt-2 space-y-2">
        <div v-if="banner.image" class="custom-image" data-testid="shop-banner-custom-image">
            <ShopBanner :artwork="banner.artwork" :image="banner.image" admin-preview class="custom-image-preview" />
            <p class="flex items-center gap-1.5 px-2 py-1.5 text-sm">
                <UIcon name="i-lucide-check" class="size-4 shrink-0" aria-hidden="true" />Your image is used for this banner
            </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
            <label class="image-picker">
                <UIcon name="i-lucide-upload" class="size-4 shrink-0" aria-hidden="true" />
                {{ banner.image ? 'Replace image' : 'Upload your own image' }}
                <input
                    ref="input"
                    type="file"
                    class="sr-only"
                    :accept="SHOP_BANNER_IMAGE_TYPES.join(',')"
                    :aria-describedby="error ? `${id}-hint ${id}-error` : `${id}-hint`"
                    :aria-invalid="error ? true : undefined"
                    @change="choose"
                >
            </label>
            <UButton v-if="banner.image" class="min-h-11" color="neutral" variant="ghost" @click="remove">Remove image</UButton>
        </div>
        <p :id="`${id}-hint`" class="text-sm text-[var(--md-on-surface-variant)]">PNG, JPEG or WebP, up to {{ MAX_SIZE }}. Wide images work best. Edges may be cropped.</p>
        <p v-if="error" :id="`${id}-error`" role="alert" class="text-sm font-medium text-(--ui-error)">{{ error }}</p>
        <p role="status" class="text-sm empty:hidden">{{ status }}</p>
    </div>
</template>

<script setup lang="ts">
import { SHOP_BANNER_ARTWORKS, SHOP_BANNER_IMAGE_MAX_BYTES, SHOP_BANNER_IMAGE_MAX_DIMENSION, SHOP_BANNER_IMAGE_TYPES, type ShopBannerSection } from '~~/shared/shop/storefront';
import ShopBanner from '~/components/shop/ShopBanner.vue';

const MAX_SIZE = `${SHOP_BANNER_IMAGE_MAX_BYTES / 1024 ** 2} MB`;

const banner = defineModel<ShopBannerSection>({ required: true });
const id = useId();
const input = useTemplateRef<HTMLInputElement>('input');
const error = ref('');
const status = ref('');
let selection = 0;

/** Starts a new selection, so a file that is still being read is ignored. */
function begin() {
    error.value = '';
    status.value = '';
    return ++selection;
}
// Discarding or saving replaces the banner object. Choosing a preset changes its artwork or image.
watch([banner, () => banner.value.artwork, () => banner.value.image], begin, { flush: 'sync' });
onBeforeUnmount(begin);

function readImage(file: File) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

async function choose(event: Event) {
    const field = event.target as HTMLInputElement;
    const file = field.files?.[0];
    // Let the same file be chosen again after an error or removal.
    field.value = '';
    if (!file) return;
    const current = begin();
    if (!SHOP_BANNER_IMAGE_TYPES.some((type) => type === file.type)) {
        error.value = 'Choose a PNG, JPEG or WebP image.';
        return;
    }
    if (file.size > SHOP_BANNER_IMAGE_MAX_BYTES) {
        error.value = `This image is larger than ${MAX_SIZE}. Choose a smaller one.`;
        return;
    }
    status.value = 'Reading image…';
    try {
        const src = await readImage(file);
        const image = new Image();
        image.src = src;
        await image.decode();
        if (current !== selection) return;
        if (image.naturalWidth > SHOP_BANNER_IMAGE_MAX_DIMENSION || image.naturalHeight > SHOP_BANNER_IMAGE_MAX_DIMENSION) {
            status.value = '';
            error.value = `This image is too large. Each side can be up to ${SHOP_BANNER_IMAGE_MAX_DIMENSION} pixels.`;
            return;
        }
        banner.value.image = src;
        status.value = 'Image added. Save changes to publish it.';
    } catch {
        if (current !== selection) return;
        status.value = '';
        error.value = 'This image could not be read. Choose another file.';
    }
}

function remove() {
    delete banner.value.image;
    status.value = `Image removed. This banner uses ${SHOP_BANNER_ARTWORKS.find((artwork) => artwork.id === banner.value.artwork)!.label} again.`;
    // The button that had focus is gone.
    input.value?.focus();
}
</script>

<style scoped>
.custom-image {
    overflow: hidden;
    border: 1px solid var(--md-on-surface);
    border-radius: var(--md-border-radius);
    box-shadow: inset 0 0 0 1px var(--md-on-surface);
}

.custom-image-preview {
    min-height: 7rem;
    border-radius: 0;
}

.image-picker {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    padding: 0.5rem 0.875rem;
    border: 1px solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
}

.image-picker:hover {
    background: var(--md-surface-container);
}

.image-picker:has(:focus-visible) {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}
</style>
