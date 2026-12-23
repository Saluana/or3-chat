import { afterEach, expect, it, vi } from 'vitest';
import { refreshAgentPolicy, resetAgentPolicyCache, useAgentAccess } from '../useAgentAccess';
import { createAgentSession, setAgentSession } from '../useAgentSession';
import { fakeConnector, THREAD } from './fake-connector';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));
vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({ settings: { value: { experimentalAgents: true } } }),
}));

afterEach(() => {
    vi.unstubAllGlobals();
    resetAgentPolicyCache();
    setAgentSession(null);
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
