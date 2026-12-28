import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createError } from 'h3';
import { resolveAdminDataDir } from '../../admin/auth/data-paths';
import { recordCipher } from '../security/record-cipher';

type Source = { owner: string; workspace: string; hash: string };
const location = () => join(resolveAdminDataDir(), 'file-shares', 'links.sqlite');
const digest = (key: Buffer) => createHash('sha256').update(key).digest('hex');
const lifetime = 24 * 60 * 60 * 1000;

function open() {
    mkdirSync(join(resolveAdminDataDir(), 'file-shares'), { recursive: true, mode: 0o700 });
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(location());
    try {
        db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS links (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, hash TEXT NOT NULL,
                expires INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(owner, workspace, hash)
            )`);
        return db;
    } catch (error) { db.close(); throw error; }
}

export function pruneFileShares() {
    if (!existsSync(location())) return;
    const db = open();
    try { db.prepare('DELETE FROM links WHERE expires <= ?').run(Date.now()); }
    finally { db.close(); }
}

export function currentShare({ owner, workspace, hash }: Source, revoke?: string) {
    if (!existsSync(location())) return null;
    const db = open();
    try {
        if (revoke) db.prepare('DELETE FROM links WHERE owner=? AND workspace=? AND hash=? AND id=?')
            .run(owner, workspace, hash, revoke);
        const row = db.prepare('SELECT id, expires FROM links WHERE owner=? AND workspace=? AND hash=? AND expires>?')
            .get(owner, workspace, hash, Date.now());
        return row ? { id: String(row.id), expires: Number(row.expires) } : null;
    } finally { db.close(); }
}

// Only the URL fragment carries the decryption key. A database copy cannot
// recreate the link. An owner who loses it can revoke it and create another.
export function issueShare({ owner, workspace, hash }: Source, name: string, bytes: Buffer) {
    const key = randomBytes(32);
    const id = digest(key);
    const expires = Date.now() + lifetime;
    const payload = recordCipher(key, 'file-share').seal(JSON.stringify([owner, workspace, hash, expires]),
        { name, data: bytes.toString('base64') });
    const db = open();
    try {
        db.prepare('DELETE FROM links WHERE expires<=?').run(Date.now());
        // Check quotas and the unique live slot in the same write.
        const result = db.prepare(`INSERT OR IGNORE INTO links
            SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM links WHERE owner=?) < 10
            AND (SELECT count(*) FROM links) < 100
            AND (SELECT coalesce(sum(length(payload)),0) FROM links) + ? <= ?`)
            .run(id, owner, workspace, hash, expires, payload, owner, payload.length, 512 * 1024 * 1024);
        if (!result.changes) throw createError({ statusCode: 409, statusMessage: 'Link already exists or limit reached' });
        return { id, expires, token: key.toString('base64url') };
    } finally { db.close(); }
}

export async function claimShare(token: string, authorize: (source: Source) => Promise<void>) {
    if (!/^[\w-]{43}$/.test(token) || !existsSync(location())) return;
    const key = Buffer.from(token, 'base64url');
    if (key.toString('base64url') !== token) return;
    const id = digest(key);
    const db = open();
    let source: Source;
    try {
        const row = db.prepare('SELECT owner, workspace, hash FROM links WHERE id=? AND expires>?').get(id, Date.now());
        if (!row) return;
        source = { owner: String(row.owner), workspace: String(row.workspace), hash: String(row.hash) };
    } finally { db.close(); }
    await authorize(source);
    // Claim only the original grant, after every await. Concurrent downloads,
    // revocation and expiry all contend on this single conditional delete.
    const write = open();
    try {
        const row = write.prepare(`DELETE FROM links WHERE id=? AND owner=? AND workspace=? AND hash=? AND expires>?
            RETURNING payload, expires`).get(id, source.owner, source.workspace, source.hash, Date.now());
        if (!row) return;
        const aad = JSON.stringify([source.owner, source.workspace, source.hash, row.expires]);
        const file = recordCipher(key, 'file-share').open(aad, String(row.payload)) as { name: string; data: string };
        return { name: file.name, bytes: Buffer.from(file.data, 'base64') };
    } finally { write.close(); }
}
