import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    acceptClosure, assertClosureFenced, assertPrivateTarget, closureTemplateMedia, finishClosure,
    inspectClosureScope, installClosureGuards, isClosureFenced, isClosureUserFenced,
} from '../sqlite';
import { revokeClosureConnections } from '../sqlite-connect';
import { initializeVersionedJournal, openVersionedJournal } from '../../storage/versioned-journal';
import { deletionDigest, mediaDigest } from '../journal';
import type { SqliteRawDatabase } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';

const mock = vi.hoisted(() => ({ revoke: vi.fn() }));
vi.mock('../../../connect/config', () => ({ getConnectServerConfig: () => ({ provider: 'sqlite', encryptionKey: 'mock' }) }));
vi.mock('../../../connect/revocation', () => ({ revokeConnectEnvironment: mock.revoke }));

const provider = new URL('../../../../node_modules/or3-provider-sqlite/dist/runtime/server/', import.meta.url);
const principal = { userId: 'a_1', providerId: 'clerk', providerUserId: 'external-a' };
const requestId = randomUUID();
let db: SqliteRawDatabase, dir: string, close: () => Promise<void>;
const main = 'my_space';
const hash = 'c'.repeat(32);
const storageId = main + '/md5:' + hash;
const accept = (scope = inspectClosureScope(db, principal)) => {
    db.transaction(() => acceptClosure(db, principal, scope, requestId, '')).immediate();
    return scope;
};
const finish = (scope: ReturnType<typeof accept>) => db.transaction(() => finishClosure(db, principal, scope, requestId)).immediate();

beforeEach(async () => {
    const store = await import(/* @vite-ignore */ new URL('db/kysely.js', provider).href);
    const { runMigrations } = await import(/* @vite-ignore */ new URL('db/migrate.js', provider).href);
    dir = mkdtempSync(join(tmpdir(), 'or3-closure-test-'));
    mkdirSync(join(dir, 'main'), { mode: 0o700 });
    mkdirSync(join(dir, 'recovery'), { mode: 0o700 });
    close = () => store.destroySqliteDb();
    await runMigrations(await store.initializeSqliteDb({ path: join(dir, 'main', 'sync.db'), driver: 'better-sqlite3', journalMode: 'WAL', synchronous: 'FULL' }));
    db = store.getRawDb();
    db.exec(`
        INSERT INTO users(id,email,active_workspace_id) VALUES ('a_1','a@example.test','my_space'),('ax1','b@example.test','other');
        INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('aid','a_1','clerk','external-a'),('bid','ax1','clerk','external-b');
        INSERT INTO workspaces(id,name,owner_user_id,deleted) VALUES ('my_space','Mine','a_1',0),('trash','Old','a_1',1),
            ('shared','Shared','a_1',0),('other','Theirs','ax1',0);
        INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES ('m1','my_space','a_1','owner'),
            ('m2','trash','a_1','owner'),('m3','shared','a_1','owner'),('m4','shared','ax1','owner'),
            ('m5','other','ax1','owner'),('m6','other','a_1','editor');
        INSERT INTO s_posts(id,workspace_id,data_json) VALUES ('p','my_space','{"content":"delete"}'),
            ('p','trash','{"content":"old"}'),('p','shared','{"content":"shared"}'),('p','other','{"content":"untouched"}');
        INSERT INTO workspace_template_records VALUES ('pending:a_1','[]'),('pending:ax1','[]'),('use:a_1:id','{}'),('use:ax1:id','{}'),
            ('slug:my-workspace','my_space'),('page:my_space','{"title":"secret"}');
        INSERT INTO s_file_meta(id,workspace_id,data_json,deleted)
            VALUES ('md5:${hash}','my_space','{"storage_id":"${storageId}","storage_provider_id":"s3"}',1);
        INSERT INTO upload_intents(id,workspace_id,hash,mime_type,size_bytes,reserved_bytes,expires_at,status,storage_id,created_at)
            VALUES ('intent','my_space','${hash}','text/plain',3,0,50,'consumed','${storageId}',1);
        INSERT INTO background_jobs(id,user_id,thread_id,message_id,model,status,started_at,last_activity_at,execution_json)
            VALUES ('job','a_1','t','m','m','streaming',1,1,'{"workspaceId":"my_space"}');
        INSERT INTO sync_snapshots(id,workspace_id,high_watermark,tables_json,created_at,expires_at) VALUES ('snapshot','my_space',2,'[]',1,100);
        INSERT INTO sync_snapshot_items(snapshot_id,table_name,pk,kind,payload_json,clock,hlc,op_id)
            VALUES ('snapshot','posts','p','row','{"title":"secret"}',1,'1:2:c','op');
    `);
    installClosureGuards(db);
});

