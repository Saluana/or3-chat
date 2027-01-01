import { createApp, ref } from 'vue';
import { isRemoteAccess, remotePluginsReady } from '~/utils/remote-access';
import { trustedWorkspaceSite } from '~~/shared/remote-access/trusted-plugins';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { registerAuthUiAdapter } from '~/core/auth-ui/registry';

export default defineNuxtPlugin({
    name: 'remote-access',
    // Never open a saved workspace, start sync or initialize provider clients before the gate.
    order: -100,
    async setup(nuxtApp) {
        if (!isRemoteAccess()) return;
        const config = nuxtApp.$config.public;
        Object.assign(config, {
            ssrAuthEnabled: true, authProvider: 'mac-remote', guestAccessEnabled: false,
            // The paid host lease is checked on the Mac. Local members have no Cloud billing session.
            clearWorkspaceOnLogout: true, hostedBillingEnabled: false, cloudAccessPolicyEnabled: false,
            backgroundStreaming: { enabled: false },
            connect: { enabled: false }, agentRelayUrl: '', gzipRequests: false,
            openRouter: { ...config.openRouter, hasInstanceKey: false, requireUserKey: true, allowUserOverride: true },
            openai: { hasInstanceKey: false },
            sync: { enabled: true, provider: 'sqlite' },
            storage: { ...config.storage, enabled: true, provider: 'fs', versionedUploads: false },
            admin: {
                ...config.admin, disableNonCorePlugins: true, pluginRuntimeLoaderEnabled: false,
                pluginRuntimeShadowEnabled: false, pluginRuntimeV2Enabled: false,
            },
        });
        // The gate precedes Nuxt's normal theme activation. Load only the token
        // sheet in parallel with pairing, without opening the workspace DB.
        let awaitingSession = true;
        void import('~/features/remote-access/gateTheme').then(({ applyGateTheme }) =>
            applyGateTheme(config.branding, () => awaitingSession)
        ).catch(() => { /* The startup stylesheet still provides the base tokens. */ });
        const session = useState<SessionPayload | null>('auth-session', () => null);
        const { takeFragment } = await import('~/features/remote-access/directory');
        const fragment = takeFragment();
        const [{ default: Gate }, { default: component }] = await Promise.all([
            import('~/features/remote-access/RemoteGate.vue'),
            import('~/features/remote-access/RemoteAccount.vue'),
        ]);
        registerAuthUiAdapter({ id: 'mac-remote', component });
        // The gate can authenticate long before Nuxt has rendered its first page.
        const rendered = ref(false);
        nuxtApp.hooks.hookOnce('app:suspense:resolve', () => {
            rendered.value = !nuxtApp.payload.error;
        });
        session.value = await new Promise<SessionPayload>(ready => {
            const root = document.body.appendChild(document.createElement('div'));
            const cleanup = async () => {
                const workspaceAccountId = session.value?.session?.user?.id;
                const { logoutCleanup } = await import('~/utils/logout-cleanup');
                await nuxtApp.runWithContext(() => logoutCleanup(nuxtApp, { workspaceAccountId }));
            };
            const gate = createApp(Gate, { fragment, ready, cleanup, workspaceReady: () => rendered.value });
            gate.mount(root);
            nuxtApp.vueApp.onUnmount(() => { gate.unmount(); root.remove(); });
        });
        // Legacy hosts never opt in. Bundled sources stay in safe mode.
        config.admin.pluginRuntimeLoaderEnabled = remotePluginsReady();
        config.admin.pluginRuntimeV2Enabled = remotePluginsReady() && trustedWorkspaceSite(location.origin)
            && (session.value as SessionPayload & { remoteTrustedPlugins?: boolean }).remoteTrustedPlugins === true;
        awaitingSession = false;
    },
});
