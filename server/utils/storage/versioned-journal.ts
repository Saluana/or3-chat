/**
 * Keep this journal on an independently protected volume. Restored sync
 * databases must still contain each irreversible S3 decision.
 */
import { accountJournal, hasAccountTable, verifyAccountHistory } from '../account-deletion/journal';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { ExternalStorageGenerationUploadCoordinatorV1 as Coordinator } from '../../storage/gateway/generation-upload';

export interface VersionedJournalDatabase {
    prepare(sql: string): {
        get(...args: string[]): unknown;
        iterate(...args: string[]): Iterable<unknown>;
    };
}
interface Binding {
    path?: string;
    namespaceId: string;
    scopeId: string;
}
interface Options extends Binding {
    database: VersionedJournalDatabase;
    cleanupEnabled: boolean;
}

const runtimeRequire = createRequire(import.meta.url);
const guards = new WeakMap<object, () => void>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = 'S3 recovery journal verification failed. Keep this database isolated and verify a matching checkpoint.';
function requireProof(valid: unknown): asserts valid {
    if (!valid) throw new Error(failure);
}

export function assertVersionedJournalGuard(coordinator: unknown): void {
    requireProof(coordinator && typeof coordinator === 'object');
    const check = guards.get(coordinator);
    requireProof(check);
    check();
}

function privateDirectory(options: Binding): string {
    const { path, namespaceId, scopeId } = options;
    requireProof(path && isAbsolute(path) && /^[a-f0-9]{64}$/.test(scopeId) &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[0-9a-f]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(namespaceId));
    const parent = lstatSync(dirname(path));
    requireProof(parent.isDirectory() && (parent.mode & 0o077) === 0 && parent.uid === process.getuid?.());
    return path;
}

export function assertJournalSeparation(path: string, databasePath: string) {
    const rel = relative(realpathSync(dirname(databasePath)), realpathSync(dirname(path)));
    requireProof(rel === '..' || rel.startsWith('..' + sep));
}

function journalIdentity(path: string) {
    const info = lstatSync(path, { bigint: true });
    requireProof(info.isFile() && info.nlink === 1n && (info.mode & 0o077n) === 0n &&
        info.uid === BigInt(process.getuid!()));
    return info.dev + ':' + info.ino;
}

