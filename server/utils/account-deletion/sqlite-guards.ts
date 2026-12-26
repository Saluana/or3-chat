import type { SqliteRawDatabase } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';

export type ClosureDb = Pick<SqliteRawDatabase, 'prepare' | 'exec' | 'inTransaction' | 'transaction'>;
export const contentTables = [
    's_threads', 's_posts', 's_messages', 's_projects', 's_kv', 's_file_meta', 's_notifications',
    'change_log', 'device_cursors', 'tombstones', 'sync_snapshots', 'sync_unavailable_records',
    'sync_observations', 'server_version_counter', 'background_generation_receipts',
    'admin_workspace_settings', 'auth_invites', 'signup_invites',
];

const workspace = (column: string) => `EXISTS (SELECT 1 FROM closed_workspaces WHERE workspace_id=${column})`;
const user = (column: string) => `EXISTS (SELECT 1 FROM closed_users WHERE user_id=${column})`;
const byWorkspace = workspace('NEW.workspace_id');
const byUser = user('NEW.user_id');

function guards() {
    const statements = new Map<string, string>();
    function deny(table: string, condition: string, events = ['INSERT', 'UPDATE']) {
        for (const event of events) {
            const name = `or3_closure_${table}_${event}`;
            statements.set(name, `CREATE TRIGGER IF NOT EXISTS ${name}
                BEFORE ${event} ON ${table} WHEN ${condition}
                BEGIN SELECT RAISE(ABORT,'OR3_ACCOUNT_CLOSED'); END`);
        }
    }
    for (const table of contentTables) {
        const account = table === 'sync_observations' || table === 'signup_invites' ? byUser
            : table === 'device_cursors' ? user('NEW.owner_user_id')
            : table === 'auth_invites' ? user('NEW.invited_by_user_id') + ' OR ' + user('NEW.accepted_user_id')
            : '0';
        deny(table, byWorkspace + ' OR ' + account);
    }
    deny('users', user('NEW.id') + ' OR ' + workspace('NEW.active_workspace_id'));
    deny('auth_accounts', byUser + ` OR EXISTS (SELECT 1 FROM closed_users
        WHERE identity_digest=or3_closed_identity(NEW.provider,NEW.provider_user_id))`);
    deny('workspace_members', byWorkspace + ' OR ' + byUser);
    // Leave shared spaces editable for their remaining members and allow a later transfer.
    deny('workspaces', workspace('NEW.id') + ' OR ' + user('NEW.owner_user_id'), ['INSERT']);
    deny('workspaces', workspace('NEW.id') + ' OR ' + workspace('OLD.id') +
        ' OR (NEW.owner_user_id IS NOT OLD.owner_user_id AND ' + user('NEW.owner_user_id') + ')', ['UPDATE']);
    deny('admin_users', byUser);
    deny('background_admission_cancels', byUser);
    deny('background_jobs', byUser + ' OR ' + workspace("json_extract(NEW.execution_json,'$.workspaceId')"));
    deny('connect_device_authorizations', user('NEW.approved_user_id') + ' OR ' + workspace('NEW.approved_workspace_id'));
    deny('connect_environments', byUser + ' OR ' + byWorkspace, ['INSERT']);
    deny('connect_environments', `(${byUser} OR ${byWorkspace} OR ${user('OLD.user_id')} OR ${workspace('OLD.workspace_id')})
        AND (NEW.status NOT IN ('revoking','revoked') OR NEW.user_id IS NOT OLD.user_id
            OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.id IS NOT OLD.id
            OR NEW.access_credential_ciphertext<>'' OR NEW.tunnel_secret_ciphertext IS NOT NULL)`, ['UPDATE']);

    // Keep the provider's immutable accounting and allow its claim and retirement transitions.
    deny('upload_intents', byWorkspace, ['INSERT']);
    deny('upload_intents', `(${byWorkspace} OR ${workspace('OLD.workspace_id')}) AND
        (NEW.status NOT IN ('cancelled','expired') OR NEW.workspace_id IS NOT OLD.workspace_id)`, ['UPDATE']);
    deny('storage_generation_uploads', byWorkspace + ' OR ' + byUser, ['INSERT']);
    deny('storage_generation_uploads', `${byWorkspace} AND NEW.state IN ('published_pending_metadata','materialized')`, ['UPDATE']);
    deny('storage_object_generations', byWorkspace, ['INSERT']);
    // Read setup and publication keys exactly. SQL LIKE is unsafe for IDs containing underscores.
    deny('workspace_template_records', `EXISTS (SELECT 1 FROM closed_users c WHERE
            NEW.key IN ('pending:'||c.user_id,'signup:'||c.user_id) OR
            instr(NEW.key,'use:'||c.user_id||':')=1 OR instr(NEW.key,'seed:use:'||c.user_id||':')=1
            OR instr(NEW.key,'lease:use:'||c.user_id||':')=1)
        OR EXISTS (SELECT 1 FROM closed_workspaces c WHERE
            NEW.key IN ('pub:'||c.workspace_id,'page:'||c.workspace_id,'setup:'||c.workspace_id,
                'block:'||c.workspace_id,'views:'||c.workspace_id,'starts:'||c.workspace_id,
                'created:'||c.workspace_id,'signups:'||c.workspace_id,'default-setup:'||c.workspace_id)
            OR (substr(NEW.key,1,5)='slug:' AND NEW.value=c.workspace_id))
        OR CASE WHEN substr(NEW.key,1,4)='pub:' THEN EXISTS (SELECT 1 FROM json_each(NEW.value,'$.media') m
            JOIN closed_template_media t ON t.id=json_extract(m.value,'$.id')) ELSE 0 END`);
    return statements;
}

/** Persistent triggers also protect previously opened connections. With no
 * registered digest function SQLite refuses account writes rather than
 * silently bypassing an identity fence on a stale process. */
export function bindClosureTriggers(db: ClosureDb, identityDigest: (providerId: string, providerUserId: string) => string) {
    const native = db as ClosureDb & {
        function(name: string, options: { deterministic: boolean }, callback: typeof identityDigest): unknown;
    };
    native.function('or3_closed_identity', { deterministic: true }, identityDigest);
    db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS closed_users (
            user_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, revision TEXT NOT NULL,
            identity_digest TEXT NOT NULL UNIQUE, scope_digest TEXT NOT NULL,
            finalized INTEGER NOT NULL DEFAULT 0 CHECK(finalized IN (0,1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS closed_workspaces (
            workspace_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES closed_users(user_id),
            request_id TEXT NOT NULL REFERENCES closed_users(request_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS closed_workspace_request ON closed_workspaces(request_id);
        CREATE TABLE IF NOT EXISTS closed_template_media (
            id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES closed_workspaces(workspace_id),
            hash TEXT NOT NULL, mime TEXT NOT NULL, size_bytes INTEGER NOT NULL
        ) STRICT;`);
        for (const [name, sql] of guards()) {
            db.exec(sql);
            const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined;
            if (row?.sql !== sql.replace(' IF NOT EXISTS', '')) throw new Error('Account deletion guard integrity failure');
        }
    }).immediate();
}
