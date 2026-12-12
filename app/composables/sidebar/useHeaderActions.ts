import { computed } from 'vue';
import type { ComputedRef } from 'vue';
import type { RegistryItem } from '../_registry';
import type { RouteLocationNormalizedLoaded } from 'vue-router';
import { resolveChromeActions, type ChromeAction } from '~/utils/plugins/chrome-actions';
import { createSelectedRegistry } from '~/utils/plugins/selected-registry';

export interface HeaderActionContext {
    /** The current Vue Router route object */
    route?: RouteLocationNormalizedLoaded | null;
    /** Whether the application is in mobile view */
    isMobile?: boolean;
    /** Additional context properties for extensibility */
    [key: string]: unknown;
}

export interface HeaderAction extends RegistryItem, ChromeAction<HeaderActionContext> {}

export interface HeaderActionEntry {
    /** The header action definition */
    action: HeaderAction;
    /** Whether the action is currently disabled based on context */
    disabled: boolean;
}

const registry = createSelectedRegistry<HeaderAction>(
    'header-actions', '__or3HeaderActionsRegistry',
);

export function registerHeaderAction(action: HeaderAction) {
    return registry.register(action);
}

export function unregisterHeaderAction(id: string) {
    registry.unregister(id);
}

export function useHeaderActions(
    context: () => HeaderActionContext = () => ({})
): ComputedRef<HeaderActionEntry[]> {
    const items = registry.useItems();
    return computed(() => resolveChromeActions(items.value, context()));
}

export function listRegisteredHeaderActionIds(): string[] {
    return registry.listIds();
}
