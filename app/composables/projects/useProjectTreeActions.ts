import { computed } from 'vue';
import { type RegistryItem } from '#imports';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';

// Payloads for the Project Explorer root and individual content entries.
export type ProjectTreeKind = 'chat' | 'doc' | 'file';
export type ShowOnKind = 'root' | 'all' | ProjectTreeKind;

export interface ProjectTreeChild {
    value: string; // id of the entry
    label: string;
    icon?: string;
    kind?: ProjectTreeKind
    parentId?: string;
    onSelect?: (e: Event) => void;
}

export interface ProjectTreeRoot {
    value: string; // project id
    label: string; // project name
    defaultExpanded?: boolean;
    children?: ProjectTreeChild[];
    onSelect?: (e: Event) => void;
}

export type ProjectTreeRow = ProjectTreeRoot | ProjectTreeChild;

export interface ProjectTreeHandlerCtx {
    // The tree row this action was invoked for (root or child)
    treeRow: ProjectTreeRow;
    // legacy/alternate shapes seen in the wild may include a `child` property
    // but prefer to use `treeRow`.
    child?: ProjectTreeChild;
    root?: ProjectTreeRoot;
}

/** Definition for a Project Explorer menu action. */
export interface ProjectTreeAction extends RegistryItem {
    /** Unique id (stable across reloads). */
    id: string;
    /** Owning plugin used for enabled-state and server access checks. */
    pluginId?: string;
    /** Optional per-contribution access requirements. */
    access?: PluginGatePolicy;
    /** Icon name (passed to UButton icon prop). */
    icon: string;
    /** Label text. */
    label: string;
    /** Optional ordering (lower = earlier). Defaults to 200 (after built-ins). */
    order?: number;
    showOn?: ShowOnKind[]; // if present, limits visibility to these kinds
    /** Handler invoked on click. */
    handler: (ctx: ProjectTreeHandlerCtx) => void | Promise<void>;
}

// Create registry using factory with default sort behavior
const registry = createSelectedRegistry<ProjectTreeAction>(
    'project-tree-actions', '__or3ProjectTreeActionsRegistry',
);

/** Register (or replace) a Project Explorer action. */
export function registerProjectTreeAction(action: ProjectTreeAction) {
    return registry.register(action);
}

/** Unregister an action by id (optional utility). */
export function unregisterProjectTreeAction(id: string) {
    registry.unregister(id);
}

/** Read registered explorer actions that pass the plugin access gate. */
export function useProjectTreeActions() {
    const items = registry.useItems();
    return computed(() =>
        items.value.filter(
            (action) =>
                getPluginGateDecision(action.pluginId, action.access).allowed
        )
    );
}

/** Convenience for plugin authors to check existing action ids. */
export function listRegisteredProjectTreeActionIds(): string[] {
    return registry.listIds();
}
