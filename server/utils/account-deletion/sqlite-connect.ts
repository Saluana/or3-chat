import { getConnectServerConfig } from '../../connect/config';
import { revokeConnectEnvironment } from '../../connect/revocation';
import { assertClosureFenced, type ClosurePrincipal, type ClosureScope } from './sqlite';
import type { ClosureDb } from './sqlite-guards';

/** The normal Connect lifecycle authenticates relay metadata and holds a
 * renewable lease. Keep the row until it confirms external resource removal. */
export async function revokeClosureConnections(
    db: ClosureDb, principal: ClosurePrincipal, scope: ClosureScope, requestId: string,
): Promise<boolean> {
    assertClosureFenced(db, principal, scope, requestId);
    const pending = db.prepare(`SELECT id,workspace_id,status FROM connect_environments
        WHERE user_id=? AND (status<>'revoked' OR tunnel_id<>'' OR dns_record_id<>''
            OR access_credential_ciphertext<>'' OR tunnel_secret_ciphertext IS NOT NULL)
        ORDER BY lifecycle_next_attempt_at,id LIMIT 10`);
    const rows = pending.all(principal.userId) as Array<{ id: string; workspace_id: string; status: string }>;
    if (!rows.length) return true;
    const config = getConnectServerConfig();
    if (config.provider !== 'sqlite') throw new Error('Connect revocation requires the enrolled SQLite store.');
    for (const row of rows) {
        assertClosureFenced(db, principal, scope, requestId);
        if (row.status !== 'revoking') throw new Error('Connect revocation requires review.');
        const result = await revokeConnectEnvironment(row.id, {
            userId: principal.userId, workspaceId: row.workspace_id,
        }, config.encryptionKey);
        if (result !== 'revoked') return false;
    }
    assertClosureFenced(db, principal, scope, requestId);
    return !pending.get(principal.userId);
}
