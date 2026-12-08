<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from 'vue';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import type { ShopPlugin } from '~~/shared/shop/view';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { holdLeavingPosition } from '~/utils/motion';
import ShopActionButton from './ShopActionButton.vue';
import ShopArtwork from './ShopArtwork.vue';
import { shopCostNote, shopError, shopTerms } from './shop-ui';

defineProps<{ items: readonly ShopPlugin[]; complete: boolean; shopOpen: boolean }>();
const emit = defineEmits<{ open: [plugin: ShopPlugin]; updated: [plugin: ShopPlugin]; refresh: []; browse: [] }>();
const session = useSessionContext();
const workspaceId = computed(() => session.data.value?.session?.workspace?.id ?? null);

const pending = ref<string | null>(null);
const lastChange = ref<{ plugin: ShopPlugin; hidden: boolean } | null>(null);
const failure = ref('');
const notice = useTemplateRef<HTMLElement>('notice');

async function setHidden(plugin: ShopPlugin, value: boolean): Promise<void> {
    if (pending.value) return;
    pending.value = plugin.pluginId;
    failure.value = '';
    try {
        await $fetch<void, `/api/shop/plugins/${string}/hide`>(`/api/shop/plugins/${encodeURIComponent(plugin.pluginId)}/hide`, {
            method: 'POST',
            headers: { 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { workspaceId: workspaceId.value, hidden: value },
        });
        lastChange.value = { plugin, hidden: value };
        emit('refresh');
    } catch (error) {
        failure.value = shopError(error).message;
    } finally {
        pending.value = null;
    }
    await nextTick();
    // The pressed control is gone, so keep the keyboard nearby.
    notice.value?.focus();
}
</script>

<template>
    <div class="flex flex-col gap-4" data-testid="shop-library">
        <div ref="notice" tabindex="-1" role="status" class="shop-notice">
            <template v-if="failure">{{ failure }}</template>
            <template v-else-if="lastChange">
                <span v-if="lastChange.hidden">{{ lastChange.plugin.name }} is hidden from this list. You still have it, and it stays on wherever it’s on.</span>
                <span v-else>{{ lastChange.plugin.name }} is back in My plugins.</span>
                <UButton v-if="lastChange.hidden" size="sm" color="neutral" variant="soft" :loading="pending === lastChange.plugin.pluginId" @click="setHidden(lastChange.plugin, false)">Undo</UButton>
            </template>
        </div>

        <div v-if="!complete" class="shop-notice" role="alert" data-testid="shop-library-incomplete">
            <span>We can’t check access right now, so some of your plugins may be missing.</span>
            <UButton size="sm" color="neutral" variant="soft" @click="$emit('refresh')">Try again</UButton>
        </div>

        <TransitionGroup v-if="items.length" tag="ul" name="or3-reveal" class="relative flex flex-col border-t border-(--ui-border)" @before-leave="holdLeavingPosition">
            <li v-for="plugin in items" :key="plugin.pluginId" class="shop-owned" data-testid="shop-library-item">
                <ShopArtwork :plugin="plugin" tile class="size-14 rounded-2xl" />
                <div class="min-w-0">
                    <h3 class="font-semibold wrap-anywhere">
                        <button type="button" class="shop-owned-name" :data-shop-plugin="plugin.pluginId" @click="$emit('open', plugin)">{{ plugin.name }}</button>
                    </h3>
                    <p class="text-sm text-(--ui-text-muted)">
                        {{ plugin.enabledHere ? 'On in this workspace' : 'Off in this workspace' }} · {{ shopTerms(plugin) }}
                    </p>
                    <p v-if="shopCostNote(plugin)" class="text-sm text-(--ui-text-muted)">{{ shopCostNote(plugin) }}</p>
                </div>
                <div class="shop-owned-actions">
                    <ShopActionButton :plugin="plugin" @updated="$emit('updated', $event)" @refresh="$emit('refresh')" />
                    <UButton color="neutral" variant="ghost" :loading="pending === plugin.pluginId" :aria-label="`Hide ${plugin.name} from list`" @click="setHidden(plugin, true)">
                        Hide from list
                    </UButton>
                </div>
            </li>
        </TransitionGroup>
        <div v-else-if="complete" class="or3-new-content flex flex-col items-start gap-3 py-8" data-testid="shop-library-empty">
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
