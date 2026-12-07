import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import { reportError } from '~/utils/errors';
import { getPaletteCommand, getPaletteSource } from './registry';
import { emitPaletteTelemetry } from './telemetry';
import type {
    PaletteAction,
    PaletteActionResult,
    PaletteActionErrorCode,
    PaletteSearchSource,
    RegisteredPaletteCommand,
    PaletteHostContext,
} from './types';

export interface ExecutePaletteActionOptions {
    host: PaletteHostContext;
    action: PaletteAction;
    /** Optional source id for access/plugin generation recheck. */
    sourceId?: string;
    expectedPluginGeneration?: number;
}

/**
 * Central action executor: validates access/plugin generation, dispatches to host,
 * and normalizes errors to PaletteActionResult.
 */
export async function executePaletteAction(
    options: ExecutePaletteActionOptions
): Promise<PaletteActionResult> {
    const started = performance.now();
    const { host, action } = options;

    const failure = checkAction(options);
    if (failure) {
        emitFailure(started, failure);
        return failure;
    }

    try {
        const result = await dispatch(host, action);
        if (result.ok && result.superseded) return result;
        emitPaletteTelemetry({
            kind: 'action',
            durationMs: performance.now() - started,
            outcome: result.ok ? 'success' : 'failure',
            errorCategory: result.ok ? undefined : result.error.code,
            counts: { closeOnSuccess: result.ok && result.closeOnSuccess !== false ? 1 : 0 },
        });
        if (!result.ok) {
            reportError(result.error.cause ?? result.error.message, {
                code: 'ERR_INTERNAL',
                tags: {
                    source: 'command-palette',
                    paletteError: result.error.code,
                },
            });
        }
        return result;
    } catch (error) {
        const result: PaletteActionResult = {
            ok: false,
            error: {
                code: 'execution-failed',
                message:
                    error instanceof Error ? error.message : 'Action failed',
                cause: error,
            },
        };
        emitFailure(started, result);
        reportError(error, {
            code: 'ERR_INTERNAL',
            tags: { source: 'command-palette' },
        });
        return result;
    }
}

type ActionFailure = Extract<PaletteActionResult, { ok: false }>;

function fail(code: PaletteActionErrorCode, message: string): ActionFailure {
    return { ok: false, error: { code, message } };
}

function checkContribution(
    label: 'Source' | 'Command',
    id: string,
    contribution: PaletteSearchSource | RegisteredPaletteCommand | undefined,
    expectedGeneration?: number,
): ActionFailure | undefined {
    if (!contribution) return fail('not-found', `${label} "${id}" is no longer available`);
    if (contribution.access && !getPluginGateDecision(contribution.pluginId, contribution.access).allowed) {
        return fail('forbidden', `${label} is no longer accessible`);
    }
    if (typeof expectedGeneration === 'number' && expectedGeneration !== contribution.pluginGeneration) {
        return fail('stale-plugin', label === 'Source' ? 'Plugin contribution is stale' : 'Plugin command contribution is stale');
    }
}

function checkAction({ action, sourceId, expectedPluginGeneration }: ExecutePaletteActionOptions) {
    if (action.disabled) return fail('disabled', action.disabledReason || 'Action is disabled');
    const lookup = { includeInaccessible: true };
    if (sourceId) {
        const failure = checkContribution('Source', sourceId, getPaletteSource(sourceId, lookup), expectedPluginGeneration);
        if (failure) return failure;
    }
    if (action.target.kind === 'command') {
        const { commandId, expectedPluginGeneration } = action.target;
        return checkContribution('Command', commandId, getPaletteCommand(commandId, lookup), expectedPluginGeneration);
    }
}

async function dispatch(
    host: PaletteHostContext,
    action: PaletteAction
): Promise<PaletteActionResult> {
    const target = action.target;
    switch (target.kind) {
        case 'chat':
            return host.openChat(target.threadId, target.destination);
        case 'document':
            return host.openDocument(target.documentId, target.destination);
        case 'pane-app':
            return host.openPaneApp(
                target.appId,
                target.recordId,
                target.destination
            );
        case 'project':
            return host.revealProject(target.projectId);
        case 'system-prompt':
            return host.openSystemPrompts({
                mode: target.mode,
                promptId: target.promptId,
            });
        case 'dashboard':
            return host.openDashboard(target.pluginId, target.pageId);
        case 'image':
            return host.openImage(target.hash);
        case 'workspace-tab':
            return host.openWorkspaceTab
                ? host.openWorkspaceTab(target.tabId)
                : fail('navigation-failed', 'Workspace tab host unavailable');
        case 'sidebar-plugin':
            if (target.pinned !== undefined) {
                return host.setSidebarPluginPinned?.(target.pageId, target.pinned)
                    ?? fail('navigation-failed', 'Sidebar pinning is unavailable');
            }
            return host.openSidebarPlugin
                ? host.openSidebarPlugin(target.pageId)
                : fail('navigation-failed', 'Plugin navigation is unavailable');
        case 'command':
            return host.executeCommand(target.commandId);
        default: {
            const _exhaustive: never = target;
            return fail('execution-failed', `Unknown action target: ${String(_exhaustive)}`);
        }
    }
}

function emitFailure(started: number, result: ActionFailure): void {
    emitPaletteTelemetry({
        kind: 'action',
        durationMs: performance.now() - started,
        outcome: 'failure',
        errorCategory: result.error.code,
    });
}
