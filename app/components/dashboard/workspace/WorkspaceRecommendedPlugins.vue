<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import AppIcon from '~/components/ui/AppIcon.vue';
import ShopActionButton from '~/components/shop/ShopActionButton.vue';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';
import { shopCostNote } from '~/components/shop/shop-ui';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { RecommendedPlugin, ShopPlugin } from '~~/shared/shop/view';

const session = useSessionContext().data;
const workspaceId = computed(() => session.value?.session?.workspace?.id);
const toast = useToast();
const items = ref<RecommendedPlugin[]>();
const canManage = ref(false);
const failed = ref(false);
const dismissing = ref('');
let revision = 0;

async function load() {
    const current = ++revision;
    failed.value = false;
    if (!workspaceId.value) return;
    try {
        const result = await $fetch<{ items: RecommendedPlugin[]; canManage: boolean }, '/api/shop/recommended'>('/api/shop/recommended', { cache: 'no-store' });
        if (current !== revision) return;
        items.value = result.items;
        canManage.value = result.canManage;
    } catch {
        if (current === revision) failed.value = true;
    }
}
watch(workspaceId, () => {
    items.value = undefined;
    void load();
}, { immediate: true });

function update(plugin: ShopPlugin) {
    items.value = items.value?.map((item) => (item.plugin.pluginId === plugin.pluginId ? { ...item, plugin } : item));
}
async function dismiss({ plugin }: RecommendedPlugin) {
    if (dismissing.value) return;
    const workspace = workspaceId.value;
    dismissing.value = plugin.pluginId;
    try {
        await $fetch<void, `/api/shop/recommended/${string}/dismiss`>(`/api/shop/recommended/${encodeURIComponent(plugin.pluginId)}/dismiss`, {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT }, body: { workspaceId: workspace },
        });
        if (workspace === workspaceId.value)
            items.value = items.value?.filter((item) => item.plugin.pluginId !== plugin.pluginId);
    } catch {
        toast.add({ title: `Couldn’t remove ${plugin.name} from the list`, description: 'Try again.', color: 'error' });
    } finally {
        dismissing.value = '';
    }
}
/** Terms and permissions matter until the person has added the plugin. */
const adding = (plugin: ShopPlugin) => plugin.action === 'get-free' || plugin.action === 'add-to-library';
function status({ plugin, optional }: RecommendedPlugin) {
    const terms = plugin.action === 'open' ? 'On in this workspace'
        : plugin.owned ? 'In My plugins'
        : plugin.terms?.kind === 'free' ? 'Free'
        : plugin.terms?.kind === 'plan' ? 'Included in the paid plan' : '';
    return [optional ? 'Optional' : 'Required', terms].filter(Boolean).join(' · ');
}
</script>

<template>
    <div class="dashboard-page-frame flex flex-col gap-4">
        <p v-if="items?.length" class="text-sm text-muted">
            These come from the template this workspace was made with. Add the ones you want, whenever you like.
        </p>
        <div v-if="failed" role="alert" class="flex flex-wrap items-center gap-3 text-sm">
            <span>Recommended plugins didn’t load.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="load">Try again</UButton>
        </div>
        <p v-else-if="!items" class="dashboard-list-footnote" role="status">Loading plugins…</p>
        <div v-else-if="!items.length" class="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <UIcon name="i-lucide-circle-check" class="size-6 text-muted" aria-hidden="true" />
            <p class="font-medium">No recommendations left</p>
        </div>
        <ul v-if="items?.length" class="dashboard-list" aria-label="Recommended plugins">
            <li
                v-for="item in items"
                :key="item.plugin.pluginId"
                class="recommended-row"
                :data-plugin-id="item.plugin.pluginId"
            >
                <span class="dashboard-list-icon" aria-hidden="true">
                    <AppIcon :icon="item.plugin.icon.name || 'i-lucide-puzzle'" :image="item.plugin.icon.url" class="size-5" />
                </span>
                <div class="min-w-0 flex-1 basis-48">
                    <h3 class="text-sm font-medium wrap-anywhere text-highlighted">{{ item.plugin.name }}</h3>
                    <p v-if="item.description" class="text-sm wrap-anywhere text-muted">{{ item.description }}</p>
                    <p class="mt-1 text-xs text-muted">{{ status(item) }}</p>
                    <p v-if="shopCostNote(item.plugin)" class="mt-1 text-xs wrap-anywhere text-toned">{{ shopCostNote(item.plugin) }}</p>
                    <ShopPermissions v-if="adding(item.plugin)" class="mt-2" :permissions="item.plugin.permissions" />
                </div>
                <div class="recommended-actions">
                    <ShopActionButton :plugin="item.plugin" size="sm" @updated="update" @refresh="load" />
                    <UButton
                        v-if="canManage && item.plugin.action !== 'open'"
                        size="sm"
                        color="neutral"
                        variant="ghost"
                        :loading="dismissing === item.plugin.pluginId"
                        :aria-label="'Dismiss ' + item.plugin.name"
                        @click="dismiss(item)"
                    >Dismiss</UButton>
                </div>
            </li>
        </ul>
    </div>
</template>

<style scoped>
.recommended-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 12px;
    padding: 14px 16px;
}

.recommended-row + .recommended-row {
    border-top: var(--md-border-width, 1px) solid var(--ui-border);
}

.recommended-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: flex-end;
    gap: 6px;
    max-width: 100%;
    margin-inline-start: auto;
}
</style>
