export const PLUGIN_CONTRIBUTION_SURFACES = [
    'message-actions',
    'header-actions',
    'composer-actions',
    'sidebar-footer-actions',
    'document-history-actions',
    'thread-history-actions',
    'project-tree-actions',
    'editor-toolbar',
    'editor-inspector-panels',
    'document-ai-actions',
    'sidebar-sections',
    'pane-apps',
    'chat-home-widgets',
    'sidebar-pages',
    'dashboard',
    'dashboard-navigation',
    'editor-extensions',
    'admin-extensions',
    'chat-tool-cards',
    'client-tools',
    'server-tools',
    'command-palette',
] as const;

export type PluginContributionSurfaceId = (typeof PLUGIN_CONTRIBUTION_SURFACES)[number];

const SURFACE_IDS = new Set<string>(PLUGIN_CONTRIBUTION_SURFACES);

export function normalizePluginContributionSurfaces(
    values: readonly string[] | null | undefined
): readonly PluginContributionSurfaceId[] {
    return Object.freeze(
        Array.from(
            new Set(
                (values ?? [])
                    .map((value) => value.trim())
                    .filter((value): value is PluginContributionSurfaceId => SURFACE_IDS.has(value))
            )
        ).sort()
    );
}

/** Immutable startup snapshot. The client and Nitro own separate initialization lifetimes. */
export function createPluginContributionSelection(
    configured: readonly string[] | null | undefined
) {
    const selected = normalizePluginContributionSurfaces(configured);
    const selectedSet = new Set(selected);
    return Object.freeze({
        isSelected: (surface: PluginContributionSurfaceId) => selectedSet.has(surface),
        listSelected: () => selected,
    });
}
