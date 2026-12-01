import { computed } from 'vue';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';

export type DocumentAiScope = 'selection' | 'section' | 'document';

export interface DocumentAiAction {
    id: string;
    label: string;
    prompt: string;
    icon?: string;
    defaultScope?: DocumentAiScope;
    order?: number;
    pluginId?: string;
    access?: PluginGatePolicy;
}

const registry = createSelectedRegistry<DocumentAiAction>(
    'document-ai-actions', '__or3DocumentAiActionsRegistry',
);

export function registerDocumentAiAction(action: DocumentAiAction) {
    return registry.register(action);
}

export function unregisterDocumentAiAction(id: string) {
    registry.unregister(id);
}

export function useDocumentAiActions() {
    const actions = registry.useItems();
    return computed(() => actions.value.filter((action) =>
        getPluginGateDecision(action.pluginId, action.access).allowed
    ));
}
