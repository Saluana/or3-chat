<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue';
import type { AdminShopPlugin } from '~~/server/api/admin/shop/offers/index.get';
import type { AcquisitionStatusView } from '~~/shared/plugins/acquisition/contracts';
import { acquisitionDiagnosticReport, acquisitionFailureHelp } from '~~/shared/plugins/acquisition/failure-presentation';
import { useMarketplaceInstall } from '~/composables/marketplace/useMarketplace';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';

const props = defineProps<{ plugin: AdminShopPlugin; link?: string }>();
defineEmits<{ edit: [] }>();
const history = shallowRef<readonly AcquisitionStatusView[]>([]);
const state = ref<'loading' | 'error' | 'ready'>('loading');
const { listOperations } = useMarketplaceInstall();
async function load() {
    state.value = 'loading';
    try {
        history.value = (await listOperations(props.plugin.pluginId)).slice(0, 10);
        state.value = 'ready';
    } catch { state.value = 'error'; }
}
onMounted(load);
</script>

<template>
    <div class="mt-4 space-y-4 rounded-[var(--md-border-radius)] bg-(--ui-bg-muted) p-4 text-sm">
        <div class="flex flex-wrap gap-2">
            <UButton v-if="link" :to="link" target="_blank" color="neutral" variant="outline">View in Shop</UButton>
            <UButton v-if="plugin.release && plugin.offer" color="neutral" variant="outline" @click="$emit('edit')">Edit listing</UButton>
            <UButton :to="'/admin/plugins?scope=instance#package-' + encodeURIComponent(plugin.pluginId)" color="neutral" variant="outline">Settings, rollback and removal</UButton>
        </div>
        <p v-if="plugin.offer?.externalCostNote">{{ plugin.offer.externalCostNote }}</p>
        <ShopPermissions v-if="plugin.release" :permissions="plugin.release.permissions" />
        <div>
            <h3 class="font-semibold">Recent installations</h3>
            <p v-if="state === 'loading'" class="or3-loading-delay">Checking installation history…</p>
            <UButton v-else-if="state === 'error'" color="neutral" variant="link" @click="load">Retry loading history</UButton>
            <p v-else-if="!history.length">No installations recorded.</p>
            <details v-for="op in history" :key="op.operationId" class="py-2">
                <summary class="cursor-pointer">{{ op.version }} · {{ op.status }} · {{ new Date(op.updatedAt).toLocaleString() }}</summary>
                <p v-if="op.failure" class="my-2">{{ acquisitionFailureHelp(op).message }}</p>
                <pre tabindex="0" class="max-h-56 select-text overflow-auto whitespace-pre-wrap wrap-anywhere text-xs">{{ acquisitionDiagnosticReport(op) }}</pre>
            </details>
        </div>
    </div>
</template>
