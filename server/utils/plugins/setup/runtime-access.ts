import { createError, type H3Event } from 'h3';
import { listInstalledExtensions } from '../../../admin/extensions/extension-manager';
import { readPackageManifest } from '../../../admin/plugins/package-operation-support';
import { requirePluginAccess } from '../access/require-plugin-access';
import { checkPluginRuntimePolicy } from '../isolation/activation-authorization';
import type { ResolvedPluginPackage } from './discovery';

/** Authorize the same selected package whose setup data the route will serve. */
export async function requireRuntimeSetupAccess(
    event: H3Event,
    workspaceId: string,
    selection: ResolvedPluginPackage | null,
    action: string,
) {
    if (!selection) {
        throw createError({ statusCode: 404, statusMessage: 'Plugin is not installed' });
    }
    const packagePath = selection.path;
    if (!packagePath) {
        throw createError({ statusCode: 409, statusMessage: 'The selected plugin package is blocked or inactive.',
            data: { code: 'plugin-package-blocked' } });
    }
    // Legacy inventory contains validated V1 and V2 manifests. Immutable
    // packages use their selected bytes, including when a legacy ID also exists.
    const manifest = selection.source === 'package'
        ? await readPackageManifest(packagePath)
        : (await listInstalledExtensions()).find(entry =>
            entry.kind === 'plugin' && entry.id === selection.pluginId && entry.path === packagePath);
    if (!manifest) throw createError({ statusCode: 404, statusMessage: 'Plugin is not installed' });
    const denied = checkPluginRuntimePolicy({
        workspaceId,
        packageDigest: selection.digest,
        manifestVersion: 'manifestVersion' in manifest ? manifest.manifestVersion : 1,
    });
    if (denied) {
        throw createError({ statusCode: denied.statusCode, statusMessage: denied.message, data: { code: denied.code } });
    }
    await requirePluginAccess(event, {
        pluginId: selection.pluginId,
        action,
        extension: { access: manifest.access ?? null },
    });
    return { selection, packagePath, manifest };
}
