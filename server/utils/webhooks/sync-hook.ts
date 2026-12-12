import type { PendingOp } from '~~/shared/sync/types';

export type HookEmission = {
    hookName: string;
    payload: Record<string, unknown>;
};

/**
 * Pure mapping shared by the standalone sync gateways. The adapters own commit
 * ordering and deduplicate operation IDs before dispatch. Admission separately
 * restricts its input to new rows. A replay may still be the winning revision.
 */
export function resolveHookEmission(input: {
    op: Pick<PendingOp, 'tableName' | 'operation' | 'pk' | 'payload'>;
    workspaceId: string;
    now: number;
    userId?: string;
    wasExisting: boolean;
    applied: boolean;
    replayed?: boolean;
}): HookEmission | null {
    if (!input.applied || input.replayed) return null;

    const { op, workspaceId, userId, now } = input;
    const table = op.tableName === 'posts' ? 'documents' : op.tableName;
    const deleted = op.operation === 'delete';
    let hookName: string;
    if (table === 'notifications' && !deleted) {
        hookName = 'notify:action:push';
    } else if (table === 'threads' || table === 'messages' || table === 'documents') {
        const action = deleted ? 'delete:action:soft' : input.wasExisting ? 'update:action' : 'create:action';
        hookName = `db.${table}.${action}:after`;
    } else {
        return null;
    }

    // The committed operation owns the routing keys, including on deletes.
    const payload: Record<string, unknown> = {
        ...(op.payload && typeof op.payload === 'object' ? op.payload : {}),
        id: op.pk,
        workspace_id: workspaceId,
    };
    if (userId && (typeof payload.user_id !== 'string' || !payload.user_id)) payload.user_id = userId;
    if (deleted) payload.deleted = true;
    if (typeof payload.updated_at !== 'number') payload.updated_at = now;
    return { hookName, payload };
}
