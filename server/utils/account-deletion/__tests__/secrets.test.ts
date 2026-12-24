import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { accountScopes, beginVaultWrite, seedVaultInventory } from '../../../secrets/account-catalog';
import { getActiveSecretStore, registerSecretStore, type SecretMeta, type ServerSecretStore } from '../../../secrets/registry';
import { registerDeletionService, type DeletionService } from '../registry';
import { eraseAccountSecrets, requireVaultClosureReady } from '../secrets';

const config = vi.hoisted(() => ({ secrets: { provider: 'or3-secrets', namespace: 'org', vaultId: 'a'.repeat(32) } }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => config }));
const subject = { userId: 'alice', providerId: 'clerk', providerUserId: 'external' };
const closure = { revision: 'r', privateWorkspaceIds: [], sharedWorkspaceIds: [], memberWorkspaceIds: [] };
const scope = { ownerUserId: 'alice', namespace: 'org', workspaceId: 'former', consumerId: 'disabled' };
const initial = (id: string) => ({ ref: { id, revision: 2 }, name: 'credential', state: 'available' as const, updatedAt: 'time' });
describe('credential erasure and catalog', () => {
    let base: string, path: string, database: string, receipt: string, release: () => void;
    let closed = false;
    const binding = () => ({ ...config.secrets, path });
    const seed = (rescan = false) => seedVaultInventory(binding(), database, receipt, rescan);
    let store: ServerSecretStore;
    let deleted: boolean;
    beforeEach(() => {
        base = mkdtempSync(join(tmpdir(), 'or3-account-credentials-'));
        mkdirSync(join(base, 'ledger'), { mode: 0o700 });
        path = join(base, 'ledger', 'catalog.sqlite');
        database = join(base, 'vault.sqlite');
        receipt = join(base, 'receipt');
        vi.stubEnv('OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH', path);
        const db = new DatabaseSync(database);
        db.exec(`CREATE TABLE vault(id,format,vault_id);INSERT INTO vault VALUES(1,1,'${config.secrets.vaultId}');
            CREATE TABLE audit(seq,mac);INSERT INTO audit VALUES(1,'${'b'.repeat(64)}');
            CREATE TABLE secrets(namespace,owner_user_id,workspace_id,consumer_id,state);
            INSERT INTO secrets VALUES ('org','alice','former','disabled','available'),
            ('org','bob','former','disabled','available'),('other','alice','another','other','available');`);
        db.close();
        chmodSync(database, 0o600);
        writeFileSync(receipt, JSON.stringify({ vaultId: config.secrets.vaultId, seq: 1, mac: 'b'.repeat(64) }), { mode: 0o600 });
        closed = true;
        release = registerDeletionService({ isClosed: (id: string) => closed && id === 'alice' } as DeletionService);
        deleted = false;
        store = {
            inspect: vi.fn(), resolve: vi.fn(), available: vi.fn(), put: vi.fn(),
            list: vi.fn(async ({ scope: target, after }) => {
                if (target.workspaceId !== 'former') return { items: [] };
                if (!after) return { items: [{ ...initial('one'), state: 'deleted' as const }], next: 'one' };
                return { items: [{ ...initial('two'), state: deleted ? 'deleted' as const : 'available' as const }] };
            }),
            delete: vi.fn(async () => {
                deleted = true;
                return { ...initial('two'), ref: { id: 'two', revision: 3 }, state: 'deleted' as const };
            }),
        };
        registerSecretStore({ id: config.secrets.provider, create: () => store });
    });
    afterEach(() => { release(); vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });
    it('erases former-workspace credentials by revision, rechecks all pages and preserves the other owner', async () => {
        seed();
        requireVaultClosureReady();
        await eraseAccountSecrets(subject, closure);
        expect(store.delete).toHaveBeenCalledExactlyOnceWith({ scope, name: 'credential', expectedRevision: 2 }, { actorId: 'alice' });
        expect(store.resolve).not.toHaveBeenCalled();
        expect(store.inspect).not.toHaveBeenCalled();
        expect(store.list).toHaveBeenCalledTimes(8);
        expect(accountScopes(binding(), 'alice')).toEqual([]);
        expect(accountScopes(binding(), 'bob')).toEqual([{ workspaceId: 'former', consumerId: 'disabled' }]);
        await eraseAccountSecrets(subject, closure);
        expect(store.delete).toHaveBeenCalledTimes(1);
    });
    it('erases a routine enrolled by a cloud agent even after leaving its workspace', async () => {
        seed();
        const routine = { ...scope, workspaceId: 'former-inbox', consumerId: '@or3.mcp.fixture' };
        closed = false;
        vi.mocked(store.put).mockResolvedValueOnce(initial('routine'));
        await getActiveSecretStore()!.put({ scope: routine, name: 'routine', value: 'fixture', expectedRevision: 0 });
        closed = true;
        let removed = false;
        vi.mocked(store.list).mockImplementation(async ({ scope: target }) => ({
            items: target.consumerId === routine.consumerId && !removed
                ? [{ ...initial('routine'), name: 'routine' }] : [],
        }));
        vi.mocked(store.delete).mockImplementation(async () => {
            removed = true;
            return { ...initial('routine'), name: 'routine', state: 'deleted', ref: { id: 'routine', revision: 3 } };
        });
        await eraseAccountSecrets(subject, closure);
        expect(store.delete).toHaveBeenCalledExactlyOnceWith(
            { scope: routine, name: 'routine', expectedRevision: 2 }, { actorId: 'alice' });
        expect(accountScopes(binding(), 'alice')).toEqual([]);
        expect(accountScopes(binding(), 'bob')).toHaveLength(1);
    });
    it('requires the exact trusted audit receipt, private catalog and namespace', () => {
        expect(requireVaultClosureReady).toThrow();
        expect(() => seedVaultInventory({ ...binding(), vaultId: 'c'.repeat(32) }, database, receipt, false)).toThrow();
        seed();
        expect(() => seed()).toThrow();
        expect(() => accountScopes({ ...binding(), namespace: 'elsewhere' }, 'alice')).toThrow();
        chmodSync(path, 0o640);
        expect(requireVaultClosureReady).toThrow();
    });
    it('rejects stale receipts and incomplete proof after a delete', async () => {
        seed();
        vi.mocked(store.delete).mockResolvedValueOnce({ ...initial('two'), ref: { id: 'two', revision: 3 }, state: 'deleted' });
        await expect(eraseAccountSecrets(subject, closure)).rejects.toThrow('pending');
        expect(accountScopes(binding(), 'alice')).toHaveLength(1);
        writeFileSync(receipt, JSON.stringify({ vaultId: config.secrets.vaultId, seq: 1, mac: 'c'.repeat(64) }));
        expect(() => seed(true)).toThrow();
    });
    it('does not proceed past an in-flight write, and refuses later credential access', async () => {
        seed();
        closed = false;
        const active = getActiveSecretStore()!;
        let finish!: (entry: SecretMeta) => void;
        vi.mocked(store.put).mockImplementationOnce(() => new Promise<SecretMeta>(resolve => { finish = resolve; }));
        const input = { scope, name: 'credential', expectedRevision: 1, value: 'fixture' };
        const write = active.put(input);
        closed = true;
        await expect(eraseAccountSecrets(subject, closure)).rejects.toThrow();
        finish(initial('two'));
        await expect(write).rejects.toThrow();
        await expect(active.put(input)).rejects.toThrow();
        await expect(active.resolve({ scope, selector: { name: 'credential' } })).rejects.toThrow();
        expect(store.put).toHaveBeenCalledTimes(1);
        expect(store.resolve).not.toHaveBeenCalled();
        await eraseAccountSecrets(subject, closure);
    });
    it('refuses untracked writes if the catalog disappears while intake is paused', async () => {
        seed();
        closed = false;
        vi.stubEnv('OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH', undefined);
        vi.stubEnv('OR3_ACCOUNT_DELETION_ENABLED', 'false');
        await expect(getActiveSecretStore()!.put({ scope, name: 'credential', expectedRevision: 1, value: 'fixture' })).rejects.toThrow();
        expect(store.put).not.toHaveBeenCalled();
    });
    it('keeps uncertain writes fenced through restart until an offline rescan', async () => {
        seed();
        beginVaultWrite(binding(), { ...scope, consumerId: 'connector' }, () => {});
        expect(() => accountScopes(binding(), 'alice')).toThrow();
        expect(accountScopes(binding(), 'bob')).toHaveLength(1);
        seed(true);
        expect(accountScopes(binding(), 'alice')).toHaveLength(2);
        await eraseAccountSecrets(subject, closure);
    });
    it('does not modify a valid credential before closure acceptance', async () => {
        closed = false;
        seed();
        await expect(eraseAccountSecrets(subject, closure)).rejects.toThrow();
        expect(store.delete).not.toHaveBeenCalled();
    });
});