function connect(path: string, readonly = false) {
    const { DatabaseSync } = runtimeRequire('node:sqlite') as typeof import('node:sqlite');
    const url = pathToFileURL(path);
    url.search = readonly ? 'mode=ro' : 'mode=rw';
    const db = new DatabaseSync(url.href, { readOnly: readonly, allowExtension: false, defensive: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; PRAGMA synchronous=EXTRA');
        requireProof(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

function scope({ namespaceId, scopeId }: Binding) {
    return digest(['or3-s3-claims-v1', namespaceId, scopeId]);
}

function requireSeparateDatabase(database: VersionedJournalDatabase, path: string) {
    const main = database.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get() as {file?: string} | undefined;
    requireProof(main?.file);
    assertJournalSeparation(path, main.file);
}

/** Operator-only bootstrap. An absent database means an explicitly fresh installation. */
export function initializeVersionedJournal(options: Binding & { database?: VersionedJournalDatabase }) {
    const path = privateDirectory(options);
    if (options.database) {
        requireSeparateDatabase(options.database, path);
        requireProof(!hasAccountTable(options.database));
        for (const table of ['storage_generation_uploads', 'storage_object_generations']) {
            requireProof(!options.database.prepare("SELECT 1 FROM " + table + " WHERE storage_provider_id='s3' LIMIT 1").get());
        }
    }
    for (const suffix of ['-wal', '-shm', '-journal']) {
        requireProof(!lstatSync(path + suffix, { throwIfNoEntry: false }));
    }
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    const db = connect(path);
    try {
        db.exec("BEGIN IMMEDIATE; CREATE TABLE binding (id INTEGER PRIMARY KEY CHECK (id=1), scope TEXT NOT NULL) STRICT;" +
            "CREATE TABLE decisions (id TEXT PRIMARY KEY, receipt TEXT, phase TEXT NOT NULL " +
            "CHECK(phase IN ('prepared','claimed','finishing','complete')), CHECK((phase='prepared')=(receipt IS NULL))) STRICT");
        db.prepare('INSERT INTO binding VALUES(1, ?)').run(scope(options));
        db.exec('COMMIT');
    } finally { db.close(); }
    const dir = openSync(dirname(path), constants.O_RDONLY);
    try { fsyncSync(dir); } finally { closeSync(dir); }
}

type Claim = { workspaceId: string; hash: string; generationId: string; claimId: string };
type Decision = Claim & { intentId: string | null; storageId: string; sizeBytes: number; claimedAt: number; complete: number };

// Published abandoned uploads have two canonical rows, one irreversible claim.
// A restore can also be abandoned. The upload intent identifies that claim.
const HISTORY = `SELECT g.workspace_id workspaceId, g.hash, g.generation_id generationId,
    g.claim_id claimId, NULL intentId, g.storage_id storageId, g.size_bytes sizeBytes,
    g.claimed_at claimedAt, g.state='deleted' complete
    FROM storage_object_generations g WHERE g.storage_provider_id='s3' AND g.claim_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads u WHERE u.claim_id=g.claim_id
        AND u.storage_provider_id='s3' AND u.published_generation_id=g.generation_id)
    UNION ALL
    SELECT workspace_id, hash, generation_id, claim_id, intent_id, storage_id, size_bytes,
    claimed_at, state='abandoned' FROM storage_generation_uploads
    WHERE storage_provider_id='s3' AND claim_id IS NOT NULL`;

function decisionId(claim: Claim, intentId: string | null) {
    return digest([claim.workspaceId, claim.hash.toLowerCase().replace(/^sha256:/, ''),
        claim.generationId, claim.claimId, intentId]);
}

function receipt(decision: Decision) {
    return digest([decisionId(decision, decision.intentId), decision.storageId, decision.sizeBytes, decision.claimedAt]);
}

function verifyNamespace(database: VersionedJournalDatabase, namespaceId: string) {
    requireProof(!database.prepare(`SELECT 1 FROM storage_generation_uploads u
        LEFT JOIN storage_object_generations g ON g.generation_id=u.published_generation_id
        WHERE u.storage_provider_id='s3' AND (u.namespace_id<>?
            OR (u.published_generation_id IS NOT NULL AND (g.generation_id IS NULL
                OR g.generation_id<>u.generation_id OR g.storage_provider_id<>'s3' OR g.storage_id<>u.storage_id OR g.size_bytes<>u.size_bytes
                OR g.workspace_id<>u.workspace_id OR g.hash<>u.hash
                OR (u.claim_id IS NOT NULL AND (u.claim_id IS NOT g.claim_id OR u.claimed_at IS NOT g.claimed_at
                    OR (u.state='abandoned')<>(g.state='deleted')))))) LIMIT 1`).get(namespaceId));
    requireProof(!database.prepare(`SELECT 1 FROM storage_object_generations g WHERE g.storage_provider_id='s3'
        AND NOT EXISTS (SELECT 1 FROM storage_generation_uploads u WHERE u.generation_id=g.generation_id
            AND u.storage_provider_id='s3' AND u.purpose='upload' AND u.published_generation_id=g.generation_id)
        LIMIT 1`).get());
}

function verifyHistory(db: DatabaseSync, database: VersionedJournalDatabase, namespaceId: string) {
    requireProof(db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok');
    verifyNamespace(database, namespaceId);
    verifyAccountHistory(db, database);
    const find = db.prepare('SELECT phase, receipt FROM decisions WHERE id=?');
    let sealed = 0;
    for (const row of database.prepare(HISTORY).iterate()) {
        const decision = row as Decision;
        const entry = find.get(decisionId(decision, decision.intentId));
        requireProof(entry);
        // Crash between the provider's committed claim and sealing the receipt.
        // No S3 operation can have been authorized yet. Replay must seal first.
        if (entry.phase === 'prepared') {
            requireProof(!decision.complete);
            continue;
        }
        requireProof(entry.receipt === receipt(decision));
        requireProof(entry.phase === 'finishing' || entry.phase === (decision.complete ? 'complete' : 'claimed'));
        sealed++;
    }
    // A candidate DB that predates even one recorded decision is unsafe. A
    // prepared entry alone never granted removal authority and may be orphaned.
    requireProof(db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE phase<>'prepared'").get()?.n === sealed);
    return { sealed };
}

/** Check a restored snapshot without changing either database or taking a write lock. */
export function verifyVersionedCheckpoint(options: Binding & { database: VersionedJournalDatabase }) {
    const path = privateDirectory(options);
    requireSeparateDatabase(options.database, path);
    const identity = journalIdentity(path);
    const db = connect(path, true);
    try {
        db.exec('BEGIN');
        requireProof(db.prepare('SELECT scope FROM binding WHERE id=1').get()?.scope === scope(options));
        const result = verifyHistory(db, options.database, options.namespaceId);
        requireProof(journalIdentity(path) === identity);
        return result;
    } finally { db.close(); }
}

export function openVersionedJournal(options: Options) {
    const { database, cleanupEnabled, namespaceId } = options;
    const path = privateDirectory(options);
    requireSeparateDatabase(database, path);
    const identity = journalIdentity(path);
    const db = connect(path);
    let closed = false;
    const bound = scope(options);
    function check() {
        requireProof(!closed && journalIdentity(path) === identity && db.prepare('SELECT scope FROM binding WHERE id=1').get()?.scope === bound);
    }
    function verify() {
        check();
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = verifyHistory(db, database, namespaceId);
            db.exec('COMMIT');
            return result;
        } catch {
            db.exec('ROLLBACK');
            throw new Error(failure);
        }
    }
    try { verify(); } catch (error) { db.close(); throw error; }

    function enabled() {
        requireProof(cleanupEnabled);
        check();
    }
    function inspect(claim: Claim, intentId: string | null) {
        const row = database.prepare(`SELECT * FROM (${HISTORY}) WHERE claimId=?`).get(claim.claimId) as Decision | undefined;
        const id = decisionId(claim, intentId);
        requireProof(row && id === decisionId(row, row.intentId));
        return { id, value: receipt(row), complete: !!row.complete };
    }
    function authorized(claim: Claim, intentId: string | null) {
        enabled();
        const evidence = inspect(claim, intentId);
        requireProof(db.prepare("SELECT 1 FROM decisions WHERE id=? AND receipt=? AND phase<>'prepared'")
            .get(evidence.id, evidence.value));
        return evidence;
    }
    async function prepare<T extends { status: string }>(claim: Claim, intentId: string | null, call: () => Promise<T>) {
        enabled();
        const id = decisionId(claim, intentId);
        db.prepare("INSERT INTO decisions(id,phase) VALUES(?, 'prepared') ON CONFLICT(id) DO NOTHING").run(id);
        const result = await call();
        check();
        if (result.status === 'blocked') {
            db.prepare("DELETE FROM decisions WHERE id=? AND phase='prepared'").run(id);
            return result;
        }
        const evidence = inspect(claim, intentId);
        if (!evidence.complete) {
            db.prepare("UPDATE decisions SET receipt=?,phase='claimed' WHERE id=? AND phase='prepared'")
                .run(evidence.value, id);
        }
        authorized(claim, intentId);
        return result;
    }
    async function complete<T>(claim: Claim, intentId: string | null, call: () => Promise<T>) {
        const { id, value } = authorized(claim, intentId);
        db.prepare("UPDATE decisions SET phase='finishing' WHERE id=? AND receipt=? AND phase='claimed'").run(id, value);
        const result = await call();
        requireProof(authorized(claim, intentId).complete);
        db.prepare("UPDATE decisions SET phase='complete' WHERE id=? AND receipt=? AND phase='finishing'").run(id, value);
        return result;
    }
    function guard<T extends Coordinator>(source: T): T {
        check();
        requireProof(source.storageProviderId === 's3');
        const overrides: Partial<Coordinator> = {
            claimGeneration: input => prepare(input, null, () => source.claimGeneration(input)),
            claimAbandonedGenerationUpload: input => prepare(input, input.intentId, () => source.claimAbandonedGenerationUpload(input)),
            completeDeletion: input => complete(input, null, () => source.completeDeletion(input)),
            completeGenerationUploadAbandonment: input => complete(input, input.intentId, () => source.completeGenerationUploadAbandonment(input)),
            async getGeneration(input) {
                const found = await source.getGeneration(input);
                if (found && found.state !== 'verified') {
                    requireProof(found.claimId);
                    authorized({ ...found, claimId: found.claimId }, null);
                }
                return found;
            },
            async getGenerationUploadClaim(input) {
                const found = await source.getGenerationUploadClaim(input);
                if (found) authorized(input, input.intentId);
                return found;
            },
        };
        const proxy = new Proxy(source, {
            get(target, key) {
                if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key) as unknown;
                const method: unknown = Reflect.get(target, key, target);
                return typeof method === 'function' ? method.bind(target) as unknown : method;
            },
        });
        if (cleanupEnabled) guards.set(proxy, check);
        return proxy;
    }
    function close() {
        if (closed) return;
        closed = true;
        db.close();
    }
    return { verify, guard, close, accounts: accountJournal(db, database, check) };
}
