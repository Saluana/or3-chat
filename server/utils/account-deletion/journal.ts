import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { VersionedJournalDatabase as Source } from '../storage/versioned-journal';

export const deletionDigest = (value: string) => createHash('sha256').update(value).digest('hex');
type Entry = {
    request_id: string; details_digest: string; details: string | null;
    accepted_at: number; completed_at: number | null; user_id: string;
    revision: string; identity_digest: string; scope_digest: string; media_digest: string; finalized: number;
};
const lookup = `SELECT d.request_id, d.accepted_at, d.details_digest, d.details, d.completed_at,
    d.media_digest, u.user_id, u.revision, u.identity_digest, u.scope_digest, u.finalized
    FROM account_deletions d LEFT JOIN closed_users u ON u.request_id=d.request_id`;

function proof(ok: unknown): asserts ok {
    if (!ok) throw new Error('Account deletion journal mismatch. Isolate this database and verify a current checkpoint.');
}

export function mediaDigest(source: Source, id: string) {
    const rows = [...source.prepare(`SELECT t.id,t.workspace_id,t.hash,t.mime,t.size_bytes
        FROM closed_template_media t JOIN closed_workspaces c ON c.workspace_id=t.workspace_id
        WHERE c.request_id=? ORDER BY t.id`).iterate(id)];
    return deletionDigest(JSON.stringify(rows));
}

function receipt(source: Source, item: Entry) {
    proof(item.user_id && item.identity_digest && item.revision &&
        (item.completed_at === null
            ? item.finalized === 0 && item.details && deletionDigest(item.details) === item.details_digest
            : item.finalized === 1 && item.details === null));
    const workspaces = [...source.prepare(
        'SELECT workspace_id FROM closed_workspaces WHERE request_id=? AND user_id=? ORDER BY workspace_id'
    ).iterate(item.request_id, item.user_id)].map(row => (row as { workspace_id: string }).workspace_id);
    if (item.completed_at === null) {
        proof(item.media_digest === mediaDigest(source, item.request_id));
        const targets = [...source.prepare(
            'SELECT workspace_id FROM account_deletion_targets WHERE request_id=? ORDER BY workspace_id'
        ).iterate(item.request_id)].map(row => (row as { workspace_id: string }).workspace_id);
        proof(JSON.stringify(targets) === JSON.stringify(workspaces));
    }
    return deletionDigest(JSON.stringify(['or3-account-v1', item.request_id, item.accepted_at,
        item.user_id, item.identity_digest, item.revision, item.scope_digest, workspaces, item.details_digest, item.media_digest]));
}

export function hasAccountTable(db: Source) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_deletions'").get());
}

/** Run on every startup and on the read-only recovery CLI, even when intake is off. */
export function verifyAccountHistory(db: DatabaseSync, source: Source) {
    const journal = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_decisions'").get();
    const main = hasAccountTable(source);
    const fences = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closed_users'").get();
    if (fences) proof(!source.prepare(main
        ? 'SELECT 1 FROM closed_users u WHERE NOT EXISTS (SELECT 1 FROM account_deletions d WHERE d.request_id=u.request_id) LIMIT 1'
        : 'SELECT 1 FROM closed_users LIMIT 1').get());
    let sealed = 0;
    if (main) {
        proof(fences);
        for (const raw of source.prepare(lookup).iterate()) {
            const item = raw as Entry;
            proof(journal);
            const entry = db.prepare('SELECT receipt,phase FROM account_decisions WHERE id=?').get(item.request_id);
            proof(entry && entry.receipt === receipt(source, item));
            // A prepared intent alone authorizes no external work. A committed
            // main row can be sealed on restart. A rolled-back intent is inert.
            if (entry.phase === 'prepared') {
                proof(item.completed_at === null);
                continue;
            }
            proof(entry.phase === 'finishing' || entry.phase === (item.completed_at === null ? 'accepted' : 'complete'));
            sealed++;
        }
    }
    if (journal) proof(db.prepare("SELECT count(*) AS n FROM account_decisions WHERE phase<>'prepared'").get()?.n === sealed);
}

/** Receipts contain only a random support ID, a one-way commitment and a phase.
 * Independent writes deliberately precede eligibility for external effects. */
export function accountJournal(db: DatabaseSync, source: Source, check: () => void) {
    function current(id: string) {
        check();
        const row = source.prepare(lookup + ' WHERE d.request_id=?').get(id) as Entry | undefined;
        proof(row);
        return { receipt: receipt(source, row), complete: row.completed_at !== null };
    }
    function seal(id: string) {
        const item = current(id);
        const target = item.complete ? 'complete' : 'accepted';
        const from = item.complete ? 'finishing' : 'prepared';
        db.prepare('UPDATE account_decisions SET phase=? WHERE id=? AND receipt=? AND phase=?')
            .run(target, id, item.receipt, from);
        const entry = db.prepare('SELECT phase FROM account_decisions WHERE id=? AND receipt=?').get(id, item.receipt);
        proof(entry && (entry.phase === target || (!item.complete && entry.phase === 'finishing')));
    }
    function authorize(id: string) {
        const item = current(id);
        proof(!item.complete && db.prepare("SELECT 1 FROM account_decisions WHERE id=? AND receipt=? AND phase IN ('accepted','finishing')")
            .get(id, item.receipt));
    }
    return {
        install() {
            check();
            db.exec(`CREATE TABLE IF NOT EXISTS account_decisions (
                id TEXT PRIMARY KEY, receipt TEXT NOT NULL,
                phase TEXT NOT NULL CHECK(phase IN ('prepared','accepted','finishing','complete'))
            ) STRICT`);
            // Repair only the two interrupted, provable transitions. An
            // absent DB row cannot seal a prepared intent or clear a receipt.
            for (const row of db.prepare("SELECT id FROM account_decisions WHERE phase IN ('prepared','finishing')").all()) {
                const id = String(row.id);
                if (source.prepare('SELECT 1 FROM account_deletions WHERE request_id=?').get(id)) seal(id);
            }
        },
        prepare(id: string) {
            const item = current(id);
            proof(!item.complete);
            db.prepare("INSERT INTO account_decisions VALUES(?,?,'prepared')").run(id, item.receipt);
        },
        seal, authorize,
        finishing(id: string) {
            authorize(id);
            db.prepare("UPDATE account_decisions SET phase='finishing' WHERE id=? AND phase='accepted'").run(id);
        },
    };
}
export type AccountJournal = ReturnType<typeof accountJournal>;
