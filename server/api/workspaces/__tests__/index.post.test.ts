import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    resetWorkspaceRoute,
    resolveSessionContext,
    store,
    workspaceEvent,
    workspaceSession,
} from './route-fixture';
import { resetSyncRateLimits } from '../../../utils/sync/rate-limiter';

const provisionWorkspaceDefaults = vi.hoisted(() =>
    vi.fn<typeof import('../../../workspaces/provisioning').provisionWorkspaceDefaults>()
);
vi.mock('../../../workspaces/provisioning', () => ({ provisionWorkspaceDefaults }));

const { default: handler } = await import('../index.post');
const create = (body: unknown) => handler(workspaceEvent('POST', body));

describe('POST /api/workspaces', () => {
    beforeEach(() => {
        resetWorkspaceRoute();
        provisionWorkspaceDefaults.mockReset().mockResolvedValue({ warnings: [] });
    });
    afterEach(() => {
        resetSyncRateLimits();
        vi.unstubAllEnvs();
    });

    it('rejects invalid field types and oversized bodies', async () => {
        await expect(create({ name: 123 })).rejects.toMatchObject({ statusCode: 400 });
        await expect(create({ name: 'a'.repeat(9000) })).rejects.toMatchObject({ statusCode: 413 });
        expect(store.createWorkspace).not.toHaveBeenCalled();
        expect(provisionWorkspaceDefaults).not.toHaveBeenCalled();
    });

    it('rejects missing mutation intent before resolving the session or creating a workspace', async () => {
        const event = workspaceEvent('POST', { name: 'New workspace' });
        delete event.node.req.headers['x-or3-cloud-intent'];

        await expect(handler(event)).rejects.toMatchObject({ statusCode: 403 });
        expect(resolveSessionContext).not.toHaveBeenCalled();
        expect(store.createWorkspace).not.toHaveBeenCalled();
        expect(provisionWorkspaceDefaults).not.toHaveBeenCalled();
    });

    it('limits concurrent workspace creation attempts per account before provisioning', async () => {
        vi.stubEnv('DISABLE_RATE_LIMIT', '0');
        resolveSessionContext.mockResolvedValue(workspaceSession('rapid-creator'));
        const events = Array.from({ length: 11 }, () => workspaceEvent('POST', { name: 'New workspace' }));
        const responses = await Promise.allSettled(events.map(event => handler(event)));

        expect(responses.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { statusCode: 429 } }]);
        const limited = events[responses.findIndex(r => r.status === 'rejected')]!;
        expect(Number(limited.node.res.getHeader('retry-after'))).toBeGreaterThan(0);
        expect(store.createWorkspace).toHaveBeenCalledTimes(10);
        expect(provisionWorkspaceDefaults).toHaveBeenCalledTimes(10);

        resolveSessionContext.mockResolvedValue(workspaceSession('another-creator'));
        await expect(create({ name: 'New workspace' })).resolves.toMatchObject({ id: 'ws-created' });
        expect(store.createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'another-creator' }));
    });

    it('returns 400 for missing/blank name', async () => {
        await expect(create({})).rejects.toMatchObject({ statusCode: 400 });
        await expect(create({ name: '' })).rejects.toMatchObject({ statusCode: 400 });
        await expect(create({ name: '   ' })).rejects.toMatchObject({ statusCode: 400 });
        expect(store.createWorkspace).not.toHaveBeenCalled();
    });

    it('returns 400 for overlong name and description', async () => {
        await expect(create({ name: 'a'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 });
        await expect(create({ name: 'ok', description: 'd'.repeat(1001) })).rejects.toMatchObject({ statusCode: 400 });
        expect(store.createWorkspace).not.toHaveBeenCalled();
    });

    it('trims whitespace and passes normalized payload to store', async () => {
        const event = workspaceEvent('POST', { name: '  New Workspace  ', description: '  Desc  ' });
        await expect(handler(event)).resolves.toEqual({ id: 'ws-created' });

        expect(store.createWorkspace).toHaveBeenCalledWith({
            userId: 'user-1',
            name: 'New Workspace',
            description: 'Desc',
        });
        expect(provisionWorkspaceDefaults).toHaveBeenCalledWith(
            event,
            'ws-created',
            { name: 'New Workspace', ownerUserId: 'user-1' }
        );
    });

    it('returns 401 when session user is missing', async () => {
        resolveSessionContext.mockResolvedValue(workspaceSession(null));

        await expect(create({ name: 'Valid Name' })).rejects.toMatchObject({ statusCode: 401 });
        expect(store.createWorkspace).not.toHaveBeenCalled();
        expect(provisionWorkspaceDefaults).not.toHaveBeenCalled();
    });

    it('surfaces store errors predictably', async () => {
        store.createWorkspace.mockRejectedValue(new Error('store failed'));

        await expect(create({ name: 'Valid Name' })).rejects.toThrow('store failed');
        expect(provisionWorkspaceDefaults).not.toHaveBeenCalled();
    });

    it('returns the created workspace when plugin provisioning fails', async () => {
        provisionWorkspaceDefaults.mockRejectedValue(new Error('provision failed'));

        await expect(create({ name: 'Valid Name' })).resolves.toMatchObject({
            id: 'ws-created',
            provisioningWarning: expect.stringContaining('ws-created'),
        });
        expect(store.createWorkspace).toHaveBeenCalledTimes(1);
    });
});