afterEach(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
    vi.resetAllMocks();
});

describe('SQLite account closure across all private and shared spaces', () => {
    it('erases private contents and historical copies while retaining other owners and shared rows, including after finalization', () => {
        const scope = accept();
        expect(scope).toMatchObject({ privateWorkspaceIds: ['my_space', 'trash'], sharedWorkspaceIds: [], memberWorkspaceIds: ['other','shared'] });
        for (const table of ['s_file_meta','background_jobs','background_job_controls','sync_snapshots','sync_snapshot_items']) {
            expect(db.prepare(`SELECT 1 FROM ${table}`).get()).toBeUndefined();
        }
        expect(db.prepare("SELECT used_bytes FROM storage_usage WHERE workspace_id='my_space'").get()).toEqual({ used_bytes: 3 });
        expect(db.prepare("SELECT count(*) n FROM workspace_members WHERE user_id='a_1'").get()).toEqual({ n: 0 });
        expect(db.prepare("SELECT key FROM workspace_template_records ORDER BY key").all()).toEqual([{ key: 'pending:ax1' }, { key: 'use:ax1:id' }]);
        expect(() => assertPrivateTarget(db,'a_1','shared',requestId)).toThrow();
        expect(() => assertClosureFenced(db, principal, { ...scope, memberWorkspaceIds: [] }, requestId)).toThrow();
        expect(() => assertPrivateTarget(db,'ax1',main,requestId)).toThrow();
        finish(scope);
        expect(db.prepare('SELECT workspace_id FROM s_posts ORDER BY workspace_id').all()).toEqual([{ workspace_id: 'other' }, { workspace_id: 'shared' }]);
        expect(db.prepare('SELECT id,owner_user_id FROM workspaces ORDER BY id').all())
            .toEqual([{ id:'other', owner_user_id:'ax1' }, { id:'shared', owner_user_id:'ax1' }]);
        expect(db.prepare("SELECT count(*) n FROM workspace_members WHERE user_id='ax1'").get()).toEqual({ n: 2 });
        expect(db.prepare('SELECT id FROM users').all()).toEqual([{ id:'ax1' }]);
        expect(db.prepare('SELECT 1 FROM storage_usage').get()).toBeUndefined();
        expect(db.prepare('SELECT 1 FROM upload_intents').get()).toBeUndefined();
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        installClosureGuards(db);
        expect(isClosureFenced(db, 'clerk', 'external-a')).toBe(true);
        expect(isClosureFenced(db, 'clerk', 'external-b')).toBe(false);
        expect(isClosureUserFenced(db, 'a_1')).toBe(true);
        expect(() => db.exec("INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('x','new','clerk','external-a')")).toThrow(/OR3_ACCOUNT_CLOSED/);
        db.exec("INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('x','new','clerk','external-new')");
    });

    it('blocks a last owner on preview and confirmation when a co-owner was demoted, with no partial erasure', () => {
        const scope = inspectClosureScope(db, principal);
        const peer = new DatabaseSync(join(dir,'main','sync.db'));
        try {
            peer.exec("UPDATE workspace_members SET role='editor' WHERE id='m4'");
            for (const attempt of [() => inspectClosureScope(db, principal), () => accept(scope)]) {
                expect(attempt).toThrow(expect.objectContaining({ statusCode:409, data:{code:'OWNERSHIP_TRANSFER_REQUIRED'} }));
            }
            expect(isClosureUserFenced(db,'a_1')).toBe(false);
            expect(db.prepare("SELECT role FROM workspace_members WHERE id='m4'").get()).toEqual({ role:'editor' });
            expect(db.prepare("SELECT owner_user_id FROM workspaces WHERE id='shared'").get()).toEqual({ owner_user_id:'a_1' });
            expect(db.prepare('SELECT COUNT(*) n FROM s_posts').get()).toEqual({ n:4 });
            peer.exec("UPDATE workspace_members SET role='owner' WHERE id='m4'; UPDATE workspace_members SET role='owner' WHERE id='m6'");
            expect(() => accept(scope)).toThrow(/scope changed/);
            const fresh = accept();
            expect(() => peer.exec("UPDATE workspaces SET owner_user_id='a_1' WHERE id='shared'")).toThrow(/OR3_ACCOUNT_CLOSED/);
            finish(fresh);
            expect(db.prepare('SELECT id,owner_user_id FROM workspaces ORDER BY id').all()).toEqual([
                {id:'other',owner_user_id:'ax1'}, {id:'shared',owner_user_id:'ax1'},
            ]);
            expect(db.prepare('SELECT id,role FROM workspace_members ORDER BY id').all()).toEqual([
                {id:'m4',role:'owner'}, {id:'m5',role:'owner'},
            ]);
        } finally { peer.close(); }
    });

    it('waits for provisioning and ignores only scrubbed revoked environments of former members', () => {
        const scope = inspectClosureScope(db, principal);
        db.exec(`INSERT INTO connect_environments(id,user_id,workspace_id,name,platform,architecture,hostname,tunnel_id,dns_record_id,
            control_token_hash,access_credential_ciphertext,status,created_at,updated_at) VALUES
            ('one','a_1','other','owned','linux','arm64','host','','','secret','credential','provisioning',1,1),
            ('two','ax1','my_space','control','linux','arm64','','tunnel2','','control','','revoked',1,1)`);
        expect(() => inspectClosureScope(db, principal)).toThrow(expect.objectContaining({ statusCode:409, data:{code:'CONNECT_PROVISIONING'} }));
        expect(() => accept(scope)).toThrow(/provisioning/);
        db.exec("DELETE FROM connect_environments WHERE id='one'");
        expect(() => accept(scope)).toThrow();
        db.exec("UPDATE connect_environments SET tunnel_id='' WHERE id='two'");
        finish(accept());
        expect(db.prepare('SELECT id,status FROM connect_environments').all()).toEqual([{ id:'two', status:'revoked' }]);
    });

    it('rejects stale authority, ambiguous bindings and substituted principals atomically', () => {
        const scope = inspectClosureScope(db,principal);
        expect(() => inspectClosureScope(db,{ ...principal, providerUserId:'external-b' })).toThrow();
        expect(() => acceptClosure(db,principal,scope,requestId)).toThrow();
        db.exec("INSERT INTO workspace_members(id,workspace_id,user_id,role) VALUES ('m7','my_space','ax1','editor')");
        expect(() => accept(scope)).toThrow();
        db.exec("DELETE FROM workspace_members WHERE id='m7'; UPDATE s_file_meta SET data_json='{\"storage_id\":\"other/invalid\"}'");
        expect(() => accept()).toThrow();
        db.exec("INSERT INTO auth_accounts(id,user_id,provider,provider_user_id) VALUES ('extra','a_1','basic-auth','abc')");
        expect(() => inspectClosureScope(db, principal)).toThrow();
        expect(isClosureUserFenced(db,'a_1')).toBe(false);
        expect(db.prepare('SELECT COUNT(*) n FROM s_posts').get()).toEqual({ n: 4 });
    });

    it('blocks retained uploads, snapshots, sync writes, provisioning and membership resurrection on a second connection', () => {
        const peer = new DatabaseSync(join(dir,'main','sync.db'));
        try {
            const scope = accept();
            for (const sql of [
                "INSERT INTO s_posts(id,workspace_id,data_json) VALUES ('p','my_space','{}')",
                "INSERT INTO workspace_members(id,user_id,workspace_id,role) VALUES ('p','ax1','my_space','owner')",
                "INSERT INTO workspace_members(id,user_id,workspace_id,role) VALUES ('p','a_1','other','editor')",
                "UPDATE workspaces SET deleted=0 WHERE id='my_space'",
                "UPDATE upload_intents SET status='consumed' WHERE id='intent'",
                "INSERT INTO sync_snapshots VALUES ('x','my_space',1,'[]',1,1)",
                "INSERT INTO workspaces(id,name,owner_user_id) VALUES('new','x','a_1')",
            ]) expect(() => peer.exec(sql)).toThrow(/OR3_ACCOUNT_CLOSED/);
            finish(scope);
            expect(() => peer.exec("INSERT INTO workspaces(id,name,owner_user_id) VALUES ('my_space','new','ax1')")).toThrow(/OR3_ACCOUNT_CLOSED/);
            peer.exec("INSERT INTO s_posts(id,workspace_id,data_json) VALUES ('new','shared','{}')");
        } finally { peer.close(); }
    });

    it('preserves exact template deletion proofs through retries and refuses media also referenced elsewhere', () => {
        const id = randomUUID(), hash = 'a'.repeat(64);
        const record = JSON.stringify({ media:{[hash]:{id,sizeBytes:12,mime:'image/gif'}} });
        db.prepare("INSERT INTO workspace_template_records VALUES ('pub:my_space',?),('pub:other',?)").run(record,record);
        expect(() => accept()).toThrow();
        expect(db.prepare("SELECT 1 FROM auth_accounts WHERE user_id='a_1'").get()).toBeTruthy();
        db.exec("DELETE FROM workspace_template_records WHERE key='pub:other'");
        const scope = accept();
        expect(closureTemplateMedia(db, principal, scope, requestId)).toEqual([{ workspaceId:main,hash,id,sizeBytes:12,mime:'image/gif' }]);
        expect(() => db.prepare("INSERT INTO workspace_template_records VALUES ('pub:other',?)").run(record)).toThrow(/OR3_ACCOUNT_CLOSED/);
        finish(scope);
    });

    it('revokes only personal connections, preserves relay proof and refuses to finalize an unresolved external cleanup', async () => {
        db.exec(`INSERT INTO connect_environments(id,user_id,workspace_id,name,platform,architecture,hostname,tunnel_id,dns_record_id,
            control_token_hash,access_credential_ciphertext,status,created_at,updated_at) VALUES
            ('one','a_1','other','owned','linux','arm64','host','tunnel','dns','secret','credential','active',1,1),
            ('two','ax1','shared','control','linux','arm64','host2','tunnel2','dns2','control','keep','active',1,1)`);
        const scope = accept();
        expect(() => finish(scope)).toThrow();
        mock.revoke.mockResolvedValueOnce('in_progress').mockResolvedValueOnce('revoked');
        expect(await revokeClosureConnections(db,principal,scope,requestId)).toBe(false);
        expect(await revokeClosureConnections(db,principal,scope,requestId)).toBe(false);
        expect(mock.revoke).toHaveBeenCalledWith('one', { userId:'a_1', workspaceId:'other' }, 'mock');
        db.exec("UPDATE connect_environments SET status='revoked',dns_record_id='',tunnel_id='' WHERE id='one'");
        expect(await revokeClosureConnections(db,principal,scope,requestId)).toBe(true);
        finish(scope);
        expect(db.prepare('SELECT id,status FROM connect_environments').all()).toEqual([{ id:'two', status:'active' }]);
    });
    it('permits the installed generation coordinator to claim, retire and abandon without reopening uploads', async () => {
        const { SqliteExternalStorageGenerationUploadCoordinator } = await import(/* @vite-ignore */
            new URL('storage/sqlite-generation-upload-coordinator.js', provider).href);
        const source = new SqliteExternalStorageGenerationUploadCoordinator({ storageProviderId:'s3', database:db });
        const namespaceId = randomUUID();
        const binding = { namespaceId, path:join(dir,'recovery','independent.sqlite'), database:db, scopeId:'a'.repeat(64), cleanupEnabled:true };
        initializeVersionedJournal(binding);
        const { installDeletionSchema } = await import('../service');
        installDeletionSchema(db);
        const journal = openVersionedJournal(binding);
        const originalClose = close;
        close = async () => { journal.close(); await originalClose(); };
        journal.accounts.install();
        const coordinator = journal.guard(source);
        const make = (digest: string) => {
            const generationId = randomUUID();
            return {
                workspaceId:main, userId:principal.userId, hash:'sha256:'+digest, generationId,
                namespaceId, intentId:randomUUID(), expiresInSeconds:300,
                mimeType:'text/plain', sizeBytes:4, storageId:['or3-generations-v1',namespaceId,main,generationId,digest].join('/'),
            };
        };
        const file = make('a'.repeat(64)), orphan = make('b'.repeat(64));
        for (const entry of [file, orphan]) {
            await source.reserveGenerationUpload(entry);
            await source.markGenerationUploadReady({ ...entry, readyReceiptId: randomUUID() });
        }
        const ready = await source.getGenerationUpload(file);
        await source.publishGenerationUpload({ ...file,readyReceiptId:ready.readyReceiptId });
        db.prepare('INSERT INTO s_file_meta(workspace_id,id,data_json,deleted) VALUES(?,?,?,0)').run(
            main, file.hash, JSON.stringify({ hash:file.hash, storage_id:file.storageId, size_bytes:4, mime_type:file.mimeType }));
        const scope = inspectClosureScope(db,principal);
        db.transaction(() => {
            const details = JSON.stringify({ subject:principal,scope });
            db.prepare('INSERT INTO account_deletions(request_id,accepted_at,details_digest,details,shared_review,retry_at) VALUES(?,?,?,?,1,0)')
                .run(requestId,Date.now(),deletionDigest(details),details);
            for (const id of scope.privateWorkspaceIds) {
                db.prepare('INSERT INTO account_deletion_targets(request_id,workspace_id) VALUES(?,?)').run(requestId,id);
            }
            acceptClosure(db,principal,scope,requestId);
            db.prepare('UPDATE account_deletions SET media_digest=? WHERE request_id=?').run(mediaDigest(db,requestId),requestId);
            journal.accounts.prepare(requestId);
        }).immediate();
        journal.accounts.seal(requestId);
        journal.accounts.authorize(requestId);
        expect(() => finish(scope)).toThrow();
        await expect(source.reserveGenerationUpload(make('e'.repeat(64)))).rejects.toThrow(/OR3_ACCOUNT_CLOSED/);
        const pending = await source.getGenerationUpload(orphan);
        await expect(source.publishGenerationUpload({ ...orphan, readyReceiptId:pending.readyReceiptId })).rejects.toThrow(/OR3_ACCOUNT_CLOSED/);
        const claimed = { ...file, claimId:randomUUID(),retentionSeconds:0 };
        expect(await coordinator.claimGeneration(claimed)).toMatchObject({ status:'claimed' });
        await coordinator.completeDeletion(claimed);
        expect(() => finish(scope)).toThrow();
        vi.spyOn(source, 'now').mockReturnValue(Math.floor(Date.now()/1000)+3600);
        const abandoned = { ...orphan, claimId:randomUUID(),retentionSeconds:0 };
        expect(await coordinator.claimAbandonedGenerationUpload(abandoned)).toMatchObject({ status:'claimed' });
        await coordinator.completeGenerationUploadAbandonment(abandoned);
        db.transaction(() => {
            journal.accounts.finishing(requestId);
            finishClosure(db,principal,scope,requestId);
            db.prepare('DELETE FROM account_deletion_targets WHERE request_id=?').run(requestId);
            db.prepare('UPDATE account_deletions SET completed_at=?,details=NULL WHERE request_id=?').run(Date.now(),requestId);
        }).immediate();
        journal.accounts.seal(requestId);
        expect(journal.verify()).toEqual({ sealed:2 });
        expect(db.prepare('SELECT state FROM storage_object_generations').get()).toEqual({ state:'deleted' });
        expect(db.prepare('SELECT count(*) n FROM storage_generation_uploads').get()).toEqual({ n:2 });
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});
