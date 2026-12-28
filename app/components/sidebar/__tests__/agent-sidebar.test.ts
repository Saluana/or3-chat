import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { previewText } from '~/utils/sidebar/agent-history';
import SidebarAgentsPage from '../SidebarAgentsPage.vue';
import SideNavHeader from '../SideNavHeader.vue';

vi.mock('#imports', () => ({ useRoute: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/search/useCommandPalette', () => ({ useCommandPalette: () => ({ open: vi.fn() }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ useActiveSidebarPage: () => ({}) }));
vi.mock('~/composables/agents/useAgentAccess', () => ({ useAgentAccess: () => ({}) }));
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({}) }));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => ref(false) }));
vi.mock('~/components/agents/AgentConnectDialog.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentThreadMenu.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentAvatar.vue', () => ({ default: {} }));

enableAutoUnmount(afterEach);
afterEach(() => { setAgentSession(null); vi.useRealTimers(); });
async function setup() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const thread = agentThread({ title: 'Plans', updatedAt: 3 });
    const connector = fakeConnector({ threads: [thread, agentThread({ id: 'other', title: 'Notes' }), agentThread({ id: 'empty' })] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(SidebarAgentsPage, {
        global: { stubs: { UIcon: true, AgentAvatar: true, AgentThreadMenu: true, NuxtLink: true, UTooltip: { template: '<div><slot /></div>' } } },
    });
    async function search(sidebarQuery: string) {
        await wrapper.setProps({ sidebarQuery });
        await vi.advanceTimersByTimeAsync(250);
        await flushPromises();
    }
    return { wrapper, session, connector, search, thread };
}

describe('Agents sidebar', () => {
    it('labels the agent search separately from the usual title filter', async () => {
        const wrapper = mount(SideNavHeader, {
            props: { sidebarQuery: '', agentSearch: true },
            global: { stubs: { SidebarSearchField: { template: '<input />' } } },
        });
        expect(wrapper.get('input').attributes('aria-label')).toBe('Search agents and chats');
        await wrapper.setProps({ agentSearch: false });
        expect(wrapper.get('input').attributes('aria-label')).toBe('Filter sidebar by title');
    });

    it('offers one way to add the first agent', async () => {
        const { wrapper, session } = await setup();
        session.state.bindings = [];
        await nextTick();
        expect(wrapper.find('[data-add-first]').exists()).toBe(true);
        expect(wrapper.find('[data-add-agent]').exists()).toBe(false);
    });

    it('summarizes long histories without hiding activity, the active chat or older search hits', async () => {
        const { wrapper, session, search } = await setup();
        session.state.threads = Array.from({ length: 18 }, (_, index) => agentThread({
            id: String(index), title: 'Topic ' + index, updatedAt: 100 - index, unreadCount: index === 16 ? 1 : 0,
        }));
        session.state.activeThreadId = '17';
        session.state.approvals.push(approvalRequest({ threadId: '15' }));
        await nextTick();
        await wrapper.get('[aria-expanded]').trigger('click');
        expect(wrapper.findAll('.history-row')).toHaveLength(11);
        expect(wrapper.get('.history-open[aria-current]').text()).toContain('Topic 17');
        expect(wrapper.find('.history-row [aria-label="Needs permission"]').exists()).toBe(true);
        expect(wrapper.find('.history-row [aria-label="New activity"]').exists()).toBe(true);
        await search('Topic 14');
        expect(wrapper.findAll('.history-row')).toHaveLength(1);
        expect(wrapper.get('mark').text()).toBe('Topic 14');
        expect(wrapper.find('[data-more-chats]').exists()).toBe(false);
        await search('');
        await wrapper.get('[data-more-chats]').trigger('click');
        expect(wrapper.findAll('.history-row')).toHaveLength(18);
        expect(wrapper.find('[data-more-chats]').exists()).toBe(false);
    });

    it('adds an agent in place, and in the Mac app also opens the agents page', async () => {
        const here = await setup();
        expect(here.wrapper.find('[data-add-agent]').exists()).toBe(true);
        expect(here.wrapper.find('[data-manage-agents]').exists()).toBe(false);
        here.wrapper.unmount();

        const answer = () => Promise.resolve();
        vi.stubGlobal('__OR3_DESKTOP__', { version: 1, request: answer, events: answer, openLink: answer, notify: answer, settings: answer, server: answer, openRouter: answer });
        vi.stubGlobal('location', { protocol: 'tauri:', origin: 'tauri://localhost' });
        const { wrapper } = await setup();
        expect(wrapper.find('[data-add-agent]').exists()).toBe(true);
        expect(wrapper.find('[data-manage-agents]').attributes('aria-label')).toBe('Manage agents');
        vi.unstubAllGlobals();
    });

    it('keeps agents in the order they were added, whatever is active', async () => {
        const { wrapper, session } = await setup();
        const first = session.state.bindings[0]!;
        session.state.bindings = [
            agentBinding({ id: 'binding-2', displayName: 'Codex', createdAt: first.createdAt + 1 }), first,
        ];
        session.state.threads.push(agentThread({ id: 'codex', bindingId: 'binding-2', title: 'Fix', updatedAt: 50 }));
        const names = () => wrapper.findAll('.new-thread').map(b => b.attributes('aria-label'));
        await nextTick();
        expect(names()).toEqual(['New chat with Hermes', 'New chat with Codex']);
        session.state.threads.find(t => t.id === THREAD)!.updatedAt = 99;
        await nextTick();
        expect(names()).toEqual(['New chat with Hermes', 'New chat with Codex']);
    });

    it('shows a single remote match, escapes markup, and restores expansion', async () => {
        const { wrapper, connector, search, thread } = await setup();
        expect(wrapper.get('.new-thread').attributes()).toMatchObject({ title: 'New chat', 'aria-label': 'New chat with Hermes' });
        connector.on('GET /api/search?q=flight.txt', () => ({ results: [
            { thread, message: { threadId: THREAD, content: 'x'.repeat(400) + ' **Flight.txt** <img>' } },
        ] }));
        await search('flight.txt');
        expect(wrapper.findAll('.history-row')).toHaveLength(1);
        expect(wrapper.get('mark').text()).toBe('Flight.txt');
        expect(wrapper.text()).toContain('<img>');
        expect(wrapper.find('img').exists()).toBe(false);
        expect(wrapper.text()).not.toContain('Start a chat');
        await search('');
        expect(wrapper.find('.history-row').exists()).toBe(false);
        await wrapper.get('[aria-expanded]').trigger('click');
        await search('Plans');
        expect(wrapper.get('mark').text()).toBe('Plans');
        await search('');
        expect(wrapper.findAll('.history-row')).toHaveLength(2);
    });

    it('ignores late responses, debounces input and keeps local results on failure', async () => {
        const { wrapper, session, connector, search, thread } = await setup();
        const late = Promise.withResolvers<unknown>();
        connector.on('GET /api/search?q=old', () => late.promise);
        connector.on('GET /api/search?q=new', () => { throw Error(); });
        session.state.messages.other = [{ id: '1', threadId: 'other', role: 'user', content: 'new file', createdAt: 1 },
            { id: '2', threadId: 'other', role: 'assistant', content: 'unrelated', createdAt: 2 }];
        await wrapper.setProps({ sidebarQuery: 'o' });
        await search('old');
        await search('new');
        late.resolve({ results: [{ thread, message: { threadId: THREAD, content: 'old' } }] });
        await flushPromises();
        expect(connector.calls.filter(c => c.path.startsWith('/api/search'))).toHaveLength(2);
        expect(wrapper.get('mark').text()).toBe('new');
        expect(wrapper.text()).not.toMatch(/old|unrelated|Plans/);
        await search('Hermes');
        expect(wrapper.findAll('.history-row')).toHaveLength(2);
    });

    it('refreshes only changed previews, including decisions without timestamp changes', async () => {
        const { session, wrapper, connector } = await setup();
        const path = '/api/threads/' + THREAD + '/messages?preview=1';
        connector.on('GET ' + path, () => ({ preview: 'Please allow this' }));
        session.state.threads[0]!.updatedAt++;
        await flushPromises();
        expect(wrapper.text()).toContain('Please allow this');
        session.state.approvals.push(approvalRequest());
        await flushPromises();
        expect(wrapper.text()).toContain('Needs permission');
        connector.on('GET ' + path, () => ({ preview: 'Permission granted' }));
        session.state.approvals[0]!.status = 'allowed_once';
        await flushPromises();
        expect(wrapper.text()).toContain('Permission granted');
        session.state.threads[1]!.muted = true;
        await nextTick();
        expect(connector.calls.filter(c => c.path === path)).toHaveLength(4);
    });

    it('stops showing an open question after its turn finishes', async () => {
        const { session, wrapper } = await setup();
        session.state.messages[THREAD] = [{ id: '1', role: 'assistant', threadId: THREAD,
            content: 'Please approve', requestId: 'request-1', createdAt: 10 }];
        session.state.approvals.push(approvalRequest({ kind: 'question' }));
        await nextTick();
        expect(wrapper.text()).toContain('Has a question');
        session.state.turns['request-1'] = { requestId: 'request-1', threadId: THREAD, state: 'completed' };
        await nextTick();
        expect(wrapper.text()).not.toMatch(/Please approve|Has a question/);
    });

    it.each(['denied', 'allowed_once', 'expired', 'cancelled'] as const)('retires a loaded prompt when %s', async status => {
        const { session, wrapper } = await setup();
        session.state.messages[THREAD] = [{ id: '1', role: 'assistant', threadId: THREAD,
            content: 'Please approve', requestId: 'request-1', createdAt: 10 }];
        session.state.approvals.push(approvalRequest({ status, resolvedAt: 11 }));
        await nextTick();
        expect(wrapper.text()).not.toMatch(/Please approve|Needs permission/);
        session.state.messages[THREAD]![0]!.createdAt = 12;
        session.state.messages[THREAD]![0]!.content = 'Done';
        await nextTick();
        expect(wrapper.text()).toContain('Done');
    });

    it('keeps only drafts and the open empty chat in history without deleting anything', async () => {
        const { session, wrapper, connector } = await setup();
        await wrapper.get('[aria-expanded]').trigger('click');
        expect(wrapper.findAll('.history-row')).toHaveLength(2);
        session.state.activeThreadId = 'empty';
        await nextTick();
        expect(wrapper.findAll('.history-row')).toHaveLength(3);
        session.state.activeThreadId = null;
        session.setDraft('empty', { text: 'Book flight', attachments: [], largeTexts: [] });
        await nextTick();
        expect(wrapper.text()).toContain('Draft · Book flight');
        expect(connector.calls.some(c => c.method === 'DELETE')).toBe(false);
    });

    it('preserves ordinary punctuation while stripping Markdown', () => {
        expect(previewText('## **Heading**\n> [link](url)\n- snake_case file_name.txt 2 * 3 C#\n```js\nx\n```\n| a | b |\n| --- | --- |\n| c | d |'))
            .toBe('Heading link snake_case file_name.txt 2 * 3 C# x a | b c | d');
    });
});
