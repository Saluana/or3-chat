<script setup lang="ts">
import { ref, shallowRef } from 'vue';
import SiteReleaseReview from '~/components/admin/SiteReleaseReview.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import type { MarketplaceUpdateCheckPlugin } from '~/composables/marketplace/useMarketplace';

interface Preview {
    pluginId: string;
    version: string;
    releaseId: string;
    packageTreeSha256: string;
    authoritySha256: string;
    requestedGrants: string[];
    authority: InstanceType<typeof SiteReleaseReview>['$props']['authority'];
    current: { revision: number; catalogVisible: boolean; approvedRelease: { version: string } } | null;
}

const props = defineProps<{ entry: MarketplaceUpdateCheckPlugin; name: string }>();
const emit = defineEmits<{ approved: [] }>();
const preview = shallowRef<Preview>();
const busy = ref(false);
const approved = ref(false);
const failure = ref('');

async function review() {
    const { pluginId, reviewVersion, installedVersion } = props.entry;
    if (busy.value || !reviewVersion) return;
    busy.value = true;
    failure.value = '';
    try {
        const result = await $fetch<Preview, `/api/admin/plugins/site-catalog/${string}`>(
            `/api/admin/plugins/site-catalog/${encodeURIComponent(pluginId)}`, { query: { version: reviewVersion } });
        if (result.pluginId !== pluginId || result.version !== reviewVersion || !result.current?.catalogVisible ||
            result.current.approvedRelease.version !== installedVersion) throw Error('Changed release');
        preview.value = result;
    } catch {
        failure.value = 'Couldn’t verify this version. Check for updates again.';
    } finally {
        busy.value = false;
    }
}

async function approve() {
    const target = preview.value;
    if (!target?.current || busy.value || approved.value) return;
    busy.value = true;
    try {
        await $fetch<void, '/api/admin/plugins/site-catalog'>('/api/admin/plugins/site-catalog', {
            method: 'POST', headers: ADMIN_HEADERS,
            body: { action: 'approve', pluginId: target.pluginId, version: target.version,
                expectedRevision: target.current.revision, expectedReleaseId: target.releaseId,
                expectedPackageTreeSha256: target.packageTreeSha256, expectedAuthoritySha256: target.authoritySha256 },
        });
        approved.value = true;
        emit('approved');
    } catch {
        failure.value = 'Couldn’t confirm site approval. Check for updates again.';
    } finally {
        preview.value = undefined;
        busy.value = false;
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 rounded-xl border border-(--ui-border) p-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
                <h3 class="font-medium wrap-anywhere">{{ name }}</h3>
                <p class="text-sm text-(--ui-text-muted)">{{ entry.installedVersion }} → {{ entry.reviewVersion }}</p>
            </div>
            <UButton v-if="!preview && !approved" :loading="busy" @click="review">Review version</UButton>
        </div>
        <template v-if="preview">
            <SiteReleaseReview :plugin-id="preview.pluginId" :version="preview.version"
                :digest="preview.packageTreeSha256" :grants="preview.requestedGrants" :authority="preview.authority" />
            <p class="text-sm">Approval applies to the whole site. Finish installing the update next. The plugin may be unavailable until then. If it’s a default for new workspaces, you’ll need to set it again.</p>
            <div class="flex flex-wrap gap-2">
                <UButton :loading="busy" @click="approve">Approve for site</UButton>
                <UButton color="neutral" variant="ghost" :disabled="busy" @click="preview = undefined">Cancel</UButton>
            </div>
        </template>
        <p v-if="approved" role="status">Approved. Check for updates to continue installation.</p>
        <p v-if="failure" role="alert" class="text-sm text-(--ui-error)">{{ failure }}</p>
    </section>
</template>
