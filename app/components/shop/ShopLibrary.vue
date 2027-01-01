<script setup lang="ts">
import { pluginApi } from '~/utils/remote-plugin-api';

import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { ShopPlugin } from '~~/shared/shop/view';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { requestWorkspacePluginReconcile } from '~/composables/plugins/workspace-plugin-coordinator';
import ConfirmDialog from '~/components/admin/ConfirmDialog.vue';
import { useShopChanges, useShopMutationVersion, useShopSessionVersion } from '~/composables/shop/useShopNavigation';
import ShopActionButton from './ShopActionButton.vue';
import ShopArtwork from './ShopArtwork.vue';
import { shopError, shopTerms } from './shop-ui';

const props = defineProps<{ items: readonly ShopPlugin[]; hiddenItems: readonly ShopPlugin[]; showHidden: boolean; complete: boolean; shopOpen: boolean }>();
const emit = defineEmits<{ open: [plugin: ShopPlugin]; dirty: []; refresh: []; browse: [] }>();
const session = useSessionContext();
const changes = useShopChanges();
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);

const pending = shallowRef<{ pluginId: string; hidden: boolean } | null>(null);
const hiddenIds = ref<Set<string>>(new Set());
const restored = ref(new Map<string, ShopPlugin>());
const lastChange = ref<{ plugin: ShopPlugin; hidden: boolean } | null>(null);
const failure = ref('');
const notice = useTemplateRef<HTMLElement>('notice');
const rows = computed(() => {
    const ids = new Set(props.items.map(({ pluginId }) => pluginId));
    return [...props.items, ...Array.from(restored.value.values()).filter(({ pluginId }) => !ids.has(pluginId))];
});
const hiddenRows = computed(() => props.hiddenItems.filter(plugin => !restored.value.has(plugin.pluginId)));
const hasVisibleRows = computed(() => rows.value.some(({ pluginId }) => !hiddenIds.value.has(pluginId)));
const canDisable = computed(() => session.data.value?.canManageWorkspacePlugins === true);
const selected = shallowRef<ShopPlugin | null>(null);
const confirmTitle = ref('Disable this plugin?');
function askToDisable(plugin: ShopPlugin) {
    confirmTitle.value = `Disable ${plugin.name}?`;
    selected.value = plugin;
}
const dialogOpen = computed({
    get: () => selected.value !== null,
    set: open => { if (!open) selected.value = null; },
});
const version = useShopSessionVersion();
const mutation = useShopMutationVersion();
const disabling = ref<string | null>(null);

async function turnOff() {
    const plugin = selected.value;
    if (!plugin) return;
    selected.value = null;
    const workspace = workspaceId.value;
    const current = version.value;
    if (!workspace || !canDisable.value || pending.value || disabling.value) return;
    const sameWorkspace = () => workspaceId.value === workspace && version.value === current;
    disabling.value = plugin.pluginId;
    try {
        failure.value = '';
        lastChange.value = null;
        const updated = await pluginApi($fetch)<ShopPlugin, `/api/shop/plugins/${string}/disable`>(`/api/shop/plugins/${encodeURIComponent(plugin.pluginId)}/disable`, {
            method: 'POST', headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId: workspace },
        });
        if (!sameWorkspace()) return;
        requestWorkspacePluginReconcile('local-admin-change');
        mutation.value++;
        changes.emit(updated);
    } catch (error) {
        if (sameWorkspace()) failure.value = shopError(error).message;
    } finally {
        disabling.value = null;
    }
}

function reconcile(): void {
    const ids = new Set(props.items.map(({ pluginId }) => pluginId));
    for (const id of hiddenIds.value)
        if (props.complete && id !== pending.value?.pluginId && !ids.has(id)) hiddenIds.value.delete(id);
    for (const id of restored.value.keys())
        if (id !== pending.value?.pluginId && ids.has(id)) restored.value.delete(id);
}
watch([() => props.items, () => props.complete], reconcile);
watch([workspaceId, version], () => {
    selected.value = null;
    hiddenIds.value.clear();
    restored.value.clear();
    lastChange.value = null;
    pending.value = null;
    failure.value = '';
});

