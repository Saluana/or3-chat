import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';

export type VaultInventory = { path: string; namespace: string; vaultId: string };
type Scope = { ownerUserId: string; namespace: string; workspaceId: string; consumerId: string };
type Entry = Pick<Scope, 'workspaceId' | 'consumerId'>;

function proof(ok: unknown): asserts ok {
    if (!ok) throw new Error('Account credential inventory needs offline verification.');
}

function checkFile(path: string, owner = true) {
    const stat = lstatSync(path);
    proof(isAbsolute(path) && stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) &&
        (!owner || stat.uid === process.getuid?.()));
}

function checkBinding({ path, namespace, vaultId }: VaultInventory) {
    proof(isAbsolute(path) && /^[a-f0-9]{32}$/.test(vaultId) && namespace && namespace.trim() === namespace);
    const parent = lstatSync(dirname(path));
    proof(parent.isDirectory() && !(parent.mode & 0o077) && parent.uid === process.getuid?.());
}

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const owner = (binding: VaultInventory, id: string) => digest([binding.vaultId, binding.namespace, id]);
const identity = (binding: VaultInventory) => digest(['or3-account-secrets-v1', binding.vaultId, binding.namespace]);

function open(binding: VaultInventory) {
    checkBinding(binding);
    checkFile(binding.path);
    const url = pathToFileURL(binding.path);
    url.search = 'mode=rw';
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(url.href, { defensive: true, allowExtension: false });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON');
        proof(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
        return db;
    } catch (err) { db.close(); throw err; }
}

function validate(db: DatabaseSync, binding: VaultInventory) {
    const row = db.prepare('SELECT binding,seq,mac FROM authority WHERE id=1').get();
    proof(row?.binding === identity(binding) && typeof row.seq === 'number' && row.seq > 0 &&
        typeof row.mac === 'string' && /^[a-f0-9]{64}$/.test(row.mac));
    return row;
}

function write<T>(db: DatabaseSync, operation: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); db.exec('COMMIT'); return result; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
}

function remember(db: DatabaseSync, binding: VaultInventory, scope: Scope) {
    proof(scope.namespace === binding.namespace && scope.ownerUserId && scope.workspaceId && scope.consumerId);
    const key = owner(binding, scope.ownerUserId);
    db.prepare('INSERT OR IGNORE INTO scopes(owner,workspace,consumer) VALUES (?,?,?)')
        .run(key, scope.workspaceId, scope.consumerId);
    return key;
}

/** Offline import from a stopped, independently verified vault. Only OR3
 * Secrets can verify vault MACs. Require that exact trusted verification receipt.
 * This is not an online client, and never takes a token, value, or decryption key. */
