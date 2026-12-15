import type { PortableUiNode } from '~~/shared/plugins/isolation/ui-primitives';

// An empty list can still have a toolbar with its only creation button.
// Skip the sidebar only when it is a single, plain pane shortcut.
export function isPaneShortcut(navigation?: readonly PortableUiNode[]): boolean {
    const item = navigation?.[0];
    return navigation?.length === 1 && item?.type === 'item'
        && item.action.startsWith('navigation.open:')
        && !item.children?.length && !item.detailAction && !item.deleteAction
        && !item.expandAction && item.checked === undefined;
}
