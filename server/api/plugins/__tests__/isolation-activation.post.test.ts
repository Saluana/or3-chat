import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { DIGEST, expectStatus, makeEvent, request, resetRequest } from './isolation-request.fixture';
import { livePackage, resetLivePackage } from './isolation-package.fixture';
import { resolveHostActivation } from '../../../utils/plugins/isolation/activation-registry';
import { getRetainedSelectionAuthority } from '../../../utils/plugins/setup/selection-authority-registry';

/**
 * The mint route is the only way a portable bridge gets an identity. These
 * tests pin the gate: the handle is registered only for an installed, enabled,
 * usable plugin whose current package has a current approved review, and the
 * record carries the server-resolved digest and grants rather than anything the
 * caller sent.
 */

vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({ id: 'store' }),
}));

const handler = (await import('../isolation/activation.post')).default as (
    event: H3Event
) => Promise<unknown>;

describe('POST /api/plugins/isolation/activation', () => {
    it('rate limits across plugins for one user before resolving the package', async () => {
        request.session.mockResolvedValue({ authenticated: true, user: { id: 'noisy' }, workspace: { id: 'ws_1' } });
        request.body.mockResolvedValue({});
        for (let i = 0; i < 120; i++) await expectStatus(handler(makeEvent()), 400);
        await expectStatus(handler(makeEvent()), 429);
        expect(livePackage.resolve).not.toHaveBeenCalled();
    });

    beforeEach(() => {
        resetRequest({ config: { admin: { pluginModuleLoaderV2Enabled: true } } });
        resetLivePackage();
        request.body.mockResolvedValue({ pluginId: 'example.plugin' });
    });

    // Operator restrictions must deny an otherwise usable package before dispatch.
    it.each([
        { disableNonCorePlugins: true },
        { pluginRuntimeLoaderEnabled: false },
        { pluginModuleLoaderV2Enabled: false },
        { pluginModuleLoaderV2WorkspaceIds: ['other-workspace'] },
    ])('enforces operator runtime policy %j', async policy => {
        request.config.mockReturnValue({ ...request.config(), admin: { pluginModuleLoaderV2Enabled: true, ...policy } });
        await expectStatus(handler(makeEvent()), 403);
    });

    it('runs the mutation guard before reading anything else', async () => {
        request.mutation.mockImplementation(() => {
            throw Object.assign(new Error('Missing mutation intent'), { statusCode: 403 });
        });
        await expectStatus(handler(makeEvent()), 403);
        expect(request.body).not.toHaveBeenCalled();
    });

    it('reports a plan denial separately from a missing session', async () => {
        livePackage.access.mockResolvedValueOnce({
            decision: { allowed: false, reasons: ['plan-required'] },
        });
        await expect(handler(makeEvent())).rejects.toMatchObject({
            statusCode: 403, data: { reason: 'plan-required' },
        });
    });

    it('requires an authenticated workspace session', async () => {
        request.session.mockResolvedValue({
            authenticated: false,
            user: null,
            workspace: null,
        });
        request.requireSession.mockImplementation(() => {
            throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
        });
        await expectStatus(handler(makeEvent()), 401);
    });

    it('refuses an uninstalled, disabled or access-denied plugin', async () => {
        livePackage.resolve.mockResolvedValueOnce(null);
        await expectStatus(handler(makeEvent()), 404);

        livePackage.enabled.mockResolvedValueOnce([]);
        await expectStatus(handler(makeEvent()), 403);

        livePackage.access.mockResolvedValueOnce({
            decision: { allowed: false, reasons: ['role-not-allowed'] },
        });
        await expectStatus(handler(makeEvent()), 403);
    });

    it('refuses a package whose approved review is not current', async () => {
        livePackage.review.mockResolvedValue({
            requestedGrants: ['network.http'],
            approvedGrants: [],
            revision: 'g1',
            status: 'stale',
            reason: 'authority-expanded',
        });
        await expectStatus(handler(makeEvent()), 403);
        await expect(handler(makeEvent())).rejects.toMatchObject({
            data: { code: 'grant-review-unresolved' },
        });
    });

    it('mints a handle sealed to the server-resolved digest and grants', async () => {
        const response = (await handler(makeEvent())) as {
            ok: boolean;
            activation: {
                activationId: string;
                generation: number;
                pluginId: string;
                packageDigest: string | null;
                approvedGrants: readonly string[];
            };
        };

        expect(response.ok).toBe(true);
        expect(response.activation).toMatchObject({
            pluginId: 'example.plugin',
            packageDigest: DIGEST,
            approvedGrants: ['network.http'],
        });
        expect(response.activation.generation).toBeGreaterThan(0);

        // The handle resolves to a sealed record, and its live selection
        // authority was minted with it at the same server generation.
        const resolved = resolveHostActivation(response.activation.activationId);
        expect(resolved.ok).toBe(true);
        if (resolved.ok) {
            expect(resolved.record.workspaceId).toBe('ws_1');
            expect(resolved.record.userId).toBe('user_1');
            expect(resolved.record.packageDigest).toBe(DIGEST);
        }
        expect(
            getRetainedSelectionAuthority(
                { pluginId: 'example.plugin', workspaceId: 'ws_1', userId: 'user_1', packageDigest: DIGEST },
                response.activation.generation
            )
        ).not.toBeNull();
    });

});
