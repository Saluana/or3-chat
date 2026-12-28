import { afterEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick, reactive, ref } from 'vue';
import { createAgentSession, setAgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';
import { setCloudAgents } from '~/composables/agents/cloud/useCloudAgents';
import { fakeCloud } from '~/composables/agents/cloud/__tests__/fake-cloud';
import { previewText } from '~/utils/sidebar/agent-history';
import { isMobile } from '~/state/global';
import { provideCachedViewActivity } from '~/composables/core/useCachedViewActivity';
import LinkedComposerLock from '~/components/agents/link/LinkedComposerLock.vue';
import LinkedComposerStatus from '~/components/agents/link/LinkedComposerStatus.vue';
import LinkedPaneState from '~/components/agents/link/LinkedPaneState.vue';
import type { useAgentComposer } from '~/composables/agents/useAgentComposer';
import SidebarAgentsPage from '../SidebarAgentsPage.vue';
import SideNavHeader from '../SideNavHeader.vue';

vi.mock('~/composables/chat/useChatInputTheme', () => ({ useChatInputTheme: () => ({ stopButtonProps: {} }) }));
vi.mock('~~/packages/agent-link/src/secure/passkey', () => ({ canUsePasskey: async () => true }));
vi.mock('#imports', () => ({ useRoute: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));
vi.mock('~/composables/search/useCommandPalette', () => ({ useCommandPalette: () => ({ open: vi.fn() }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ useActiveSidebarPage: () => ({}) }));
const linked = vi.hoisted(() => ({ device: undefined as Record<string, unknown> | undefined }));
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => linked.device }));
vi.mock('~/composables/agents/useAgentAccess', () => ({ useAgentAccess: () => ({ trustedClient: true }) }));
const openAgent = vi.hoisted(() => vi.fn());
vi.mock('~/composables/agents/useAgentNavigation', () => ({ useAgentNavigation: () => ({ openAgent }) }));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => ref(false) }));
vi.mock('~/components/agents/AgentConnectDialog.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentThreadMenu.vue', () => ({ default: {} }));
vi.mock('~/components/agents/AgentAvatar.vue', () => ({ default: {} }));

