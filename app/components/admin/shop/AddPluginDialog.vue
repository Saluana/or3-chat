<template>
    <AppModal
        :open="open"
        size="md"
        :title="hiddenOffer ? 'Review saved version' : keepCount === null ? 'Add to Shop' : `Include ${review?.name} in the plan?`"
        :dismissible="!step"
        :ui="{ content: 'h-[min(44rem,calc(100dvh-2rem))]!' }"
        @update:open="(value: boolean) => { if (!step) emit('update:open', value); }"
        @after:leave="emit('closed')"
    >
        <!-- Find a plugin -->
        <div v-if="!selected" class="or3-new-content space-y-4">
            <p class="text-sm">Browse public releases here. For site purchases, open
                <ULink class="underline" to="/admin/shop/pro">OR3 Pro → Included versions</ULink>.
                Personal purchases stay in your <ULink class="underline" to="/chat?dashboard=library">Marketplace Library</ULink>.
            </p>
            <UInput v-model="search" type="search" icon="i-lucide-search" size="lg" placeholder="Search the marketplace" aria-label="Search the marketplace" maxlength="80" class="w-full" @update:model-value="onSearch" />
            <UAlert v-if="searchError" role="alert" color="error" variant="soft" title="Could not search the marketplace" :description="searchError">
                <template #actions><UButton color="neutral" variant="outline" @click="find">Try again</UButton></template>
            </UAlert>
            <p v-else role="status" class="text-sm text-[var(--md-on-surface-variant)]">{{ results.length ? `${total} ${total === 1 ? 'plugin' : 'plugins'}` : searching ? 'Searching…' : 'No plugins match.' }}</p>
            <ul class="divide-y divide-[var(--md-outline-variant)]" :aria-busy="searching">
                <li v-for="item in results" :key="item.pluginId" class="flex items-center gap-3 py-3">
                    <MarketplaceCatalogIcon :listing="item.listing" class="size-8 shrink-0 text-2xl" />
                    <div class="min-w-0 flex-1">
                        <p class="font-medium wrap-anywhere">{{ item.name ?? item.pluginId }}</p>
                        <p class="text-sm text-[var(--md-on-surface-variant)] wrap-anywhere">{{ item.publisher?.displayName }}</p>
                        <p class="line-clamp-2 text-sm text-[var(--md-on-surface-variant)]">{{ item.summary }}</p>
                    </div>
                    <div v-if="offerOf(item.pluginId)?.listed === false" class="text-end">
                        <UBadge color="neutral" variant="soft">Hidden in Shop</UBadge>
                        <p class="mt-1 text-xs text-(--ui-text-muted)">Unhide from the Shop offers list</p>
                    </div>
                    <UBadge v-else-if="offerOf(item.pluginId)?.listed" color="neutral" variant="soft">In the Shop</UBadge>
                    <UButton v-else color="neutral" variant="soft" :aria-label="`Choose ${item.name ?? item.pluginId}`" @click="choose(item.pluginId)">Choose</UButton>
                </li>
            </ul>
            <UButton v-if="results.length < total && !searchError" color="neutral" variant="soft" :loading="searching" @click="more">Show more</UButton>
        </div>

        <p v-else-if="reviewing" role="status" class="or3-loading-delay text-sm text-[var(--md-on-surface-variant)]">Checking this plugin…</p>
        <UAlert v-else-if="!review" role="alert" color="error" variant="soft" title="This plugin cannot be added right now" :description="failure">
            <template #actions>
                <UButton color="neutral" variant="outline" @click="choose(selected, selectedVersion)">Try again</UButton>
                <UButton v-if="paid && !saved" color="neutral" variant="outline" to="/admin/shop/pro">Check OR3 Pro versions</UButton>
            </template>
        </UAlert>

        <div v-else-if="keepCount !== null" ref="message" tabindex="-1" class="or3-new-content space-y-3 outline-none" data-testid="shop-add-keep">
            <p class="text-lg font-medium">About {{ keepCount }} {{ keepCount === 1 ? 'person' : 'people' }} will keep this plugin.</p>
            <p class="text-sm">They can already use it, so it stays theirs. <strong>New users need their own Cloud access. Trials and complimentary access count.</strong></p>
        </div>

        <!-- Decide -->
        <div v-else class="or3-new-content wrap-anywhere divide-y divide-[var(--md-outline-variant)]" data-testid="shop-add-review">
            <div class="flex items-start gap-4 pb-5">
                <MarketplaceCatalogIcon :listing="{ manifestIcon: review.icon, icon: review.icon }" class="size-12 shrink-0 text-4xl" />
                <div class="min-w-0">
                    <h3 ref="reviewHeading" tabindex="-1" class="text-lg font-semibold wrap-anywhere">{{ review.name }}</h3>
                    <p class="text-sm text-[var(--md-on-surface-variant)]">{{ review.publisherName }}</p>
                    <p class="mt-1 wrap-anywhere">{{ review.summary }}</p>
                </div>
            </div>

            <div class="review-row">
                <h4 id="shop-add-version">Version</h4>
                <p v-if="review.installed">{{ review.version }}, already installed on this site</p>
                <div v-else-if="review.access" class="space-y-1">
                    <p>{{ review.version }}</p>
                    <p v-if="review.installedVersion" class="text-sm">
                        This replaces {{ review.installedVersion }} for workspaces using this plugin.
                        Back up the current package, settings and data before continuing.
                    </p>
                </div>
                <USelect v-else :model-value="review.version" :items="review.versions" aria-labelledby="shop-add-version" class="w-40" :disabled="Boolean(step)" @update:model-value="choose(review.pluginId, $event)" />
            </div>
            <div v-if="blocked" role="alert" class="space-y-2 py-4">
                <h4 class="font-semibold">This site can’t run {{ review.name }} {{ review.version }}</h4>
                <ul class="list-disc ps-5 text-sm">
                    <li v-for="issue in review.hostBlockers" :key="issue.code + issue.subject">{{ issue.message }}</li>
                </ul>
                <p class="text-sm">Choose a compatible plugin version or update OR3 Chat, then check again. No changes were made.</p>
            </div>
            <div v-if="review.access" class="review-row">
                <h4>Compatibility</h4>
                <ProReport :report="compatibility?.envelopeDigest === review.access.envelopeDigest ? compatibility : undefined" :chat-version="currentChat" :supported="!!supported" />
            </div>
            <div v-if="review.access" class="review-row">
                <h4>Source</h4>
                <p>OR3 Pro · {{ siteLabel }} · {{ review.pluginId }}</p>
            </div>
            <div v-if="!hiddenOffer" class="review-row">
                <h4 id="shop-add-access">{{ review.access ? 'Member access' : 'Access' }}</h4>
                <div class="space-y-2">
                    <div role="group" aria-labelledby="shop-add-access" class="flex gap-2">
                        <UButton color="neutral" :variant="terms === 'free' ? 'solid' : 'soft'" :aria-pressed="terms === 'free'" :disabled="Boolean(step)" @click="terms = 'free'">Free</UButton>
                        <UButton color="neutral" :variant="terms === 'plan' ? 'solid' : 'soft'" :aria-pressed="terms === 'plan'" :disabled="Boolean(step) || Boolean(planBlocked)" :aria-describedby="planBlocked ? 'shop-add-plan-blocked' : undefined" @click="terms = 'plan'">In plan</UButton>
                    </div>
                    <p v-if="planBlocked" id="shop-add-plan-blocked" class="text-sm text-[var(--md-on-surface-variant)]">{{ planBlocked }}</p>
                    <p v-else-if="terms === 'plan'" class="text-sm text-(--md-on-surface-variant)">Includes paid plans, active trials and complimentary Cloud access.</p>
                    <p v-for="warning in dependencyWarnings(review, terms, plugins)" :key="warning" class="text-sm">{{ warning }}</p>
                </div>
            </div>
            <div class="review-row">
                <h4>Permissions</h4>
                <div class="space-y-2">
                    <p v-if="review.trusted">This plugin runs with the same access as the site itself. Add it only if you trust {{ review.publisherName || 'the developer' }}.</p>
                    <ShopPermissions :permissions="review.permissions" />
                    <p v-if="review.hosts.length" class="text-sm wrap-anywhere">Can connect to {{ review.hosts.join(', ') }}.</p>
                </div>
            </div>
            <div class="review-row">
                <h4>Outside costs</h4>
                <p class="wrap-anywhere">{{ review.externalCostNote ?? 'The developer lists none.' }}</p>
            </div>
            <div v-if="review.requires.length" class="review-row">
                <h4>Also needs</h4>
                <div>
                    <p class="wrap-anywhere">{{ review.requires.map(({ name }) => name).join(', ') }}</p>
                    <p v-if="missing.length" role="alert" class="mt-1 text-sm">Add {{ missing.map(({ name }) => name).join(', ') }} first. This plugin cannot run without it.</p>
                </div>
            </div>
            <details class="or3-details py-4" :open="licenseDecision">
                <summary class="cursor-pointer font-semibold">License · <span class="font-normal wrap-anywhere">{{ review.license.expression }}</span></summary>
                <div class="mt-3 space-y-3">
                    <pre tabindex="0" role="region" aria-label="License text" class="max-h-56 overflow-y-auto rounded-[var(--md-border-radius-small,0.375rem)] border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] p-3 text-xs whitespace-pre-wrap break-words">{{ review.license.text }}</pre>
                    <template v-if="licenseDecision">
                        <URadioGroup v-if="alternatives.length > 1" v-model="alternative" legend="License you are relying on" :items="alternatives" :disabled="Boolean(step)" color="neutral" variant="card" />
                        <UCheckbox v-if="rule === 'needs-confirmation' && (alternatives.length < 2 || alternative)" v-model="confirmed" :ui="{ base: 'app-modal-row-target' }" label="I have read this license and it lets this site charge" description="Limiting a plugin to people on the plan counts as charging." :disabled="Boolean(step)" />
                    </template>
                </div>
            </details>
            <div v-if="!review.installed && !review.workspaceId" class="review-row">
                <h4>Check it in</h4>
                <div>
                    <UButton color="neutral" variant="soft" :disabled="Boolean(step)" @click="workspaceOpen = true">{{ workspace?.name ?? 'Choose a workspace' }}</UButton>
                    <p class="mt-1 text-sm text-[var(--md-on-surface-variant)]">The plugin is tested there before it is added. It stays off.</p>
                </div>
            </div>
            <div v-if="review.access" class="space-y-2 py-4">
                <p v-if="hiddenOffer">This listing stays hidden. Installation does not grant member access. Manage visibility in <ULink class="underline" to="/admin/shop/plugins">Shop → Plugins</ULink>.</p>
                <p v-if="review.offer?.listed && existingListing">Already in the Shop. Review changes and manage access in <ULink class="underline" to="/admin/shop/plugins">Shop → Plugins</ULink>.</p>
                <UCheckbox v-if="!existingListing" v-model="approved" :disabled="Boolean(step)" label="I approve this version for this site"
                    :description="`${review.name} ${review.version} · ${review.license.expression}`" />
            </div>
        </div>

        <div v-if="review && (step || setup || notice || failure)" ref="status" tabindex="-1" class="mt-4 outline-none">
            <p v-if="step" role="status" class="flex items-center gap-2 text-sm"><UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" aria-hidden="true" />{{ progress }}</p>
            <UAlert v-else-if="setup" role="alert" color="warning" variant="soft" :title="`${review.name} needs setup first`" description="Fill in its settings in the Marketplace, then come back and select Continue. It is not in the Shop yet.">
                <template #actions><UButton :to="setupLink" target="_blank" color="neutral" variant="outline" trailing-icon="i-lucide-external-link">Open setup</UButton></template>
            </UAlert>
            <UAlert v-else-if="failure" role="alert" color="error" variant="soft" :title="hiddenOffer ? 'Installation incomplete' : 'Not added to the Shop'" :description="failure" />
            <p v-else role="status" class="text-sm font-medium">{{ notice }}</p>
        </div>

        <div v-if="report && !step" class="mt-3 space-y-2">
            <UButton color="neutral" variant="outline" icon="i-lucide-copy" @click="copyReport">Copy diagnostics</UButton>
            <p v-if="copyStatus" role="status" class="text-sm">{{ copyStatus }}</p>
            <details :open="copyFailed">
                <summary class="cursor-pointer text-sm">View diagnostics</summary>
                <pre class="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all select-text text-xs">{{ report }}</pre>
            </details>
        </div>
        <template #footer>
            <p v-if="review && !existingListing && keepCount === null && !failure && !blocked" class="me-auto min-w-0 wrap-anywhere text-sm max-sm:w-full">{{ summary }}</p>
            <UButton v-if="step" color="neutral" variant="soft" size="modal" :disabled="!canStop" @click="stop()">{{ stopping ? 'Stopping…' : 'Stop' }}</UButton>
            <UButton v-else-if="keepCount !== null" color="neutral" variant="soft" size="modal" @click="keepCount = null">Back</UButton>
            <UButton v-else-if="selected && !pluginId" color="neutral" variant="soft" size="modal" @click="back">Back</UButton>
            <UButton v-else color="neutral" variant="soft" size="modal" @click="emit('update:open', false)">Cancel</UButton>
            <UButton v-if="review && (blocked || recheck)" color="neutral" size="modal" :disabled="reviewing || Boolean(step)" @click="choose(review.pluginId, review.version)">Check again</UButton>
            <UButton v-else-if="review && !existingListing" color="neutral" size="modal" :loading="Boolean(step)" :disabled="Boolean(step) || !ready" @click="submit">{{ keepCount !== null ? 'Confirm and add' : setup || failure ? 'Continue' : hiddenOffer ? 'Install and keep hidden' : 'Add to Shop' }}</UButton>
        </template>
    </AppModal>
    <WorkspaceSelector v-model="workspaceOpen" description="Choose where to test this plugin before it is added" @select="workspace = $event" />
