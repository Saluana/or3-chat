<template>
    <AppModal
        :open="open"
        size="md"
        :title="preview === null ? `${show && !plugin.offer?.listed ? 'List' : 'Edit'} ${plugin.name}` : `Move ${plugin.name} into the plan?`"
        :description="preview === null ? 'Choose the terms, then review permissions and the license.' : 'Check who keeps this plugin before confirming.'"
        :dismissible="!saving"
        @update:open="(value: boolean) => { if (!saving) emit('update:open', value); }"
        @after:leave="emit('closed')"
    >
        <div v-if="preview !== null" ref="impact" tabindex="-1" class="or3-new-content space-y-3 outline-none" data-testid="shop-offer-impact">
            <p class="text-lg font-medium">{{ keeps(preview, 'About ') }}</p>
            <p class="text-sm">This covers everyone who can use it now in a workspace, even if they never opened it, and everyone who already added it. Each person is counted once, and it stays theirs.</p>
            <p class="text-sm"><strong>New users need their own Cloud access.</strong> Trials and complimentary access count.</p>
            <p class="text-sm opacity-70">The list is fixed when you confirm, so the final number can differ if people join or leave before then.</p>
        </div>

        <p v-else-if="checkingImpact" role="status" class="or3-loading-delay text-sm opacity-70">Checking who keeps this plugin…</p>

        <div v-else class="or3-new-content space-y-6">
            <div class="space-y-2">
                <URadioGroup v-model="terms" legend="Who can use it" :items="termItems" :disabled="saving" color="neutral" variant="card" />
                <UAlert v-for="warning in dependencyWarnings(plugin, terms, plugins)" :key="warning" color="warning" variant="soft" title="Required plugin" :description="warning" />
            </div>

            <section aria-labelledby="shop-review-permissions">
                <h3 id="shop-review-permissions" class="text-sm font-medium">Permissions</h3>
                <p v-if="plugin.release?.permissions.length" class="mt-1 mb-3 text-sm opacity-70">Every workspace that adds it allows these.</p>
                <ShopPermissions :permissions="plugin.release?.permissions ?? []" />
            </section>

            <section aria-labelledby="shop-review-license" class="space-y-3">
                <div>
                    <h3 id="shop-review-license" class="text-sm font-medium">License</h3>
                    <p class="mt-1 text-sm break-words">{{ license?.expression ?? plugin.release?.license.expression }}, version {{ plugin.release?.version }}</p>
                    <p v-if="plugin.offer?.review === 'license'" class="mt-1 text-sm">This differs from the license you reviewed before.</p>
                </div>
                <p v-if="licenseLoading" role="status" class="or3-loading-delay text-sm opacity-70">Loading the license text…</p>
                <UAlert v-else-if="!license && !failure?.stale" role="alert" color="error" variant="soft" title="Could not load the license text" description="You need to be able to read it before listing the plugin.">
                    <template #actions><UButton color="neutral" variant="outline" @click="loadLicense">Try again</UButton></template>
                </UAlert>
                <pre v-else-if="license" tabindex="0" role="region" aria-label="License text" class="max-h-64 overflow-y-auto rounded-[var(--md-border-radius-small,0.375rem)] border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] p-3 text-xs whitespace-pre-wrap break-words">{{ license.text }}</pre>

                <template v-if="license && terms === 'plan' && rule !== 'must-be-free'">
                    <URadioGroup v-if="alternatives.length > 1" v-model="alternative" legend="License you are relying on" :items="alternatives" :disabled="saving" color="neutral" variant="card" />
                    <p v-if="rule === 'allowed'" class="text-sm opacity-70">This open-source license lets you charge.</p>
                    <UCheckbox v-else-if="alternatives.length < 2 || alternative" v-model="confirmed" :ui="{ base: 'app-modal-row-target' }" label="I have read this license and it lets this site charge" description="Limiting a plugin to people on the plan counts as charging." :disabled="saving" />
                </template>
            </section>
        </div>

        <UAlert v-if="failure" ref="failureAlert" role="alert" class="mt-5" color="error" variant="soft" title="Not saved" :description="failure.message">
            <template v-if="failure.stale" #actions><UButton color="neutral" variant="outline" @click="emit('stale')">Review current version</UButton></template>
        </UAlert>

        <template #footer>
            <UButton v-if="preview === null" color="neutral" variant="ghost" size="modal" :disabled="saving" @click="emit('update:open', false)">Cancel</UButton>
            <UButton v-else color="neutral" variant="ghost" size="modal" :disabled="saving" @click="back">Back</UButton>
            <UButton size="modal" :loading="saving || checkingImpact" :disabled="saving || checkingImpact || !license || failure?.stale" @click="submit">{{ submitLabel }}</UButton>
        </template>
    </AppModal>
</template>

