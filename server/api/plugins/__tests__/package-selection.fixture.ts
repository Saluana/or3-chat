import { vi } from 'vitest';

const { resolvePackageMock, bindCandidateOperationMock, runPluginOperationMock } = vi.hoisted(() => ({
    resolvePackageMock: vi.fn(),
    bindCandidateOperationMock: vi.fn(),
    runPluginOperationMock: vi.fn(),
}));

export const DIGEST_A = `sha256-${'a'.repeat(64)}`;
export const DIGEST_B = `sha256-${'b'.repeat(64)}`;

vi.mock('../../../admin/plugins/package-store', () => ({
    ImmutablePluginPackageStore: class {
        runPluginOperation(pluginId: string, task: () => Promise<unknown>) {
            return runPluginOperationMock(pluginId, task);
        }
    },
    PluginPackageStoreError: class extends Error {
        constructor(
            readonly code: string,
            message: string
        ) {
            super(message);
        }
    },
}));

vi.mock('../../../admin/extensions/paths', () => ({
    EXTENSIONS_BASE_DIR: '/tmp/extensions',
}));

vi.mock('../../../admin/stores/registry', () => ({
    getWorkspaceSettingsStore: () => ({}),
}));

vi.mock('../../../utils/plugins/setup/discovery', () => ({
    resolvePluginPackage: (...args: unknown[]) => resolvePackageMock(...args),
    bindCandidateOperation: (...args: unknown[]) => bindCandidateOperationMock(...args),
}));

export function selection(overrides: Record<string, unknown> = {}) {
    return {
        pluginId: 'sample.plugin',
        path: '/tmp/extensions/.store/sample.plugin/' + DIGEST_A,
        source: 'package',
        status: 'ready',
        selectedSlot: 'current',
        digest: DIGEST_A,
        manifestDigest: `sha256-${'c'.repeat(64)}`,
        pointerRevision: 1,
        stateCompatibility: null,
        issues: [],
        ...overrides,
    };
}

export function resetPackageSelection(operationId: string, selected: ReturnType<typeof selection>) {
    resolvePackageMock.mockReset().mockResolvedValue(selected);
    bindCandidateOperationMock.mockReset().mockResolvedValue({ ok: true, operationId });
    runPluginOperationMock.mockReset().mockImplementation(
        async (_pluginId: string, task: () => Promise<unknown>) => task()
    );
}

export { resolvePackageMock, bindCandidateOperationMock, runPluginOperationMock };
