import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { recordCipher } from '../utils/security/record-cipher';
import type { SecretContext, SecretMeta, SecretScope, ServerSecretStore } from './registry';

export interface EmbeddedSecretStore extends ServerSecretStore {
    readonly databaseId: string;
    ownerScopes(ownerUserId: string): Array<{ workspaceId: string; consumerId: string }>;
    eraseOwner(ownerUserId: string): void;
    close(): void;
}

interface Options {
    path: string;
    key: string;
    namespace: string;
    /** Permit first creation only. An incomplete or existing database is never reinitialized. */
    initialize?: boolean;
}

class StoreError extends Error {
    constructor(readonly code: string, readonly status: number) {
        super(code);
    }
}

function invalid(): never { throw new StoreError('invalid_request', 400); }
function integrity(): never { throw new StoreError('integrity_failure', 503); }
function unavailable(): never { throw new StoreError('unavailable', 503); }
function missing(): never { throw new StoreError('not_found', 404); }

// Never surface a native SQLite, filesystem or crypto exception to callers.
function guarded<T>(operation: () => T): T {
    try { return operation(); }
    catch (error) {
        if (error instanceof StoreError) throw error;
        unavailable();
    }
}

function fields(value: unknown, required: string[], optional: string[] = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        required.some(key => !Object.hasOwn(value, key)) ||
        Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) invalid();
}

function validateContext(context?: Partial<SecretContext>) {
    if (context === undefined) return;
    fields(context, [], ['requestId', 'actorId', 'activationId']);
    for (const id of [context.requestId, context.actorId, context.activationId]) if (id !== undefined) identifier(id);
}

function identifier(value: string) {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 128 ||
        /[\p{Cc}]/u.test(value) || Buffer.from(value).toString() !== value) invalid();
    return value;
}

function integer(value: number, min: number, max = Number.MAX_SAFE_INTEGER - 1) {
    if (!Number.isSafeInteger(value) || value < min || value > max) invalid();
    return value;
}

const schema = [
    'CREATE TABLE authority (id INTEGER PRIMARY KEY CHECK (id=1), salt TEXT NOT NULL, canary TEXT NOT NULL) STRICT',
    'CREATE TABLE erased (owner_hash TEXT PRIMARY KEY) STRICT',
    `CREATE TABLE secrets (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, consumer TEXT NOT NULL,
        name TEXT NOT NULL, revision INTEGER NOT NULL, updated TEXT NOT NULL, key_version INTEGER NOT NULL,
        ciphertext TEXT, mac TEXT NOT NULL, UNIQUE(owner, workspace, consumer, name)
    ) STRICT`,
    'CREATE INDEX secrets_page ON secrets(owner, workspace, consumer, id)',
];

function privateDirectory(path: string) {
    const dir = lstatSync(dirname(path));
    if (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid?.()) unavailable();
}

function fileIdentity(path: string) {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.mode & 0o077n || Number(file.uid) !== process.getuid?.()) unavailable();
    return [file.dev, file.ino].join(':');
}

function database({ path, initialize }: Options) {
    if (!isAbsolute(path)) unavailable();
    const parent = dirname(path);
    if (initialize === true) mkdirSync(parent, { recursive: true, mode: 0o700 });
    privateDirectory(path);
    const fresh = !lstatSync(path, { throwIfNoEntry: false });
    // Only a private rollback journal may accompany this store during crash recovery.
    for (const suffix of ['-wal', '-shm', '-journal']) {
        if (!lstatSync(path + suffix, { throwIfNoEntry: false })) continue;
        if (fresh || suffix !== '-journal') unavailable();
        fileIdentity(path + suffix);
    }
    if (fresh) {
        if (initialize !== true) unavailable();
        closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    }
    const identity = fileIdentity(path);
    const url = pathToFileURL(path);
    url.search = 'mode=rw';
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(url.href, { defensive: true, allowExtension: false });
    return { db, fresh, identity };
}

