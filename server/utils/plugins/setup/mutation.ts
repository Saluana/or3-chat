import { createError, type H3Event } from 'h3';
import { EXTENSIONS_BASE_DIR } from '../../../admin/extensions/paths';
import { ImmutablePluginPackageStore, PluginPackageStoreError } from '../../../admin/plugins/package-store';
import { PackageOperationLockError } from '../../../admin/plugins/package-operation-lock';
import { getWorkspaceSettingsStore } from '../../../admin/stores/registry';
import { bindCandidateOperation, type ResolvedPluginPackage } from './discovery';

/** Keep the entire resolve, bind, and write/dispatch sequence under the package lifecycle lease. */
export async function runSetupMutation<T>(pluginId: string, operation: () => Promise<T>) {
    const packages = new ImmutablePluginPackageStore(EXTENSIONS_BASE_DIR);
    try {
        return await packages.runPluginOperation(pluginId, operation);
    } catch (error) {
        if (error instanceof PackageOperationLockError) {
            throw createError({
                statusCode: 409,
                statusMessage: 'The package is being updated right now. Retry once the operation finishes.',
                data: { code: 'setup-package-busy' },
            });
        }
        if (error instanceof PluginPackageStoreError && error.code === 'invalid-plugin-id') {
            throw createError({ statusCode: 400, statusMessage: 'pluginId is invalid' });
        }
        throw error;
    }
}

/** A pending acquisition must own exactly the candidate selected under the lease. */
export async function requireSetupOperationBinding(
    event: H3Event,
    selection: ResolvedPluginPackage,
    pluginId: string,
    workspaceId: string,
    requestedOperationId: string | null
): Promise<string | null> {
    if (selection.status === 'candidate' && selection.digest !== null) {
        const binding = await bindCandidateOperation({
            pluginId, workspaceId, candidateDigest: selection.digest, requestedOperationId,
            settingsStore: getWorkspaceSettingsStore(event),
        });
        if (binding.ok) return binding.operationId;
        throw createError({ statusCode: 409, statusMessage: binding.message, data: { code: binding.code } });
    }
    if (requestedOperationId !== null) {
        throw createError({
            statusCode: 409,
            statusMessage: 'The requested install candidate is no longer pending.',
            data: { code: 'setup-operation-conflict' },
        });
    }
    return null;
}
