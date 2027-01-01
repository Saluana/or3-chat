import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingOp } from '~~/shared/sync/types';
import type { H3Event } from 'h3';
import type { ExternalStorageGenerationUploadCoordinatorV1 } from '../../../storage/gateway/generation-upload';
import { S3Client } from '@aws-sdk/client-s3';
import { destroySqliteDb, getRawDb } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import { SqliteSyncGatewayAdapter } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/sync/sqlite-sync-gateway-adapter.js';
import { getActiveStorageGatewayAdapter, getStorageGatewayAdapter, registerStorageGatewayAdapter, registerStorageGatewayDecorator } from '../../../storage/gateway/registry';
import { getActiveSyncGatewayAdapter, getSyncGatewayAdapter, registerSyncGatewayAdapter } from '../../../sync/gateway/registry';
import type { StorageGatewayAdapter } from '../../../storage/gateway/types';
import { getActiveWebhookStore } from '../../webhooks/store/registry';
import { initializeVersionedJournal } from '../versioned-journal';
import { readVersionedStorageMode, requireUnenrolledStorage, versionedStorageScopeId } from '../versioned-runtime-config';
import { installVersionedStorage } from '../../../../packages/versioned-storage/runtime/server/versioned-runtime';

const runtime = vi.hoisted(() => {
    const sync = { provider: 'sqlite', enabled: true };
    const storage = { provider: 's3', enabled: true, versionedUploads: true };
    return { sync, storage, auth: { enabled: true }, public: { sync, storage } };
});
vi.mock('#imports', () => ({ useRuntimeConfig: () => runtime }));
vi.mock('../../../utils/webhooks/runtime', () => ({ emitWebhookSystemHook: vi.fn() }));

const roots: string[] = [];
const shutdown: Array<() => void> = [];
afterEach(async () => {
    for (const stop of shutdown.splice(0).reverse()) await stop();
    await destroySqliteDb();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'versioned-runtime-'));
    roots.push(root);
    for (const name of ['primary', 'journal']) mkdirSync(join(root, name), { mode: 0o700 });
    const path = join(root, 'journal', 'ledger.sqlite');
    const namespaceId = randomUUID();
    const endpoint = 'https://fixture.invalid';
    const bucket = 'fixture';
    for (const [name, value] of Object.entries({
        OR3_SQLITE_DRIVER: 'better-sqlite3', OR3_SQLITE_PRAGMA_SYNCHRONOUS: 'FULL',
        OR3_SQLITE_PRAGMA_JOURNAL_MODE: 'WAL', OR3_SQLITE_DB_PATH: join(root, 'primary', 'db.sqlite'),
        OR3_STORAGE_S3_GENERATION_NAMESPACE_ID: namespaceId, OR3_STORAGE_S3_GENERATION_JOURNAL_PATH: path,
        OR3_STORAGE_S3_ENDPOINT: endpoint, OR3_STORAGE_S3_REGION: 'region', OR3_STORAGE_S3_BUCKET: bucket,
        OR3_STORAGE_S3_ACCESS_KEY_ID: 'fake', OR3_STORAGE_S3_SECRET_ACCESS_KEY: 'fake', OR3_STORAGE_S3_KEY_PREFIX: '',
        OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED: 'false', OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID: '',
    })) vi.stubEnv(name, value);
    initializeVersionedJournal({ path, namespaceId, scopeId: versionedStorageScopeId({ endpoint, bucket, keyPrefix: '' }) });
    registerSyncGatewayAdapter({ id: 'sqlite', create: () => new SqliteSyncGatewayAdapter() });
    registerStorageGatewayAdapter({ id: 's3', create: () => ({ id: 's3' } as StorageGatewayAdapter) });
    return vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({ Status: 'Enabled' } as never);
}
const install = () => installVersionedStorage(runtime as unknown as Parameters<typeof installVersionedStorage>[0]);

