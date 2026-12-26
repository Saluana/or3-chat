<script setup lang="ts">
import { computed, ref } from 'vue';
import AppIcon from '~/components/ui/AppIcon.vue';
import ShopActionButton from '~/components/shop/ShopActionButton.vue';
import ShopPermissions from '~/components/shop/ShopPermissions.vue';
import { shopCostNote, useShopRecommendations } from '~/components/shop/shop-ui';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { RecommendedPlugin, ShopPlugin } from '~~/shared/shop/view';

const { workspaceId, current, pendingPluginIds, settingUp, setupFailedHere, retrySetup, load } = useShopRecommendations();
const isSettingUp = (pluginId: string) => !setupFailedHere.value && pendingPluginIds.value.includes(pluginId);
const toast = useToast();
const items = computed(() => current.value?.result?.items);
const canManage = computed(() => current.value?.result?.canManage === true);
const failed = computed(() => current.value?.failed === true);
const checking = computed(() => current.value?.loading === true);
const requiredLeft = computed(() => items.value?.some(({ optional, plugin }) => !optional && plugin.action !== 'open'));
const dismissing = ref('');

function update(plugin: ShopPlugin) {
    const state = current.value;
    if (state?.result) state.result = {
        ...state.result,
        items: state.result.items.map((item) => item.plugin.pluginId === plugin.pluginId ? { ...item, plugin } : item),
    };
}
const canDismiss = ({ plugin, optional }: RecommendedPlugin) =>
    plugin.action !== 'open' && (optional || plugin.action === 'upgrade' || plugin.action === 'unavailable' || plugin.action === 'needs-approval');
async function dismiss(item: RecommendedPlugin) {
    const { plugin } = item;
    if (dismissing.value || isSettingUp(plugin.pluginId) || !canDismiss(item)) return;
    const workspace = workspaceId.value;
    const key = current.value?.key;
    dismissing.value = plugin.pluginId;
    try {
        await $fetch<void, `/api/shop/recommended/${string}/dismiss`>(`/api/shop/recommended/${encodeURIComponent(plugin.pluginId)}/dismiss`, {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT }, body: { workspaceId: workspace },
        });
        const state = current.value;
        if (state?.key === key && state?.result) state.result = {
            ...state.result,
            items: state.result.items.filter((item) => item.plugin.pluginId !== plugin.pluginId),
        };
    } catch {
        toast.add({ title: `Couldn’t remove ${plugin.name} from the list`, description: 'Try again.', color: 'error' });
    } finally {
        dismissing.value = '';
    }
}
/** Terms and permissions matter until the person has added the plugin. */
const adding = (plugin: ShopPlugin) => plugin.action === 'get-free' || plugin.action === 'add-to-library';
function status({ plugin, optional }: RecommendedPlugin) {
    const terms = plugin.action === 'open' ? 'Active'
        : plugin.owned ? 'In My plugins'
        : plugin.terms?.kind === 'free' ? 'Free'
        : plugin.terms?.kind === 'plan' ? 'Included with Cloud' : '';
    return [optional ? 'Optional' : plugin.action === 'open' ? 'Required' : 'Required · Needs attention', terms].filter(Boolean).join(' · ');
}
</script>

<template>
    <div class="dashboard-page-frame flex flex-col gap-4">
        <p v-if="items?.length" class="text-sm text-muted">
            {{ settingUp ? 'Required plugins are being set up. Add optional plugins whenever you like.'
                : requiredLeft ? 'Finish setting up the required plugins for this workspace. Add optional plugins whenever you like.'
                : 'These plugins came with your workspace template. Add optional plugins whenever you like.' }}
        </p>
        <div v-if="setupFailedHere && pendingPluginIds.length" role="alert" class="flex flex-wrap items-center gap-3 text-sm">
            <span>Some required plugins couldn’t finish setting up automatically.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="retrySetup()">Retry setup</UButton>
        </div>
        <div v-if="failed" role="alert" class="flex flex-wrap items-center gap-3 text-sm">
            <span>Recommended plugins didn’t load.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="load()">Try again</UButton>
        </div>
        <p v-else-if="!items" class="or3-loading-delay dashboard-list-footnote" role="status">Loading plugins…</p>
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
                    <p v-if="isSettingUp(item.plugin.pluginId)" class="mt-1 flex items-center gap-1.5 text-xs text-muted" role="status">
                        <span class="or3-loading-delay inline-flex items-center gap-1.5">
                            <UIcon name="i-lucide-loader-circle" class="size-3 motion-safe:animate-spin" aria-hidden="true" />
                            Setting up…
                        </span>
                    </p>
                    <p v-else class="mt-1 text-xs text-muted">{{ status(item) }}</p>
                    <p v-if="shopCostNote(item.plugin)" class="mt-1 text-xs wrap-anywhere text-toned">{{ shopCostNote(item.plugin) }}</p>
                    <ShopPermissions v-if="adding(item.plugin)" class="mt-2" :permissions="item.plugin.permissions" />
                </div>
                <div v-if="!isSettingUp(item.plugin.pluginId)" class="recommended-actions">
                    <ShopActionButton :plugin="item.plugin" :checking="checking" size="sm" @updated="update" @refresh="load()" />
                    <UButton
                        v-if="canManage && canDismiss(item)"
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
