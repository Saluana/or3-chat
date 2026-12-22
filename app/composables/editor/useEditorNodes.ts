import { reactive } from 'vue';
import type { Node, Mark, Extension } from '@tiptap/core';
import type { LazyEditorExtensionFactory } from './useEditorExtensionLoader';
import { getContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { getContributionSurfaceKernel } from '~/composables/plugins/contribution-surface-kernel';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';

/**
 * @module app/composables/editor/useEditorNodes
 *
 * Purpose:
 * Provide registries for editor nodes, marks, and extensions so plugins can
 * extend the TipTap editor without touching core code.
 *
 * Responsibilities:
 * - Store node, mark, and extension descriptors in global registries
 * - Maintain reactive lists for computed consumers
 * - Offer registration, unregistration, and listing helpers
 *
 * Non-responsibilities:
 * - Loading or resolving lazy extension factories
 * - Enforcing registry uniqueness beyond id replacement
 * - Rendering editor UI components
 */

/**
 * Definition for an extendable editor node extension.
 *
 * Purpose:
 * Describe a TipTap node extension that can be registered by plugins.
 *
 * Behavior:
 * Registered nodes are stored in a global registry and surfaced in order.
 *
 * Constraints:
 * - `id` must be stable across reloads
 * - Ordering defaults to 200 when unspecified
 *
 * Non-Goals:
 * - Enforcing uniqueness across plugins
 * - Validating node schema details
 */
export interface EditorNode {
    /** Unique id (stable across reloads). */
    id: string;
    /** Owning plugin used for enabled-state and server access checks. */
    pluginId?: string;
    /** Optional per-contribution access requirements. */
    access?: PluginGatePolicy;
    /** TipTap Node extension instance. */
    extension: Node;
    /** Optional ordering (lower = earlier). Defaults to 200 (after built-ins). */
    order?: number;
}

/**
 * Definition for an extendable editor mark extension.
 *
 * Purpose:
 * Describe a TipTap mark extension that can be registered by plugins.
 *
 * Behavior:
 * Registered marks are stored in a global registry and surfaced in order.
 *
 * Constraints:
 * - `id` must be stable across reloads
 * - Ordering defaults to 200 when unspecified
 *
 * Non-Goals:
 * - Enforcing uniqueness across plugins
 * - Validating mark schema details
 */
export interface EditorMark {
    /** Unique id (stable across reloads). */
    id: string;
    /** Owning plugin used for enabled-state and server access checks. */
    pluginId?: string;
    /** Optional per-contribution access requirements. */
    access?: PluginGatePolicy;
    /** TipTap Mark extension instance. */
    extension: Mark;
    /** Optional ordering (lower = earlier). Defaults to 200 (after built-ins). */
    order?: number;
}

/**
 * Definition for an extendable editor generic extension.
 *
 * Purpose:
 * Describe a TipTap extension that can be registered by plugins.
 *
 * Behavior:
 * Registered extensions are stored in a global registry and surfaced in order.
 *
 * Constraints:
 * - `id` must be stable across reloads
 * - Ordering defaults to 200 when unspecified
 *
 * Non-Goals:
 * - Enforcing uniqueness across plugins
 * - Resolving lazy factories
 */
export interface EditorExtension {
    /** Unique id (stable across reloads). */
    id: string;
    /** Owning plugin used for enabled-state and server access checks. */
    pluginId?: string;
    /** Optional per-contribution access requirements. */
    access?: PluginGatePolicy;
    /** TipTap Extension instance. */
    extension?: Extension;
    /** Optional lazy factory to create the extension without pulling TipTap into entry. */
    factory?: LazyEditorExtensionFactory;
    /** Optional ordering (lower = earlier). Defaults to 200 (after built-ins). */
    order?: number;
}

// Global singleton registries (survive HMR) stored on globalThis to avoid duplication.
type EditorRegistryGlobals = typeof globalThis & {
    __or3EditorNodesRegistry?: Map<string, EditorNode>;
    __or3EditorMarksRegistry?: Map<string, EditorMark>;
    __or3EditorExtensionsRegistry?: Map<string, EditorExtension>;
};
const g = globalThis as EditorRegistryGlobals;

type EditorEntry = EditorNode | EditorMark | EditorExtension;

function compareEditorEntries(left: EditorEntry, right: EditorEntry): number {
    return (left.order ?? 200) - (right.order ?? 200) || left.id.localeCompare(right.id);
}

function createEditorRegistry<T extends EditorEntry>(
    kind: 'node' | 'mark' | 'extension',
    legacy: Map<string, T>,
) {
    const kernel = getContributionSurfaceKernel<T>('editor-extensions', {
        getId: (item) => item.id,
        compare: compareEditorEntries,
    }, kind + 's');
    const selected = () => getContributionSurfaceSelection().isSelected('editor-extensions');
    // Vue proxies the list on access. Legacy maps keep the original TipTap instances.
    const items = reactive<{ value: T[] }>({ value: [] }) as { value: T[] };
    const sync = () => { items.value = Array.from(legacy.values()); };

    return {
        register(item: T) {
            if (import.meta.dev && (selected()
                ? kernel.registry.get(item.id, undefined) !== undefined
                : legacy.has(item.id))) {
                console.warn(`[useEditorNodes] Overwriting existing ${kind}: ${item.id}`);
            }
            if (selected()) kernel.registry.registerLegacy({ value: item });
            else {
                legacy.set(item.id, item);
                sync();
            }
        },
        unregister(id: string) {
            if (selected()) kernel.registry.unregisterLegacy(id);
            else if (legacy.delete(id)) sync();
        },
        list(): T[] {
            const sorted = selected()
                ? kernel.items.value.map((item) => reactive(item) as T).sort(compareEditorEntries)
                : [...items.value].sort((a, b) => {
                    const diff = (a.order ?? 200) - (b.order ?? 200);
                    return diff !== 0 ? diff : a.id.localeCompare(b.id);
                });
            return sorted.filter((item) => getPluginGateDecision(item.pluginId, item.access).allowed);
        },
        listIds() {
            return selected() ? [...kernel.registry.listLegacyIds()] : Array.from(legacy.keys());
        },
    };
}

const nodes = createEditorRegistry('node', g.__or3EditorNodesRegistry ??= new Map<string, EditorNode>());
const marks = createEditorRegistry('mark', g.__or3EditorMarksRegistry ??= new Map<string, EditorMark>());
const extensions = createEditorRegistry('extension', g.__or3EditorExtensionsRegistry ??= new Map<string, EditorExtension>());

/**
 * Register or replace an editor node extension.
 *
 * Purpose:
 * Allow plugins to contribute node extensions to the editor registry.
 *
 * Behavior:
 * Inserts or replaces the node by `id` and updates the reactive list.
 *
 * Constraints:
 * - Designed for client usage where HMR can re-register nodes
 *
 * Non-Goals:
 * - Deduplicating nodes across plugin boundaries
 */
export function registerEditorNode(node: EditorNode) {
    nodes.register(node);
}

/**
 * Unregister a node extension by id.
 *
 * Purpose:
 * Remove a previously registered node from the registry.
 *
 * Behavior:
 * Deletes the node and updates the reactive list if it existed.
 *
 * Constraints:
 * - No effect if the id is not present
 *
 * Non-Goals:
 * - Cleaning up related editor state or UI
 */
export function unregisterEditorNode(id: string) {
    nodes.unregister(id);
}

/**
 * Register or replace an editor mark extension.
 *
 * Purpose:
 * Allow plugins to contribute mark extensions to the editor registry.
 *
 * Behavior:
 * Inserts or replaces the mark by `id` and updates the reactive list.
 *
 * Constraints:
 * - Designed for client usage where HMR can re-register marks
 *
 * Non-Goals:
 * - Deduplicating marks across plugin boundaries
 */
export function registerEditorMark(mark: EditorMark) {
    marks.register(mark);
}

/**
 * Unregister a mark extension by id.
 *
 * Purpose:
 * Remove a previously registered mark from the registry.
 *
 * Behavior:
 * Deletes the mark and updates the reactive list if it existed.
 *
 * Constraints:
 * - No effect if the id is not present
 *
 * Non-Goals:
 * - Cleaning up related editor state or UI
 */
export function unregisterEditorMark(id: string) {
    marks.unregister(id);
}

/**
 * Register or replace an editor generic extension.
 *
 * Purpose:
 * Allow plugins to contribute generic extensions to the editor registry.
 *
 * Behavior:
 * Inserts or replaces the extension by `id` and updates the reactive list.
 *
 * Constraints:
 * - Designed for client usage where HMR can re-register extensions
 *
 * Non-Goals:
 * - Deduplicating extensions across plugin boundaries
 */
export function registerEditorExtension(extension: EditorExtension) {
    extensions.register(extension);
}

/**
 * Unregister a generic extension by id.
 *
 * Purpose:
 * Remove a previously registered extension from the registry.
 *
 * Behavior:
 * Deletes the extension and updates the reactive list if it existed.
 *
 * Constraints:
 * - No effect if the id is not present
 *
 * Non-Goals:
 * - Cleaning up related editor state or UI
 */
export function unregisterEditorExtension(id: string) {
    extensions.unregister(id);
}

/**
 * List all registered node extensions in display order.
 *
 * Purpose:
 * Provide a stable ordering for node extensions in the editor pipeline.
 *
 * Behavior:
 * Sorts by `order` then by `id` for deterministic results.
 *
 * Constraints:
 * - Mutates the returned array via in-place sort
 *
 * Non-Goals:
 * - Returning a defensive copy
 */
export function listEditorNodes(): EditorNode[] {
    return nodes.list();
}

/**
 * List all registered mark extensions in display order.
 *
 * Purpose:
 * Provide a stable ordering for mark extensions in the editor pipeline.
 *
 * Behavior:
 * Sorts by `order` then by `id` for deterministic results.
 *
 * Constraints:
 * - Mutates the returned array via in-place sort
 *
 * Non-Goals:
 * - Returning a defensive copy
 */
export function listEditorMarks(): EditorMark[] {
    return marks.list();
}

/**
 * List all registered generic extensions in display order.
 *
 * Purpose:
 * Provide a stable ordering for generic extensions in the editor pipeline.
 *
 * Behavior:
 * Sorts by `order` then by `id` for deterministic results.
 *
 * Constraints:
 * - Mutates the returned array via in-place sort
 *
 * Non-Goals:
 * - Returning a defensive copy
 */
export function listEditorExtensions(): EditorExtension[] {
    return extensions.list();
}

/**
 * Convenience helper for plugin authors to check existing node ids.
 *
 * Purpose:
 * Allow plugins to avoid id collisions when registering nodes.
 *
 * Behavior:
 * Returns the current registry keys.
 *
 * Constraints:
 * - Snapshot reflects current state at call time
 *
 * Non-Goals:
 * - Providing reactive updates
 */
export function listRegisteredEditorNodeIds(): string[] {
    return nodes.listIds();
}

/**
 * Convenience helper for plugin authors to check existing mark ids.
 *
 * Purpose:
 * Allow plugins to avoid id collisions when registering marks.
 *
 * Behavior:
 * Returns the current registry keys.
 *
 * Constraints:
 * - Snapshot reflects current state at call time
 *
 * Non-Goals:
 * - Providing reactive updates
 */
export function listRegisteredEditorMarkIds(): string[] {
    return marks.listIds();
}

/**
 * Convenience helper for plugin authors to check existing extension ids.
 *
 * Purpose:
 * Allow plugins to avoid id collisions when registering extensions.
 *
 * Behavior:
 * Returns the current registry keys.
 *
 * Constraints:
 * - Snapshot reflects current state at call time
 *
 * Non-Goals:
 * - Providing reactive updates
 */
export function listRegisteredEditorExtensionIds(): string[] {
    return extensions.listIds();
}

// Note: Core (built-in) extensions remain hard-coded in document-editor-schema.ts;
// external plugins should use order >= 200 to appear after them unless intentionally overriding.