enableAutoUnmount(afterEach);
afterEach(() => { isMobile.value = false; linked.device = undefined; setAgentSession(null); setCloudAgents(null); vi.unstubAllGlobals(); vi.useRealTimers(); });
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
    it('uses the turn state for bird animations', async () => {
        const { session, wrapper, thread } = await setup();
        const mood = () => wrapper.get('agent-avatar-stub').attributes('mood');
        const { state } = session;
        state.turns.t = { threadId: thread.id, requestId: 't', state: 'dispatched' };
        await nextTick();
        expect(mood()).toBe('waiting');
        state.turns.t.state = 'agent_accepted';
        state.reasoning.t = 'Thinking';
        await nextTick();
        expect(mood()).toBe('thinking');
        delete state.reasoning.t;
        await nextTick();
        expect(mood()).toBe('working');
        state.turns.t.state = 'uncertain';
        await nextTick();
        expect(mood()).toBe('error');
        state.turns.t.state = 'completed';
        state.threads.find(row => row.id === thread.id)!.unreadCount = 1;
        await nextTick();
        expect(mood()).toBe('finished');
    });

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

    it('shows setup once beside a visible desktop chat and restores it for a hidden chat or mobile drawer', async () => {
        vi.stubGlobal('PublicKeyCredential', class {});
        linked.device = reactive({ saved: {}, linking: { step: 'ready' }, lock: { state: 'setup' }, covered: true });
        const { wrapper } = await setup();
        expect(wrapper.find('.linked-setup').exists()).toBe(true);
        const active = ref(true);
        const chat = mount({
            components: { LinkedComposerLock },
            setup() { provideCachedViewActivity(active); },
            template: '<LinkedComposerLock><textarea /></LinkedComposerLock>',
        });
        await flushPromises();
        expect(chat.get('.linked-setup').text()).toContain('Choose how to unlock');
        expect(chat.get('.linked-lock__under').attributes()).toHaveProperty('inert');
        expect(wrapper.find('.linked-setup').exists()).toBe(false);
        isMobile.value = true;
        await nextTick();
        expect(wrapper.find('.linked-setup').exists()).toBe(true);
        isMobile.value = false;
        active.value = false;
        await nextTick();
        expect(wrapper.find('.linked-setup').exists()).toBe(true);
        active.value = true;
        await nextTick();
        expect(wrapper.find('.linked-setup').exists()).toBe(false);
        chat.unmount();
        await nextTick();
        expect(wrapper.find('.linked-setup').exists()).toBe(true);
    });

    it('keeps one retry in the chat and unlink below the rows, with retry back in the sidebar after closing', async () => {
        const tryAgain = vi.fn();
        linked.device = reactive({ saved: {}, linking: { step: 'ready' }, problem: 'Office Mac is asleep.',
            retryLabel: 'Try again', tryAgain, unlink: vi.fn() });
        const { wrapper, session } = await setup();
        session.state.status = 'reconnecting';
        const controller = { session, thread: ref(agentThread()), binding: ref(agentBinding()), banner: ref(null),
            hasDraft: ref(false), readingFiles: ref(false), unsupported: ref(null), sendWhenBack: vi.fn() };
        const dock = mount(LinkedComposerStatus, {
            props: { controller: controller as unknown as ReturnType<typeof useAgentComposer> },
        });
        await nextTick();
        expect(wrapper.text()).not.toContain('Office Mac is asleep.');
        expect(wrapper.text()).toContain('Reconnecting…');
        expect(wrapper.find('[data-unlink]').exists()).toBe(true);
        await dock.get('[data-problem] button').trigger('click');
        expect(tryAgain).toHaveBeenCalledOnce();
        controller.hasDraft.value = true;
        await nextTick();
        await dock.get('[data-problem] button').trigger('click');
        expect(controller.sendWhenBack).toHaveBeenCalledOnce();
        dock.unmount();
        await nextTick();
        expect(wrapper.get('.linked-notice').text()).toContain('Office Mac is asleep.');
        expect(wrapper.find('.agent-notice').exists()).toBe(false);
        await wrapper.get('.linked-notice button').trigger('click');
        expect(tryAgain).toHaveBeenCalledTimes(2);
    });

    it('keeps the reading lock in the pane when the list has been cleared', async () => {
        linked.device = { saved: {}, linking: { step: 'ready' }, lock: { state: 'locked', method: 'pin' }, covered: true };
        const { wrapper, session } = await setup();
        session.hideUntilUnlocked();
        const pane = mount(LinkedPaneState);
        await nextTick();
        expect(pane.text()).toContain('Unlock to read and send');
        expect(wrapper.find('.linked-unlock').exists()).toBe(false);
        pane.unmount();
        await nextTick();
        expect(wrapper.get('.linked-unlock').text()).toContain('Unlock to read and send');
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

    it('opens and marks the exact chat behind a pending decision, even when a different chat is newer', async () => {
        const { wrapper, session } = await setup();
        session.state.approvals.push(approvalRequest({ threadId: 'other' }));
        await wrapper.get('.agent-row-icon[aria-expanded]').trigger('click');
        const marked = wrapper.findAll('.history-open').filter(row => row.find('[aria-label="Needs permission"]').exists());
        expect(marked).toHaveLength(1);
        expect(marked[0]!.text()).toContain('Notes');
        await wrapper.get('.agent-open').trigger('click');
        expect(openAgent).toHaveBeenLastCalledWith(session.state.bindings[0]!.id, 'other');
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

    it('surfaces sidebar recovery failures and clears them on retry', async () => {
        const { session, wrapper, connector } = await setup();
        session.state.bindings[0]!.status = 'paused';
        await nextTick();
        connector.on('POST /api/bindings/binding-1/resume', () => { throw new Error('boom'); });
        await wrapper.findAll('button').find(b => b.text() === 'Resume')!.trigger('click');
        await flushPromises();
        expect(wrapper.get('[role="alert"]').text()).toBeTruthy();

        connector.on('POST /api/bindings/binding-1/resume', () => ({ binding: agentBinding({ status: 'connected' }) }));
        await wrapper.findAll('button').find(b => b.text() === 'Resume')!.trigger('click');
        await flushPromises();
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });
});
