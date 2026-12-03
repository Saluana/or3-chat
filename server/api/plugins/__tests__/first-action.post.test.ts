import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginGatePolicy } from '~~/shared/plugins/access-policy';
import {
    clearHostActivationsForTests,
    registerHostActivation,
} from '../../../utils/plugins/isolation/activation-registry';

const candidateMock = vi.fn();
const reviewMock = vi.fn();
const resolvePackageMock = vi.fn();
let body: Record<string, unknown> = {};
let access: PluginGatePolicy = {};
let enabled = true;
const digest = ('sha256-' + 'a'.repeat(64)) as `sha256-${string}`;
const packageRoot = resolve('official-plugins/or3-prompt-workbench');

vi.mock('#imports', () => ({
    useRuntimeConfig: () => ({ admin: { pluginModuleLoaderV2Enabled: true } }),
}));

vi.mock('h3', () => ({
    defineEventHandler: (handler: unknown) => handler,
    setResponseHeader: vi.fn(),
    createError: (options: { statusCode: number; statusMessage?: string; data?: unknown }) =>
        Object.assign(new Error(options.statusMessage ?? 'error'), options),
    readBody: async () => body,
    getRouterParam: () => 'sample.plugin',
}));

vi.mock('../../../auth/can', () => ({
    requireCan: () => undefined,
    requireSession: () => undefined,
}));

vi.mock('../../../auth/session', () => ({
    resolveSessionContext: async () => ({
        authenticated: true,
        role: 'editor',
        workspace: { id: 'ws-1' },
        user: { id: 'user-1' },
    }),
}));

vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({
        get: async (_workspace: string, key: string) =>
            key === 'plugins.enabled' ? JSON.stringify(enabled ? ['sample.plugin'] : []) : null,
    }),
}));

vi.mock('../../../admin/extensions/paths', () => ({
    EXTENSIONS_BASE_DIR: resolve('official-plugins'),
}));

vi.mock('../../../admin/extensions/extension-manager', () => ({
    listInstalledExtensions: async () => [{
        kind: 'plugin', id: 'sample.plugin', path: packageRoot, manifestVersion: 2, access,
    }],
}));

vi.mock('../../../utils/security/limited-json-body', () => ({
    readLimitedJsonBody: async () => body,
}));

vi.mock('../../../utils/plugins/connections/api-context', () => ({
    requirePluginMutation: () => undefined,
}));

vi.mock('../../../utils/plugins/connections/resolve', () => ({
    resolveConnectionService: () => ({ service: {}, durable: false }),
}));

vi.mock('../../../utils/plugins/setup/state', () => ({
    loadSetupState: async () => ({
        pluginId: 'sample.plugin',
        installed: true,
        packageDigest: `sha256-${'a'.repeat(64)}`,
        plan: { blockers: [] },
        firstAction: {
            operationId: 'documents.read',
            label: 'Read',
            contextKind: 'document',
            ready: true,
        },
    }),
}));

vi.mock('../../../utils/plugins/setup/discovery', () => ({
    resolvePluginPackage: (...args: unknown[]) => resolvePackageMock(...args),
}));

vi.mock('../../../admin/plugins/package-operation-support', () => ({
    packageGrantCandidate: (...args: unknown[]) => candidateMock(...args),
    readPackageManifest: async () => ({ manifestVersion: 2, access }),
}));

vi.mock('../../../admin/plugins/workspace-plugin-store', async importOriginal => ({
    ...await importOriginal<typeof import('../../../admin/plugins/workspace-plugin-store')>(),
    getPluginGrantReview: (...args: unknown[]) => reviewMock(...args),
}));
vi.mock('../../../auth/entitlements/registry', () => ({ resolveEntitlements: async () => [] }));

function approvedReview() {
    return {
        requestedGrants: ['documents.read', 'documents.write'],
        approvedGrants: ['documents.read', 'documents.write'],
        revision: `sha256-${'b'.repeat(64)}`,
        status: 'current' as const,
        authoritySha256: `sha256-${'c'.repeat(64)}`,
        packageDigest: `sha256-${'a'.repeat(64)}`,
    };
}

async function callRoute(): Promise<Record<string, unknown>> {
    const handler = (await import('../[pluginId]/first-action.post')).default;
    return (await handler({ context: {} } as never)) as Record<string, unknown>;
}

async function sample() {
    const handler = (await import('../[pluginId]/sample.get')).default;
    return handler({ context: {} } as never);
}