export function seedVaultInventory(binding: VaultInventory, database: string, receiptPath: string, rescan: boolean) {
    checkBinding(binding);
    checkFile(database, false);
    checkFile(receiptPath, false);
    proof(realpathSync(dirname(database)) !== realpathSync(dirname(binding.path)) && lstatSync(receiptPath).size <= 1024);
    for (const suffix of ['-wal', '-shm', '-journal']) proof(!lstatSync(database + suffix, { throwIfNoEntry: false }));
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as { vaultId: string; seq: number; mac: string };
    proof(receipt.vaultId === binding.vaultId && Number.isSafeInteger(receipt.seq) && receipt.seq > 0 && /^[a-f0-9]{64}$/.test(receipt.mac));
    const url = pathToFileURL(database);
    url.search = 'mode=ro';
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const source = new DatabaseSync(url.href, { readOnly: true, defensive: true, allowExtension: false });
    try {
        source.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
        proof(source.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok' &&
            source.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
        proof(source.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('audit','vault','secrets')").get()?.n === 3);
        proof(source.prepare('SELECT vault_id FROM vault WHERE id=1 AND format=1').get()?.vault_id === binding.vaultId);
        const head = source.prepare('SELECT seq,mac FROM audit ORDER BY seq DESC LIMIT 1').get();
        proof(head?.seq === receipt.seq && head.mac === receipt.mac);
        if (!rescan) {
            for (const suffix of ['-wal', '-shm', '-journal']) proof(!lstatSync(binding.path + suffix, { throwIfNoEntry: false }));
            closeSync(openSync(binding.path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
        }
        const db = open(binding);
        try {
            write(db, () => {
                if (!rescan) db.exec(`
                    CREATE TABLE authority(id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL,seq INTEGER NOT NULL,mac TEXT NOT NULL) STRICT;
                    CREATE TABLE scopes(owner TEXT NOT NULL, workspace TEXT NOT NULL,consumer TEXT NOT NULL,PRIMARY KEY(owner,workspace,consumer)) STRICT;
                    CREATE TABLE pending(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL) STRICT;
                    CREATE INDEX pending_owner ON pending(owner);
                `);
                else {
                    const previous = validate(db, binding);
                    proof(source.prepare('SELECT mac FROM audit WHERE seq=?').get(previous.seq!)?.mac === previous.mac);
                }
                for (const row of source.prepare(`SELECT DISTINCT owner_user_id, workspace_id, consumer_id
                    FROM secrets WHERE namespace=? AND state='available'`).iterate(binding.namespace)) {
                    proof(typeof row.owner_user_id === 'string' && typeof row.workspace_id === 'string' && typeof row.consumer_id === 'string');
                    remember(db, binding, { namespace: binding.namespace, ownerUserId: row.owner_user_id,
                        workspaceId: row.workspace_id, consumerId: row.consumer_id });
                }
                db.prepare('INSERT OR REPLACE INTO authority VALUES(1,?,?,?)').run(identity(binding), receipt.seq, receipt.mac);
                // Only while stopped, after the vault has drained every old write.
                db.exec('DELETE FROM pending');
            });
        } finally { db.close(); }
        const directory = openSync(dirname(binding.path), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
    } finally { source.close(); }
}

function useInventory<T>(binding: VaultInventory, callback: (db: DatabaseSync) => T) {
    const db = open(binding);
    try { validate(db, binding); return callback(db); } finally { db.close(); }
}

export function verifyVaultInventory(binding: VaultInventory) {
    useInventory(binding, db => {
        proof(db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok');
        db.prepare('SELECT owner, workspace, consumer FROM scopes LIMIT 0').all();
        db.prepare('SELECT owner,ticket FROM pending LIMIT 0').all();
    });
}

/** Write ahead of the network call. Lost acknowledgments cannot become
 * evidence of absence. An offline rescan is required for uncertain writes. */
export function beginVaultWrite(binding: VaultInventory, scope: Scope, assertOpen: () => void) {
    const ticket = randomUUID();
    useInventory(binding, db => write(db, () => {
        assertOpen();
        const key = remember(db, binding, scope);
        db.prepare('INSERT INTO pending VALUES(?,?)').run(ticket, key);
    }));
    return () => useInventory(binding, db => {
        proof(db.prepare('DELETE FROM pending WHERE ticket=?').run(ticket).changes === 1);
    });
}

export function accountScopes(binding: VaultInventory, userId: string): Entry[] {
    // Synchronize with writers that checked admission just before account
    // closure but have not committed their pending ticket yet. A plain read
    // can still see a stale snapshot while BEGIN IMMEDIATE holds a reservation.
    return useInventory(binding, db => write(db, () => {
        const key = owner(binding, userId);
        proof(!db.prepare('SELECT 1 FROM pending WHERE owner=? LIMIT 1').get(key));
        return db.prepare('SELECT workspace AS workspaceId,consumer AS consumerId FROM scopes WHERE owner=? LIMIT 32')
            .all(key) as Entry[];
    }));
}

export function forgetScope(binding: VaultInventory, scope: Scope) {
    useInventory(binding, db => write(db, () => {
        const key = owner(binding, scope.ownerUserId);
        proof(!db.prepare('SELECT 1 FROM pending WHERE owner=? LIMIT 1').get(key));
        db.prepare('DELETE FROM scopes WHERE owner=? AND workspace=? AND consumer=?')
            .run(key, scope.workspaceId, scope.consumerId);
    }));
}
