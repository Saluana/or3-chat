import type { Thread } from '~/db';
import type { HistoryActionRegistryItem } from '../history/createHistoryActionRegistry';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';

/** An action for the thread history menu. */
export interface ThreadHistoryAction
    extends HistoryActionRegistryItem<Thread> {
    /** Reactive ephemeral reason; must be pure and perform no storage reads. */
    disabledReason?: (ctx: { threadId: string }) => string | undefined;
    /** Lazy read-only durable inspection, evaluated only while the menu is open. */
    inspectDisabledReason?: (ctx: { document: Thread }) => Promise<string | undefined>;
}

const registry = createSelectedRegistry<ThreadHistoryAction>(
    'thread-history-actions', '__or3ThreadHistoryActionsRegistry',
);

/** Register (or replace) a message action. */
export function registerThreadHistoryAction(action: ThreadHistoryAction) {
    return registry.register(action);
}

/** Unregister an action by id (optional utility). */
export function unregisterThreadHistoryAction(id: string) {
    registry.unregister(id);
}

/** Accessor for actions applicable to a specific message. */
export function useThreadHistoryActions() {
    return registry.useAllowedItems();
}

/** Convenience for plugin authors to check existing action ids. */
export function listRegisteredThreadHistoryActionIds(): string[] {
    return registry.listIds();
}

// Note: Core (built-in) actions remain hard-coded in ChatThreadHistory.vue so they always appear;
// external plugins should use order >= 200 to appear after them unless intentionally overriding.
