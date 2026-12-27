import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { setCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { fakeCloud } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { previewText } from '~/utils/sidebar/agent-history';
import SidebarAgentsPage from '../SidebarAgentsPage.vue';

vi.mock('#imports', () => ({ useRoute: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ useActiveSidebarPage: () => ({}) }));
const linked = vi.hoisted(() => ({ device: undefined as Record<string, unknown> | undefined }));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => linked.device }));
vi.mock('~/composables/agents/useAgentAccess', () => ({ useAgentAccess: () => ({ trustedClient: true }) }));
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({}) }));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => ref(false) }));
vi.mock('~/components/agents/AgentConnectDialog.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentThreadMenu.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentAvatar.vue', () => ({ default: {} }));

enableAutoUnmount(afterEach);
afterEach(() => { linked.device = undefined; setAgentSession(null); setCloudAgents(null); vi.useRealTimers(); });
async function setup() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const thread = agentThread({ title: 'Plans', updatedAt: 3 });
    const connector = fakeConnector({ threads: [thread, agentThread({ id: 'other', title: 'Notes' }), agentThread({ id: 'empty' })] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(SidebarAgentsPage, {
        global: { stubs: { UButton: { template: "<button><slot /></button>" }, UIcon: true, AgentAvatar: true, AgentThreadMenu: true, NuxtLink: true, UTooltip: { template: '<div><slot /></div>' } } },
    });
    async function search(sidebarQuery: string) {
        await wrapper.setProps({ sidebarQuery });
        await vi.advanceTimersByTimeAsync(250);
        await flushPromises();
    }
    return { wrapper, session, connector, search, thread };
}

describe('Agents sidebar', () => {
    it('shows one empty search result when neither cloud nor local agents match', async () => {
        const cloud = fakeCloud().open();
        setCloudAgents(cloud);
        await cloud.load();
        const { wrapper, search } = await setup();
        await search('missing');
        expect(wrapper.text().match(/No matching agents or chats/g)).toHaveLength(1);
        await search('grok');
        expect(wrapper.find('[data-cloud-agent]').exists()).toBe(true);
        expect(wrapper.text()).not.toContain('No matching');
        await search('hermes');
        expect(wrapper.text()).not.toContain('No matching');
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

    it('offers one way to choose agents while the Mac app’s workspace is not linked', async () => {
        const showAgents = vi.fn();
        const lookForOffer = vi.fn();
        linked.device = { saved: null, linking: { step: 'ready' }, offer: null, showAgents, lookForOffer };
        const { wrapper } = await setup();
        await wrapper.get('[data-choose-agents]').trigger('click');
        expect(showAgents).toHaveBeenCalledOnce();
        expect(wrapper.find('[data-add-agent]').exists()).toBe(false);
        expect(wrapper.find('[data-manage-agents]').exists()).toBe(false);
        expect(wrapper.find('[data-link]').exists()).toBe(false);
        expect(lookForOffer).not.toHaveBeenCalled();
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
        expect(wrapper.text()).not.toContain('Start a conversation');
        await search('');
        expect(wrapper.find('.history-row').exists()).toBe(false);
        await wrapper.get('[aria-expanded]').trigger('click');
        // An open row holds its chats and nothing else.
        expect(wrapper.get('.agent-history').findAll('button')).toHaveLength(wrapper.findAll('.history-row').length);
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