async function setHidden(plugin: ShopPlugin, value: boolean): Promise<void> {
    if (pending.value) return;
    const { pluginId } = plugin;
    const workspace = workspaceId.value;
    const operation = { pluginId, hidden: value };
    pending.value = operation;
    const previousRestore = restored.value.get(pluginId);
    if (value) {
        hiddenIds.value.add(pluginId);
        restored.value.delete(pluginId);
    } else {
        hiddenIds.value.delete(pluginId);
        restored.value.set(pluginId, plugin);
    }
    failure.value = '';
    emit('dirty');
    try {
        await pluginApi($fetch)<void, `/api/shop/plugins/${string}/hide`>(`/api/shop/plugins/${encodeURIComponent(pluginId)}/hide`, {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId: workspace, hidden: value },
        });
        if (pending.value !== operation || workspaceId.value !== workspace) return;
        lastChange.value = { plugin, hidden: value };
        changes.emit(null);
    } catch (error) {
        if (pending.value !== operation || workspaceId.value !== workspace) return;
        if (value) hiddenIds.value.delete(pluginId);
        else hiddenIds.value.add(pluginId);
        if (previousRestore) restored.value.set(pluginId, previousRestore);
        else restored.value.delete(pluginId);
        failure.value = shopError(error).message;
    } finally {
        if (pending.value === operation) pending.value = null;
    }
    await nextTick();
    // The pressed control is gone, so keep the keyboard nearby.
    notice.value?.focus();
}
</script>