function activate(userId = 'user-1', expiresIn = 60_000, packageDigest = digest) {
    return registerHostActivation({
        pluginId: 'sample.plugin', workspaceId: 'ws-1', userId, packageDigest,
        ttlMs: expiresIn, grants: approvedReview(),
    });
}

describe('runtime sample and first-action access', () => {
    beforeEach(() => {
        clearHostActivationsForTests();
        enabled = true;
        access = {};
        activate();
        body = { documentId: 'doc-1' };
        resolvePackageMock.mockReset().mockResolvedValue({
            pluginId: 'sample.plugin',
            path: packageRoot,
            source: 'package',
            digest: `sha256-${'a'.repeat(64)}`,
        });
        candidateMock.mockReset().mockResolvedValue({
            requestedGrants: ['documents.read', 'documents.write'],
            releaseId: null,
            packageDigest: `sha256-${'a'.repeat(64)}`,
            authoritySha256: `sha256-${'c'.repeat(64)}`,
            authority: null,
        });
        reviewMock.mockReset().mockResolvedValue(approvedReview());
    });

    // Both routes expose selected package data. A manifest restriction, a
    // disabled plugin or another member's activation must not authorize a read.
    it('reads the declared sample only for an enabled and entitled plugin', async () => {
        await expect(sample()).resolves.toMatchObject({ path: 'fixtures/sample-selection.txt', content: expect.any(String) });
        enabled = false;
        await expect(sample()).rejects.toMatchObject({ statusCode: 403, data: { reason: 'plugin-disabled' } });
        enabled = true;
        access = { requiredEntitlements: ['private-package'] };
        await expect(sample()).rejects.toMatchObject({ statusCode: 403, data: { reason: 'missing-entitlement' } });
    });

    it('checks the selected package role before returning first-action readiness', async () => {
        access = { requiredWorkspaceRoles: ['owner'] };
        await expect(callRoute()).rejects.toMatchObject({ statusCode: 403, data: { reason: 'insufficient-role' } });
    });

    it('uses the caller’s live activation for this release with or without a generation', async () => {
        clearHostActivationsForTests();
        const own = activate();
        const foreign = activate('user-2');
        const expired = activate('user-1', -1);
        const replaced = activate('user-1', 60_000, `sha256-${'b'.repeat(64)}`);
        for (const record of [foreign, expired, replaced]) {
            body = { documentId: 'doc-1', generation: record.generation };
            await expect(callRoute()).resolves.toMatchObject({ status: 'pending-activation' });
        }
        body = { documentId: 'doc-1' };
        await expect(callRoute()).resolves.toMatchObject({ status: 'ready', handle: { generation: own.generation } });
    });

    it('mints a selection handle when documents.read is approved', async () => {
        const result = await callRoute();
        expect(result.status).toBe('ready');
        expect(result.handle).toMatchObject({ contextId: 'doc-1' });
    });

    it.each(['package', 'extension'])('refuses document access without approval for a selected %s', async source => {
        if (source === 'extension') {
            resolvePackageMock.mockResolvedValue({ pluginId: 'sample.plugin', path: packageRoot, source, digest: null });
        }
        reviewMock.mockResolvedValue({
            requestedGrants: ['documents.read', 'documents.write'],
            approvedGrants: [],
            revision: `sha256-${'d'.repeat(64)}`,
            status: 'unreviewed' as const,
            authoritySha256: null,
            packageDigest: null,
        });
        await expect(callRoute()).rejects.toMatchObject({
            statusCode: 403,
            data: { code: 'documents-grant-required' },
        });
    });

    it('does not gate a package that does not request documents.read', async () => {
        candidateMock.mockResolvedValue({
            requestedGrants: ['settings.read', 'settings.write'],
            releaseId: null,
            packageDigest: `sha256-${'a'.repeat(64)}`,
            authoritySha256: `sha256-${'c'.repeat(64)}`,
            authority: null,
        });
        reviewMock.mockResolvedValue({
            requestedGrants: ['settings.read', 'settings.write'],
            approvedGrants: [],
            revision: `sha256-${'d'.repeat(64)}`,
            status: 'unreviewed' as const,
            authoritySha256: null,
            packageDigest: null,
        });
        const result = await callRoute();
        expect(result.status).toBe('ready');
        expect(reviewMock).not.toHaveBeenCalled();
    });
});