</template>

<script setup lang="ts">
import { version as currentChat } from '~~/package.json';
import type { ProCompatibilityItem } from '~~/shared/pro/compatibility';
import ProReport from './ProReport.vue';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { ProReviewQuery } from '~~/shared/pro/releases';
import type { AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { AdminShopReview } from '~~/server/api/admin/shop/marketplace/[pluginId].get';
import type { ShopTerms } from '~~/shared/shop/contracts';
import { chargeRule } from '~~/shared/shop/license';
import WorkspaceSelector from '~/components/admin/WorkspaceSelector.vue';
import MarketplaceCatalogIcon from '~/components/marketplace/MarketplaceCatalogIcon.vue';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';
import AppModal from '~/components/ui/AppModal.vue';
import { readShopReview, useAddToShop } from '~/composables/admin/useAddToShop';
import { dependencyWarnings, shopAdminError } from '~/utils/admin/shop-offers';

const props = defineProps<{
    open: boolean;
    /** Skips the search for a plugin that was already started. */
    pluginId?: string;
    saved?: ProReviewQuery;
    siteLabel?: string;
    compatibility?: ProCompatibilityItem;
    supported?: boolean;
    plugins: readonly AdminShopPlugin[];
}>();
const emit = defineEmits<{ 'update:open': [value: boolean]; added: [message: string]; closed: [] }>();

interface CatalogItem { pluginId: string; name?: string; summary?: string; publisher?: { displayName?: string }; listing?: Record<string, unknown> }
const PAGE_SIZE = 24;
const search = ref('');
const results = shallowRef<CatalogItem[]>([]);
const total = ref(0);
const page = ref(1);
const searching = ref(false);
const searchError = ref('');
const offerOf = (pluginId: string) => props.plugins.find((plugin) => plugin.pluginId === pluginId)?.offer;

let searchGeneration = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
async function find(): Promise<void> {
    const current = ++searchGeneration;
    searching.value = true;
    searchError.value = '';
    try {
        const answer = await $fetch<{ configured: boolean; catalog: { items?: CatalogItem[]; total?: number } | null }, '/api/admin/plugins/site-catalog'>('/api/admin/plugins/site-catalog', {
            query: { search: search.value.trim() || undefined, page: page.value, pageSize: PAGE_SIZE },
        });
        if (current !== searchGeneration) return;
        if (!answer.configured) searchError.value = 'This site is not connected to a marketplace.';
        const items = answer.catalog?.items ?? [];
        results.value = page.value === 1 ? items : [...results.value, ...items];
        total.value = answer.catalog?.total ?? results.value.length;
    } catch {
        if (current === searchGeneration) searchError.value = 'The marketplace could not be reached. Nothing was changed.';
    } finally {
        if (current === searchGeneration) searching.value = false;
    }
}
function onSearch() {
    clearTimeout(searchTimer);
    searchGeneration++;
    searching.value = true;
    page.value = 1;
    searchTimer = setTimeout(find, 250);
}
function more() {
    page.value++;
    void find();
}

const approved = ref(false);
const selectedVersion = ref<string>();
const reviewHeading = useTemplateRef<HTMLElement>('reviewHeading');
const selected = ref<string | null>(null);
const review = shallowRef<AdminShopReview | null>(null);
const reviewing = ref(false);
const terms = ref<ShopTerms['kind']>('free');
const alternative = ref<string>();
const confirmed = ref(false);
const workspace = ref<{ id: string; name: string } | null>(null);
const workspaceOpen = ref(false);
const keepCount = ref<number | null>(null);
/** The workspace holding a plugin that waits for its settings. */
const setup = ref<string | null>(null);
const failure = ref('');
const blocked = computed(() => Boolean(review.value?.hostBlockers?.length));
const recheck = ref(false);
const operationReport = ref('');
const copyStatus = ref('');
const copyFailed = ref(false);
const report = computed(() => {
    const item = review.value;
    if (!item || !blocked.value) return operationReport.value;
    return JSON.stringify({
        pluginId: item.pluginId, version: item.version, chatVersion: currentChat,
        stage: 'compatibility', releaseId: item.releaseId, issues: item.hostBlockers,
    }, null, 2);
});
watch(report, () => { copyStatus.value = ''; copyFailed.value = false; });
async function copyReport() {
    try {
        await navigator.clipboard.writeText(report.value);
        copyStatus.value = 'Diagnostics copied';
    } catch {
        copyFailed.value = true;
        copyStatus.value = 'Select the report below and copy it manually.';
    }
}
const paid = ref(false);
const notice = ref('');
const message = useTemplateRef<HTMLElement>('message');
const statusArea = useTemplateRef<HTMLElement>('status');
const { step, stopping, canStop, checking, run, stop } = useAddToShop();

let reviewGeneration = 0;
async function choose(pluginId: string, version?: string) {
    const current = ++reviewGeneration;
    selected.value = pluginId;
    selectedVersion.value = version;
    reviewing.value = true;
    paid.value = false;
    show(null);
    try {
        const answer = await readShopReview(pluginId, version, props.saved);
        if (current === reviewGeneration) show(answer);
    } catch (error) {
        if (current !== reviewGeneration) return;
        const problem = shopAdminError(error, props.saved
            ? 'Check the Pro connection and reopen this version from Previously saved.'
            : 'The marketplace could not be reached. Nothing was changed.');
        paid.value = problem.code === 'paid';
        failure.value = paid.value && !props.saved
            ? 'Personal purchases stay in Marketplace Library. If your site owns this release, check OR3 Pro → Included versions.'
            : problem.message;
    } finally {
        if (current === reviewGeneration) {
            reviewing.value = false;
            await nextTick();
            reviewHeading.value?.focus();
        }
    }
}
function show(next: AdminShopReview | null) {
    review.value = next;
    operationReport.value = '';
    recheck.value = false;
    approved.value = false;
    if (next?.access) terms.value = next.offer?.terms.kind ?? 'free';
    alternative.value = undefined;
    confirmed.value = false;
    keepCount.value = null;
    setup.value = null;
    failure.value = '';
    notice.value = '';
    if (planBlocked.value) terms.value = 'free';
}
function back() {
    reviewGeneration++;
    selected.value = null;
    show(null);
}

const rule = computed(() => review.value ? chargeRule(review.value.license.expression, alternative.value) : 'must-be-free');
const planBlocked = computed(() => !review.value ? null
    : review.value.license.rule === 'must-be-free' ? 'The license only lets you offer this plugin for free.'
    : !review.value.planAvailable ? 'In plan needs OR3 Cloud billing.' : null);
const alternatives = computed(() => (review.value?.license.alternatives ?? []).map((value) => {
    const free = chargeRule(review.value!.license.expression, value) === 'must-be-free';
    return { label: value, value, disabled: free, description: free ? 'Only lets you offer the plugin for free.' : undefined };
}));
const hiddenOffer = computed(() => !!review.value?.access && review.value.offer?.listed === false);
/** The license opens by itself only when there is something to decide. */
const licenseDecision = computed(() => !hiddenOffer.value && terms.value === 'plan' && (alternatives.value.length > 1 || rule.value === 'needs-confirmation'));
const missing = computed(() => review.value?.requires.filter(({ installed }) => !installed) ?? []);
const workspaceId = computed(() => review.value?.workspaceId ?? workspace.value?.id ?? '');
const existingListing = computed(() => review.value?.access && review.value.offer &&
    review.value.installed && review.value.approved);
const ready = computed(() => review.value && !blocked.value && !recheck.value && !existingListing.value && (!review.value.access || approved.value) && !missing.value.length && (review.value.installed || workspaceId.value) &&
    (!licenseDecision.value || ((alternatives.value.length < 2 || alternative.value) && (rule.value === 'allowed' || confirmed.value))));
const summary = computed(() => {
    const { installed, installedVersion, name, version } = review.value!;
    if (hiddenOffer.value) return `${name} ${version} will stay hidden in the Shop.`;
    if (!installed && installedVersion) return `${name} ${version} will replace ${installedVersion} and appear in the Shop.`;
    return installed ? `${name} will appear in the Shop.` : `${name} will be installed and appear in the Shop.`;
});
const progress = computed(() => step.value === 'approve' ? 'Checking this plugin…'
    : step.value === 'list' ? 'Adding it to the Shop…'
    : checking.value === 'checking' ? 'Making sure it starts…' : 'Installing…');
const setupLink = computed(() => `/chat?${new URLSearchParams({ dashboard: 'marketplace', plugin: review.value!.pluginId, workspace: setup.value ?? '', setup: '1' })}`);

async function submit() {
    if (!review.value || step.value || !ready.value) return;
    const { name } = review.value;
    const keepConfirmed = keepCount.value !== null;
    setup.value = null;
    failure.value = '';
    notice.value = '';
    operationReport.value = '';
    const outcome = await run(review.value, {
        terms: terms.value, selectedAlternative: alternatives.value.length > 1 ? alternative.value : undefined,
        licenseConfirmed: confirmed.value, workspaceId: workspaceId.value, keepConfirmed,
    });
    switch (outcome.status) {
        case 'installed-hidden':
            emit('added', `${name} is installed. The Shop listing stays hidden.`);
            return;
        case 'added':
            emit('added', `${name} is in the Shop.${outcome.kept ? ` ${outcome.kept} ${outcome.kept === 1 ? 'person keeps' : 'people keep'} it. New users need the plan.` : ''}`);
            return;
        case 'keep':
            keepCount.value = outcome.count;
            await nextTick();
            message.value?.focus();
            return;
        case 'changed':
            show(outcome.review);
            if (!blocked.value) failure.value = 'This plugin changed since you opened it. Review it again before continuing.';
            break;
        case 'setup': setup.value = outcome.workspaceId; break;
        case 'stopped': notice.value = 'Stopped. Nothing was added to the Shop.'; break;
        case 'failed':
            failure.value = outcome.message;
            operationReport.value = outcome.report ?? '';
            recheck.value = !!outcome.recheck;
            break;
    }
    await nextTick();
    statusArea.value?.focus();
}

// A confirmation covers one basis only.
watch([alternative, terms], () => { confirmed.value = false; });
onMounted(() => props.pluginId ? choose(props.pluginId, props.saved?.version) : find());
onBeforeUnmount(() => {
    clearTimeout(searchTimer);
    searchGeneration++;
    reviewGeneration++;
});
</script>

<style scoped>
.review-row {
    display: grid;
    grid-template-columns: 8.5rem minmax(0, 1fr);
    align-items: start;
    gap: 0.5rem 1rem;
    padding-block: 1rem;
}

.review-row h4 {
    font-weight: 600;
}

@media (max-width: 30rem) {
    .review-row {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
