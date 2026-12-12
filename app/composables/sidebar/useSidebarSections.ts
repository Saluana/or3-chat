import { computed } from 'vue';
import type { Component, ComputedRef } from 'vue';
import type { RegistryItem } from '../_registry';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';
import { resolveChromeActions, type ChromeAction } from '~/utils/plugins/chrome-actions';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';

export type SidebarSectionPlacement = 'top' | 'main' | 'bottom';

export interface SidebarSection extends RegistryItem {
    /** Unique id (stable across reloads). */
    id: string;
    /** Async or synchronous component rendered inside the sidebar stack. */
    component: Component | (() => Promise<Component>);
    /** Ordering (lower first). Defaults to 200. */
    order?: number;
    /** Where the section should render relative to built-ins. Defaults to `main`. */
    placement?: SidebarSectionPlacement;
    /** Optional plugin id used for workspace policy lookup. */
    pluginId?: string;
    /** Optional access policy for this section. */
    access?: PluginGatePolicy;
}

export interface SidebarSectionGroups {
    /** Sections that appear at the top of the sidebar */
    top: SidebarSection[];
    /** Main sections in the middle of the sidebar */
    main: SidebarSection[];
    /** Sections that appear at the bottom of the sidebar */
    bottom: SidebarSection[];
}

export interface SidebarFooterActionContext {
    /** ID of the currently active thread, if any */
    activeThreadId?: string | null;
    /** ID of the currently active document, if any */
    activeDocumentId?: string | null;
    /** Whether the sidebar is currently collapsed */
    isCollapsed?: boolean;
}

export type { ChromeActionColor } from '~/utils/plugins/chrome-actions';

export interface SidebarFooterAction extends RegistryItem, ChromeAction<SidebarFooterActionContext> {}

const sectionRegistry = createSelectedRegistry<SidebarSection>(
    'sidebar-sections', '__or3SidebarSectionsRegistry',
);

const footerRegistry = createSelectedRegistry<SidebarFooterAction>(
    'sidebar-footer-actions', '__or3SidebarFooterActionsRegistry',
);

export interface SidebarFooterActionEntry {
    /** The footer action definition */
    action: SidebarFooterAction;
    /** Whether the action is currently disabled based on context */
    disabled: boolean;
}

export function registerSidebarSection(section: SidebarSection) {
    return sectionRegistry.register(section);
}

export function unregisterSidebarSection(id: string) {
    sectionRegistry.unregister(id);
}

export function registerSidebarFooterAction(action: SidebarFooterAction) {
    return footerRegistry.register(action);
}

export function unregisterSidebarFooterAction(id: string) {
    footerRegistry.unregister(id);
}

export function useSidebarSections() {
    const items = sectionRegistry.useAllowedItems();
    return computed<SidebarSectionGroups>(() => {
        const groups: SidebarSectionGroups = { top: [], main: [], bottom: [] };
        for (const section of items.value) {
            const placement = section.placement ?? 'main';
            // Source plugins may supply an unrecognized placement at runtime.
            if (Object.hasOwn(groups, placement)) groups[placement].push(section);
        }
        return groups;
    });
}

export function useSidebarFooterActions(
    context: () => SidebarFooterActionContext = () => ({})
): ComputedRef<SidebarFooterActionEntry[]> {
    const items = footerRegistry.useItems();
    return computed(() => resolveChromeActions(items.value, context()));
}

export function listRegisteredSidebarSectionIds(): string[] {
    return sectionRegistry.listIds();
}

export function listRegisteredSidebarFooterActionIds(): string[] {
    return footerRegistry.listIds();
}
