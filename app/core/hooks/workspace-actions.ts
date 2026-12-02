import type { PluginWorkspaceActionMap, PluginTurnToolScope } from '../../../packages/plugin-sdk/src/contracts';
import type { ToolDefinition } from '~/utils/chat/types';
import { getActiveWorkspaceId } from '~/db/client';
import { tryGetHooks } from './useHooks';

type WorkspaceAction = { [K in keyof PluginWorkspaceActionMap]: [K, PluginWorkspaceActionMap[K]] }[keyof PluginWorkspaceActionMap];

export function emitWorkspaceAction([name, event]: WorkspaceAction): void {
    if (event.workspaceId !== (getActiveWorkspaceId() ?? 'local')) return;
    // The tuple above enforces the public key/payload pair before dynamic dispatch.
    void tryGetHooks()?._engine.doAction(name, Object.freeze(event)).catch(() => {});
}

export async function filterTurnCatalog(tools: ToolDefinition[], scope: PluginTurnToolScope) {
    const hooks = tryGetHooks();
    if (!hooks?.hasFilter('ai.tool.catalog:filter:turn')) return tools;
    const names = tools.map(tool => tool.function.name);
    const allowed = await hooks.applyFilters('ai.tool.catalog:filter:turn', names, Object.freeze(scope));
    if (!Array.isArray(allowed)) return [];
    const selected = new Set(allowed);
    return tools.filter(tool => selected.has(tool.function.name));
}
