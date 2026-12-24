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

    it('keeps the right sleep state for each profile and a paused host', () => {
        const profiles = [agentBinding(), agentBinding({ id: 'second', profileId: 'work', status: 'offline' })];
        const list = [agentThread({ title: 'First' }), agentThread({ id: 'other', bindingId: 'second', title: 'Second' })];
        expect(homeHistory([], list, profiles, '', false)).toMatchObject([{ online: true }, { online: false }]);
        expect(homeHistory([], list, profiles, '', false, true)).toMatchObject([{ online: false }, { online: false }]);
    });

    it('finds older conversations by agent or title and excludes empty, archived and unlinked threads', () => {
        const list = [...threads, agentThread(), agentThread({ archived: true, updatedAt: 99 }),
            agentThread({ bindingId: 'gone', updatedAt: 99 })];
        expect(homeHistory([], list, bindings, 'hermes', false)).toHaveLength(7);
        expect(homeHistory([], list, bindings, 'TOPIC 0', false)).toMatchObject([{ type: 'agent', id: 'agent-0' }]);
        expect(homeHistory([], list, [], '', false)).toEqual([]);
    });
});
