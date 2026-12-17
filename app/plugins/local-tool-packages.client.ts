import { getCurrentScope, onScopeDispose } from 'vue';
import { registerDeferredBootTask } from '~/utils/deferred-boot';
import type { Or3PluginDefinition } from '@or3/plugin-sdk';

// Local builds have no installer. Only include operator-provisioned, unpacked
// trusted tools from this build-time directory. Cloud uses the V2 manager.
const packages = import.meta.glob<{ default: Or3PluginDefinition }>('../../extensions/local-tools/*/client.mjs');

export default defineNuxtPlugin(nuxtApp => {
    if (useRuntimeConfig().public.ssrAuthEnabled) return;
    for (const load of Object.values(packages)) {
        const dispose = registerDeferredBootTask('tools', async () => {
            const [{ default: entry }, { createTrustedHostContext }, { trustedToolRegistrar }, { mediaGrants, mediaFeatures }] =
                await Promise.all([load(), import('~/composables/plugins/trusted-host-context'),
                    import('~/utils/or-media/trusted'), import('~~/shared/or-media/contribution')]);
            const { id, version, trust, runtime, features, requestedGrants } = entry.manifest;
            if (trust !== 'trusted-host' || runtime.client?.isolation !== 'host' || runtime.server ||
                requestedGrants.some(grant => !mediaGrants.some(allowed => allowed === grant)))
                throw new Error('Unsupported local tool package.');
            const host = await nuxtApp.runWithContext(() => createTrustedHostContext({
                pluginId: id, version, grants: requestedGrants,
                features: ['or3-trusted-host-v2', ...Object.values(mediaFeatures)],
                requestedFeatures: features.required,
                registerOperation: trustedToolRegistrar(features.required, requestedGrants),
            }));
            try {
                for (const feature of features.required) host.context.features.require(feature);
                await entry.setup(host.context);
                return () => { void host.dispose('plugin-disabled'); };
            } catch (error) {
                await host.dispose(error);
                throw error;
            }
        });
        if (getCurrentScope()) onScopeDispose(dispose);
        nuxtApp.vueApp.onUnmount(dispose);
        if (import.meta.hot) import.meta.hot.dispose(dispose);
    }
});
