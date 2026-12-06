import type { Post } from '~/db';
import type { HistoryActionRegistryItem } from '../history/createHistoryActionRegistry';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';

/** Definition for an extendable document history action. */
export interface DocumentHistoryAction
    extends HistoryActionRegistryItem<Post> {}

const registry = createSelectedRegistry<DocumentHistoryAction>(
    'document-history-actions', '__or3DocumentHistoryActionsRegistry',
);

export function registerDocumentHistoryAction(action: DocumentHistoryAction) {
    return registry.register(action);
}

export function unregisterDocumentHistoryAction(id: string) {
    registry.unregister(id);
}

export function useDocumentHistoryActions() {
    return registry.useAllowedItems();
}

export function listRegisteredDocumentHistoryActionIds(): string[] {
    return registry.listIds();
}

// Note: Core (built-in) actions remain hard-coded in ChatDocumentHistory.vue so they always appear;
// external plugins should use order >= 200 to appear after them unless intentionally overriding.