function transaction<T>(db: DatabaseSync, write: boolean, operation: () => T): T {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
        const result = operation();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

function bind(db: DatabaseSync, fresh: boolean, key: string, namespace: string) {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') unavailable();
    return transaction(db, fresh, () => {
        if (fresh) for (const sql of schema) db.exec(sql);
        const actual = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
        if (actual.length !== schema.length || schema.some(sql => !actual.some(row => row.sql === sql))) integrity();
        if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') integrity();
        const salt = fresh ? randomBytes(32).toString('hex') : db.prepare('SELECT salt FROM authority WHERE id=1').get()?.salt;
        if (typeof salt !== 'string' || !/^[a-f0-9]{64}$/.test(salt)) integrity();
        const derive = (purpose: string) => Buffer.from(hkdfSync('sha256', Buffer.from(key, 'hex'), Buffer.from(salt, 'hex'),
            'or3:embedded:v1:' + purpose, 32));
        const cipher = recordCipher(derive('encryption'), 'or3:embedded:v1');
        const authKey = derive('authentication');
        const mac = (fields: unknown[]) => createHmac('sha256', authKey).update(JSON.stringify(fields)).digest('hex');
        const probe = JSON.stringify(['canary', namespace]);
        if (fresh) db.prepare('INSERT INTO authority VALUES (1,?,?)').run(salt, cipher.seal(probe, 'ready'));
        const version = db.prepare('PRAGMA schema_version').get()?.schema_version;
        function verify() {
            const header = db.prepare('SELECT salt,canary FROM authority WHERE id=1').get();
            if (db.prepare('PRAGMA schema_version').get()?.schema_version !== version ||
                !header || header.salt !== salt || typeof header.canary !== 'string' ||
                Buffer.from(header.canary, 'base64').toString('base64') !== header.canary ||
                cipher.open(probe, header.canary) !== 'ready') integrity();
        }
        verify();
        return { cipher, mac, verify, databaseId: createHash('sha256').update(salt).digest('hex') };
    });
}

type Row = {
    id: string; name: string; revision: number; updated: string;
    key_version: number; ciphertext: string | null; mac: string;
};

function metadata(row: Row): SecretMeta {
    return { name: row.name, ref: { id: row.id, revision: row.revision }, updatedAt: row.updated,
        state: row.ciphertext === null ? 'deleted' : 'available' };
}

const where = 'owner=? AND workspace=? AND consumer=?';

function connect(options: Options): EmbeddedSecretStore {
    const { path, key, namespace } = options;
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) || identifier(namespace).trim() !== namespace)
        throw new StoreError('invalid_configuration', 503);
    const { db, fresh, identity } = database(options);
    let keys;
    try {
        if (fileIdentity(path) !== identity) unavailable();
        keys = bind(db, fresh, key, namespace);
    }
    catch (error) { db.close(); throw error; }
    const { cipher, mac, verify } = keys;
    const ownerHash = (user: string) => mac(['erased', namespace, identifier(user)]);
    const run = <T>(write: boolean, operation: () => T) => guarded(() => {
        privateDirectory(path);
        if (fileIdentity(path) !== identity) unavailable();
        return transaction(db, write, () => { verify(); return operation(); });
    });

    // Reconstruct the binding from the caller's authorized scope, never from a returned row.
    function scoped(scope: SecretScope) {
        fields(scope, ['namespace', 'ownerUserId', 'workspaceId', 'consumerId']);
        if (identifier(scope.namespace) !== namespace) throw new StoreError('forbidden', 403);
        const args = [identifier(scope.ownerUserId), identifier(scope.workspaceId), identifier(scope.consumerId)];
        if (db.prepare('SELECT 1 FROM erased WHERE owner_hash=?').get(ownerHash(scope.ownerUserId)))
            throw new StoreError('forbidden', 403);
        const aad = (row: Row) => JSON.stringify(['credential', namespace, ...args, row.name, row.id,
            row.revision, row.updated, row.key_version]);
        // Authenticate metadata, including tombstones, without decrypting values on inspect/list.
        const signature = (row: Row) => mac(['row', aad(row), row.ciphertext]);
        function verified(row: Row) {
            if (row.key_version !== 1 || !/^[0-9a-f]{64}$/.test(row.mac) ||
                !timingSafeEqual(Buffer.from(row.mac, 'hex'), Buffer.from(signature(row), 'hex'))) integrity();
            return row;
        }
        function find(column: 'id' | 'name', value: string) {
            const row = db.prepare(`SELECT * FROM secrets WHERE ${where} AND ${column}=?`)
                .get(...args, identifier(value)) as Row | undefined;
            return row && verified(row);
        }
        return { args, aad, signature, verified, find };
    }

    function change(input: { scope: SecretScope; name: string; expectedRevision: number }, value: string | null) {
        const { args, find, signature, aad } = scoped(input.scope);
        const current = find('name', input.name);
        const expected = integer(input.expectedRevision, 0);
        if ((current?.revision ?? 0) !== expected) throw new StoreError('revision_conflict', 409);
        if (value === null && !current?.ciphertext) missing();
        const row: Row = { id: current?.id ?? randomBytes(16).toString('hex'), name: input.name,
            revision: integer(expected + 1, 1), updated: new Date().toISOString(), key_version: 1, ciphertext: null, mac: '' };
        if (value !== null) row.ciphertext = cipher.seal(aad(row), value);
        row.mac = signature(row);
        // BEGIN IMMEDIATE serializes the revision check, closure fence and mutation across connections.
        db.prepare(`INSERT INTO secrets (id,owner,workspace,consumer,name,revision,updated,key_version,ciphertext,mac)
            VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,workspace,consumer,name) DO UPDATE SET
            revision=excluded.revision,updated=excluded.updated,key_version=excluded.key_version,
            ciphertext=excluded.ciphertext,mac=excluded.mac`)
            .run(row.id, ...args, row.name, row.revision, row.updated, row.key_version, row.ciphertext, row.mac);
        return metadata(row);
    }

    return {
        databaseId: keys.databaseId,
        async available(context) { validateContext(context); run(false, () => {}); },
        async inspect(input, context) {
            validateContext(context);
            fields(input, ['scope', 'name']);
            const { scope, name } = input;
            return run(false, () => {
                const row = scoped(scope).find('name', name);
                return row ? metadata(row) : null;
            });
        },
        async list(input, context) {
            validateContext(context);
            fields(input, ['scope'], ['after', 'limit']);
            const { scope, after, limit = 100 } = input;
            return run(false, () => {
                const { args, verified } = scoped(scope);
                const rows = db.prepare(`SELECT * FROM secrets WHERE ${where} AND id>? ORDER BY id LIMIT ?`)
                    .all(...args, after === undefined ? '' : identifier(after), integer(limit, 1, 100) + 1) as Row[];
                const items = rows.slice(0, limit).map(row => metadata(verified(row)));
                return rows.length > limit ? { items, next: items[limit - 1]!.ref.id } : { items };
            });
        },
        async put(input, context) {
            validateContext(context);
            fields(input, ['scope', 'name', 'value', 'expectedRevision']);
            if (typeof input.value !== 'string' || Buffer.from(input.value).toString() !== input.value) invalid();
            if (Buffer.byteLength(input.value) > 32 * 1024) throw new StoreError('too_large', 413);
            return run(true, () => change(input, input.value));
        },
        async delete(input, context) {
            validateContext(context);
            fields(input, ['scope', 'name', 'expectedRevision']);
            return run(true, () => change(input, null));
        },
        async resolve(input, context) {
            validateContext(context);
            fields(input, ['scope', 'selector']);
            const { scope, selector } = input;
            return run(false, () => {
                fields(selector, [], ['ref', 'name']);
                if (Object.keys(selector).length !== 1) invalid();
                const { find, aad } = scoped(scope);
                const ref = 'ref' in selector ? selector.ref : undefined;
                if ('ref' in selector) {
                    fields(selector.ref, ['id', 'revision']);
                    integer(selector.ref.revision, 1);
                }
                const row = ref ? find('id', ref.id) : 'name' in selector ? find('name', selector.name) : invalid();
                if (!row?.ciphertext || (ref && ref.revision !== row.revision)) missing();
                const value = cipher.open(aad(row), row.ciphertext);
                if (typeof value !== 'string') integrity();
                return { value, meta: metadata(row) };
            });
        },
        ownerScopes(ownerUserId) {
            return run(false, () => {
                // The cleanup caller acts on this inventory. Authenticate each scope before exposing it.
                const scopes: Array<{ workspaceId: string; consumerId: string }> = [];
                const rows = db.prepare('SELECT * FROM secrets WHERE owner=? ORDER BY workspace,consumer')
                    .iterate(identifier(ownerUserId));
                for (const result of rows) {
                    const row = result as Row & { workspace: string; consumer: string };
                    const { workspace: workspaceId, consumer: consumerId } = row;
                    scoped({ namespace, ownerUserId, workspaceId, consumerId }).verified(row);
                    const previous = scopes.at(-1);
                    if (row.ciphertext !== null && (previous?.workspaceId !== workspaceId || previous.consumerId !== consumerId))
                        scopes.push({ workspaceId, consumerId });
                }
                return scopes;
            });
        },
        eraseOwner(ownerUserId) {
            run(true, () => {
                db.prepare('INSERT OR IGNORE INTO erased VALUES (?)').run(ownerHash(ownerUserId));
                db.prepare('DELETE FROM secrets WHERE owner=?').run(ownerUserId);
                if (db.prepare('SELECT 1 FROM secrets WHERE owner=? LIMIT 1').get(ownerUserId)) integrity();
            });
        },
        close() { db.close(); },
    };
}

export function openEmbeddedSecretStore(options: Options): EmbeddedSecretStore {
    return guarded(() => connect(options));
}
