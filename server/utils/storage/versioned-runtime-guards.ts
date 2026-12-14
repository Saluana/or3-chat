import {
    generationHashSql, generationReferencesSql, validGenerationReferencesSql,
} from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/storage-generation-guards.js';
import type { SqliteRawDatabase } from '~~/node_modules/or3-provider-sqlite/dist/runtime/server/db/kysely.js';
import type { SyncGatewayAdapter } from '../../sync/gateway/types';

/**
 * The provider's durable guards fence enrolled hashes. In generation mode
 * unknown hashes must also be fenced *before* their first reservation, or a
 * legacy client can strand a new upload by publishing a reference first.
 * These connection-local guards run in the canonical writer transaction,
 * including background writes. They do not modify provider migrations.
 */
export function installVersionedWriteGuards(db: Pick<SqliteRawDatabase, 'exec'>) {
    const statements: string[] = [];
    const names: string[] = [];
    function guard(table: string, condition: string) {
        for (const event of ['INSERT', 'UPDATE']) {
            const name = `or3_versioned_${table}_${event.toLowerCase()}`;
            names.push(name);
            statements.push(`CREATE TEMP TRIGGER ${name} BEFORE ${event} ON main.${table}
                WHEN NEW.deleted = 0 AND (${condition})
                BEGIN SELECT RAISE(ABORT, 'OR3_UNBOUND_FILE:' || coalesce(NEW.op_id, '')); END;`);
        }
    }

    // A live legacy row may retain its existing binding. Never let a client
    // choose a new legacy object, rebind a hash, or alias a managed object.
    guard('s_file_meta', `NOT EXISTS (
        SELECT 1 FROM storage_object_heads h
        JOIN storage_object_generations g ON g.generation_id = h.generation_id
        JOIN storage_generation_uploads u ON u.generation_id = g.generation_id AND u.purpose = 'upload'
        WHERE h.workspace_id = NEW.workspace_id AND h.hash = ${generationHashSql('NEW.id')}
            AND u.mime_type = json_extract(NEW.data_json, '$.mime_type')
            AND json_type(NEW.data_json, '$.mimeType') IS NULL
            AND g.storage_provider_id = 's3' AND g.state = 'verified'
            AND json_extract(NEW.data_json, '$.storage_provider_id') = 's3'
            AND json_type(NEW.data_json, '$.storageProviderId') IS NULL
            AND g.storage_id = json_extract(NEW.data_json, '$.storage_id')
            AND g.size_bytes = json_extract(NEW.data_json, '$.size_bytes')
    ) AND NOT EXISTS (
        SELECT 1 FROM s_file_meta m WHERE m.workspace_id = NEW.workspace_id AND m.id = NEW.id
            AND m.deleted = 0 AND json_type(m.data_json, '$.storage_id') = 'text'
            AND length(trim(json_extract(m.data_json, '$.storage_id'))) > 0
            AND json_extract(m.data_json, '$.storage_id') = json_extract(NEW.data_json, '$.storage_id')
            AND json_extract(m.data_json, '$.storage_provider_id') IS json_extract(NEW.data_json, '$.storage_provider_id')
            AND json_extract(m.data_json, '$.size_bytes') IS json_extract(NEW.data_json, '$.size_bytes')
            AND json_type(NEW.data_json, '$.storageId') IS NULL
            AND json_type(NEW.data_json, '$.storageProviderId') IS NULL
            AND NOT EXISTS (SELECT 1 FROM storage_object_heads h WHERE h.workspace_id = NEW.workspace_id
                AND h.hash = ${generationHashSql('NEW.id')})
    )`);

    // The provider further requires a live row or a published reservation
    // backed by a matching quota hold for any reference to a managed head.
    for (const table of ['s_posts', 's_messages']) {
        guard(table, `CASE WHEN ${validGenerationReferencesSql('NEW.data_json')} = 0 THEN 1 ELSE
            EXISTS (SELECT 1 FROM json_each(${generationReferencesSql('NEW.data_json')}) edge
                WHERE NOT EXISTS (SELECT 1 FROM storage_object_heads h
                    WHERE h.workspace_id = NEW.workspace_id AND h.hash = ${generationHashSql('edge.value')})
                AND NOT EXISTS (SELECT 1 FROM s_file_meta m WHERE m.workspace_id = NEW.workspace_id
                    AND ${generationHashSql('m.id')} = ${generationHashSql('edge.value')} AND m.deleted = 0
                    AND json_type(m.data_json, '$.storage_id') = 'text'
                    AND length(trim(json_extract(m.data_json, '$.storage_id'))) > 0))
            END`);
    }
    db.exec(statements.join('\n'));
    return () => db.exec(names.map(name => `DROP TRIGGER temp.${name};`).join('\n'));
}

