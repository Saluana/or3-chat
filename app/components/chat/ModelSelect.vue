<template>
    <div
        :id="`model-select-root-${idPrefix}`"
        v-if="show"
        class="model-select-container inline-flex w-full justify-end min-w-0 max-w-full"
    >
        <ChatModelMenu
            :id="`model-select-menu-${idPrefix}`"
            v-model="internalModel"
            :items="items"
            :disabled="loading"
        >
            <template #leading>
                <ModelCatalogProviderLogo
                    :slug="selectedProviderSlug"
                    :size="18"
                    class="shrink-0"
                />
            </template>
            <template #item-leading="{ item }">
                <ModelCatalogProviderLogo
                    :slug="item.slug ?? ''"
                    :size="18"
                    class="shrink-0"
                />
            </template>
        </ChatModelMenu>
    </div>
</template>

<script setup lang="ts">
import ChatModelMenu from './ChatModelMenu.vue';
import { useWorkspaceModels } from '~/composables/chat/useWorkspaceModels';
import { isModelHidden, modelNickname } from '~~/shared/ai/workspace-models';
import { formatModelName } from '~/utils/modelCatalog';
import { modelIdentity } from '~~/shared/ai/model-catalog';
import { computed, watch, ref, useId } from 'vue';
import { useModelStore } from '~/composables/chat/useModelStore';
import { getProviderSlug } from '~/utils/modelCatalog';
import ModelCatalogProviderLogo from '~/components/modal/model-catalog/ModelCatalogProviderLogo.vue';
import type { OpenRouterModel } from '~/core/auth/models-service';

const idPrefix = useId();

interface Emits {
    (e: 'update:model', value: string): void;
    (e: 'change', value: string): void;
}

const props = defineProps<{
    model?: string;
    loading?: boolean;
}>();
const emit = defineEmits<Emits>();

const { favoriteModels } = useModelStore();
const { policy } = useWorkspaceModels();

// Mirror v-model
const internalModel = ref<string | undefined>(props.model);
watch(
    () => props.model,
    (val) => {
        if (val !== internalModel.value) internalModel.value = val;
    }
);
watch(internalModel, (val) => {
    if (typeof val === 'string') {
        emit('update:model', val);
        emit('change', val);
    }
});

const show = computed(
    () =>
        !!internalModel.value &&
        favoriteModels.value &&
        favoriteModels.value.length > 0
);

const items = computed(() =>
    (favoriteModels.value || []).filter(model => !isModelHidden(policy.value, model.id))
        .map((m: OpenRouterModel) => {
            const value = policy.value.selection ? m.id : m.canonical_slug ?? m.id;
            if (!value) return null;
            const nickname = modelNickname(policy.value.nicknames, m.id);
            return {
                description: nickname ? formatModelName(m.name) : undefined,
                label: nickname ?? `${formatModelName(m.name)} · ${modelIdentity(m).platformName}`,
                value,
                slug: providerSlugForModelId(value),
            };
        })
        .filter(
            (
                m
            ): m is {
                label: string;
                value: string;
                slug: string;
                description: string | undefined;
            } => Boolean(m)
        )
);

/** Provider slug for the logo tile (alias `~` prefixes resolve to the brand). */
function providerSlugForModelId(modelId: string): string {
    return getProviderSlug({ id: modelId });
}

const selectedProviderSlug = computed(() =>
    providerSlugForModelId(internalModel.value ?? '')
);
</script>

<style scoped></style>
