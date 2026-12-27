import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { InboxStore } from '../store';
import { it } from 'vitest';
import { loadInboxSqlite } from '../../../shared/dev/inbox-sqlite';

const source = process.env.OR3_PROJECT_SQLITE_SOURCE;
const root = resolve(source ?? 'node_modules/or3-provider-sqlite');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { name: string; version: string };
if (pkg.name !== 'or3-provider-sqlite') throw Error(`Expected or3-provider-sqlite at ${root}.`);

// Only the pre-inbox release is optional. Source qualification and MCP-enabled
// CI must fail on a missing migration, stale methods or a missing package.
const unavailable = source === undefined && pkg.version === '0.0.39' && process.env.OR3_MCP_ENABLED !== 'true';
export const sqliteTest = it.skipIf(unavailable);

export async function openInboxSqlite() {
    const { createInboxStore } = await loadInboxSqlite(root);
    const url = (name: string) => pathToFileURL(resolve(root, 'dist/runtime/server/db', name)).href;
    const db = await import(/* @vite-ignore */ url('kysely.js')) as typeof import('../../../node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js');
    const { runMigrations } = await import(/* @vite-ignore */ url('migrate.js')) as typeof import('../../../node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js');
    await runMigrations(await db.initializeSqliteDb({ path: ':memory:' }));
    return { store: createInboxStore() as Required<InboxStore>, getRawDb: db.getRawDb, destroySqliteDb: db.destroySqliteDb };
}
