import { beforeEach, describe, expect, it } from 'vitest';
import type { H3Event } from 'h3';
import { activate, request, makeEvent, resetRequest } from './isolation-request.fixture';
import { resolveHostActivation } from '../../../utils/plugins/isolation/activation-registry';

/**
 * Teardown tests for the portable activation endpoint.
 *
 * DELETE revokes the caller's own handle. The workspace may already have
 * changed (teardown after a switch revokes the previous workspace's handle
 * from the new one), but another user's handle is never revocable here.
 */

const handler = (await import('../isolation/activation.delete')).default as (
    event: H3Event
) => Promise<unknown>;

describe('DELETE /api/plugins/isolation/activation', () => {
    beforeEach(() => resetRequest());

    it('revokes the caller own handle from another workspace after a switch', async () => {
        const record = activate({ packageDigest: null });
        // The session already moved on; the stale handle still belongs to
        // this user, so teardown must succeed rather than strand it.
        request.session.mockResolvedValue({
            authenticated: true,
            user: { id: 'user_1' },
            workspace: { id: 'ws_2' },
        });
        request.body.mockResolvedValue({ activationId: record.activationId });

        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            alreadyRevoked: false,
        });
        expect(resolveHostActivation(record.activationId)).toMatchObject({
            ok: false,
            code: 'activation-revoked',
        });
    });

    it('refuses another user handle', async () => {
        const record = activate({ userId: 'user_2', packageDigest: null });
        request.body.mockResolvedValue({ activationId: record.activationId });

        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 403,
            data: { code: 'activation-session-mismatch' },
        });
        expect(resolveHostActivation(record.activationId).ok).toBe(true);
    });

    it('is idempotent for unknown and already-revoked handles', async () => {
        request.body.mockResolvedValue({ activationId: 'act_forged' });
        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            alreadyRevoked: true,
            code: 'activation-unknown',
        });

        const record = activate({ packageDigest: null });
        request.body.mockResolvedValue({ activationId: record.activationId });
        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            alreadyRevoked: false,
        });
        await expect(handler(makeEvent())).resolves.toMatchObject({
            ok: true,
            alreadyRevoked: true,
        });
    });
});
