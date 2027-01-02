<script setup lang="ts">
import { pluginApi } from '~/utils/remote-plugin-api';

import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { shopPluginPath } from '~~/shared/shop/storefront';
import { SHOP_KIND_LABELS } from '~~/shared/shop/listings';
import type { ShopItem, ShopPlugin, ShopPluginDetails } from '~~/shared/shop/view';
import ShopActionButton from './ShopActionButton.vue';
import ShopArtwork from './ShopArtwork.vue';
import ShopListingAction from './ShopListingAction.vue';
import ShopPermissions from './ShopPermissions.vue';
import { shopCostNote, shopTerms } from './shop-ui';
import { sameListing } from './shop-details-cache';

const props = defineProps<{
    plugin: ShopItem;
    details: ShopPluginDetails | null;
    failed: boolean;
    shareable?: boolean;
    standalone?: boolean;
    loadMedia?: (id: string, expected: ShopItem) => Promise<ShopPluginDetails>;
    unavailable?: boolean;
    checking?: boolean;
}>();
defineEmits<{ updated: [plugin: ShopPlugin]; refresh: [] }>();
const linkFeedback = ref('');
const manualLink = ref('');
const copyControl = useTemplateRef<HTMLInputElement>('copy-control');
const strip = useTemplateRef<HTMLUListElement>('screenshot-strip');
const remote = shallowRef<ShopPluginDetails | null>(null);
const media = computed(() => props.details?.mediaPending ? remote.value : props.details);
const screenshots = computed(() => media.value?.screenshots ?? []);
watch(() => props.details, async (details, previous, onCleanup) => {
    if (!details || !previous || !sameListing(details.plugin, previous.plugin)) remote.value = null;
    if (!import.meta.client || !details?.mediaPending || remote.value?.detailsAvailable) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const id = details.plugin.pluginId;
    try {
        const result = props.loadMedia && !props.standalone
            ? await props.loadMedia(id, details.plugin)
            : await pluginApi($fetch)<ShopPluginDetails, `/api/shop/plugins/${string}`>(`/api/shop/plugins/${encodeURIComponent(id)}`, {
            query: { media: '1', listing: props.standalone ? '1' : undefined }, signal: controller.signal,
        });
        if (!controller.signal.aborted) remote.value = sameListing(details.plugin, result.plugin)
            ? result : { ...details, detailsAvailable: false };
    } catch {
        if (!controller.signal.aborted) remote.value = { ...details, detailsAvailable: false };
    }
}, { immediate: true });
const failedScreenshots = ref(new Set<string>());
watch(() => props.plugin.pluginId, () => { failedScreenshots.value.clear(); });

function scrollScreenshots(direction: -1 | 1): void {
    const list = strip.value;
    const first = list?.children[0] as HTMLElement | undefined;
    const second = list?.children[1] as HTMLElement | undefined;
    if (!list || !first || !second) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    list.scrollBy({ left: direction * (second.offsetLeft - first.offsetLeft), behavior: reducedMotion ? 'instant' : 'smooth' });
}

const workspaceLink = computed(() => ({ path: '/chat', query: { dashboard: 'shop', plugin: props.plugin.pluginId } }));

async function copyLink(): Promise<void> {
    const link = new URL(shopPluginPath(props.plugin.pluginId), window.location.origin).href;
    try {
        await navigator.clipboard.writeText(link);
        linkFeedback.value = 'Link copied.';
        manualLink.value = '';
    } catch {
        linkFeedback.value = 'Select and copy this link.';
        manualLink.value = link;
        await nextTick();
        copyControl.value?.focus();
    }
}

const cost = computed(() => shopCostNote(props.plugin));
const { cloudPlanRequired } = useConnectors();
const terms = computed(() => shopTerms(props.plugin, cloudPlanRequired.value));
const facts = computed(() => {
    const { plugin } = props;
    const rows: [string, string | null][] = plugin.kind === 'plugin' ? [
        ['Developer', plugin.publisherName],
        ['Category', plugin.categoryName],
        ['Version', plugin.version],
        ['License', plugin.license],
        ['Offline', plugin.worksOffline ? 'Works offline once open' : null],
    ] : [
        ['Type', SHOP_KIND_LABELS[plugin.kind].one],
        ['Made by', plugin.publisherName],
        ['Category', plugin.categoryName],
        ...(plugin.kind === 'connector' ? [
            ['Connects to', new URL(plugin.connector.url).host],
            ['Sign-in', plugin.connector.signIn === 'members' ? 'Your own account' : 'Not needed'],
        ] satisfies [string, string][] : []),
    ];
    return rows.filter((fact): fact is [string, string] => Boolean(fact[1]));
});
/** The plain answer to "what happens if I add this?", where a plugin lists its permissions. */
const expectations = computed(() => {
    const { plugin } = props;
    if (plugin.kind === 'prompt') return ['You get your own copy in this workspace.', 'Change it however you like.', 'Choose it in any chat, or make it your default.'];
    if (plugin.kind === 'plugin') return [];
    return [
        'The assistant can use it in this workspace’s chats.',
        ...(plugin.connector.signIn === 'members' ? ['Each person signs in with their own account.'] : []),
        'The person who sets it up chooses which actions it can take.',
    ];
});
</script>

