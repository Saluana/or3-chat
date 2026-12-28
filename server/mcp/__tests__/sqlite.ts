import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { createInboxStore as createStore } from '../../../node_modules/or3-provider-sqlite/dist/runtime/server/mcp/store.js';
import type { InboxStore } from '../store';

import { loadInboxSqlite } from '../../../shared/dev/inbox-sqlite';

const source = process.env.OR3_PROJECT_SQLITE_SOURCE;
const root = resolve(source ?? 'node_modules/or3-provider-sqlite');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { name: string; version: string };
if (pkg.name !== 'or3-provider-sqlite') throw Error(`Expected or3-provider-sqlite at ${root}.`);

export async function openInboxSqlite() {
    const { createInboxStore } = await loadInboxSqlite(root);
    const url = (name: string) => pathToFileURL(resolve(root, 'dist/runtime/server/db', name)).href;
    const db = await import(/* @vite-ignore */ url('kysely.js')) as typeof import('../../../node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js');
    const { runMigrations } = await import(/* @vite-ignore */ url('migrate.js')) as typeof import('../../../node_modules/or3-provider-sqlite/dist/runtime/server/db/migrate.js');
    await runMigrations(await db.initializeSqliteDb({ path: ':memory:' }));
    return { store: createInboxStore() as SyncInboxStore, getRawDb: db.getRawDb, destroySqliteDb: db.destroySqliteDb };
}

export type SyncInboxStore = ReturnType<typeof createStore>;

// Keep SQLite as the storage oracle while forcing every host call across
// an asynchronous boundary, including the atomic update callback.
export function asyncStore(store: SyncInboxStore): InboxStore {
    const adapter: InboxStore = {
        ...store,
        compareIssuer(expected, record) {
            if ((store.findIssuer(record.kind, record.id)?.payload ?? null) !== expected) return false;
            store.saveIssuer(record);
            return true;
        },
        removeIssuer(kind, id, expected) {
            if (expected === undefined || store.findIssuer(kind, id)?.payload === expected) store.removeIssuer(kind, id);
        },
    };
    return new Proxy(adapter, {
        get(target, key) {
            const method: unknown = Reflect.get(target, key);
            if (typeof method !== 'function') return method;
            return async (...args: unknown[]) => {
                await Promise.resolve();
                return Reflect.apply(method, target, args);
            };
        },
    });
}
