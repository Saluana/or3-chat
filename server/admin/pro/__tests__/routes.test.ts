import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type H3Event } from 'h3';
import { connectionRoute, withProLink } from '../route-support';
import { createProStore, digest } from '../store';

const mocks = vi.hoisted(() => ({
    auth: vi.fn(),
    config: vi.fn(),
    body: vi.fn(),
    header: vi.fn(),
    status: vi.fn(),
}));
vi.mock('../../api', () => ({ requireAdminApiContext: mocks.auth }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({}) }));
vi.mock('../../library/config', () => ({ resolveLibraryLinkConfig: mocks.config }));
vi.mock('../../../utils/security/limited-json-body', () => ({ readLimitedJsonBody: mocks.body }));
vi.mock('h3', async (importOriginal) => ({
    ...(await importOriginal<typeof import('h3')>()),
    setResponseHeader: mocks.header,
    setResponseStatus: mocks.status,
}));

const event = { path: '/api/admin/pro', method: 'GET' } as H3Event;
const config = {
    registryOrigin: 'https://registry.example',
    instanceId: 'fixture',
    secret: 'server only',
    directory: '',
};
beforeEach(async () => {
    vi.clearAllMocks();
    config.directory = await mkdtemp(join(tmpdir(), 'pro-route-'));
    vi.stubEnv('OR3_ADMIN_DATA_DIR', config.directory);
    vi.stubEnv('OR3_MARKETPLACE_REGISTRY_ORIGIN', config.registryOrigin);
    mocks.config.mockResolvedValue(config);
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(config.directory, { recursive: true, force: true });
});
describe('deployment authorization and local wire contract', () => {
    it.each(['connect', 'poll', 'disconnect', 'status'] as const)(
        'guards %s before parsing or resolving credentials',
        async (action) => {
            mocks.auth.mockRejectedValueOnce(Error('Forbidden'));
            await expect(connectionRoute(event, action)).rejects.toThrow('Forbidden');
            expect(mocks.header).toHaveBeenCalledWith(event, 'Cache-Control', 'private, no-store');
            expect(mocks.auth).toHaveBeenCalledWith(event, {
                ownerOnly: true,
                superAdminOnly: true,
                mutation: action !== 'status',
            });
            expect(mocks.body).not.toHaveBeenCalled();
            expect(mocks.config).not.toHaveBeenCalled();
        }
    );
    it('returns setup state without disclosing server configuration', async () => {
        mocks.config.mockResolvedValueOnce({ ...config, secret: undefined });
        expect(await connectionRoute(event, 'status')).toEqual({ state: 'unconfigured' });
        vi.stubEnv('OR3_MARKETPLACE_REGISTRY_ORIGIN', 'https://user:secret@registry.example');
        expect(await connectionRoute(event, 'status')).toEqual({ state: 'unconfigured' });
    });
    it('refuses browser-supplied identifiers, origins and secrets', async () => {
        for (const body of [
            {
                role: 'production',
                label: 'A',
                replace: false,
                revision: digest(''),
                origin: 'https://other.example',
            },
            { secret: 'test' },
            { siteId: 'site' },
        ]) {
            mocks.body.mockResolvedValueOnce(body);
            expect(await connectionRoute(event, 'connect')).toMatchObject({
                error: { code: 'pro-invalid-input' },
            });
            expect(mocks.status).toHaveBeenCalledWith(event, 400);
            expect(mocks.body).toHaveBeenCalledWith(event, 2048);
        }
    });
    it('authorizes the server helper, denies missing links and fences in-flight changes', async () => {
        const identity = {
            siteId: 'site_' + 'a'.repeat(32),
            role: 'production' as const,
            label: 'Team',
            linkExpiresAt: '2030-04-01T00:00:00.000Z',
        };
        const operation = vi.fn();
        expect(await withProLink(event, operation)).toMatchObject({
            failure: { code: 'pro-link-invalid' },
        });
        expect(operation).not.toHaveBeenCalled();
        const store = createProStore(config);
        const prior = await store.write(digest(''), {
            active: { link: identity, token: 'pro_' + 'a'.repeat(64) },
        });
        const result = await withProLink({ ...event, method: 'POST' } as H3Event, async (host) => {
            expect(host.link).toEqual(identity);
            await store.write(prior.revision, {});
            return { ok: true, value: 'protected' };
        });
        expect(result).toMatchObject({ failure: { code: 'pro-link-changed' } });
        expect(mocks.auth).toHaveBeenLastCalledWith(expect.anything(), {
            ownerOnly: true,
            superAdminOnly: true,
            mutation: true,
        });
    });
});
