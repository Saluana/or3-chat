<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import SiteReleaseReview from '~/components/admin/SiteReleaseReview.vue';
import WorkspaceSelector from '~/components/admin/WorkspaceSelector.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useMarketplaceInstall, type MarketplaceUpdateCheckPlugin } from '~/composables/marketplace/useMarketplace';
import { isActiveAcquisitionStatus, type AcquisitionStatusView } from '~~/shared/plugins/acquisition/contracts';
import { acquisitionFailureHelp } from '~~/shared/plugins/acquisition/failure-presentation';
import type { AdminShop, AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';

interface Preview {
    pluginId: string;
    version: string;
    releaseId: string;
    packageTreeSha256: `sha256-${string}`;
    authoritySha256: string;
    requestedGrants: string[];
    authority: InstanceType<typeof SiteReleaseReview>['$props']['authority'];
    current: { revision: number; catalogVisible: boolean; approvedRelease: { version: string; releaseId: string; packageTreeSha256: string; authoritySha256: string } } | null;
}
const props = defineProps<{ entry: MarketplaceUpdateCheckPlugin; listing: AdminShopPlugin; schedulePreview?: <T>(read: () => Promise<T>) => Promise<T> }>();
const emit = defineEmits<{ busy: [value: boolean] }>();
const install = useMarketplaceInstall();
const preview = shallowRef<Preview>();
const choosing = ref(false);
const workspace = ref<{id: string; name: string}>();
const step = ref('');
const error = ref('');
const success = ref('');
const version = computed(() => props.entry.reviewVersion ?? props.entry.latestVersion);
const workspaceId = computed(() => props.entry.updateScope?.workspaceId ?? workspace.value?.id);
const changed = 'The release or listing changed. Check for updates again before continuing.';
const readShop = async (id: string) => (await $fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers')).plugins.find(item => item.pluginId === id);
function sameRelease(a: Preview, b: { releaseId: string; packageTreeSha256: string; authoritySha256: string }) {
    return a.releaseId === b.releaseId && a.packageTreeSha256 === b.packageTreeSha256 && a.authoritySha256 === b.authoritySha256;
}

let disposed = false;
onBeforeUnmount(() => { disposed = true; });
onMounted(async () => {
    const { pluginId, installedVersion, status, release, updateScope } = props.entry;
    if (!updateScope?.free) {
        error.value = 'Check this release’s purchase or license in the site library before updating.';
        return;
    }
    try {
        const read = async () => {
            if (disposed) return;
            return $fetch<Preview, `/api/admin/plugins/site-catalog/${string}`>(
                `/api/admin/plugins/site-catalog/${encodeURIComponent(pluginId)}`, { query: { version: version.value, update: '1' } });
        };
        const data = await (props.schedulePreview ? props.schedulePreview(read) : read());
        if (disposed || !data) return;
        if (data.pluginId !== pluginId || data.version !== version.value || !data.authority || !data.current?.catalogVisible ||
            (status === 'site-review' ? data.current.approvedRelease.version !== installedVersion
                : !release || !sameRelease(data, release) || !sameRelease(data, data.current.approvedRelease))) {
            error.value = changed;
            return;
        }
        preview.value = data;
    } catch {
        error.value = 'Couldn’t verify this update. Check for updates again.';
    }
});

async function finishListing(target: Preview) {
    const { pluginId, version, releaseId, packageTreeSha256, authoritySha256 } = target;
    const before = props.listing.offer;
    const current = await readShop(pluginId);
    if (!current?.release || current.release.version !== version || !sameRelease(target, current.release)) throw Error(changed);
    if (current.offer?.revision !== before?.revision) throw Error(changed);
    if (!before?.listed || !before.approved) {
        success.value = 'Installed ' + version + '. Shop visibility is unchanged.';
        return;
    }
    if (current.offer?.review) {
        const { expression, textSha256, rule } = current.release.license;
        if (expression !== before.reviewedLicense.expression || textSha256 !== before.reviewedLicense.textSha256 ||
            (before.terms.kind !== 'free' && rule !== 'allowed')) {
            throw Error('Installed ' + version + '. Open Shop settings and choose Review changes to confirm the license.');
        }
        await $fetch<void, '/api/admin/shop/offers'>('/api/admin/shop/offers', { method: 'POST', headers: ADMIN_HEADERS, body: {
            action: 'list', pluginId, expectedRevision: before.revision, terms: before.terms,
            listed: true, featured: before.featured, selectedAlternative: before.selectedAlternative ?? undefined,
            releaseId, packageTreeSha256, authoritySha256, licenseExpression: expression, licenseTextSha256: textSha256,
            licenseConfirmed: false,
        } });
    }
    const verified = await readShop(pluginId);
    if (!verified?.offer?.listed || !verified.offer.approved || verified.offer.review || !verified.release ||
        !sameRelease(target, verified.release)) throw Error('Installed ' + version + '. Check the listing in Shop settings.');
    success.value = 'Installed ' + version + '. The Shop listing is up to date. To turn it back on, choose Enable in My plugins.';
}

async function update() {
    const target = preview.value;
    const scope = props.entry.updateScope;
    const id = workspaceId.value;
    if (!target?.current || !id || !scope || step.value || success.value || error.value) return;
    const { pluginId, version, releaseId, packageTreeSha256, authoritySha256 } = target;
    emit('busy', true);
    step.value = 'Checking installation…';
    let installed = false;
    try {
        const matches = (op: AcquisitionStatusView) => op.installOnly === true && !op.canceled && !op.access &&
            op.workspaceId === id && op.pluginId === pluginId && op.version === version && sameRelease(target, op.release);
        const operations = await install.listOperations(pluginId);
        const active = operations.find(op => isActiveAcquisitionStatus(op.status));
        if (active && !matches(active)) throw Error('Another installation is in progress. Finish it in Plugins first.');
        const resume = active ?? operations.find(op => op.retryable && matches(op));
        if (props.entry.status === 'site-review') {
            step.value = 'Approving this version…';
            await $fetch<void, '/api/admin/plugins/site-catalog'>('/api/admin/plugins/site-catalog', { method: 'POST', headers: ADMIN_HEADERS, body: {
                action: 'approve', pluginId, version, expectedRevision: target.current.revision,
                expectedReleaseId: releaseId, expectedPackageTreeSha256: packageTreeSha256, expectedAuthoritySha256: authoritySha256,
            } });
        }
        step.value = 'Checking permissions…';
        await $fetch<void, `/api/admin/plugins/packages/${string}/grants`>(`/api/admin/plugins/packages/${encodeURIComponent(pluginId)}/grants`, { method: 'POST', headers: ADMIN_HEADERS, body: {
            version, approvedGrants: target.requestedGrants, expectedPackageDigest: packageTreeSha256,
            expectedAuthoritySha256: authoritySha256, deploymentWide: true, updateWorkspaceId: id,
            expectedEnabledWorkspaceSha256: scope.fingerprint,
        } });
        step.value = 'Installing and testing…';
        const operation = resume ? await install.adopt(pluginId, resume.operationId, matches)
            : await install.start({ pluginId, version, workspaceId: id, installOnly: true, expectedRelease: { releaseId, packageTreeSha256 } });
        if (!operation || !matches(operation)) throw Error(install.error.value || 'Couldn’t confirm installation. Check for updates to resume.');
        if (operation.status !== 'completed') throw Error(acquisitionFailureHelp(operation).message);
        installed = true;
        step.value = 'Verifying Shop…';
        await finishListing(target);
    } catch (cause) {
        const reason = cause instanceof Error && !('response' in cause) ? cause.message : '';
        error.value = reason || (installed ? 'Installed. Check the listing in Shop settings.' : step.value.replace('…', '') + ' failed. Check for updates to resume.');
    } finally {
        step.value = '';
        emit('busy', false);
    }
}
</script>

<template>
    <section class="min-w-0 space-y-4 rounded-xl border border-(--ui-border) p-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <h2 class="text-lg font-semibold wrap-anywhere">{{ listing.name }}</h2>
            <span v-if="!success" class="text-sm text-(--ui-text-muted)">{{ entry.installedVersion }} → {{ version }}</span>
        </div>
        <p v-if="success" role="status" class="text-(--ui-success)">{{ success }}</p>
        <p v-else-if="error" role="alert" class="text-(--ui-error)">{{ error }}</p>
        <template v-else-if="preview && entry.updateScope">
            <p v-if="entry.status === 'update-available'" class="text-sm">Approved and ready to install.</p>
            <p v-if="entry.release?.releaseNotes" class="text-sm whitespace-pre-line wrap-anywhere">{{ entry.release.releaseNotes }}</p>
            <SiteReleaseReview :plugin-id="entry.pluginId" :version="preview.version" :digest="preview.packageTreeSha256"
                :grants="preview.requestedGrants" :authority="preview.authority" />
            <p class="text-sm">
                Chat tests the update before switching versions. The permissions above apply to the test and workspaces using this plugin.
                Disabled workspaces stay off. Pricing and visibility stay the same.
                <template v-if="entry.status === 'site-review'">If this is a default for new workspaces, set it again after updating.</template>
            </p>
            <template v-if="!entry.updateScope.workspaceId">
                <WorkspaceSelector v-model="choosing" description="Choose where to test the update without enabling it" @select="workspace = $event" />
                <UButton color="neutral" variant="soft" :disabled="!!step" @click="choosing = true">{{ workspace?.name ?? 'Choose where to run the first check' }}</UButton>
            </template>
            <div v-if="workspaceId" aria-live="polite">
                <p v-if="step" class="mb-2 text-sm">Keep this page open until the update finishes.</p>
                <UButton :loading="!!step" :disabled="!!step" @click="update">{{ step || 'Update to ' + version }}</UButton>
            </div>
        </template>
        <p v-else role="status" class="or3-loading-delay">Checking permissions…</p>
    </section>
</template>