describe('S3 generation activation', () => {
    it('requires explicit namespace and independent journal with a separate cleanup opt-in', () => {
        expect(readVersionedStorageMode({})).toBeNull();
        const env = { OR3_STORAGE_S3_GENERATION_NAMESPACE_ID: randomUUID() };
        expect(() => readVersionedStorageMode(env)).toThrow(/journal/);
        expect(() => readVersionedStorageMode({ OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED: 'true' })).toThrow(/UUID/);
        const settings = { ...env, OR3_STORAGE_S3_GENERATION_JOURNAL_PATH: '/journal' };
        expect(readVersionedStorageMode(settings)?.cleanupEnabled).toBe(false);
        expect(readVersionedStorageMode({ ...settings, OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED: 'true' })?.cleanupEnabled).toBe(true);
        expect(() => readVersionedStorageMode({ ...settings, OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED: 'yes' })).toThrow(/flag/);
    });
    it('activates account removal separately from ordinary cleanup and stops intake on restart', async () => {
        fixture();
        vi.stubEnv('OR3_ACCOUNT_DELETION_ENABLED', 'true');
        const { accountDeletionEnabled } = await import('../../account-deletion/registry');
        const stop = await install();
        try {
            expect(accountDeletionEnabled()).toBe(true);
            expect(getRawDb().prepare('SELECT count(*) AS n FROM account_deletions').get()).toEqual({ n: 0 });
        } finally { await stop(); }
        vi.stubEnv('OR3_ACCOUNT_DELETION_ENABLED', 'false');
        shutdown.push(await install());
        expect(accountDeletionEnabled()).toBe(false);
    });
    it('fails before reaching the object store if durability is insufficient', async () => {
        const send = fixture();
        vi.stubEnv('OR3_SQLITE_PRAGMA_SYNCHRONOUS', 'NORMAL');
        await expect(install()).rejects.toThrow(/WAL/);
        expect(send).not.toHaveBeenCalled();
    });
    it('refuses journal scope drift before contacting S3', async () => {
        const send = fixture();
        vi.stubEnv('OR3_STORAGE_S3_BUCKET', 'other');
        await expect(install()).rejects.toThrow(/journal/);
        expect(send).not.toHaveBeenCalled();
    });
    it('refuses suspended versioning before installing either gateway', async () => {
        fixture().mockResolvedValue({ Status: 'Suspended' } as never);
        await expect(install()).rejects.toThrow(/versioning/);
        expect(getActiveSyncGatewayAdapter()?.storageGenerationCoordinator).toBeUndefined();
    });
    it('binds the installed SQLite connection, named and active gateways, inside admission policies', async () => {
        const send = fixture();
        const decorate = vi.fn((adapter: StorageGatewayAdapter) => adapter);
        shutdown.push(registerStorageGatewayDecorator(decorate));
        shutdown.push(await install());
        expect(send).toHaveBeenCalledOnce();
        const webhooks = getActiveWebhookStore();
        expect(await webhooks?.listAdminWebhooks()).toEqual([]);
        expect(getRawDb().pragma?.('synchronous')).toEqual([{ synchronous: 2 }]);
        const sync = getActiveSyncGatewayAdapter()!;
        expect(getSyncGatewayAdapter('sqlite')).toBe(sync);
        expect(sync.capabilities?.externalStorageGenerations).toBe('v1');
        expect(sync.storageGenerationCoordinator?.storageProviderId).toBe('s3');
        const active = getActiveStorageGatewayAdapter()!;
        expect(active.presignUpload).toBeTypeOf('function');
        expect(decorate).toHaveBeenCalledWith(active);
        expect(getStorageGatewayAdapter('s3')?.presignUpload).toBeTypeOf('function');
        expect(getRawDb().prepare("SELECT count(*) AS n FROM sqlite_temp_master WHERE name LIKE 'or3_versioned_%'").get()).toEqual({ n: 6 });
    });
});

const workspaceId = 'workspace';
const hash = 'a'.repeat(64);
const event = { context: { __or3_session_context_test: { workspace: { id: workspaceId }, user: { id: 'owner' } } } } as unknown as H3Event;
function write(tableName: string, pk: string, payload: unknown, clock = 1): PendingOp {
    return {
        tableName, pk, operation: 'put', createdAt: 1, attempts: 0, status: 'pending', id: randomUUID(),
        payload: payload ? {
            clock, created_at: 1, updated_at: clock, deleted: false,
            ...(tableName === 'messages' ? { thread_id: 'thread', role: 'user', index: 0, order_key: '0' } : {}),
            ...(tableName === 'posts' ? { post_type: 'doc', title: 'notes', content: '' } : {}),
            ...payload,
        } : undefined,
        stamp: { opId: randomUUID(), hlc: String(clock), deviceId: 'device', clock },
    };
}

async function writer() {
    const sync = getActiveSyncGatewayAdapter()!;
    const scope = { workspaceId };
    const historyIncarnation = await sync.getHistoryIncarnation!(event, scope);
    // A signed-in push is accepted only while its user is a live member.
    getRawDb().prepare("INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, 'Test', 'owner')").run(workspaceId);
    getRawDb().prepare("INSERT OR IGNORE INTO workspace_members (id, workspace_id, user_id, role) VALUES ('owner-member', ?, 'owner', 'owner')").run(workspaceId);
    return (...ops: PendingOp[]) => sync.push(event, { historyIncarnation, scope, ops });
}

