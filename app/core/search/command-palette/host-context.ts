import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import { closeSidebarIfMobile } from '~/utils/sidebarLayoutApi';
import { openSidebarPlugin, sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import {
    useDashboardNavigation,
    type DashboardNavigationResult,
} from '~/composables/dashboard/useDashboardPlugins';
import { getPaletteCommand } from './registry';
import {
    clearPendingPaletteImageSelection,
    setPendingPaletteImageSelection,
} from './image-selection';
import { requestPaletteProjectReveal } from './project-reveal';
import type { WorkspaceResource } from '~/core/workspace-tabs/types';
import type { WorkspaceResourceNavigationResult } from '~/utils/workspaceResourceNavigation';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import type {
    PaletteActionErrorCode,
    PaletteActionResult,
    PaletteHostContext,
} from './types';

export interface PaletteHostContextDeps {
    rail?: ReturnType<typeof import('~/composables/sidebar/useRailLayout').useRailLayout>;
    expandSidebar?: () => void | Promise<void>;
    activateDefaultSidebarPage?: () => void | Promise<void>;
    openImageLibraryPage?: () => void | Promise<void>;
    openSystemPrompts?: (options: {
        mode: 'home' | 'edit' | 'new';
        promptId?: string;
    }) => void | Promise<void>;
    setDashboardOpen?: (open: boolean) => void;
    canOpenNewPane?: () => boolean;
    /**
     * Workspace tabs own resource activation when enabled. Keeping this
     * optional preserves the palette's legacy multi-pane host contract.
     */
    openWorkspaceResource?: (
        resource: WorkspaceResource,
        options: { target: 'active' | 'split' }
    ) => Promise<WorkspaceResourceNavigationResult>;
    activateWorkspaceTab?: (tabId: string) => Promise<boolean>;
    getMultiPaneApi?: typeof getGlobalMultiPaneApi;
    getDashboardNavigation?: () => {
        openPlugin: (pluginId: string) => Promise<DashboardNavigationResult>;
        openPage: (
            pluginId: string,
            pageId: string
        ) => Promise<DashboardNavigationResult>;
    };
}

function mapDashboardResult(result: DashboardNavigationResult): PaletteActionResult {
    return result.ok ? { ok: true } : failure('navigation-failed', result.error.message, result.error);
}

function failure(
    code: PaletteActionErrorCode,
    message: string,
    cause?: unknown
): PaletteActionResult {
    return { ok: false, error: { code, message, cause } };
}

function navigationFailure(error: unknown, fallback: string): PaletteActionResult {
    return failure('navigation-failed', error instanceof Error ? error.message : fallback, error);
}

/**
 * Create a narrow host navigation context for palette actions.
 * PageShell (UI phase) supplies expand/sidebar/dashboard wiring via deps.
 */
export function createPaletteHostContext(
    deps: PaletteHostContextDeps = {}
): PaletteHostContext {
    const getMultiPane = deps.getMultiPaneApi ?? getGlobalMultiPaneApi;
    const getDashboardNav = deps.getDashboardNavigation ?? useDashboardNavigation;

    async function openWorkspaceResource(
        resource: WorkspaceResource,
        destination: 'active' | 'new-pane'
    ): Promise<PaletteActionResult | null> {
        if (!deps.openWorkspaceResource) return null;
        try {
            const opened = await deps.openWorkspaceResource(resource, {
                target: destination === 'new-pane' ? 'split' : 'active',
            });
            if (opened.status === 'superseded') {
                return { ok: true, superseded: true, closeOnSuccess: false };
            }
            if (opened.status !== 'activated') {
                return failure('navigation-failed', 'Unable to open resource');
            }
            closeSidebarIfMobile();
            return { ok: true };
        } catch (error) {
            return navigationFailure(error, 'Failed to open resource');
        }
    }

    async function openResource(
        resource: WorkspaceResource,
        destination: 'active' | 'new-pane',
    ): Promise<PaletteActionResult> {
        const tabResult = await openWorkspaceResource(resource, destination);
        if (tabResult) return tabResult;
        const api = getMultiPane();
        if (!api) return failure('navigation-failed', 'Multi-pane host unavailable');
        try {
            const split = destination === 'new-pane';
            if (split && !api.canAddPane.value) return failure('disabled', 'Pane capacity reached');
            if (resource.kind === 'app') {
                if (split) await api.newPaneForApp(resource.appId, { initialRecordId: resource.recordId });
                else await api.setPaneApp(api.activePaneIndex.value, resource.appId, { recordId: resource.recordId });
            } else {
                const index = split ? api.panes.value.length : api.activePaneIndex.value;
                if (split) api.addPane();
                if (resource.kind === 'chat') await api.setPaneThread(index, resource.threadId ?? '');
                else api.updatePane(index, { mode: 'doc', documentId: resource.documentId, threadId: '', messages: [] });
            }
            closeSidebarIfMobile();
            return { ok: true };
        } catch (error) {
            const label = resource.kind === 'app' ? 'pane app' : resource.kind;
            return navigationFailure(error, `Failed to open ${label}`);
        }
    }

    return {
        canOpenNewPane() {
            return deps.canOpenNewPane?.() ?? getMultiPane()?.canAddPane.value ?? false;
        },
        openChat: (threadId, destination) => openResource({ kind: 'chat', threadId }, destination),
        openDocument: (documentId, destination) => openResource({ kind: 'document', documentId }, destination),
        async openPaneApp(appId, recordId, destination) {
            const instanceKey = recordId ? undefined : createRuntimeUuid();
            return openResource({ kind: 'app', appId, recordId, instanceKey }, destination);
        },

        async openWorkspaceTab(tabId) {
            if (!deps.activateWorkspaceTab) {
                return failure(
                    'navigation-failed',
                    'Workspace tab host unavailable'
                );
            }
            try {
                const activated = await deps.activateWorkspaceTab(tabId);
                if (activated) closeSidebarIfMobile();
                return activated
                    ? { ok: true }
                    : failure('not-found', 'This tab is no longer open');
            } catch (error) {
                return navigationFailure(error, 'Failed to open tab');
            }
        },

        isSidebarPluginPinned: (pageId) => deps.rail?.pins.value.includes(pageId) ?? false,
        setSidebarPluginPinned(pageId, pinned) {
            if (!deps.rail || !sidebarPluginPages.value.some((page) => page.id === pageId)) {
                return failure('not-found', 'This plugin is no longer available');
            }
            if (pinned) deps.rail.pin(pageId);
            else deps.rail.unpin(pageId);
            return { ok: true, closeOnSuccess: false };
        },

        async openSidebarPlugin(pageId) {
            return await openSidebarPlugin(pageId)
                ? { ok: true }
                : failure('navigation-failed', 'This plugin could not be opened');
        },

        async revealProject(projectId) {
            try {
                await deps.expandSidebar?.();
                await deps.activateDefaultSidebarPage?.();
                requestPaletteProjectReveal(projectId);
                return { ok: true };
            } catch (error) {
                return navigationFailure(error, 'Failed to reveal project');
            }
        },

        async openSystemPrompts(options) {
            if (!deps.openSystemPrompts) {
                return failure(
                    'navigation-failed',
                    'System prompts host unavailable'
                );
            }
            try {
                await deps.openSystemPrompts(options);
                return { ok: true };
            } catch (error) {
                return navigationFailure(error, 'Failed to open system prompts');
            }
        },

        async openDashboard(pluginId, pageId) {
            try {
                deps.setDashboardOpen?.(true);
                const nav = getDashboardNav();
                if (pageId) {
                    return mapDashboardResult(await nav.openPage(pluginId, pageId));
                }
                return mapDashboardResult(await nav.openPlugin(pluginId));
            } catch (error) {
                return navigationFailure(error, 'Failed to open dashboard');
            }
        },

        async openImage(hash) {
            try {
                setPendingPaletteImageSelection(hash);
                await deps.openImageLibraryPage?.();
                return { ok: true };
            } catch (error) {
                clearPendingPaletteImageSelection(hash);
                return navigationFailure(error, 'Failed to open image');
            }
        },

        async executeCommand(commandId) {
            const command = getPaletteCommand(commandId, {
                includeInaccessible: true,
            });
            if (!command) {
                return failure('not-found', `Command "${commandId}" not found`);
            }
            try {
                const result = await command.handler();
                if (result.ok) {
                    return {
                        ...result,
                        closeOnSuccess: result.closeOnSuccess !== false && command.closeOnSuccess !== false,
                    };
                }
                return result;
            } catch (error) {
                return failure(
                    'execution-failed',
                    error instanceof Error
                        ? error.message
                        : 'Command execution failed',
                    error
                );
            }
        },
    };
}
