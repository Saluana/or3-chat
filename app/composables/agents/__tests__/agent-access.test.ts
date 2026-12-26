import { afterEach, expect, it, vi } from 'vitest';
import { agentRelayUrl, refreshAgentPolicy, resetAgentPolicyCache, useAgentAccess } from '../useAgentAccess';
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

it('shows nothing about other computers on a site without a relay', async () => {
    const policy = { instanceEnabled: true, policyGeneration: 1, connectorInstallHint: '' };
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValueOnce(policy)
        .mockResolvedValue({ ...policy, relayUrl: 'https://relay.example.com/' }));
    const support = { access: {} as LinkedSupport['access'], offers: async () => [], passkey: async () => ({}) };
    setLinkedSupport({ ...support, needsRelay: true });
    setAgentSession(createAgentSession({ transport: null }));
    const access = useAgentAccess();
    await refreshAgentPolicy();
    expect([access.visible.value, access.noRelay.value]).toEqual([false, true]);
    await refreshAgentPolicy();
    expect([access.visible.value, access.noRelay.value]).toEqual([true, false]);
    expect(await agentRelayUrl()).toBe('https://relay.example.com/');
    // The Mac app's own window needs none.
    setLinkedSupport({ ...support, needsRelay: false });
    resetAgentPolicyCache(policy);
    expect(useAgentAccess().visible.value).toBe(true);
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

it('keeps a linked device visible when the relay is turned off so held messages and drafts stay intact', async () => {
    const policy = { instanceEnabled: true, policyGeneration: 1, connectorInstallHint: '', relayUrl: 'https://relay.example.com/' };
    vi.stubGlobal('$fetch', vi.fn()
        .mockResolvedValueOnce(policy)
        .mockResolvedValueOnce({ ...policy, relayUrl: undefined })
        .mockResolvedValueOnce({ ...policy, instanceEnabled: false, relayUrl: undefined, policyGeneration: 2 }));
    setLinkedSupport({ access: {} as LinkedSupport['access'], offers: async () => [], passkey: async () => ({}), needsRelay: true });
    useLinkedConnection()!.state.saved = {} as NonNullable<LinkedState['saved']>;
    setAgentSession(createAgentSession({ transport: null }));
    const access = useAgentAccess();
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(true);
    // Turning the relay off never unlinks or hides a linked device.
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(true);
    // Disabling Agents still turns it off.
    await refreshAgentPolicy();
    expect(access.visible.value).toBe(false);
});
