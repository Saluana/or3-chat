/** Offline only. Never create a replacement journal for an existing namespace. */
import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { HISTORY_MIGRATIONS } from '../docker/backup-inspect.mjs';
import {
    assertJournalSeparation,
    initializeVersionedJournal,
    verifyVersionedCheckpoint,
} from '../../server/utils/storage/versioned-journal';
import { versionedStorageScopeId } from '../../server/utils/storage/versioned-runtime-config';

function run() {
    const { values, tokens } = parseArgs({
        options: {
            database: { type: 'string' }, journal: { type: 'string' },
            namespace: { type: 'string' }, endpoint: { type: 'string' },
            bucket: { type: 'string' }, prefix: { type: 'string' },
            new: { type: 'boolean' }, verify: { type: 'boolean' },
        },
        tokens: true,
    });
    const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
    const { database, journal, namespace, endpoint, bucket, prefix = '' } = values;
    if (new Set(flags).size !== flags.length || !database || !isAbsolute(database) ||
        !journal || !isAbsolute(journal) || !namespace || !endpoint || !bucket ||
        values.new && values.verify) throw new Error();
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error();
    assertJournalSeparation(journal, database);
    const binding = {
        path: journal, namespaceId: namespace,
        scopeId: versionedStorageScopeId({ endpoint, bucket, keyPrefix: prefix }),
    };
    for (const suffix of ['-wal', '-shm', '-journal']) {
        if (lstatSync(database + suffix, { throwIfNoEntry: false })) throw new Error();
    }
    const info = lstatSync(database, { throwIfNoEntry: false });
    if (values.new) {
        if (info) throw new Error();
        initializeVersionedJournal(binding);
        return { action: 'initialized' };
    }
    if (!info?.isFile() || info.nlink !== 1 || !info.size) throw new Error();
    const source = pathToFileURL(database);
    source.search = 'mode=ro&immutable=1';
    const db = new DatabaseSync(source.href, { readOnly: true, allowExtension: false, defensive: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON');
        const ledger = db.prepare('SELECT name FROM kysely_migration ORDER BY name LIMIT ?')
            .all(HISTORY_MIGRATIONS.length + 1).map(row => row.name);
        if (JSON.stringify(ledger) !== JSON.stringify(HISTORY_MIGRATIONS) ||
            db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error();
        if (values.verify) {
            return { action: 'verified', ...verifyVersionedCheckpoint({ ...binding, database: db }) };
        }
        initializeVersionedJournal({ ...binding, database: db });
        return { action: 'initialized' };
    } finally { db.close(); }
}

try {
    console.log(JSON.stringify({ ok: true, ...run() }));
} catch {
    console.error('S3 journal preflight failed. Keep the database isolated. Verify a trusted, fully checkpointed database against the original independent journal. Never reset or roll back the journal.');
    process.exitCode = 1;
}
