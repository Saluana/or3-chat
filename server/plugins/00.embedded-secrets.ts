import { env } from 'node:process';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { useRuntimeConfig } from '#imports';
import { openEmbeddedSecretStore } from '../secrets/embedded';
import { registerSecretStore } from '../secrets/registry';

// This is an explicit deployment choice. A missing vault or a failed restore
// must never cause an empty database to be created in its place.
export default defineNitroPlugin(nitro => {
    if (import.meta.prerender) return;
    const { auth, secrets } = useRuntimeConfig();
    if (secrets.provider !== 'embedded') return;
    if (!auth.enabled || !secrets.namespace || env.OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH ||
        env.OR3_MANAGED_VAULT_CONFIG || secrets.socketPath || secrets.tokenFile || secrets.vaultId) {
        throw new Error('[or3] Embedded secrets require an authenticated server without an external vault configuration.');
    }
    const store = openEmbeddedSecretStore({
        path: env.OR3_EMBEDDED_SECRETS_PATH ?? '',
        key: env.OR3_SECRET_KEY ?? '',
        namespace: secrets.namespace,
        initialize: env.OR3_EMBEDDED_SECRETS_INIT === 'true',
    });
    registerSecretStore({ id: 'embedded', create: () => store });
    nitro.hooks.hook('close', () => store.close());
});
