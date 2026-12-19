<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import SitePluginUpdate from '~/components/admin/SitePluginUpdate.vue';
import { useMarketplaceUpdateCheck } from '~/composables/marketplace/useMarketplace';
import type { AdminShop } from '~~/server/api/admin/shop/offers/index.get';

definePageMeta({ layout: 'admin', middleware: ['admin-auth'] });
const check = useMarketplaceUpdateCheck();
const shop = shallowRef<AdminShop>();
const pending = ref(0);
const publishedRevision = ref(0);
// Share the preview budget across this page, including refreshes.
const waiting: Array<() => void> = [];
let slots = 4;
async function schedulePreview<T>(read: () => Promise<T>) {
    if (slots) slots--;
    else await new Promise<void>(resume => waiting.push(resume));
    try { return await read(); }
    finally {
        const resume = waiting.shift();
        if (resume) resume();
        else slots++;
    }
}
function warnOnLeave(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
}
watch(pending, count => {
    if (count) window.addEventListener('beforeunload', warnOnLeave);
    else window.removeEventListener('beforeunload', warnOnLeave);
});
onUnmounted(() => window.removeEventListener('beforeunload', warnOnLeave));
onBeforeRouteLeave(() => !pending.value || window.confirm('An update is still running. Leaving now may interrupt it. Leave anyway?'));
const failure = ref('');
const loading = ref(false);
const resultSnapshot = shallowRef<typeof check.result.value>(null);
let revision = 0;
onUnmounted(() => { revision++; });
const rows = computed(() => (resultSnapshot.value?.plugins ?? []).map(entry => ({
    entry, listing: shop.value?.plugins.find(item => item.pluginId === entry.pluginId),
})));
async function refresh() {
    if (loading.value || pending.value) return;
    loading.value = true;
    const request = ++revision;
    failure.value = '';
    try {
        const [result, listings] = await Promise.all([check.check(), $fetch<AdminShop, '/api/admin/shop/offers'>('/api/admin/shop/offers')]);
        if (request !== revision) return;
        if (!result?.ok || !result.configured) failure.value = check.error.value || 'Couldn’t check the catalog. Check the site connection and try again.';
        else {
            publishedRevision.value = request;
            resultSnapshot.value = result;
            shop.value = listings;
        }
    } catch {
        if (request !== revision) return;
        failure.value = 'Couldn’t load Shop settings. Try checking again.';
    } finally {
        if (request === revision) {
            if (failure.value) {
                shop.value = undefined;
                resultSnapshot.value = null;
            }
            loading.value = false;
        }
    }
}
onMounted(refresh);
</script>

<template>
    <main :aria-busy="loading" :inert="loading && !!shop" class="mx-auto max-w-3xl space-y-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
            <h1 class="text-2xl font-semibold">Plugin updates</h1>
            <UButton color="neutral" variant="outline" icon="i-lucide-refresh-cw" :loading="loading" :disabled="!!pending" @click="refresh">Check for updates</UButton>
        </div>
        <p v-if="failure" role="alert">{{ failure }}</p>
        <p v-else-if="!shop" role="status" class="or3-loading-delay">Checking installed versions…</p>
        <p v-else-if="!rows.length">No plugins installed.</p>
        <template v-else>
            <template v-for="{entry, listing} in rows" :key="entry.pluginId">
                <SitePluginUpdate v-if="listing && (entry.status === 'site-review' || entry.status === 'update-available')"
                    :key="publishedRevision" :schedule-preview="schedulePreview" :entry="entry" :listing="listing" @busy="pending += $event ? 1 : -1" />
                <section v-else class="rounded-xl border border-(--ui-border) p-4">
                    <h2 class="font-semibold">{{ listing?.name ?? entry.pluginId }} · {{ entry.installedVersion }}</h2>
                    <p v-if="listing?.offer?.review">Installed. Choose Review changes in Shop settings to finish.</p>
                    <p v-else-if="entry.status === 'up-to-date'">Up to date</p>
                    <p v-else>{{ entry.reason || 'Couldn’t verify this update. Check the plugin in Shop settings.' }}</p>
                </section>
            </template>
        </template>
        <nav class="flex gap-4 text-sm underline">
            <ULink to="/admin/shop/plugins">Shop settings</ULink>
            <ULink to="/admin/plugins">Plugins</ULink>
        </nav>
    </main>
</template>
