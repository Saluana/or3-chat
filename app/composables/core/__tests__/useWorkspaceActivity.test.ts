import { afterEach, expect, it, vi } from 'vitest';
import { computed, effectScope } from 'vue';
import { approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { fakeCloud } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { CLOUD_PANE, setCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { AGENT_PANE } from '~/composables/agents/useAgentNavigation';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import type { WorkspaceTab, WorkspaceTabStatus } from '~/core/workspace-tabs/types';
import { useWorkspaceActivity } from '../useWorkspaceActivity';

vi.mock('~/core/hooks/useHooks', () => ({ useHooks: () => ({ on: () => () => {} }) }));

afterEach(() => {
    setAgentSession(null);
    setCloudAgents(null);
});

function activity(appId: string, recordId: string) {
    const scope = effectScope();
    const tabs = computed(() => ['agent', 'loading', 'other'].map((id): WorkspaceTab => ({
        id, cachedTitle: '', createdAt: 0, lastActivatedAt: 0, ephemeral: false,
        resource: { kind: 'app', appId: id === 'other' ? 'another-app' : appId, recordId },
    })));
    const statusByTabId = computed(() => new Map<string, WorkspaceTabStatus>([
        ['agent', 'idle'], ['loading', 'loading'], ['other', 'idle'],
    ]));
    const result = scope.run(() => useWorkspaceActivity(
        { tabs, statusByTabId }, () => 'local', () => 'owner', () => undefined, () => true,
    ))!;
    return { status: (id = 'agent') => result.statusByTabId.value.get(id), stop: () => scope.stop() };
}

it('tracks the local agent turn, approval and unread count for the matching tab only', async ({ onTestFinished }) => {
    const connector = fakeConnector();
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const { status, stop } = activity(AGENT_PANE, THREAD);
    onTestFinished(stop);
    expect(status()).toBe('idle');
    const base = { threadId: THREAD, bindingId: 'binding-1', requestId: 'request-1', timestamp: 10 };
    connector.emit({ ...base, type: 'turn.state', state: 'agent_accepted', seq: 1, eventId: 'start' });
    expect(status()).toBe('streaming');
    expect(status('loading')).toBe('loading');
    expect(status('other')).toBe('idle');
    session.state.approvals.push(approvalRequest());
    expect(status()).toBe('attention');
    session.state.approvals.pop();
    connector.emit({ ...base, type: 'message.complete', role: 'assistant', messageId: 'a', content: 'Done', seq: 2, eventId: 'reply' });
    connector.emit({ ...base, type: 'turn.state', state: 'completed', seq: 3, eventId: 'end' });
    expect(status()).toBe('unread');
    session.state.threads[0]!.muted = true;
    expect(status()).toBe('idle');
    session.disconnect();
    expect(status()).toBe('idle');
});

it('shows cloud activity after pickup and clears the reply when seen', async ({ onTestFinished }) => {
    const { open, server } = fakeCloud();
    const cloud = open();
    setCloudAgents(cloud);
    await cloud.load();
    const { status, stop } = activity(CLOUD_PANE, 'grok-1');
    onTestFinished(stop);
    const turn = server.add('How many?');
    await cloud.refresh('grok-1');
    expect(status()).toBe('idle');
    server.update(turn.requestId, { state: 'fetched' });
    await cloud.refresh('grok-1');
    expect(status()).toBe('streaming');
    server.answer(turn.requestId, 'Two');
    await cloud.refresh('grok-1');
    expect(status()).toBe('unread');
    cloud.markSeen('grok-1');
    expect(status()).toBe('idle');
});
