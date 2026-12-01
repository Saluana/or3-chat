/**
 * Thread History Actions Registry
 *
 * Provides a global registry for extending thread history UI with custom actions.
 * Actions appear in the thread item dropdown menu in the sidebar.
 *
 * ## Usage
 *
 * ```ts
 * // Register a custom action (typically in a plugin)
 * registerThreadHistoryAction({
 *   id: 'my-plugin:export-thread',
 *   icon: 'i-carbon-download',
 *   label: 'Export Thread',
 *   order: 250, // Optional: controls position (default: 200)
 *   handler: async ({ document }) => {
 *     // document is the Thread object
 *     console.log('Exporting thread:', document.id);
 *     // Your export logic here
 *   }
 * });
 *
 * // Use in a component
 * const actions = useThreadHistoryActions();
 * // actions.value is a sorted array of ThreadHistoryAction
 * ```
 *
 * ## Order & Positioning
 *
 * - **Default order: 200** - Actions without an explicit order appear after built-in actions
 * - **Lower values appear first** - Use order < 200 to appear before built-ins
 * - **Higher values appear last** - Use order > 200 to appear after built-ins
 * - Built-in actions typically use order 100-150
 *
 * ## ID Collision
 *
 * - **IDs must be unique** - Use a namespace prefix (e.g., 'my-plugin:action-name')
 * - **Duplicate IDs replace** - Registering the same ID overwrites the previous action
 * - **Dev warning** - In development, a console warning is shown on duplicate registration
 * - Use `listRegisteredThreadHistoryActionIds()` to check existing IDs
 *
 * ## HMR Safety
 *
 * The registry is stored on `globalThis` and survives Hot Module Replacement.
 * Retain the registration handle and dispose it in cleanup/unmount hooks.
 * The handle only removes its own registration, even if the ID was replaced.
 *
 * ```ts
 * const registration = registerThreadHistoryAction({ ... });
 * onUnmounted(() => registration.dispose());
 * ```
 */

import type { Thread } from '~/db';
import { computed } from 'vue';
import { type HistoryActionRegistryItem } from '../history/createHistoryActionRegistry';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';

/** Definition for an extendable chat message action button. */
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
    const items = registry.useItems();
    return computed(() =>
        items.value.filter(
            (action) => getPluginGateDecision(action.pluginId, action.access).allowed
        )
    );
}

/** Convenience for plugin authors to check existing action ids. */
export function listRegisteredThreadHistoryActionIds(): string[] {
    return registry.listIds();
}

// Note: Core (built-in) actions remain hard-coded in ChatThreadHistory.vue so they always appear;
// external plugins should use order >= 200 to appear after them unless intentionally overriding.
