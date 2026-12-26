import { shallowReactive, shallowRef } from 'vue';
import type { PackageV2PluginDescriptor } from '~~/shared/plugins/runtime-descriptor';

/**
 * Verified manifest sources for demand-driven activation. The manifest sync
 * records what may run; a surface starts its plugin when the user opens it,
 * because a contained activation has a hard wall-clock budget and eagerly
 * starting every plugin would consume it before anyone used the plugin.
 */
export interface PortableClientSource {
    readonly descriptor: PackageV2PluginDescriptor;
    readonly workspaceId: string;
    readonly runtimeEntry: unknown;
}

export const clientSources = shallowReactive(new Map<string, PortableClientSource>());
export const clientSourcesReadyWorkspaceId = shallowRef<string | null>(null);

/** Only the host implementation. No package fetch, registration or activation. */
export function loadPortableClientModules() {
    return Promise.all([
        import('~/composables/plugins/portable-client-runtime'),
        import('~/composables/plugins/portable-pane'),
    ]);
}
