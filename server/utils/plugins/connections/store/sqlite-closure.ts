import { createSqlitePluginConnectionStore } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/plugin-connections/sqlite-connection-store.js';
import type { ClosureDb } from '../../../account-deletion/sqlite-guards';
import { durableStoreDatabase } from '../../../account-deletion/webhooks';
import { registerPluginConnectionStore, type PluginConnectionStore } from './registry';

const installed = new WeakMap<ClosureDb, PluginConnectionStore>();

function connectionStore(db: ClosureDb) {
    let store = installed.get(db);
    if (!store) {
        // The provider's standalone initializer sets synchronous=NORMAL.
        // The enrolled canonical writer has already proved FULL or EXTRA.
        store = createSqlitePluginConnectionStore({ database: durableStoreDatabase(db) });
        installed.set(db, store);
    }
    return store;
}

/** Replace the provider's lazy factory only for the enrolled SQLite pairing. */
export function installDurableConnectionStore(db: ClosureDb) {
    registerPluginConnectionStore({ id: 'sqlite', order: 100, create: () => connectionStore(db) });
}

export function installConnectionClosureGuards(db: ClosureDb) {
    connectionStore(db);
    db.transaction(() => {
        function guard(name: string, body: string) {
            const sql = `CREATE TRIGGER IF NOT EXISTS ${name} ${body}`;
            db.exec(sql);
            const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined;
            if (row?.sql !== sql.replace(' IF NOT EXISTS', '')) throw new Error('Plugin connection closure guard integrity failure');
        }
        // Credentials belong to a user even after they leave a workspace.
        // Never remove someone else's credentials on the basis of workspace ID.
        guard('or3_closure_erase_plugin_connections', `AFTER INSERT ON closed_users BEGIN
            DELETE FROM plugin_connection_tests WHERE connection_id IN
                (SELECT id FROM plugin_connections WHERE owner_user_id=NEW.user_id);
            DELETE FROM plugin_connections WHERE owner_user_id=NEW.user_id;
        END`);
        for (const event of ['INSERT', 'UPDATE']) {
            guard('or3_closure_plugin_connections_' + event, `BEFORE ${event} ON plugin_connections
                WHEN EXISTS (SELECT 1 FROM closed_users WHERE user_id=NEW.owner_user_id)
                  OR EXISTS (SELECT 1 FROM closed_workspaces WHERE workspace_id=NEW.workspace_id)
                BEGIN SELECT RAISE(ABORT,'OR3_ACCOUNT_CLOSED'); END`);
            guard('or3_closure_plugin_connection_tests_' + event, `BEFORE ${event} ON plugin_connection_tests
                WHEN NOT EXISTS (SELECT 1 FROM plugin_connections WHERE id=NEW.connection_id)
                BEGIN SELECT RAISE(ABORT,'OR3_ACCOUNT_CLOSED'); END`);
        }
    }).immediate();
}