<template>
    <article class="shop-page" data-testid="shop-plugin-page">
        <div class="shop-reading">
            <header class="flex min-w-0 items-center gap-4">
                <ShopArtwork :plugin="plugin" tile class="size-20 shrink-0 rounded-2xl" />
                <div class="min-w-0">
                    <component :is="standalone ? 'h1' : 'h2'" class="text-2xl font-semibold leading-tight wrap-anywhere outline-none" tabindex="-1" data-shop-heading>{{ plugin.name }}</component>
                    <p class="mt-1 text-sm text-(--ui-text-muted)">{{ plugin.publisherName }}</p>
                </div>
            </header>

            <div class="shop-about">
                <p class="max-w-[65ch] text-base">{{ plugin.summary }}</p>

                <p v-if="unavailable" class="text-sm text-(--ui-text-muted)" role="status" data-testid="shop-details-unavailable">This {{ SHOP_KIND_LABELS[plugin.kind].one.toLowerCase() }} is no longer available in the Shop.</p>
                <div v-else-if="details || failed" class="or3-new-content flex min-w-0 flex-col gap-6">
                    <p v-if="details?.mediaPending && !media" class="or3-loading-delay text-sm text-(--ui-text-muted)" role="status">Loading screenshots and description…</p>
                    <section v-if="details?.promptText">
                        <h3 class="text-base font-semibold">The prompt</h3>
                        <p class="shop-prompt" data-testid="shop-prompt-text">{{ details.promptText }}</p>
                    </section>
                    <section v-else-if="screenshots.length">
                        <div v-if="screenshots.length > 1" class="mb-2 flex items-center justify-between gap-2">
                            <span class="rounded-full bg-(--ui-bg-elevated) px-2 py-1 text-xs text-(--ui-text-muted)">{{ screenshots.length }} screenshots</span>
                            <div class="flex gap-1">
                                <UButton size="sm" color="neutral" variant="ghost" square icon="i-lucide-chevron-left" aria-label="Previous screenshot" @click="scrollScreenshots(-1)" />
                                <UButton size="sm" color="neutral" variant="ghost" square icon="i-lucide-chevron-right" aria-label="Next screenshot" @click="scrollScreenshots(1)" />
                            </div>
                        </div>
                        <ul ref="screenshot-strip" class="shop-shots" aria-label="Screenshots">
                            <li v-for="({ url, alt }, index) in screenshots" :key="`${url}:${index}`">
                                <p v-if="failedScreenshots.has(url)" class="shop-shot flex items-center justify-center px-3 text-sm text-(--ui-text-muted)">Screenshot unavailable</p>
                                <a v-else :href="url" target="_blank" rel="noopener noreferrer" class="block rounded-(--md-border-radius)">
                                    <img
                                        :src="url"
                                        :alt="alt || `${plugin.name} screenshot ${index + 1}`"
                                        class="shop-shot object-contain"
                                        loading="lazy"
                                        decoding="async"
                                        referrerpolicy="no-referrer"
                                        @error="failedScreenshots.add(url)"
                                    >
                                    <span class="sr-only">(opens in a new tab)</span>
                                </a>
                            </li>
                        </ul>
                    </section>

                    <div v-if="(plugin.kind !== 'prompt' || details?.promptText) && ((failed && (plugin.kind === 'plugin' || plugin.listed)) || media?.detailsAvailable === false)" class="flex flex-wrap items-center gap-3 text-sm text-(--ui-text-muted)" role="status" data-testid="shop-details-unavailable">
                        <span>{{ plugin.kind === 'plugin' ? 'Screenshots and the full description are' : 'The full details are' }} temporarily unavailable.</span>
                        <UButton size="sm" color="neutral" variant="soft" :loading="checking" @click="$emit('refresh')">Try again</UButton>
                    </div>
                    <section v-if="media?.description">
                        <h3 class="text-base font-semibold">About</h3>
                        <p class="mt-2 max-w-[65ch] whitespace-pre-wrap text-sm wrap-anywhere">{{ media.description }}</p>
                    </section>

                    <section>
                        <h3 class="text-base font-semibold">Details</h3>
                        <dl class="mt-2 grid max-w-md grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
                            <template v-for="[name, value] in facts" :key="name">
                                <dt class="text-(--ui-text-muted)">{{ name }}</dt>
                                <dd class="wrap-anywhere">{{ value }}</dd>
                            </template>
                        </dl>
                        <UButton v-if="media?.sourceUrl" :to="media.sourceUrl" external target="_blank" rel="noopener noreferrer" class="mt-3" size="sm" color="neutral" variant="soft" icon="i-lucide-code">
                            Source code
                        </UButton>
                    </section>
                </div>
                <div v-else class="or3-loading-delay flex flex-col gap-6" role="status">
                    <span class="sr-only">Loading…</span>
                    <USkeleton aria-hidden="true" class="h-40 w-full max-w-[65ch]" />
                    <USkeleton aria-hidden="true" class="h-24 w-full max-w-md" />
                </div>
            </div>
        </div>
        <aside v-if="!unavailable" class="shop-buy" :aria-label="`Get ${plugin.name}`">
            <p class="text-lg font-semibold">{{ terms }}</p>
            <p v-if="cost" class="text-sm" data-testid="shop-cost-note">{{ cost }}</p>
            <ShopListingAction v-if="plugin.kind !== 'plugin'" :item="plugin" :prompt-text="details?.promptText" :detail-failed="failed || media?.detailsAvailable === false" :standalone="standalone" @refresh="$emit('refresh')" />
            <UButton v-else-if="standalone && plugin.action === 'open'" :to="workspaceLink" size="lg" block>Continue in workspace</UButton>
            <ShopActionButton v-else :plugin="plugin" :checking="checking" size="lg" block @updated="$emit('updated', $event)" @refresh="$emit('refresh')" />
            <div v-if="shareable && plugin.listed" class="space-y-2">
                <UButton color="neutral" variant="outline" icon="i-lucide-link" size="sm" block @click="copyLink">Copy link</UButton>
                <p role="status" class="text-sm text-(--ui-text-muted) empty:hidden">{{ linkFeedback }}</p>
                <input v-if="manualLink" ref="copy-control" :value="manualLink" :aria-label="`${SHOP_KIND_LABELS[plugin.kind].one} link`" readonly class="w-full rounded-(--md-border-radius) border border-(--ui-border) px-2 py-1 text-sm" @focus="copyControl?.select()">
            </div>
        </aside>
        <aside v-if="plugin.kind === 'plugin' || !unavailable" class="shop-permissions" aria-label="Permissions and setup">
            <ShopPermissions
                v-if="plugin.kind === 'plugin'"
                :permissions="plugin.permissions"
                :pending-approval="plugin.action === 'needs-approval'"
                :unavailable="unavailable || (!plugin.version && !plugin.permissions.length) || (plugin.action === 'unavailable' && !plugin.permissions.length)"
            />
            <div v-else-if="!unavailable">
                <p class="text-sm font-medium">What to expect</p>
                <ul class="mt-2 flex flex-col gap-2">
                    <li v-for="line in expectations" :key="line" class="flex items-start gap-2 text-sm text-(--ui-text-muted)">
                        <UIcon name="i-lucide-check" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                        <span class="min-w-0">{{ line }}</span>
                    </li>
                </ul>
            </div>
        </aside>
    </article>
