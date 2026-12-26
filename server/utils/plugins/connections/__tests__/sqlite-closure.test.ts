import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClosureDb } from '../../../account-deletion/sqlite-guards';
import { getPluginConnectionStore } from '../store/registry';
import { installConnectionClosureGuards, installDurableConnectionStore } from '../store/sqlite-closure';

let dir: string;
let db: InstanceType<typeof Database>;
let canonical: ClosureDb;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'or3-connections-'));
    db = new Database(join(dir, 'test.db'));
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    db.exec('CREATE TABLE closed_users(user_id TEXT PRIMARY KEY); CREATE TABLE closed_workspaces(workspace_id TEXT PRIMARY KEY)');
    canonical = db as unknown as ClosureDb;
    installDurableConnectionStore(canonical);
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

function connection(id: string, ownerUserId: string, workspaceId: string) {
    return {
        id, ownerUserId, workspaceId, pluginId: 'example.plugin', providerId: 'example',
        label: 'Example', scopes: ['read'], revision: 1, secretCiphertext: 'encrypted', createdAt: 1, updatedAt: 1,
    };
}

describe('enrolled SQLite plugin connections', () => {
    it.each([['FULL', 2], ['EXTRA', 3]] as const)('preserves %s on lazy creation and guard installation', (level, expected) => {
        db.pragma('synchronous=' + level);
        expect(getPluginConnectionStore('sqlite')).toBeTruthy();
        expect(db.pragma('synchronous', { simple: true })).toBe(expected);
        installConnectionClosureGuards(canonical);
        installConnectionClosureGuards(canonical);
        expect(db.pragma('synchronous', { simple: true })).toBe(expected);
        expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    });

    it('retires only owner credentials and test evidence atomically, even for past memberships', async () => {
        const store = getPluginConnectionStore('sqlite')!;
        const entries = [connection('mine', 'u1', 'shared'), connection('past', 'u1', 'left'), connection('other', 'u2', 'shared')];
        for (const item of entries) {
            await store.insert(item);
            await store.setTestEvidence({ connectionId: item.id, revision: 1, operationId: 'read', ok: true, checkedAt: 1 });
        }
        installConnectionClosureGuards(canonical);
        const close = "INSERT INTO closed_users VALUES ('u1')";
        db.exec('BEGIN; ' + close + '; ROLLBACK');
        expect(await store.get('mine')).toEqual(entries[0]);
        expect(await store.getTestEvidence('past')).toBeTruthy();
        db.exec(close);
        for (const id of ['mine', 'past']) {
            expect(await store.get(id)).toBeNull();
            expect(await store.getTestEvidence(id)).toBeNull();
        }
        expect(await store.get('other')).toEqual(entries[2]);
        expect(await store.getTestEvidence('other')).toBeTruthy();
        await expect(store.insert(connection('late', 'u1', 'shared'))).rejects.toThrow('OR3_ACCOUNT_CLOSED');
        const stale = new Database(join(dir, 'test.db'));
        try {
            stale.pragma('foreign_keys=OFF');
            expect(() => stale.exec("UPDATE plugin_connections SET owner_user_id='u1'")).toThrow('OR3_ACCOUNT_CLOSED');
            expect(() => stale.exec("INSERT INTO plugin_connection_tests VALUES ('past',1,'read',1,NULL,2,NULL)")).toThrow('OR3_ACCOUNT_CLOSED');
            db.exec("INSERT INTO closed_workspaces VALUES ('gone')");
            expect(() => stale.exec("UPDATE plugin_connections SET workspace_id='gone'")).toThrow('OR3_ACCOUNT_CLOSED');
        } finally { stale.close(); }
    });

    it('rejects a replaced credential cleanup trigger on restart', () => {
        db.exec('CREATE TRIGGER or3_closure_erase_plugin_connections AFTER INSERT ON closed_users BEGIN SELECT 1; END');
        expect(() => installConnectionClosureGuards(canonical)).toThrow('integrity failure');
    });
});
