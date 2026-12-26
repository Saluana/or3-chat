import { verifyPluginV2Compatibility, type AvailablePluginV2Dependency, type PluginV2CompatibilityManifest } from '~~/shared/plugins/v2-compatibility';
import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from '../admin/plugins/v2-host-capabilities';

/** Missing plugins have their own "add first" action. Check installed versions against the signed requirements. */
export function shopHostBlockers(manifest: PluginV2CompatibilityManifest, dependencies: AvailablePluginV2Dependency[] = []) {
    const required = manifest.dependencies.required.filter(req => dependencies.some(dep => dep.id === req.id));
    const result = verifyPluginV2Compatibility({
        manifest: { ...manifest, dependencies: { required, optional: [] } },
        host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
        dependencies,
    });
    return result.status === 'blocked' ? result.reasons : [];
}

/** Only try an older release when a verified package is incompatible. A failed
 * download or integrity check must stop the review, even during fallback. */
export async function compatibleShopRelease<T extends { manifest: PluginV2CompatibilityManifest }>(
    preferred: string, alternatives: readonly string[], read: (version: string) => Promise<T>,
) {
    const first = await read(preferred);
    if (alternatives.length && shopHostBlockers(first.manifest).length) {
        for (const version of alternatives.slice(0, 3)) {
            const checked = await read(version);
            if (!shopHostBlockers(checked.manifest).length) return { version, checked };
        }
    }
    return { version: preferred, checked: first };
}
