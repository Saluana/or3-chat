import { describe, expect, it } from 'vitest';
import { homeHistory } from '~/utils/sidebar/home-history';
import { agentBinding, agentThread } from '~/composables/agents/__tests__/fake-connector';
import type { UnifiedSidebarItem } from '~/types/sidebar';

const bindings = [agentBinding()];
const threads = Array.from({ length: 7 }, (_, index) => agentThread({
    id: 'agent-' + index, updatedAt: 1000 * (index + 1), title: 'Topic ' + index,
}));

describe('Home agent history', () => {
    it('merges seconds and milliseconds while keeping a chat family together', () => {
        const history: UnifiedSidebarItem[] = [
            { id: 'doc', type: 'document', updatedAt: 8, title: 'Notes' },
            { id: 'root', type: 'thread', updatedAt: 6, title: 'Chat' },
            { id: 'child', type: 'thread', updatedAt: 1, title: 'Branch',
                family: { rootId: 'root', key: 'member:child', kind: 'thread-member', groupUpdatedAt: 6, expanded: true } },
        ];
        expect(homeHistory(history, threads, bindings, '', true).map(item => item.id))
            .toEqual(['doc', 'agent-6', 'root', 'child', 'agent-5']);
        expect(homeHistory(history, threads, bindings, '', false).map(item => item.id))
            .toEqual(['doc', 'agent-6', 'root', 'child', 'agent-5', 'agent-4', 'agent-3', 'agent-2']);
    });

    it('shows the waiting request beside its conversation even when asleep', () => {
        const requests = new Map([['agent-5', 'Has a question']]);
        const items = homeHistory([], threads, bindings, '', false, true, requests);
        expect(items[0]).toMatchObject({ id: 'agent-6', online: false, unread: false });
        expect(items[1]).toMatchObject({ id: 'agent-5', online: false, unread: true, request: 'Has a question' });
    });

    it('keeps the right sleep state for each profile and a paused host', () => {
        const profiles = [agentBinding(), agentBinding({ id: 'second', profileId: 'work', status: 'offline' })];
        const list = [agentThread({ title: 'First' }), agentThread({ id: 'other', bindingId: 'second', title: 'Second' })];
        expect(homeHistory([], list, profiles, '', false)).toMatchObject([{ online: true }, { online: false }]);
        expect(homeHistory([], list, profiles, '', false, true)).toMatchObject([{ online: false }, { online: false }]);
    });

    it('shows each agent’s own name and picture', () => {
        const avatar = 'data:image/png;base64,AAAA';
        const claw = (profileId: string, displayName: string) =>
            agentBinding({ id: profileId, agentKey: 'openclaw', profileId, displayName, avatar });
        const agents = [claw('default/research', 'Research'), claw('default/r2', 'Research'), agentBinding({ id: 'old', profileId: 'work' })];
        const list = agents.map(({ id }, index) => agentThread({ id, bindingId: id, title: 'Topic', updatedAt: 9000 - index }));
        expect(homeHistory([], list, agents, '', false)).toMatchObject([
            { agentName: 'Research · research', avatar }, { agentName: 'Research · r2', avatar }, { agentName: 'Hermes · work' },
        ]);
    });

    it('finds older conversations by agent or title and excludes empty, archived and unlinked threads', () => {
        const list = [...threads, agentThread(), agentThread({ archived: true, updatedAt: 99 }),
            agentThread({ bindingId: 'gone', updatedAt: 99 })];
        expect(homeHistory([], list, bindings, 'hermes', false)).toHaveLength(7);
        expect(homeHistory([], list, bindings, 'TOPIC 0', false)).toMatchObject([{ type: 'agent', id: 'agent-0' }]);
        expect(homeHistory([], list, [], '', false)).toEqual([]);
    });
});

it('keeps draft, renamed, and active empty chats without using draft text for rename', async () => {
    const { createAgentSession } = await import('~/composables/agents/useAgentSession');
    const session = createAgentSession({ transport: null });
    session.state.activeThreadId = 'active';
    session.setDraft('draft', { text: '', attachments: [{}], largeTexts: [] });
    const list = [agentThread({ id: 'draft' }), agentThread({ id: 'active' }), agentThread({ id: 'locked', titleLocked: true }), agentThread()];
    expect(homeHistory([], list, bindings, '', false, false, new Map(), session)).toMatchObject([
        { id: 'draft', title: 'Draft', chatTitle: 'New chat' }, { id: 'active' }, { id: 'locked' },
    ]);
    expect(homeHistory([], [...threads, ...list], bindings, '', false, false, new Map(), session)
        .map(item => item.id)).toContain('active');
});
