import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { H3Event } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from '../00.embedded-secrets';
import { openRouterCredentialOperation, resolveOpenRouterCredential } from '../../secrets/openrouter';
import { embeddedInventory, getActiveSecretStore } from '../../secrets/registry';
import { registerDeletionService, type DeletionService } from '../../utils/account-deletion/registry';
import { eraseAccountSecrets, requireVaultClosureReady } from '../../utils/account-deletion/secrets';

const config = vi.hoisted(() => ({
    auth: { enabled: true }, secrets: { provider: 'embedded', namespace: 'deployment' },
    openrouterApiKey: 'instance-billing',
}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));
vi.mock('nitropack/runtime/plugin', () => ({ defineNitroPlugin: (callback: unknown) => callback }));
vi.mock('../../auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('../../auth/session', () => ({ resolveSessionContext: vi.fn() }));
vi.mock('../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../utils/rate-limit', () => ({ checkRateLimit: async () => true }));

const session = { authenticated: true, user: { id: 'owner' }, workspace: { id: 'current' } } as SessionContext;
const personal = 'sk-or-v1-test-fixture';
const event = {} as H3Event;
let directory: string;
let file: string;
let close: (() => void) | undefined;
function boot() {
    plugin({ hooks: { hook(name: string, callback: () => void) {
        expect(name).toBe('close');
        close = callback;
    } } } as unknown as Parameters<typeof plugin>[0]);
}
function restart() {
    close?.();
    close = undefined;
    vi.stubEnv('OR3_EMBEDDED_SECRETS_INIT', undefined);
    boot();
}

describe('embedded secret provider', () => {
    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'or3-embedded-provider-'));
        file = join(directory, 'secrets.sqlite');
        vi.stubEnv('OR3_EMBEDDED_SECRETS_PATH', file);
        vi.stubEnv('OR3_EMBEDDED_SECRETS_INIT', 'true');
        vi.stubEnv('OR3_SECRET_KEY', 'ab'.repeat(32));
        for (const name of ['OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH', 'OR3_MANAGED_VAULT_CONFIG', 'OR3_ACCOUNT_DELETION_ENABLED'])
            vi.stubEnv(name, undefined);
    });
    afterEach(() => {
        close?.();
        close = undefined;
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
    });

    it('requires explicit initialization, the same key and no competing custody', () => {
        expect(restart).toThrow();
        vi.stubEnv('OR3_EMBEDDED_SECRETS_INIT', 'true');
        vi.stubEnv('OR3_MANAGED_VAULT_CONFIG', 'external');
        expect(boot).toThrow(/external vault/);
        vi.stubEnv('OR3_MANAGED_VAULT_CONFIG', undefined);
        boot();
        vi.stubEnv('OR3_SECRET_KEY', 'ac'.repeat(32));
        expect(restart).toThrow();
    });

    it('persists a personal connection and never bills the instance after an integrity failure', async () => {
        boot();
        const saved = await openRouterCredentialOperation(session, { operation: 'save', key: personal });
        expect(saved).toEqual({ connected: true, persisted: true });
        const databaseId = embeddedInventory()?.databaseId;
        restart();
        expect(embeddedInventory()?.databaseId).toBe(databaseId);
        expect(await resolveOpenRouterCredential(event, session)).toEqual({ source: 'personal', apiKey: personal });
        const db = new DatabaseSync(file);
        try { db.exec("UPDATE secrets SET ciphertext='corrupt'"); }
        finally { db.close(); }
        await expect(resolveOpenRouterCredential(event, session)).rejects.toMatchObject({ statusCode: 503 });
    });

    it('requires a closed owner, erases retired scopes, and prevents later writes across restarts', async () => {
        boot();
        requireVaultClosureReady();
        const subject = { userId: 'owner', providerId: 'basic-auth', providerUserId: 'user' };
        const membership = { privateWorkspaceIds: [], sharedWorkspaceIds: [], memberWorkspaceIds: [], revision: '1' };
        const scope = { namespace: 'deployment', ownerUserId: 'owner', workspaceId: 'former', consumerId: 'disabled' };
        const input = { scope, name: 'token', value: 'synthetic', expectedRevision: 0 };
        const store = getActiveSecretStore()!;
        await store.put(input);
        await openRouterCredentialOperation(session, { operation: 'save', key: personal });
        await expect(eraseAccountSecrets(subject, membership)).rejects.toThrow();
        expect(embeddedInventory()?.ownerScopes('owner')).toHaveLength(2);
        const release = registerDeletionService({ isClosed: (id: string): boolean => id === 'owner' } as DeletionService);
        try {
            await expect(store.resolve({ scope, selector: { name: input.name } })).rejects.toMatchObject({ statusCode: 401 });
            await eraseAccountSecrets(subject, membership);
            await eraseAccountSecrets(subject, membership);
            expect(embeddedInventory()?.ownerScopes('owner')).toEqual([]);
        } finally { release(); }
        restart();
        await expect(getActiveSecretStore()!.put(input)).rejects.toThrow();
    });
});
