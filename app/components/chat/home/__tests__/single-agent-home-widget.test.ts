import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SingleAgentHomeWidget from '../SingleAgentHomeWidget.vue';
import { createAgentSession, setAgentSession, type AgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';

const linked = vi.hoisted(() => ({ device: undefined as Record<string, unknown> | undefined }));
const connection = reactive({ asleep: false, lockReading: true });
const viewOnly = ref(false);
const scope = ref('alice|team');
const pane = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => vi.fn());
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => linked.device }));
vi.mock('~/composables/agents/linkedTransport', async original => ({
    ...await original<typeof import('~/composables/agents/linkedTransport')>(),
    useLinkedConnection: () => ({ state: connection }),
}));
vi.mock('~/composables/agents/useAgentSession', async original => ({
    ...await original<typeof import('~/composables/agents/useAgentSession')>(), agentScope: () => scope.value,
}));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => viewOnly }));
vi.mock('~/composables/search/useCommandPalette', () => ({ ensurePaletteHostContext: async () => ({ openPaneApp: pane }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ setActiveSidebarPage: page }));
vi.mock('~/utils/sidebarLayoutApi', () => ({ getGlobalSidebarLayoutApi: () => undefined }));
vi.mock('~/components/ui/ResponsiveSettingsSurface.vue', () => ({
    default: {
        props: ['open'],
        template: '<div @click="$emit(\'update:open\', true)"><slot /></div><slot v-if="open" name="content" />',
    },
}));

const blue = agentBinding({ displayName: 'Private research' });
const work = agentBinding({ id: 'binding-2', displayName: 'Work', agentKey: 'codex', createdAt: 2 });
const personal = /Private research|Work|binding-|office mac|\bTrip\b|gpt-full/i;
let session: AgentSession;
let connector: ReturnType<typeof fakeConnector>;
enableAutoUnmount(afterEach);
beforeEach(async () => {
    localStorage.clear();
    linked.device = undefined;
    connection.asleep = viewOnly.value = false;
    connection.lockReading = true;
    scope.value = 'alice|team';
    pane.mockReset().mockResolvedValue({ ok: true });
    page.mockReset();
    connector = fakeConnector({ threads: [
        agentThread({ title: 'Trip', updatedAt: 3, unreadCount: 1 }),
        agentThread({ title: 'Old', updatedAt: 2, id: 'old' }),
        agentThread({ title: 'Archived', updatedAt: 4, id: 'archived', archived: true }),
    ] });
    connector.snapshot.bindings = [blue, work];
    session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
});
afterEach(() => setAgentSession(null));

function widget(placementId = 'one', mode: 'home' | 'editing' | 'preview' = 'home') {
    const wrapper = mount(SingleAgentHomeWidget, {
        props: { placementId, width: 'regular', settings: {}, preview: mode === 'preview', editing: mode === 'editing' }, global: { stubs: { UIcon: true } },
    });
    return {
        wrapper,
        open: () => wrapper.get<HTMLButtonElement>('button.face'),
        pick: async (index: number) => {
            await wrapper.get('.choose, .change').trigger('click');
            await wrapper.findAll('li button')[index]!.trigger('click');
        },
    };
}

describe('Single agent', () => {
    it('only offers a picker in Customize and syncs each choice to the mounted Home', async () => {
        const home = widget();
        const first = widget('one', 'editing');
        const second = widget('two', 'editing');
        expect(home.wrapper.findAll('button')).toHaveLength(1);
        expect(home.open().text()).toContain('Private research');
        expect(home.wrapper.find('.choice').exists()).toBe(false);
        expect(first.wrapper.text()).toBe('Choose agent');
        expect(pane).not.toHaveBeenCalled();
        await first.pick(0);
        await second.pick(1);
        expect(first.wrapper.get('.name').text()).toBe('Private research');
        expect(second.wrapper.get('.name').text()).toBe('Work');
        expect(first.wrapper.get('button').text()).toBe('Change agent');
        await first.wrapper.get('.face').trigger('click');
        expect(pane).not.toHaveBeenCalled();
        expect(first.wrapper.text()).not.toContain('New activity');
        expect(home.open().text()).toContain('Private research');
        await first.pick(1);
        expect(home.open().text()).toContain('Work');
        expect(first.wrapper.emitted('agentChosen')).toEqual([[true], [true]]);
        expect(home.wrapper.emitted('agentChosen')).toBeUndefined();
        expect(home.open().get('img').attributes('src')).toMatch(/gpt-full-/);
        expect(widget().open().text()).toContain('Work');
        expect(JSON.stringify({ ...localStorage })).not.toMatch(personal);
        expect(connector.calls.filter(call => call.path.includes('preview=1'))).toEqual([]);
    });

    it('reports a temporary choice when device storage fails and still updates Home', async () => {
        const home = widget();
        const editor = widget('one', 'editing');
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('Storage blocked'); });
        try {
            await editor.pick(1);
            expect(editor.wrapper.emitted('agentChosen')).toEqual([[false]]);
            expect(home.open().text()).toContain('Work');
        } finally { write.mockRestore(); }
    });

    it('keeps choices separate across accounts and workspaces', async () => {
        const { wrapper, pick } = widget('one', 'editing');
        const { open } = widget();
        await pick(0);
        for (const owner of ['bob|team', 'alice|home']) {
            scope.value = owner;
            await flushPromises();
            expect(wrapper.text()).toBe('Choose agent');
            await pick(1);
        }
        scope.value = 'alice|team';
        await flushPromises();
        expect(open().text()).toContain('Private research');
        session.disconnect('scope');
        await flushPromises();
        expect(wrapper.html()).not.toMatch(personal);
    });

    it('selects a sole agent, preserves the pin and asks before substituting a different one', async () => {
        session.state.bindings = [blue];
        const { wrapper, open } = widget();
        const editor = widget('one', 'editing');
        expect(editor.wrapper.find('button').exists()).toBe(false);
        expect(editor.wrapper.emitted('agentChosen')).toBeUndefined();
        expect(editor.wrapper.text()).toBe('Private research');
        expect(open().text()).toContain('Private research');
        expect(wrapper.find('.change').exists()).toBe(false);
        session.state.bindings = [work];
        await flushPromises();
        expect(wrapper.text()).toContain('Agent unavailable');
        expect(wrapper.text()).not.toMatch(personal);
        expect(wrapper.find('button').exists()).toBe(false);
        await editor.pick(0);
        expect(open().text()).toContain('Work');
    });

    it('opens the newest visible chat, or starts a chat if the viewer can write', async () => {
        const { pick } = widget('one', 'editing');
        const { open } = widget();
        await pick(0);
        expect(open().text()).toContain('New activity');
        await open().trigger('click');
        await flushPromises();
        expect(pane).toHaveBeenCalledWith('or3-agents', THREAD, 'active');
        await pick(1);
        viewOnly.value = true;
        await flushPromises();
        expect(open().element.disabled).toBe(true);
        expect(open().text()).toContain('No chats yet');
        viewOnly.value = false;
        await flushPromises();
        await open().trigger('click');
        await flushPromises();
        expect(connector.calls.filter(c => c.path === '/api/threads' && c.method === 'POST').map(c => c.body?.bindingId)).toEqual([work.id]);
    });

    it('updates the same agent in Home, Customize and the picker without putting its artwork in Preview', async () => {
        const photo = 'data:image/png;base64,AAAA';
        const portrait = 'data:image/png;base64,BBBB';
        vi.spyOn(session, 'loadBird').mockResolvedValue(portrait);
        session.state.bindings[0]!.avatar = photo;
        const { open } = widget();
        const editor = widget('one', 'editing');
        await editor.pick(0);
        await editor.wrapper.get('.change').trigger('click');
        const images = () => [open(), editor.wrapper.get('.face'), editor.wrapper.get('.picker li')]
            .map(item => item.get('img').attributes('src'));
        expect(images()).toEqual([photo, photo, photo]);
        const agent = session.state.bindings[0]!;
        agent.bird = { mode: 'preset', id: 'raven' };
        await flushPromises();
        for (const image of images()) expect(image).toMatch(/raven-full-/);
        agent.bird = { mode: 'hatched', lastHatch: 'custom-12ab' };
        await flushPromises();
        expect(images()).toEqual([portrait, portrait, portrait]);
        expect(editor.wrapper.html()).not.toMatch(/harness-badge|custom-12ab|binding-/);
        expect(widget('one', 'preview').wrapper.html()).not.toMatch(/data:image|Private research|custom-/);
        agent.bird = { mode: 'base' };
        await flushPromises();
        for (const image of images()) expect(image).toMatch(/barry-full-/);
        agent.bird = { mode: 'auto' };
        await flushPromises();
        expect(images()).toEqual([photo, photo, photo]);
        await open().get('img').trigger('error');
        expect(open().get('img').attributes('src')).toMatch(/barry-full-/);
        agent.avatar = 'https://example.com/avatar';
        await flushPromises();
        for (const image of images()) expect(image).toMatch(/barry-full-/);
    });

    it('keeps the selected bird while offline or asleep and lets the viewer change agents', async () => {
        const { pick } = widget('one', 'editing');
        const { open } = widget();
        await pick(1);
        connection.asleep = true;
        await flushPromises();
        expect(open().text()).toContain('Asleep');
        expect(open().element.disabled).toBe(true);
        connection.asleep = false;
        session.state.bindings[1]!.status = 'offline';
        await flushPromises();
        expect(open().text()).toContain('Offline');
        expect(open().element.disabled).toBe(true);
        await pick(0);
        expect(open().element.disabled).toBe(false);
    });

    it('opens the chat with a question even when asleep and sending is locked', async () => {
        linked.device = reactive({ saved: {}, locked: true });
        connection.lockReading = false;
        connection.asleep = true;
        session.state.approvals.push(approvalRequest({ threadId: 'old', kind: 'question' }));
        const { open } = widget();
        expect(open().text()).toContain('Has a question');
        await open().trigger('click');
        await flushPromises();
        expect(pane).toHaveBeenLastCalledWith('or3-agents', 'old', 'active');
    });

    it('closes the picker and removes private content immediately when reading locks', async () => {
        linked.device = reactive({ saved: { hostName: 'Office Mac' }, locked: false, lock: { state: 'locked', method: 'pin' } });
        const { wrapper, pick } = widget('one', 'editing');
        const { open } = widget();
        await pick(1);
        await wrapper.get('.change').trigger('click');
        expect(wrapper.findAll('li')).toHaveLength(2);
        linked.device.locked = true;
        await flushPromises();
        expect(wrapper.html()).not.toMatch(personal);
        expect(wrapper.find('button').exists()).toBe(false);
        expect(wrapper.text()).toBe('Agents locked');
        await open().trigger('click');
        expect(page).toHaveBeenCalledWith('sidebar-agents');
        linked.device.locked = false;
        await flushPromises();
        expect(wrapper.find('li').exists()).toBe(false);
        expect(open().text()).toContain('Work');
        session.hideUntilUnlocked();
        await flushPromises();
        expect(wrapper.html()).not.toMatch(personal);
        expect(open().text()).toContain('Unlock');
    });

    it('shows a non-interactive sample in Preview and never persists from it', async () => {
        const { wrapper } = widget('one', 'preview');
        expect(wrapper.html()).not.toMatch(personal);
        expect(wrapper.find('button').exists()).toBe(false);
        expect(localStorage.length).toBe(0);
        await widget('one', 'editing').pick(1);
        expect(widget('one', 'preview').wrapper.html()).not.toMatch(personal);
    });

    it('closes the picker on a placement, owner or mode change, or losing access', async () => {
        const { wrapper, pick } = widget('one', 'editing');
        await pick(1);
        await wrapper.get('.choice').trigger('click');
        expect(wrapper.text()).toContain('Saved immediately on this device');
        await wrapper.setProps({ placementId: 'two' });
        expect(wrapper.text()).toBe('Choose agent');
        await wrapper.get('.choice').trigger('click');
        scope.value = 'alice|other';
        await flushPromises();
        expect(wrapper.text()).toBe('Choose agent');
        await wrapper.get('.choice').trigger('click');
        await wrapper.setProps({ preview: true });
        expect(wrapper.text()).toBe('Single agent');
        expect(wrapper.find('button').exists()).toBe(false);
        await wrapper.setProps({ preview: false });
        await wrapper.get('.choice').trigger('click');
        session.disconnect('logout');
        await flushPromises();
        expect(wrapper.html()).not.toMatch(personal);
        expect(wrapper.find('button').exists()).toBe(false);
    });

    it('animates the selected full-body strip only, resting offline and respecting the bird preference', async () => {
        const { wrapper, pick } = widget('one', 'editing');
        await pick(1);
        const bird = wrapper.get<HTMLImageElement>('.bird');
        Object.defineProperties(bird.element, { naturalWidth: { value: 3300 }, naturalHeight: { value: 300 } });
        await bird.trigger('load');
        expect(bird.classes()).toEqual(expect.arrayContaining(['strip', 'animated']));
        await wrapper.get('.choice').trigger('click');
        expect(wrapper.findAll('li img')).toHaveLength(2);
        expect(wrapper.find('li img.animated').exists()).toBe(false);
        connection.asleep = true;
        await flushPromises();
        expect(bird.classes()).toContain('resting');
        session.state.bindings[1]!.bird = { mode: 'auto', animated: false };
        await flushPromises();
        expect(bird.classes()).not.toContain('animated');
    });

    it('offers an action with no agents or no connection', async () => {
        session.state.bindings = [];
        const { open } = widget();
        expect(open().text()).toContain('Add an agent');
        session.state.status = 'unavailable';
        await flushPromises();
        expect(open().text()).toContain('Offline');
        await open().trigger('click');
        expect(page).toHaveBeenCalledWith('sidebar-agents');
    });
});
