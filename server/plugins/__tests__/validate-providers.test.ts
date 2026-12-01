import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => state.config }));

describe('provider startup validation', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubGlobal('defineNitroPlugin', (callback: unknown) => callback);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('requires a pinned separate service identity for the built-in production vault', async () => {
        const secrets = { provider: 'or3-secrets', namespace: 'or3', socketPath: '/run/vault.sock',
            tokenFile: '/run/service.token', vaultId: 'a'.repeat(32), serviceUid: '' as string | number };
        state.config = { secrets, auth: { enabled: false }, sync: { enabled: false }, storage: { enabled: false } };
        const { registerSecretStore } = await import('../../secrets/registry');
        registerSecretStore({ id: secrets.provider, create: () => { throw new Error('validation must not open a vault'); } });
        const { default: validate } = await import('../99.validate-providers');
        const run = validate as unknown as () => void;
        const appUid = 65532;
        const effectiveUid = vi.spyOn(process, 'geteuid').mockReturnValue(appUid);
        for (const uid of ['', ' ', '0x35', 4_294_967_296, String(appUid)]) {
            secrets.serviceUid = uid;
            expect(run).toThrow(/SERVICE_UID/);
        }
        secrets.serviceUid = '1000';
        expect(run).not.toThrow();
        effectiveUid.mockReturnValue(0);
        expect(run).toThrow(/SERVICE_UID/);
        vi.stubEnv('NODE_ENV', 'development');
        secrets.serviceUid = 0;
        expect(run).not.toThrow();
    });

    it('requires an auth workspace store independently of sync and validates effective selections', async () => {
        const config = {
            auth: { enabled: true, provider: 'fixture-auth' },
            sync: { enabled: false, provider: 'fixture-store' },
            storage: { enabled: false },
        };
        state.config = config;
        const { registerAuthProvider } = await import('../../auth/registry');
        const { registerAuthWorkspaceStore } =
            await import('../../auth/store/registry');
        registerAuthProvider({
            id: 'fixture-auth',
            create: () => {
                throw new Error('validation must not create a provider');
            },
        });
        const { default: validate } = await import('../99.validate-providers');
        const run = validate as unknown as () => void;
        expect(run).toThrow(/AuthWorkspaceStore.*fixture-store/);
        registerAuthWorkspaceStore({
            id: 'fixture-store',
            create: () => {
                throw new Error('validation must not open a database');
            },
        });
        expect(run).not.toThrow();
        config.sync.provider = 'runtime-override';
        expect(run).toThrow(/AuthWorkspaceStore.*runtime-override/);
    });
});
