/* @vitest-environment node */
import { describe, expect, it } from 'vitest';
import { MessagePayloadSchema } from '../../../../shared/sync/schemas';
import { buildWebhookPayload, serializeHookArgs } from '../payload';

describe('webhook payload builder', () => {
    it('builds the standard envelope', () => {
        const payload = buildWebhookPayload({
            event: 'thread.created',
            data: {
                id: 'thread-1',
                title: 'Hello',
            },
            workspaceId: 'ws-1',
            userId: 'user-1',
            scope: 'user',
        });

        expect(payload).toMatchObject({
            event: 'thread.created',
            workspace_id: 'ws-1',
            user_id: 'user-1',
            scope: 'user',
            data: {
                id: 'thread-1',
                title: 'Hello',
            },
        });
        expect(payload.event_id).toBeTruthy();
        expect(payload.timestamp).toBeTruthy();
    });

    it('generates a unique event id for each payload', () => {
        const a = buildWebhookPayload({
            event: 'thread.created',
            data: { id: 'thread-1' },
        });
        const b = buildWebhookPayload({
            event: 'thread.created',
            data: { id: 'thread-1' },
        });

        expect(a.event_id).not.toBe(b.event_id);
    });

    it('truncates message content to 4KB', () => {
        const payload = buildWebhookPayload({
            event: 'message.created',
            data: {
                id: 'msg-1',
                thread_id: 'thread-1',
                content: 'x'.repeat(5000),
            },
        });

        expect((payload.data as { content?: string }).content).toHaveLength(4096);
    });

    it('omits sensitive fields', () => {
        const payload = buildWebhookPayload({
            event: 'admin.user.created',
            data: {
                user_id: 'user-1',
                email: 'user@example.com',
                token: 'secret-token',
                signing_secret: 'nope',
            },
            scope: 'admin',
        });

        expect(payload.data).toEqual({
            user_id: 'user-1',
            email: 'user@example.com',
            role: undefined,
            workspace_id: undefined,
        });
    });

    it('serializes custom hook args defensively', () => {
        const serialized = serializeHookArgs([
            {
                ok: true,
                nested: {
                    fn: () => 'drop-me',
                },
            },
        ]);

        expect(serialized).toEqual({
            args: [
                {
                    ok: true,
                    nested: {},
                },
            ],
        });
    });

    it('reads message content from the synced data column', () => {
        const payload = buildWebhookPayload({
            event: 'message.created', scope: 'user', workspaceId: 'ws-1',
            data: MessagePayloadSchema.parse({
                id: 'msg-1', thread_id: 'thread-1', role: 'user', index: 1, order_key: 'a', deleted: false,
                created_at: 1, updated_at: 1, clock: 1, data: { content: 'Hello', reasoning_text: 'private' },
            }),
        });
        expect(payload.data).toMatchObject({ id: 'msg-1', content: 'Hello' });
        expect(JSON.stringify(payload)).not.toContain('private');
    });

    it('redacts credentials nested in custom hook arguments', () => {
        expect(serializeHookArgs([{
            api_key: 'a', signing_secret: 'b', accessToken: 'c', client_secret: 'd', Authorization: 'e',
            nested: [{ password: 'f', max_tokens: 100, label: 'kept' }],
        }])).toEqual({ args: [{ nested: [{ max_tokens: 100, label: 'kept' }] }] });
    });

    it('survives circular custom hook arguments', () => {
        const value: Record<string, unknown> = {};
        value.self = value;
        expect(serializeHookArgs([value])).toEqual({ args: [], _serialization_error: true });
    });

    it('describes admin events from the fields their emitters send', () => {
        const data = (event: string, input: unknown) => buildWebhookPayload({ event, data: input, scope: 'admin' }).data;
        expect(data('admin.plugin.installed', { id: 'p', kind: 'theme', version: '1.0.0' }))
            .toMatchObject({ plugin_id: 'p', plugin_type: 'theme', version: '1.0.0' });
        expect(data('admin.sync.error', { source: 'sync', message: 'Failed', status: 503, method: 'POST', path: '/api/sync/push' }))
            .toMatchObject({ message: 'Failed', details: { status: 503, method: 'POST', path: '/api/sync/push' } });
    });
});
