import { resolveDefaultModel, type AiSettingsForModel } from '~/core/auth/models-service';
import { isChatModel } from '~/utils/modelCatalog';
import { isModelHidden, type WorkspaceModels } from '~~/shared/ai/workspace-models';
import type { OpenRouterModel } from '~~/shared/openrouter/types';
import { isOpenAiModel } from '~~/shared/openai/models';
import type { useModelStore } from '~/composables/chat/useModelStore';

export const LAST_MODEL_KEY = 'last_selected_model';

/** Shared by the picker and model-less sends. Explicit chat and project choices bypass it. */
export function resolveChatDefault(options: {
    settings: AiSettingsForModel;
    policy: WorkspaceModels;
    store: Pick<ReturnType<typeof useModelStore>, 'catalog' | 'resolveKnownModel' | 'platformStatus'>;
    lastSelected?: string | null;
    recommended: string;
    isConnected?: (id: string) => boolean;
}) {
    const { settings, policy, store, lastSelected, recommended, isConnected } = options;
    const eligible = (model: OpenRouterModel) => isChatModel(model) && !isModelHidden(policy, model.id)
        && (!policy.selection || (isConnected?.(model.id) ?? true));
    // An incomplete catalog is not evidence that a saved route has disappeared.
    // Curated workspaces, however, must pick from eligible connected routes.
    const isAvailable = (id: string) => {
        if (isModelHidden(policy, id)) return false;
        const known = store.resolveKnownModel(id).model;
        if (known) return eligible(known);
        const platform = isOpenAiModel(id) ? 'openai' : 'openrouter';
        return !policy.selection && store.platformStatus.value[platform] !== 'ready';
    };
    const choice = resolveDefaultModel(settings, {
        isAvailable,
        lastSelectedModelId: () => policy.defaultModel ?? lastSelected ?? null,
        recommendedDefault: () => {
            if (!policy.selection && !isModelHidden(policy, recommended)) return recommended;
            return policy.pinned.find(isAvailable) ?? store.catalog.value.find(eligible)?.id ?? '';
        },
    });
    return {
        id: choice.id,
        fellBackFromFixed: settings.defaultModelMode === 'fixed' && !!settings.fixedModelId
            && choice.reason !== 'fixed' && !!choice.id,
    };
}