</template>

<style scoped>
.shop-page {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.5rem;
}

.shop-reading { display: contents; }
.shop-about { order: 1; }
.shop-permissions { order: 2; }

.shop-buy,
.shop-permissions {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    align-self: start;
    padding: 1rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container-low, var(--ui-bg-elevated));
}

.shop-about {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    min-width: 0;
}

.shop-prompt {
    max-width: 65ch;
    margin-top: 0.5rem;
    padding: 1rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    background: var(--md-surface-container-low, var(--ui-bg-elevated));
    font-size: 0.875rem;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

.shop-shots {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: min(100%, 32rem);
    gap: 0.75rem;
    overflow-x: auto;
    padding: 4px;
    margin: -4px;
    scroll-snap-type: x proximity;
}

.shop-shots > * {
    scroll-snap-align: start;
}

.shop-shot {
    width: 100%;
    aspect-ratio: 16 / 9;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    background: var(--ui-bg-elevated);
}

@container shop (min-width: 800px) {
    .shop-page {
        grid-template-columns: minmax(0, 1fr) 20rem;
        grid-template-rows: auto 1fr;
        column-gap: 2rem;
    }

    .shop-reading {
        display: flex;
        flex-direction: column;
        gap: 1.5rem;
        min-width: 0;
        grid-row: 1 / span 2;
    }
}
</style>
