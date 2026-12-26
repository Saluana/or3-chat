import { describe, expect, it } from 'vitest';
import { resolveHookEmission } from '../sync-hook';

const input = {
    op: { tableName: 'threads', pk: 'row', operation: 'put' as const },
    workspaceId: 'scope', userId: 'actor', now: 100,
    applied: true, wasExisting: true,
};

describe('sync gateway hook mapping', () => {
    it('routes deletes by committed identity and leaves the source intact', () => {
        const payload = Object.freeze({ id: 'ignored', workspace_id: 'other', updated_at: 5 });
        expect(resolveHookEmission({ ...input, op: { ...input.op, operation: 'delete', payload } })).toEqual({
            hookName: 'db.threads.delete:action:soft:after',
            payload: { id: 'row', workspace_id: 'scope', user_id: 'actor', updated_at: 5, deleted: true },
        });
    });

    it('preserves the notification recipient and ignores notification deletes', () => {
        const op = { ...input.op, tableName: 'notifications', payload: { user_id: 'recipient' } };
        expect(resolveHookEmission({ ...input, op })).toEqual({
            hookName: 'notify:action:push',
            payload: { id: 'row', workspace_id: 'scope', user_id: 'recipient', updated_at: 100 },
        });
        expect(resolveHookEmission({ ...input, op: { ...op, operation: 'delete' } })).toBeNull();
    });

    it('never emits for losing writes, replayed winners or unrelated tables', () => {
        expect(resolveHookEmission({ ...input, applied: false })).toBeNull();
        expect(resolveHookEmission({ ...input, replayed: true })).toBeNull();
        expect(resolveHookEmission({ ...input, op: { ...input.op, tableName: 'kv' } })).toBeNull();
    });
});
