import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({ directory: '', ssr: true, body: {} as unknown, authorize: vi.fn() }));
vi.mock('h3', async (importOriginal) => ({
    ...(await importOriginal<typeof import('h3')>()),
    defineEventHandler: (handler: unknown) => handler,
    setResponseHeader: vi.fn(),
}));
vi.mock('../../../admin/api', () => ({ requireAdminApiContext: fixture.authorize }));
vi.mock('../../../admin/auth/rate-limit', () => ({ enforceGenericAdminRateLimit: vi.fn() }));
vi.mock('../../../admin/auth/data-paths', () => ({ resolveAdminDataDir: () => fixture.directory }));
vi.mock('../../../utils/security/limited-json-body', () => ({ readLimitedJsonBody: async () => fixture.body }));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => fixture.ssr }));

const read = (await import('../../admin/agents-policy.get')).default as (event: any) => Promise<any>;
const write = (await import('../../admin/agents-policy.post')).default as (event: any) => Promise<any>;
const publicPolicy = (await import('../policy.get')).default as (event: any) => Promise<any>;
const set = (experimentalAgentsEnabled: unknown) => {
    fixture.body = { experimentalAgentsEnabled };
    return write({});
};

beforeEach(async () => {
    vi.clearAllMocks();
    fixture.ssr = true;
    fixture.directory = await mkdtemp(join(tmpdir(), 'or3-agents-policy-'));
});
afterEach(() => vi.unstubAllEnvs());
afterEach(() => rm(fixture.directory, { recursive: true, force: true }));

describe('instance Agents policy', () => {
    it('is off until a super admin turns it on, and every disable bumps the generation', async () => {
        await expect(read({})).resolves.toEqual({ experimentalAgentsEnabled: false, policyGeneration: 0 });
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: false, policyGeneration: 0 });
        await set(true);
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: true, policyGeneration: 0 });
        await set(false);
        await set(true);
        await set(false);
        await expect(read({})).resolves.toEqual({ experimentalAgentsEnabled: false, policyGeneration: 2 });
        expect(fixture.authorize).toHaveBeenCalledWith({}, { superAdminOnly: true, mutation: true });
        expect(fixture.authorize).toHaveBeenCalledWith({}, { superAdminOnly: true });
    });

    it('defaults only the managed Mac instance to on and keeps saved or corrupt policy off', async () => {
        vi.stubEnv('OR3_MAC_MANAGED_LOCAL', 'true');
        await expect(read({})).resolves.toEqual({ experimentalAgentsEnabled: true, policyGeneration: 0 });
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: true, policyGeneration: 0 });
        fixture.ssr = false;
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: false });
        fixture.ssr = true;
        await set(false);
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: false, policyGeneration: 1 });
        await writeFile(join(fixture.directory, 'agents-policy.json'), '{');
        await expect(read({})).resolves.toMatchObject({ experimentalAgentsEnabled: false });
    });

    it('changes nothing for a denied caller or an unexpected body', async () => {
        await expect(set('yes')).rejects.toMatchObject({ statusCode: 400 });
        fixture.authorize.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
        await expect(set(true)).rejects.toMatchObject({ statusCode: 403 });
        await expect(read({})).resolves.toEqual({ experimentalAgentsEnabled: false, policyGeneration: 0 });
    });

    it('publishes only availability, and reads as off without SSR auth', async () => {
        await set(true);
        expect(Object.keys(await publicPolicy({})).sort()).toEqual(['connectorInstallHint', 'instanceEnabled', 'policyGeneration']);
        fixture.ssr = false;
        await expect(publicPolicy({})).resolves.toMatchObject({ instanceEnabled: false });
    });
});
