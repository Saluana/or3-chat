<script setup lang="ts">
import { computed } from 'vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import { marketplaceIcon } from '~~/shared/plugins/marketplace-display';

const props = defineProps<{ listing?: Record<string, unknown> }>();
const icon = computed(() => marketplaceIcon(props.listing));
/** A logo this site serves for a Shop listing, or one an administrator just chose. */
const ownImage = computed(() => {
    const image = (props.listing?.icon as { image?: unknown } | undefined)?.image;
    return typeof image === 'string' && /^(?:\/api\/(?:admin\/)?shop\/listings\/[a-z0-9.-]+\/image\?v=\d+$|data:image\/)/.test(image) ? image : undefined;
});
const iconName = computed(() => icon.value.iconName
    ? `i-${icon.value.iconName.replace(':', '-')}`
    : 'i-lucide-puzzle');
</script>

<template>
    <span v-if="icon.iconGlyph" class="inline-grid shrink-0 place-items-center" aria-hidden="true">{{ icon.iconGlyph }}</span>
    <AppIcon v-else :icon="iconName" :image="ownImage ?? icon.iconUrl" aria-hidden="true" />
</template>
