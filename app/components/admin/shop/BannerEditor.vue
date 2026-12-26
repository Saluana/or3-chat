<template>
    <div class="min-w-0 pb-1 pe-1">
        <!-- The end padding leaves room for the reorder menu of SortableList. -->
        <button type="button" class="flex min-h-11 w-full items-center gap-3 rounded ps-1 pe-12 text-start" :aria-expanded="open" @click="open = !open">
            <span class="min-w-0 flex-1">
                <span class="block leading-6 font-semibold wrap-anywhere">{{ banner.headline || 'Untitled banner' }}</span>
                <span class="flex flex-wrap items-center gap-x-2 text-sm leading-5 text-[var(--md-on-surface-variant)]">
                    <span class="min-w-0 wrap-anywhere">Banner</span>
                    <UBadge v-if="!banner.visible" size="sm" color="neutral" variant="soft">Hidden</UBadge>
                    <UBadge v-if="unavailable" size="sm" color="warning" variant="soft">Link unavailable</UBadge>
                </span>
            </span>
            <UIcon name="i-lucide-chevron-down" class="size-5 shrink-0 text-[var(--md-on-surface-variant)] transition-transform duration-200" :class="{ 'rotate-180': open }" aria-hidden="true" />
        </button>

        <!-- `appear` opens a section that was just added. -->
        <Transition name="or3-disclosure" appear @before-leave="makeLeavingInert">
            <div v-if="open" data-sort-body class="or3-disclosure">
                <div class="space-y-4 ps-1 pt-3 pe-2 pb-2">
                    <UFormField label="Headline"><UInput v-model="banner.headline" maxlength="80" class="w-full" /></UFormField>
                    <fieldset>
                        <legend class="mb-2 text-sm font-medium">Image</legend>
                        <div class="grid grid-cols-2 gap-2">
                            <label v-for="{ id, label } in SHOP_BANNER_ARTWORKS" :key="id" class="banner-choice">
                                <input type="radio" :name="`shop-banner-artwork-${banner.id}`" :value="id" :checked="!banner.image && banner.artwork === id" class="sr-only" @change="choosePreset(id)">
                                <ShopBanner :artwork="id" class="banner-thumbnail" />
                                <span class="flex items-center gap-1.5 px-2 py-1.5 text-sm">
                                    <UIcon v-if="!banner.image && banner.artwork === id" name="i-lucide-check" class="size-4" aria-hidden="true" />{{ label }}
                                </span>
                            </label>
                        </div>
                        <BannerImageInput v-model="banner" />
                    </fieldset>
                    <UFormField label="Opens when clicked">
                        <USelect :model-value="banner.destination?.kind ?? 'none'" :items="linkKinds" class="w-full" @update:model-value="changeLink" />
                    </UFormField>
                    <div v-if="banner.destination" data-banner-destination class="space-y-2">
                        <template v-if="banner.destination.kind === 'plugin'">
                            <UFormField label="Shop item">
                                <USelectMenu v-model="banner.destination.pluginId" :items="pluginItems" value-key="value" placeholder="Choose an item" class="w-full ring-default" />
                            </UFormField>
                            <p v-if="unavailable" role="status" class="text-sm text-[var(--md-on-surface-variant)]">{{ linkedPlugin?.name ?? banner.destination.pluginId }} is not shown in the Shop, so this banner has no link. Choose another item, or show this one in the Shop again.</p>
                        </template>
                        <UFormField v-else label="Web address" help="Opens in a new tab." :error="urlChecked && !validLink ? 'Enter a full web address that starts with https:// or http://.' : undefined">
                            <UInput v-model="linkUrl" inputmode="url" autocomplete="off" maxlength="2048" placeholder="https://example.com" class="w-full" @blur="urlChecked = true" />
                        </UFormField>
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-3">
                        <USwitch v-model="banner.visible" label="Show this banner" />
                        <UButton color="error" variant="ghost" @click="$emit('remove')">Remove banner</UButton>
                    </div>
                </div>
            </div>
        </Transition>
    </div>
</template>

<script setup lang="ts">
import { SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import { SHOP_BANNER_ARTWORKS, ShopBannerDestinationSchema, type ShopBannerArtwork, type ShopBannerSection } from '~~/shared/shop/storefront';
import BannerImageInput from '~/components/admin/shop/BannerImageInput.vue';
import ShopBanner from '~/components/shop/ShopBanner.vue';
import type { PreviewPlugin } from '~/utils/admin/shop-offers';
import { makeLeavingInert } from '~/utils/motion';

const banner = defineModel<ShopBannerSection>({ required: true });
const open = defineModel<boolean>('open', { required: true });
const props = defineProps<{ plugins: readonly PreviewPlugin[] }>();
defineEmits<{ remove: [] }>();

const urlChecked = ref(false);
const validLink = computed(() => ShopBannerDestinationSchema.safeParse(banner.value.destination).success);
const linkUrl = computed({
    get: () => banner.value.destination?.kind === 'url' ? banner.value.destination.url : '',
    set: (url) => { banner.value.destination = { kind: 'url', url }; },
});
const linkedId = computed(() => banner.value.destination?.kind === 'plugin' ? banner.value.destination.pluginId : '');
const linkedPlugin = computed(() => props.plugins.find(({ pluginId }) => pluginId === linkedId.value));
const unavailable = computed(() => Boolean(linkedId.value && !linkedPlugin.value?.ready));
/** Only items people can open, plus a saved choice that has since left the Shop. */
const pluginItems = computed(() => [
    ...(unavailable.value ? [{ value: linkedId.value, label: `${linkedPlugin.value?.name ?? linkedId.value} (not shown)` }] : []),
    ...props.plugins.filter(({ ready }) => ready).map(({ pluginId, name, kind }) => ({ value: pluginId, label: name, description: SHOP_KIND_LABELS[kind].one })).sort((a, b) => a.label.localeCompare(b.label)),
]);
type LinkKind = 'none' | 'plugin' | 'url';
const linkKinds = computed<{ value: LinkKind; label: string; disabled?: boolean }[]>(() => [
    { value: 'none', label: 'Nothing' },
    { value: 'plugin', label: 'Shop item', disabled: !pluginItems.value.length },
    { value: 'url', label: 'Web page' },
]);

function changeLink(kind: LinkKind) {
    if (kind === (banner.value.destination?.kind ?? 'none')) return;
    urlChecked.value = false;
    if (kind === 'none') delete banner.value.destination;
    else banner.value.destination = kind === 'plugin' ? { kind, pluginId: '' } : { kind, url: '' };
}

/** A preset replaces an uploaded image. */
function choosePreset(artwork: ShopBannerArtwork) {
    banner.value.artwork = artwork;
    delete banner.value.image;
}
</script>

<style scoped>
.banner-choice {
    position: relative;
    overflow: hidden;
    border: 1px solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    cursor: pointer;
}

.banner-choice:has(:checked) {
    border-color: var(--md-on-surface);
    box-shadow: inset 0 0 0 1px var(--md-on-surface);
}

.banner-choice:has(:focus-visible) {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}

.banner-thumbnail {
    min-height: 4.5rem;
    border-radius: 0;
}
</style>
