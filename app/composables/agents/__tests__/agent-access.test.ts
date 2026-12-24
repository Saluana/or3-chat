import { afterEach, expect, it, vi } from 'vitest';
import { refreshAgentPolicy, resetAgentPolicyCache, useAgentAccess } from '../useAgentAccess';
import { createAgentSession, setAgentSession } from '../useAgentSession';
import { setLinkedSupport, useLinkedConnection, type LinkedState, type LinkedSupport } from '../linkedTransport';
import { fakeConnector, THREAD } from './fake-connector';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));
vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({ settings: { value: { experimentalAgents: true } } }),
}));

afterEach(() => {
    vi.unstubAllGlobals();
    resetAgentPolicyCache();
    setAgentSession(null);
    setLinkedSupport(undefined);
});

it('blocks hosted access while policy is unknown and only drops drafts on a confirmed disable', async () => {
    const connector = fakeConnector();
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const draft = { text: 'Keep this', attachments: [{ url: 'blob:test' }], largeTexts: [] };
    session.setDraft(THREAD, draft);
    const policy = { instanceEnabled: true, policyGeneration: 1, connectorInstallHint: '' };
    const fetcher = vi.fn().mockResolvedValueOnce(policy)
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(policy)
        .mockResolvedValueOnce({ ...policy, instanceEnabled: false, policyGeneration: 2 });
    vi.stubGlobal('$fetch', fetcher);
    const access = useAgentAccess();
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(true);
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(false);
    expect(access.instanceOff.value).toBe(false);
    expect(session.draft(THREAD)).toEqual(draft);
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(true);
    expect(session.draft(THREAD)).toEqual(draft);
    await refreshAgentPolicy();
    expect(access.instanceOff.value).toBe(true);
    expect(session.draft(THREAD)).toBeUndefined();
});

it('keeps agents in view on a linked device while the server can’t be reached', async () => {
    const policy = { instanceEnabled: true, policyGeneration: 1, connectorInstallHint: '' };
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValueOnce(policy)
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ ...policy, instanceEnabled: false, policyGeneration: 2 }));
    setLinkedSupport({ access: {} as LinkedSupport['access'], offers: async () => [], passkey: async () => ({}) });
    useLinkedConnection()!.state.saved = {} as NonNullable<LinkedState['saved']>;
    setAgentSession(createAgentSession({ transport: null }));
    const access = useAgentAccess();
    await refreshAgentPolicy();
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(true);
    // Only the server's own no takes them away.
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(false);
});
