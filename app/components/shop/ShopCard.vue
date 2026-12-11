<script setup lang="ts">
import { computed, onMounted, ref, useId } from 'vue';
import { NuxtLink } from '#components';
import { browserEngineQualified, detectBrowserEngine } from '~~/shared/plugins/isolation/portable-bootstrap';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { usePromptCopies } from '~/composables/shop/usePromptCopies';
import { SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import type { ShopCardItem } from './shop-ui';
import ShopArtwork from './ShopArtwork.vue';

const props = defineProps<{ plugin: ShopCardItem; to?: string; preview?: boolean }>();
defineEmits<{ open: [] }>();
const id = useId();
const describedBy = computed(() => [props.plugin.summary && `${id}-summary`, price.value && `${id}-price`, pill.value && `${id}-status`].filter(Boolean).join(' ') || undefined);
const maker = computed(() => {
    const { kind, publisherName } = props.plugin;
    return kind === 'plugin' ? publisherName : [SHOP_KIND_LABELS[kind].one, publisherName].filter(Boolean).join(' · ');
});
// The administrator's preview has no workspace to look in.
const promptCopies = !props.preview && props.plugin.kind === 'prompt' ? usePromptCopies() : null;
const connectors = !props.preview && props.plugin.kind === 'connector' ? useConnectors() : null;
const mounted = ref(false);
const qualified = ref(true);
if (!props.preview) {
    onMounted(() => {
        if (props.plugin.kind === 'plugin' && props.plugin.portableClient) {
            qualified.value = browserEngineQualified(detectBrowserEngine());
        }
        mounted.value = true;
    });
}
const price = computed(() => {
    if (connectors && (!mounted.value || !connectors.ready.value || connectors.cloudPlanRequired.value)) return '';
    if (props.plugin.kind !== 'plugin' || props.plugin.terms?.kind === 'free') return 'Free';
    return props.plugin.terms ? (props.plugin.externalCostNote?.trim() ? 'In plan' : 'Included in plan') : 'Unlisted';
});
const extraPrice = computed(() => {
    const note = props.plugin.externalCostNote?.trim();
    if (!note || !price.value) return;
    // Only shorten an unambiguous recurring price. A conditional or usage-based note needs the full listing.
    const recurring = /^(?:needs (?:a|an) [\w &.-]+ account,\s*)?(from )?([$€£]\d+(?:[.,]\d{2})?) (?:a|per) (month|year)\.?$/i.exec(note);
    if (!recurring) return 'See requirements';
    const [, from, amount, period] = recurring;
    return `${from ? 'From ' : ''}${amount}/${period?.toLowerCase() === 'year' ? 'yr' : 'mo'} extra`;
});
const pill = computed(() => {
    const { plugin } = props;
    if (plugin.kind === 'prompt') {
        if (props.preview) return 'Add';
        if (!mounted.value || !promptCopies?.ready.value) return '';
        return promptCopies.value.has(plugin.pluginId) ? 'Added' : 'Add';
    }
    if (plugin.kind === 'connector') {
        if (props.preview) return 'Connect';
        if (!mounted.value || !connectors?.ready.value) return '';
        if (connectors.cloudPlanRequired.value) return 'Upgrade';
        const saved = connectors.connectors.value.find((row) => !row.retired && row.url === plugin.connector.url);
        return saved ? (saved.status === 'ready' ? 'Added' : 'Finish setup') : 'Connect';
    }
    const { action, inLibrary, portableClient } = plugin;
    switch (action) {
        case 'get-free':
        case 'add-to-library':
            if (portableClient && !qualified.value) return 'View details';
            return action === 'get-free' ? 'Get' : 'Add';
        case 'open': return 'Installed';
        case 'upgrade': return 'Upgrade';
        case 'unavailable': return 'Unavailable';
        case 'cannot-check': return 'Check access';
        case 'ask-owner': return 'Ask owner';
        case 'needs-approval': return 'Needs approval';
        case 'finish-setup': return 'Finish setup';
        case 'turn-on': return inLibrary ? 'Added' : 'Turn on';
    }
});
const ownedStatus = computed(() => pill.value === 'Installed' || pill.value === 'Added');
</script>

<template>
    <article class="shop-card flex flex-col justify-between" :class="{ 'is-interactive': !preview }" data-testid="shop-card">
        <div>
            <div class="flex items-center gap-3">
                <ShopArtwork :plugin="plugin" tile class="size-14 shrink-0 rounded-2xl" />
                <div class="min-w-0">
                    <h4 :id="id + '-name'" class="text-base leading-tight font-semibold wrap-anywhere">{{ plugin.name }}</h4>
                    <p v-if="maker" :title="maker" class="mt-0.5 truncate text-xs text-(--ui-text-muted)">{{ maker }}</p>
                </div>
            </div>
            <p v-if="plugin.summary" :id="id + '-summary'" class="mt-3 line-clamp-2 text-sm leading-snug wrap-anywhere">{{ plugin.summary }}</p>
        </div>
        <footer class="shop-card-footer">
            <p :id="id + '-price'" :title="[price, plugin.externalCostNote].filter(Boolean).join(' · ')" class="min-w-0 truncate text-xs font-medium">
                <template v-if="extraPrice">
                    <span aria-hidden="true">{{ price }} · <span>{{ extraPrice }}</span></span>
                    <span class="sr-only">{{ price }}. {{ plugin.externalCostNote }}</span>
                </template>
                <template v-else>{{ price }}</template>
            </p>
            <component
                :is="preview ? 'span' : to ? NuxtLink : 'button'"
                v-bind="preview ? {} : to ? { to } : { type: 'button' }"
                class="shop-card-pill"
                :class="{ 'shop-card-open': !preview, quiet: ownedStatus || !pill, primary: ['Get', 'Add', 'Connect'].includes(pill) }"
                :data-shop-plugin="preview ? undefined : plugin.pluginId"
                :aria-labelledby="preview ? undefined : id + '-name'"
                :aria-describedby="preview ? undefined : describedBy"
                @click="!preview && $emit('open')"
            >
                <span v-if="to" class="sr-only">{{ plugin.name }}</span>
                <UIcon v-if="ownedStatus" name="i-lucide-check" class="size-3.5" aria-hidden="true" />
                <span :id="id + '-status'">{{ pill }}</span>
            </component>
        </footer>
    </article>
</template>

<style scoped>
.shop-card {
    position: relative;
    height: 100%;
    min-width: 0;
    padding: 1rem;
    gap: 0.875rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    background: var(--ui-bg);
    transition: border-color var(--app-motion-duration-fast, 100ms);
}
.shop-card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 2.5rem;
    flex-shrink: 0;
    gap: 0.625rem;
    padding-top: 0.625rem;
    border-top: 1px solid color-mix(in srgb, var(--ui-border) 70%, transparent);
}
.shop-card-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    flex-shrink: 0;
    white-space: nowrap;
    border-radius: 999px;
    padding: 0.3rem 0.625rem;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1rem;
    background: var(--ui-bg-elevated);
    color: var(--ui-text);
}
.shop-card-pill.primary {
    background: var(--ui-text-highlighted);
    color: var(--ui-bg);
}
.shop-card-pill.quiet {
    padding-inline: 0;
    background: transparent;
    color: var(--ui-text-muted);
    font-weight: 500;
}
.shop-card.is-interactive:hover { border-color: var(--ui-primary); }
.shop-card-open { text-align: start; cursor: pointer; outline: none; }
.shop-card-open::after { position: absolute; inset: 0; content: ''; border-radius: inherit; }
.shop-card:has(:focus-visible) { outline: 2px solid var(--ui-primary); outline-offset: 2px; }
</style>