const bindingErrors = /^(OR3_UNBOUND_FILE:.*|STORAGE_UPLOAD_(PENDING_METADATA|RESTORE_RESERVATION_REQUIRED|PENDING_REFERENCE|UNKNOWN_REFERENCES)|STORAGE_GENERATION_(CLAIMED|METADATA_MISMATCH|UNKNOWN_REFERENCES|INVALID_METADATA|AMBIGUOUS_METADATA))$/;

/**
 * A trigger abort rolls the whole provider transaction back, including its
 * receipts. Retry without the offending UUID, retaining original order and
 * duplicate groups. Bound work on batches from older, unready clients.
 */
export function guardedPush(adapter: SyncGatewayAdapter, getDb: () => Pick<SqliteRawDatabase, 'prepare'>): SyncGatewayAdapter['push'] {
    return async (event, input) => {
        const held = new Map<string, string>();
        for (let attempt = 0; ; attempt++) {
            const ops = input.ops.filter(op => !held.has(op.stamp.opId));
            try {
                const result = await adapter.push(event, held.size ? { ...input, ops } : input);
                if (!held.size) return result;
                let index = 0;
                return {
                    ...result,
                    results: input.ops.map(({ stamp: { opId } }) => held.has(opId) ? {
                        opId, success: false, errorCode: 'CONFLICT' as const, error: held.get(opId)!,
                    } : result.results[index++]!),
                };
            } catch (error) {
                if (!(error instanceof Error) || !bindingErrors.test(error.message) || attempt > 3) throw error;
                const db = getDb();
                const replay = db.prepare('SELECT 1 FROM change_log WHERE workspace_id = ? AND op_id = ?');
                const obsolete = db.prepare(`SELECT 1 FROM storage_generation_uploads u
                    LEFT JOIN storage_object_heads h ON h.workspace_id = u.workspace_id AND h.hash = u.hash
                    LEFT JOIN storage_object_generations g ON g.generation_id = h.generation_id
                    WHERE u.workspace_id = ? AND u.hash = ? AND u.storage_id = ? AND u.purpose = 'upload'
                        AND (u.state IN ('abandoned', 'abandon_claimed') OR
                            (u.state = 'materialized' AND (g.state IS NOT 'verified' OR g.generation_id IS NOT u.generation_id)))`);
                // Provider-native errors can lack a UUID. For these or repeated
                // failures defer the attachment group and commit unrelated edits.
                const failedId = attempt < 3 && error.message.startsWith('OR3_UNBOUND_FILE:')
                    ? error.message.slice('OR3_UNBOUND_FILE:'.length) : null;
                const before = held.size;
                for (const op of ops) {
                    if (op.operation !== 'put' || (failedId && op.stamp.opId !== failedId)) continue;
                    const row = op.payload as Record<string, unknown> | undefined;
                    if (op.tableName !== 'file_meta' && !(
                        (op.tableName === 'posts' || op.tableName === 'messages') &&
                        (failedId || row?.file_hashes != null || row?.fileHashes != null)
                    )) continue;
                    const workspace = input.scope.workspaceId;
                    if (replay.get(workspace, op.stamp.opId)) continue;
                    // Only quarantine a retired immutable identity. An active
                    // reservation may still complete on a later retry.
                    const retired = op.tableName === 'file_meta' && typeof row?.storage_id === 'string' &&
                        obsolete.get(workspace, op.pk.toLowerCase().replace(/^sha256:/, ''), row.storage_id);
                    held.set(op.stamp.opId, retired ? 'STORAGE_GENERATION_STALE' :
                        'File upload or restore must be verified before publication.');
                }
                if (held.size === before) throw error;
            }
        }
    };
}