<template>
    <div class="flex flex-col gap-4" data-testid="shop-library">
        <ConfirmDialog
            v-model="dialogOpen"
            :title="confirmTitle"
            message="Everyone in this workspace will lose access until you enable the plugin again. Saved data and other workspaces are unaffected."
            confirm-text="Disable"
            @confirm="turnOff"
        />
        <div ref="notice" tabindex="-1" role="status" class="shop-notice">
            <span v-if="failure">{{ failure }}</span>
            <span v-else-if="pending">{{ pending.hidden ? 'Hiding plugin…' : 'Restoring plugin…' }}</span>
            <template v-else-if="lastChange">
                <span v-if="lastChange.hidden">{{ lastChange.plugin.name }} is hidden from this list.</span>
                <span v-else>{{ lastChange.plugin.name }} is back in My plugins.</span>
            </template>
            <UButton v-if="lastChange?.hidden" size="sm" color="neutral" variant="soft" :disabled="!!pending || !!disabling" @click="setHidden(lastChange.plugin, false)">Undo</UButton>
        </div>

        <div v-if="!complete" class="shop-notice" role="alert" data-testid="shop-library-incomplete">
            <span>We can’t check access right now, so some of your plugins may be missing.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="$emit('refresh')">Try again</UButton>
        </div>

        <section v-if="showHidden && hiddenRows.length" aria-label="Hidden plugins" class="rounded-xl bg-(--ui-bg-muted) px-4">
            <h3 class="pt-3 text-sm font-semibold text-(--ui-text-muted)">Hidden plugins</h3>
            <ul>
                <li v-for="plugin in hiddenRows" :key="plugin.pluginId" class="flex items-center gap-3 py-3">
                    <ShopArtwork :plugin="plugin" tile class="size-10 shrink-0 rounded-xl" />
                    <span class="min-w-0 flex-1 font-medium wrap-anywhere">{{ plugin.name }}</span>
                    <UButton color="neutral" variant="outline" :aria-label="`Restore ${plugin.name}`" :disabled="!!pending || !!disabling" @click="setHidden(plugin, false)">Restore</UButton>
                </li>
            </ul>
        </section>

        <ul v-if="rows.length" class="flex flex-col" :class="{ 'border-t border-(--ui-border)': hasVisibleRows }">
            <Transition v-for="plugin in rows" :key="plugin.pluginId" name="shop-owned">
                <li v-if="!hiddenIds.has(plugin.pluginId)" class="shop-owned" data-testid="shop-library-item">
                    <ShopArtwork :plugin="plugin" tile class="size-12 rounded-xl" />
                    <div class="min-w-0">
                        <h3 class="font-semibold wrap-anywhere">
                            <button type="button" class="shop-owned-name" :data-shop-plugin="plugin.pluginId" @click="$emit('open', plugin)">{{ plugin.name }}</button>
                        </h3>
                        <p v-if="plugin.action === 'open' || plugin.action === 'turn-on' || plugin.action === 'upgrade'" class="flex items-center gap-1.5 text-sm text-(--ui-text-muted)">
                            <span v-if="plugin.action === 'open'" aria-hidden="true" class="size-2 rounded-full bg-(--ui-success)" />
                            {{ plugin.action === 'open' ? 'Active' : plugin.action === 'upgrade' ? 'Plan required' : 'Disabled' }}
                            <span v-if="plugin.version">· v{{ plugin.version }}</span>
                        </p>
                        <p v-if="!plugin.owned && plugin.planEndsAt" class="text-sm text-(--ui-text-muted)">{{ shopTerms(plugin) }}</p>
                    </div>
                    <div class="shop-owned-actions">
                        <ShopActionButton compact :plugin="plugin" @refresh="$emit('refresh')" />
                        <UDropdownMenu :content="{ align: 'end', sideOffset: 6 }" :items="[
                            ...(plugin.enabledHere && canDisable ? [{ label: 'Disable', icon: 'i-lucide-power', onSelect: () => askToDisable(plugin) }] : []),
                            { label: 'Hide from list', icon: 'i-lucide-eye-off', onSelect: () => setHidden(plugin, true) },
                        ]">
                            <UButton color="neutral" variant="ghost" icon="i-lucide-ellipsis" class="shrink-0" :disabled="!!pending || !!disabling" :aria-label="`More options for ${plugin.name}`" />
                        </UDropdownMenu>
                    </div>
                </li>
            </Transition>
        </ul>
        <div v-if="!hasVisibleRows && complete && !hiddenItems.length" class="or3-new-content flex flex-col items-start gap-3 py-8" data-testid="shop-library-empty">
            <h3 class="text-lg font-semibold">No plugins here yet</h3>
            <p class="max-w-[55ch] text-(--ui-text-muted)">
                {{ shopOpen ? 'Plugins you add from the Shop are saved here and follow you to every workspace.' : 'Plugins you own appear here and follow you to every workspace.' }}
            </p>
            <UButton v-if="shopOpen" @click="$emit('browse')">Browse the Shop</UButton>
        </div>
    </div>
</template>

<style scoped>
.shop-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 1rem;
    padding: 0.75rem 1rem;
    border: 1px solid var(--ui-border);
    border-radius: var(--md-border-radius);
    font-size: 0.875rem;
    outline: none;
}

.shop-notice:empty {
    display: none;
}

.shop-owned {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) fit-content(42%);
    gap: 0.75rem 1rem;
    align-items: center;
    padding-block: 1rem;
    border-bottom: 1px solid var(--ui-border);
}

@media (prefers-reduced-motion: no-preference) {
    .shop-owned-leave-active {
        pointer-events: none;
        transition: opacity 120ms ease-out, transform 120ms ease-out;
    }

    .shop-owned-leave-to {
        opacity: 0;
        transform: translateY(-0.25rem);
    }
}

.shop-owned-name {
    text-align: start;
    cursor: pointer;
}

.shop-owned-name:hover {
    text-decoration: underline;
}

.shop-owned-name:focus-visible {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}

.shop-owned-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
    min-width: 0;
}

@container shop (max-width: 480px) {
    .shop-owned {
        grid-template-columns: auto minmax(0, 1fr);
        column-gap: 0.75rem;
    }

    .shop-owned-actions {
        grid-column: 2;
        justify-content: space-between;
    }
}
</style>