<script setup lang="ts">
import type { AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { ShopOffer, ShopTerms } from '~~/shared/shop/contracts';
import { chargeRule, licenseAlternatives } from '~~/shared/shop/license';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';
import AppModal from '~/components/ui/AppModal.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { dependencyWarnings, shopOfferError } from '~/utils/admin/shop-offers';

/** Mounted again for every review, so nothing carries over from an earlier one. */
const props = defineProps<{
    open: boolean;
    plugin: AdminShopPlugin;
    plugins: readonly AdminShopPlugin[];
    planAvailable: boolean;
    /** Terms already chosen in the list. */
    initialTerms?: ShopTerms['kind'];
    /** False keeps a hidden plugin hidden while its terms change. */
    show: boolean;
}>();
const emit = defineEmits<{ 'update:open': [value: boolean]; saved: [message: string]; stale: []; closed: [] }>();

const terms = ref<ShopTerms['kind']>(props.initialTerms ?? props.plugin.offer?.terms.kind ?? 'free');
const alternative = ref<string | undefined>(props.plugin.offer?.review === 'license' ? undefined : props.plugin.offer?.selectedAlternative);
const confirmed = ref(false);
const license = ref<{ expression: string; text: string; textSha256: string } | null>(null);
const licenseLoading = ref(true);
const preview = ref<number | null>(null);
const saving = ref(false);
const failure = ref<{ message: string; stale: boolean } | null>(null);
const impact = useTemplateRef<HTMLElement>('impact');
const failureAlert = useTemplateRef<{ $el: HTMLElement }>('failureAlert');

const expression = computed(() => license.value?.expression ?? props.plugin.release?.license.expression ?? '');
const mustBeFree = computed(() => chargeRule(expression.value) === 'must-be-free');
const rule = computed(() => chargeRule(expression.value, alternative.value));
const alternatives = computed(() => (licenseAlternatives(expression.value) ?? []).map((value) => {
    const free = chargeRule(expression.value, value) === 'must-be-free';
    return { label: value, value, disabled: free, description: free ? 'Only lets you offer the plugin for free.' : undefined };
}));
const termItems = computed(() => [
    { label: 'Free', value: 'free', description: 'Everyone on this site can add it.' },
    {
        label: 'Included in plan', value: 'plan', disabled: !props.planAvailable || mustBeFree.value,
        description: mustBeFree.value ? 'Not available. This license only lets you offer the plugin for free.'
            : !props.planAvailable ? 'Not available. This needs OR3 Cloud billing.'
            : 'Includes paid plans, active trials and complimentary Cloud access.',
    },
]);
/** The server makes the same decision. This only adds the step that explains it. */
const restricts = computed(() => terms.value === 'plan' && props.plugin.offer?.terms.kind !== 'plan');
const shouldCheckImpact = () => Boolean(props.initialTerms && restricts.value && rule.value === 'allowed' && !props.plugin.offer?.review);
const checkingImpact = ref(shouldCheckImpact());
const submitLabel = computed(() => preview.value !== null ? props.show ? 'Confirm and list' : 'Confirm'
    : restricts.value ? 'See who keeps it' : props.plugin.offer?.listed || !props.show ? 'Save listing' : 'Approve and list');
const keeps = (count: number, about = '') =>
    count === 0 ? 'Nobody has this plugin yet, so nobody needs to keep it.' : `${about}${count} ${count === 1 ? 'person' : 'people'} will keep this plugin.`;

async function loadLicense() {
    licenseLoading.value = true;
    try {
        const evidence = await $fetch<unknown, `/api/admin/shop/offers/${string}/license`>(`/api/admin/shop/offers/${encodeURIComponent(props.plugin.pluginId)}/license`);
        const release = props.plugin.release;
        if (!release || evidence.releaseId !== release.releaseId ||
            evidence.packageTreeSha256 !== release.packageTreeSha256) {
            license.value = null;
            failure.value = { message: 'The installed release changed. Review it again.', stale: true };
            return;
        }
        license.value = evidence;
    } catch {
        license.value = null;
    } finally {
        licenseLoading.value = false;
    }
}
onMounted(async () => {
    try {
        await loadLicense();
        // Nothing to decide about the license, so go straight to who keeps it.
        if (shouldCheckImpact()) await submit();
    } finally {
        checkingImpact.value = false;
    }
});

function back() {
    preview.value = null;
    failure.value = null;
}

async function submit() {
    if (saving.value || !license.value || !props.plugin.release) return;
    const action = restricts.value && preview.value === null ? 'preview' : 'list';
    saving.value = true;
    failure.value = null;
    try {
        const { kept } = await $fetch<{ offer: ShopOffer | null; kept: number }, '/api/admin/shop/offers'>('/api/admin/shop/offers', {
            method: 'POST', headers: ADMIN_HEADERS,
            body: {
                action,
                pluginId: props.plugin.pluginId,
                expectedRevision: props.plugin.offer?.revision ?? 0,
                terms: { kind: terms.value },
                featured: props.plugin.offer?.featured ?? false,
                listed: props.show,
                releaseId: props.plugin.release.releaseId,
                packageTreeSha256: props.plugin.release.packageTreeSha256,
                authoritySha256: props.plugin.release.authoritySha256,
                licenseExpression: license.value.expression,
                licenseTextSha256: license.value.textSha256,
                ...(terms.value === 'plan' && alternatives.value.length > 1 && alternative.value ? { selectedAlternative: alternative.value } : {}),
                licenseConfirmed: terms.value === 'plan' && confirmed.value,
            },
        });
        if (action === 'preview') {
            preview.value = kept;
            await nextTick();
            impact.value?.focus();
        } else {
            emit('saved', `${props.plugin.name} is ${props.show ? 'listed' : 'saved and stays hidden'}.${restricts.value ? ` ${kept === 0 ? 'Nobody had it before.' : `${kept} ${kept === 1 ? 'person keeps' : 'people keep'} it.`} New users need Cloud access.` : ''}`);
        }
    } catch (error) {
        failure.value = shopOfferError(error);
        checkingImpact.value = false;
        await nextTick();
        failureAlert.value?.$el.scrollIntoView({ block: 'nearest' });
    } finally {
        saving.value = false;
    }
}

// A confirmation covers one basis only.
watch([alternative, terms], () => { confirmed.value = false; });
</script>