describe('versioned SQLite canonical admission', () => {
    it('rolls back first references and unbound writes while preserving unrelated changes, scopes and replay', async () => {
        fixture();
        shutdown.push(await install());
        const push = await writer();
        const valid = write('messages', 'k', { id: 'k', content: 'independent' });
        const invalid = [
            write('file_meta', hash, { hash }),
            write('file_meta', hash, { hash, storage_id: 'forged-legacy' }),
            write('messages', 'm', { id: 'm', file_hashes: [hash] }),
            write('posts', 'p', { id: 'p', file_hashes: JSON.stringify(['sha256:' + hash]) }),
        ];
        const first = await push(valid, ...invalid);
        expect(first.results[0]).toMatchObject({ success: true, serverVersion: 1 });
        for (const item of first.results.slice(1)) expect(item).toMatchObject({ success: false, errorCode: 'CONFLICT' });
        expect((await push(...invalid, valid)).results.at(-1)).toMatchObject({ success: true, replayed: true });
        expect(getRawDb().prepare('SELECT count(*) AS n FROM change_log').get()).toEqual({ n: 1 });
        const sync = getActiveSyncGatewayAdapter()!;
        await expect(sync.push(event, { scope: { workspaceId: 'foreign' }, ops: invalid })).rejects.toMatchObject({ statusCode: 403 });
        const del: PendingOp = { ...write('file_meta', hash, undefined), operation: 'delete' };
        expect((await push(del)).results[0]?.success).toBe(true);
    });
    it('requires publication before references, preserves immutable MIME, and refuses downgrade on enrolled DB', async () => {
        fixture();
        vi.stubEnv('OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED', 'true');
        shutdown.push(await install());
        const push = await writer();
        const sync = getActiveSyncGatewayAdapter()!;
        const coordinator = sync.storageGenerationCoordinator as ExternalStorageGenerationUploadCoordinatorV1;
        const namespaceId = process.env.OR3_STORAGE_S3_GENERATION_NAMESPACE_ID!;
        const generationId = randomUUID();
        const storageId = ['or3-generations-v1', namespaceId, workspaceId, generationId, hash].join('/');
        const spec = { workspaceId, hash, generationId, storageId, namespaceId, intentId: randomUUID(),
            userId: 'owner', sizeBytes: 10, mimeType: 'text/plain', expiresInSeconds: 60, readyReceiptId: randomUUID() };
        const metadata = { hash, storage_id: storageId, storage_provider_id: 's3', mime_type: 'text/plain', size_bytes: 10 };
        const ref = write('messages', 'm', { id: 'm', file_hashes: [hash] });
        const file = write('file_meta', hash, metadata);
        await coordinator.reserveGenerationUpload(spec);
        expect(() => requireUnenrolledStorage()).toThrow(/history exists/);
        await coordinator.markGenerationUploadReady(spec);
        expect((await push(ref, file)).results.map(r => r.success)).toEqual([false, false]);
        await coordinator.publishGenerationUpload(spec);
        const forged = write('file_meta', 'b'.repeat(64), { hash: 'b'.repeat(64), storage_id: 'legacy' });
        expect((await push(ref, forged, file)).results.map(r => r.success)).toEqual([true, false, true]);
        for (const change of [{ storage_id: 'foreign' }, { size_bytes: 11 }, { mime_type: 'image/png' }, { storage_provider_id: 'fs' }]) {
            expect((await push(write('file_meta', hash, { ...metadata, ...change }, 2))).results[0]?.errorCode).toBe('CONFLICT');
        }
        expect((await push(file)).results[0]?.replayed).toBe(true);
        const remove = [ref, file].map(op => ({
            ...write(op.tableName, op.pk, undefined, 3), operation: 'delete' as const,
        }));
        expect((await push(...remove)).results.map(r => r.success)).toEqual([true, true]);
        const key = { workspaceId, hash, generationId, retentionSeconds: 0, claimId: randomUUID() };
        expect((await coordinator.claimGeneration(key)).status).toBe('claimed');
        expect((await push(write('file_meta', hash, metadata, 4))).results[0]).toMatchObject({
            success: false, errorCode: 'CONFLICT', error: 'STORAGE_GENERATION_STALE',
        });
    });
    it('permits existing live legacy bindings only within their original workspace', async () => {
        fixture();
        const stop = await install();
        stop();
        const legacy = { hash, storage_id: 'legacy-id', storage_provider_id: 's3', size_bytes: 3 };
        const legacyWriter = await writer();
        expect((await legacyWriter(write('file_meta', hash, legacy))).results[0]?.success).toBe(true);
        shutdown.push(await install());
        const push = await writer();
        expect((await push(write('file_meta', hash, { ...legacy, name: 'edited' }, 2))).results[0]?.success).toBe(true);
        expect((await push(write('file_meta', hash, { ...legacy, storage_id: 'different' }, 3))).results[0]?.success).toBe(false);
        const insert = getRawDb().prepare('INSERT INTO s_posts(workspace_id, id, data_json) VALUES (?, ?, ?)');
        const json = JSON.stringify({ file_hashes: ['sha256:' + hash] });
        expect(() => insert.run('other', 'p', json)).toThrow(/OR3_UNBOUND/);
        expect(() => insert.run(workspaceId, 'p', json)).not.toThrow();
    });
});
