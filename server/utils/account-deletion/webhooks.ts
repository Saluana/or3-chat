import { createSqliteWebhookStore } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/webhooks/sqlite-webhook-store.js';
import type { ClosureDb } from './sqlite-guards';
import type { Database } from './types';

const installed = new WeakMap<ClosureDb, ReturnType<typeof createSqliteWebhookStore>>();

/** The provider's optional pragma setup resets synchronous to NORMAL.
 * The paired connection already enforces WAL and FULL durability. */
export function durableStoreDatabase(db: ClosureDb): Database {
    return {
        prepare: sql => db.prepare(sql),
        exec: sql => db.exec(sql),
        transaction: fn => db.transaction(fn),
        get inTransaction() { return db.inTransaction; },
        close() { throw new Error('Store cannot close the shared database'); },
    };
}

export function durableWebhookStore(db: ClosureDb) {
    let store = installed.get(db);
    if (!store) {
        store = createSqliteWebhookStore({ database: durableStoreDatabase(db) });
        installed.set(db, store);
    }
    return store;
}

export function installWebhookClosureGuards(db: ClosureDb) {
    // Force the provider's lazy tables into existence before enrolling any
    // user. Persistent triggers protect stale and foreign_keys=OFF writers.
    durableWebhookStore(db);
    db.transaction(() => {
        for (const [table, condition] of [
            ['webhook_registrations', "NEW.scope='user' AND EXISTS (SELECT 1 FROM closed_users WHERE user_id=NEW.user_id)"],
            ['webhook_delivery_logs', 'NOT EXISTS (SELECT 1 FROM webhook_registrations WHERE id=NEW.webhook_id)'],
            ['webhook_custom_hooks', 'NOT EXISTS (SELECT 1 FROM webhook_registrations WHERE id=NEW.webhook_id)'],
        ] as const) {
            for (const event of ['INSERT', 'UPDATE']) {
                const name = 'or3_closure_' + table + '_' + event;
                const sql = `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON ${table} WHEN ${condition}
                    BEGIN SELECT RAISE(ABORT,'OR3_ACCOUNT_CLOSED'); END`;
                db.exec(sql);
                const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined;
                if (row?.sql !== sql.replace(' IF NOT EXISTS', '')) throw new Error('Webhook closure guard integrity failure');
            }
        }
    }).immediate();
}

export function eraseClosureWebhooks(db: ClosureDb, userId: string) {
    if (!db.inTransaction || !db.prepare('SELECT 1 FROM closed_users WHERE user_id=?').get(userId)) {
        throw new Error('Webhook removal requires a fenced user');
    }
    // A user can own registrations even without a current membership.
    const owned = "SELECT id FROM webhook_registrations WHERE scope='user' AND user_id=?";
    db.prepare(`DELETE FROM webhook_delivery_logs WHERE webhook_id IN (${owned})`).run(userId);
    db.prepare(`DELETE FROM webhook_custom_hooks WHERE webhook_id IN (${owned})`).run(userId);
    db.prepare("DELETE FROM webhook_registrations WHERE scope='user' AND user_id=?").run(userId);
}
