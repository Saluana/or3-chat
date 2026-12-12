import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { proGuidance } from '../guidance';
import { createProStore, digest } from '../store';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mocks = vi.hoisted(() => ({
    auth: vi.fn(),
    config: vi.fn(),
    query: vi.fn(),
    fetch: vi.fn(),
    header: vi.fn(),
}));
vi.mock('../../api', () => ({ requireAdminApiContext: mocks.auth }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({}) }));
vi.mock('../../library/config', () => ({ resolveLibraryLinkConfig: mocks.config }));
vi.mock('h3', async (original) => ({
    ...(await original<typeof import('h3')>()),
    getQuery: mocks.query,
    setResponseHeader: mocks.header,
    setResponseStatus: vi.fn(),
}));

const config = {
    registryOrigin: 'https://registry.example',
    instanceId: 'fixture',
    secret: 'test',
    directory: '',
};
const event = { method: 'GET', path: '/api/admin/pro/guidance' } as H3Event;
const token = 'pro_' + 'a'.repeat(64);
const link = {
    label: 'Team',
    siteId: 'site_' + 'b'.repeat(32),
    role: 'production' as const,
    linkExpiresAt: '2031-01-01T00:00:00Z',
};
const status = {
    ...link,
    purchase: { state: 'owned', support: 'ended', includedBefore: '2029-01-01T00:00:00Z' },
};
const item = {
    pluginId: 'or3.notes',
    releaseId: 'rel_1',
    version: '1.0.0',
    publishedAt: '2030-01-01T00:00:00Z',
    firstPublishedAt: null,
    acquisitionId: null,
    state: 'outside-window',
    blockReason: null,
    access: { free: true, individual: false, plusIncluded: false },
};
const page = { status, items: [item], nextCursor: null };
beforeEach(async () => {
    vi.resetAllMocks();
    config.directory = await mkdtemp(join(tmpdir(), 'pro-guidance-'));
    vi.stubEnv('OR3_ADMIN_DATA_DIR', config.directory);
    vi.stubEnv('OR3_MARKETPLACE_REGISTRY_ORIGIN', config.registryOrigin);
    vi.stubGlobal('fetch', mocks.fetch);
    mocks.config.mockResolvedValue(config);
    mocks.query.mockReturnValue({ limit: '20', cursor: 'next' });
    await createProStore(config).write(digest(''), { active: { link, token } });
});
afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(config.directory, { recursive: true, force: true });
});
describe('Pro guidance', () => {
    it('requires owner and super admin before reading selectors or credentials', async () => {
        mocks.auth.mockRejectedValueOnce(Error('Forbidden'));
        await expect(proGuidance(event)).rejects.toThrow('Forbidden');
        expect(mocks.auth).toHaveBeenCalledWith(event, {
            ownerOnly: true,
            superAdminOnly: true,
            mutation: false,
        });
        expect(mocks.header).toHaveBeenCalledWith(event, 'Cache-Control', 'private, no-store');
        expect(mocks.config).not.toHaveBeenCalled();
    });
    it('sends only pagination and authenticates server-side', async () => {
        mocks.fetch.mockResolvedValueOnce(Response.json(page));
        const result = await proGuidance(event);
        expect(result).toMatchObject({ ...page, linkRevision: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(JSON.stringify(result)).not.toContain(token);
        expect(mocks.fetch).toHaveBeenCalledWith(
            config.registryOrigin + '/api/v1/pro/host/guidance?cursor=next&limit=20',
            expect.objectContaining({
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                headers: expect.objectContaining({ authorization: 'Bearer ' + token }),
            })
        );
    });
    it.each([{ siteId: link.siteId }, { limit: '51' }, { cursor: ['a', 'b'] }, { cursor: token }])(
        'refuses invalid selectors %o',
        async (input) => {
            mocks.query.mockReturnValue(input);
            expect(await proGuidance(event)).toMatchObject({ error: { code: 'pro-invalid-input' } });
            expect(mocks.fetch).not.toHaveBeenCalled();
        }
    );
    it('rejects a different site and malformed, inconsistent or oversized responses', async () => {
        mocks.fetch.mockResolvedValueOnce(
            Response.json({ ...page, status: { ...status, role: 'staging' } })
        );
        expect(await proGuidance(event)).toMatchObject({ error: { code: 'pro-link-changed' } });
        for (const body of [
            { ...page, token },
            { ...page, items: [{ ...item, state: 'blocked' }] },
            { ...page, items: [{ ...item, access: { ...item.access, token } }] },
            'x'.repeat(65537),
        ]) {
            mocks.fetch.mockResolvedValueOnce(Response.json(body));
            expect(await proGuidance(event)).toMatchObject({ error: { code: 'pro-invalid-response' } });
        }
    });
});
