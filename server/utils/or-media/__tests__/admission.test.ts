import { beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { images } from '~~/shared/or-media/__tests__/fixtures';
import { videos } from '~~/shared/or-media/__tests__/fixtures';
import { admitMedia, mediaCredential, supportsBackgroundMedia } from '../admission';

const state = vi.hoisted(() => ({
    key: 'personal-test-key', source: 'personal', jobs: 'sqlite', workspaceItems: 'v1',
}));
const warm = vi.hoisted(() => vi.fn(async () => []));
vi.mock('~~/shared/or-media/catalog', async load => ({ ...await load<object>(), publicCatalog: warm }));
vi.mock('../packages', () => ({ selectedMedia: async (_event: unknown, _workspace: string, kind?: string) => {
    const { fixtures } = await import('~~/shared/or-media/__tests__/fixtures');
    return fixtures.filter(b => !kind || b.kind === kind).map(({ build: _build, ...binding }) =>
        ({ ...binding, identity: binding.kind + 's@1' }));
} }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ openrouterBaseUrl: 'https://router.example' }) }));
vi.mock('../../storage/is-storage-enabled', () => ({ isStorageEnabled: () => true }));
vi.mock('../../sync/is-sync-enabled', () => ({ isSyncEnabled: () => true }));
vi.mock('../../background-jobs/store', () => ({
    getJobProvider: async () => ({ name: state.jobs, claimJob: vi.fn(), claimNextJob: vi.fn(),
        renewJobLease: vi.fn(), updateJobExecution: vi.fn(), saveTerminalSnapshot: vi.fn(), setHistoryPhase: vi.fn(),
        getPendingHistoryJobs: vi.fn(), claimClientToolCall: vi.fn(), settleClientToolCall: vi.fn() }),
    getBackgroundJobEncryptionKey: () => 'long-encryption-key-exclusively-for-testing',
}));
vi.mock('../../../secrets/openrouter', () => ({ resolveOpenRouterCredential: async () => ({ apiKey: state.key, source: state.source }) }));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({
    capabilities: { workspaceItems: state.workspaceItems, canonicalChatHistory: 'v1', backgroundGenerationHistory: 'v1' },
    getHistoryIncarnation: async () => 'current', queryCanonicalStorage: vi.fn(), snapshot: vi.fn(), readChatHistory: vi.fn(),
    readChatToolResult: vi.fn(), retainChatToolResult: vi.fn(), admitChatGeneration: vi.fn(), finalizeChatGeneration: vi.fn(), push: vi.fn(),
}) }));
vi.mock('../../../storage/gateway/registry', () => ({ getActiveStorageGatewayAdapter: () => ({
    id: 'fs', commit: vi.fn(), presignUpload: vi.fn(), readChatAttachment: vi.fn(),
}) }));
const event = {} as H3Event;
const session = { authenticated: true, user: { id: 'alice' }, provider: 'auth', providerUserId: 'external',
    workspace: { id: 'space', name: 'Workspace' }, role: 'owner' as const };
const tools = [images, videos].map(plugin => ({ type: 'function', function: plugin.tool }));
const choices = { image: images.defaultModel, video: videos.defaultModel };
beforeEach(() => {
    Object.assign(state, { source: 'personal', key: 'personal-test-key', jobs: 'sqlite', workspaceItems: 'v1' });
});

it('automatically enables media with persistent jobs and the Files protocol', async () => {
    expect(await supportsBackgroundMedia()).toBe(true);
    state.jobs = 'memory';
    expect(await supportsBackgroundMedia()).toBe(false);
    state.jobs = 'sqlite'; state.workspaceItems = '';
    expect(await supportsBackgroundMedia()).toBe(false);
});

it('binds the credential and its billing source without storing a raw key', async () => {
    const admitted = await admitMedia(event, session, tools, choices);
    expect(warm).toHaveBeenCalledWith('image', 'https://router.example');
    expect(warm).toHaveBeenCalledWith('video', 'https://router.example');
    expect(JSON.stringify(admitted)).not.toContain(state.key);
    expect(admitted.credential).toEqual((await mediaCredential(event, session)).credential);
    state.source = 'server';
    expect(admitted.credential).not.toEqual((await mediaCredential(event, session)).credential);
    state.source = 'personal'; state.key = 'rotated';
    expect(admitted.credential).not.toEqual((await mediaCredential(event, session)).credential);
});

it('rejects a lookalike definition and request-supplied billing metadata', async () => {
    await expect(admitMedia(event, session, [{ type: 'function', function: { name: images.tool.name } }], choices))
        .rejects.toMatchObject({ statusCode: 409 });
    await expect(admitMedia(event, session, tools, { ...choices, credential: 'fake' }))
        .rejects.toMatchObject({ statusCode: 409 });
});

it('admits text turns without binding missing OpenRouter credentials', async () => {
    state.key = '';
    await expect(admitMedia(event, session, tools, choices)).resolves.toMatchObject({ credential: null });
    await expect(mediaCredential(event, session)).rejects.toMatchObject({ statusCode: 401 });
});
