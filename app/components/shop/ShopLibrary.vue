<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { ShopPlugin } from '~~/shared/shop/view';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useShopChanges } from '~/composables/shop/useShopNavigation';
import ShopActionButton from './ShopActionButton.vue';
import ShopArtwork from './ShopArtwork.vue';
import { shopCostNote, shopError, shopTerms } from './shop-ui';

const props = defineProps<{ items: readonly ShopPlugin[]; complete: boolean; shopOpen: boolean }>();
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
const hasVisibleRows = computed(() => rows.value.some(({ pluginId }) => !hiddenIds.value.has(pluginId)));
const canDisable = computed(() => session.data.value?.canManageWorkspacePlugins === true);
const route = useRoute();
const installed = computed(() => ({ path: '/chat', query: { ...route.query, dashboard: 'marketplace', page: 'installed', plugin: undefined } }));

function reconcile(): void {
    const ids = new Set(props.items.map(({ pluginId }) => pluginId));
    for (const id of hiddenIds.value)
        if (props.complete && id !== pending.value?.pluginId && !ids.has(id)) hiddenIds.value.delete(id);
    for (const id of restored.value.keys())
        if (id !== pending.value?.pluginId && ids.has(id)) restored.value.delete(id);
}
watch([() => props.items, () => props.complete], reconcile);
watch(workspaceId, () => {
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
        await $fetch<void, `/api/shop/plugins/${string}/hide`>(`/api/shop/plugins/${encodeURIComponent(pluginId)}/hide`, {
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
        <div ref="notice" tabindex="-1" role="status" class="shop-notice">
            <span v-if="failure">{{ failure }}</span>
            <span v-else-if="pending">{{ pending.hidden ? 'Hiding plugin…' : 'Restoring plugin…' }}</span>
            <template v-else-if="lastChange">
                <span v-if="lastChange.hidden">{{ lastChange.plugin.name }} is hidden from this list. You still have it, and it stays on wherever it’s on.</span>
                <span v-else>{{ lastChange.plugin.name }} is back in My plugins.</span>
            </template>
            <UButton v-if="lastChange?.hidden" size="sm" color="neutral" variant="soft" :disabled="!!pending" @click="setHidden(lastChange.plugin, false)">Undo</UButton>
        </div>

        <div v-if="!complete" class="shop-notice" role="alert" data-testid="shop-library-incomplete">
            <span>We can’t check access right now, so some of your plugins may be missing.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="$emit('refresh')">Try again</UButton>
        </div>

        <ul v-if="rows.length" class="flex flex-col" :class="{ 'border-t border-(--ui-border)': hasVisibleRows }">
            <Transition v-for="plugin in rows" :key="plugin.pluginId" name="shop-owned">
                <li v-if="!hiddenIds.has(plugin.pluginId)" class="shop-owned" data-testid="shop-library-item">
                    <ShopArtwork :plugin="plugin" tile class="size-14 rounded-2xl" />
                    <div class="min-w-0">
                        <h3 class="font-semibold wrap-anywhere">
                            <button type="button" class="shop-owned-name" :data-shop-plugin="plugin.pluginId" @click="$emit('open', plugin)">{{ plugin.name }}</button>
                        </h3>
                        <p class="text-sm text-(--ui-text-muted)">
                            {{ plugin.action === 'upgrade' ? 'Paused — plan required' : plugin.enabledHere ? 'On in this workspace' : 'Off in this workspace' }} · {{ shopTerms(plugin) }}
                        </p>
                        <p v-if="shopCostNote(plugin)" class="text-sm text-(--ui-text-muted)">{{ shopCostNote(plugin) }}</p>
                    </div>
                    <div class="shop-owned-actions">
                        <ShopActionButton :plugin="plugin" @refresh="$emit('refresh')" />
                        <UButton v-if="plugin.enabledHere && canDisable" :to="installed" color="neutral" variant="ghost">Manage in Installed</UButton>
                        <UButton color="neutral" variant="ghost" :disabled="!!pending" :aria-label="`Hide ${plugin.name} from list`" @click="setHidden(plugin, true)">
                            Hide from list
                        </UButton>
                    </div>
                </li>
            </Transition>
        </ul>
        <div v-if="!hasVisibleRows && complete" class="or3-new-content flex flex-col items-start gap-3 py-8" data-testid="shop-library-empty">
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
    grid-template-columns: auto minmax(0, 1fr);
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
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: flex-start;
    grid-column: 1 / -1;
}

@container shop (min-width: 640px) {
    .shop-owned {
        grid-template-columns: auto minmax(0, 1fr) minmax(0, 20rem);
    }

    .shop-owned-actions {
        grid-column: auto;
        justify-content: flex-end;
    }
}
</style>
