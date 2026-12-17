import { verifyPluginV2Compatibility, type PluginV2CompatibilityManifest } from '~~/shared/plugins/v2-compatibility';
import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from '../admin/plugins/v2-host-capabilities';

/** Shop checks dependencies separately. Apply the installer's host rules to the signed manifest. */
export function shopHostBlockers(manifest: PluginV2CompatibilityManifest) {
    const result = verifyPluginV2Compatibility({
        manifest: { ...manifest, dependencies: { required: [], optional: [] } },
        host: OR3_PLUGIN_V2_HOST_CAPABILITIES,
        dependencies: [],
    });
    return result.status === 'blocked' ? result.reasons : [];
}
