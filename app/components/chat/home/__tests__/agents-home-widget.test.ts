/** The Agents widget: whose agents it shows, when they can be opened, and what stays out of sight. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { computed, reactive, ref } from 'vue';
import AgentsHomeWidget from '../AgentsHomeWidget.vue';
import { savedRoom } from '~/composables/agents/agentsHomeWidget';
import { createAgentSession, setAgentSession, type AgentSession } from '~/composables/agents/useAgentSession';
import { agentBinding, agentThread, approvalRequest, fakeConnector, THREAD } from '~/composables/agents/__tests__/fake-connector';

const linked = vi.hoisted(() => ({ device: undefined as Record<string, unknown> | undefined, state: undefined as { asleep?: boolean; lockReading?: boolean } | undefined }));
const viewOnly = ref(false);
const active = ref(true);
const size = { width: ref(0), height: ref(0) };
const pane = vi.hoisted(() => vi.fn());
const page = vi.hoisted(() => vi.fn());
const expand = vi.hoisted(() => vi.fn());
vi.mock('~/composables/agents/linked/useLinkedDevice', () => ({ useLinkedDevice: () => linked.device }));
vi.mock('~/composables/agents/linkedTransport', async original => ({
    ...await original<typeof import('~/composables/agents/linkedTransport')>(),
    useLinkedConnection: () => linked.state && { state: linked.state },
}));
vi.mock('~/composables/auth/useViewOnlyAccess', () => ({ useViewOnlyAccess: () => computed(() => viewOnly.value) }));
vi.mock('~/composables/ui/useObservedElementSize', () => ({ useObservedElementSize: () => size }));
vi.mock('~/composables/core/useCachedViewActivity', () => ({ useCachedViewActivity: () => active }));
vi.mock('~/composables/search/useCommandPalette', () => ({ ensurePaletteHostContext: async () => ({ openPaneApp: pane }) }));
vi.mock('~/composables/sidebar/useActiveSidebarPage', () => ({ setActiveSidebarPage: page }));
vi.mock('~/utils/sidebarLayoutApi', () => ({ getGlobalSidebarLayoutApi: () => ({ expand }) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('lock') }));

const hermes = agentBinding({ createdAt: 1 });
const codex = agentBinding({ id: 'binding-2', agentKey: 'codex', displayName: 'Codex', createdAt: 2 });
const PREVIEW = 'GET /api/threads/' + THREAD + '/messages?preview=1';
const UButton = { template: '<button data-action><slot /></button>' };

enableAutoUnmount(afterEach);
beforeEach(() => {
    localStorage.clear();
    viewOnly.value = false;
    active.value = true;
    size.width.value = size.height.value = 0;
    linked.device = linked.state = undefined;
    pane.mockReset().mockResolvedValue({ ok: true });
    page.mockReset();
    expand.mockReset();
});
afterEach(() => setAgentSession(null));

let session: AgentSession;
async function start({ connect = true, preview = false, editing = false, bindings = [hermes, codex] } = {}) {
    const connector = fakeConnector({ threads: [agentThread({ title: 'Trip', updatedAt: 3 })] });
    connector.snapshot.bindings = bindings;
    connector.on(PREVIEW, () => ({ preview: '**Saved** flight.txt' }));
    session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    if (connect) await session.connect();
    const wrapper = mount(AgentsHomeWidget, {
        props: { placementId: 'one', width: 'regular', settings: {}, preview, editing }, global: { stubs: { UIcon: true, UButton } },
    });
    await flushPromises();
    const rows = () => wrapper.findAll<HTMLButtonElement>('button[data-agent]');
    return {
        connector, wrapper, rows,
        view: () => wrapper.get('section').attributes('data-view'),
        lines: () => rows().map(row => [row.get('.agent-identity__name').text(), row.get('.agent-identity__preview').text(), row.element.disabled]),
        previews: () => connector.calls.filter(call => call.path.includes('preview=1')).length,
        created: () => connector.calls.filter(call => call.method === 'POST' && call.path === '/api/threads').map(call => call.body?.bindingId),
    };
}

it.each([true, false])('lays out three agents using the available space (preview %s)', async preview => {
    const third = agentBinding({ id: 'binding-3', agentKey: 'openclaw', displayName: 'OpenClaw', createdAt: 3 });
    const { wrapper } = await start({ preview, bindings: [hermes, codex, third] });
    const fit = async (width: number, height: number) => {
        size.width.value = width;
        size.height.value = height;
        await flushPromises();
        return wrapper.get<HTMLElement>('section').element.style.getPropertyValue('--agent-columns');
    };
    expect(await fit(778, 98)).toBe('3');
    expect(await fit(382, 98)).toBe('2');
    expect(await fit(778, 144)).toBe('1');
    expect(await fit(778, 154)).toBe('1');
    expect(await fit(778, 322)).toBe('1');
    expect(await fit(118, 120)).toBe('1');
    expect(await fit(778, 42)).toBe('3');
});

it('shows personal names and pictures only in owner editing, with no actions or chat reads and no data behind a lock', async () => {
    const photo = 'data:image/png;base64,AAAA';
    const { wrapper, previews } = await start({ editing: true, bindings: [{ ...hermes, displayName: 'Office', avatar: photo }] });
    expect(wrapper.text()).toBe('Office');
    expect(wrapper.get('img.picture').attributes('src')).toBe(photo);
    expect(wrapper.find('button, [data-agent], .agent-identity__preview, .home-agents__new').exists()).toBe(false);
    expect(previews()).toBe(0);
    await wrapper.setProps({ preview: true });
    expect(wrapper.html()).not.toMatch(/Office|data:image/);
    expect(wrapper.text()).toContain('OpenClaw');
    session.state.readingLocked = true;
    await wrapper.setProps({ preview: false });
    expect(wrapper.html()).not.toMatch(/Office|data:image/);
    expect(wrapper.text()).toContain('locked');
    expect(previews()).toBe(0);
});

describe('opening', () => {
    it('goes back to the latest chat, or starts one, as the sidebar does', async () => {
        const { rows, lines, created, wrapper } = await start();
        expect(wrapper.find('.harness-badge').exists()).toBe(false);
        expect(lines()).toEqual([['Hermes', 'Saved flight.txt', false], ['Codex', 'Start a chat', false]]);
        expect(wrapper.find('button[data-agent][title]').exists()).toBe(false);
        await rows()[0]!.trigger('click');
        await flushPromises();
        expect(pane).toHaveBeenLastCalledWith('or3-agents', THREAD, 'active');
        expect(created()).toEqual([]);
        await rows()[1]!.trigger('click');
        await flushPromises();
        expect(created()).toEqual(['binding-2']);
        expect(pane).toHaveBeenCalledTimes(2);
        expect(page).not.toHaveBeenCalled();
    });

    it('leaves what went wrong to the Agents page', async () => {
        const { rows, wrapper } = await start();
        const before = wrapper.text();
        pane.mockResolvedValue({ ok: false });
        await rows()[0]!.trigger('click');
        await flushPromises();
        expect(page).toHaveBeenCalledWith('sidebar-agents');
        expect(expand).toHaveBeenCalled();
        expect(wrapper.text()).toBe(before);
    });

    it('lets a view-only member read chats but not start one', async () => {
        viewOnly.value = true;
        const { lines } = await start();
        expect(lines()).toEqual([['Hermes', 'Saved flight.txt', false], ['Codex', 'No chats yet', true]]);
    });
});

describe('availability', () => {
    it('allows reading an existing conversation when agents are away', async () => {
        linked.state = reactive({ asleep: false });
        const { lines, view } = await start({ bindings: [hermes, { ...codex, status: 'offline' }] });
        expect(lines()).toEqual([['Hermes', 'Saved flight.txt', false], ['Codex', 'Offline', true]]);
        linked.state.asleep = true;
        await flushPromises();
        expect(lines()).toEqual([['Hermes', 'Asleep', false], ['Codex', 'Asleep', true]]);
        linked.state.asleep = false;
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(view()).toBe('agents');
        expect(lines()).toEqual([['Hermes', 'Reconnecting…', false], ['Codex', 'Reconnecting…', true]]);
        session.state.status = 'ready';
        session.state.host!.paused = true;
        await flushPromises();
        expect(lines()).toEqual([['Hermes', 'Paused', false], ['Codex', 'Paused', true]]);
    });

    it('stays in the order they were added', async () => {
        const { lines } = await start({ bindings: [codex, hermes] });
        expect(lines().map(([name]) => name)).toEqual(['Hermes', 'Codex']);
    });

    it('keeps room for as many agents as were here last', async () => {
        const first = await start();
        expect(savedRoom()).toBe(2);
        first.wrapper.unmount();
        const { view, wrapper } = await start({ connect: false });
        expect(view()).toBe('loading');
        expect(wrapper.findAll('.home-agents__blank')).toHaveLength(2);
        // A number and whose it is. Nothing about the agents.
        expect(Object.values({ ...localStorage })).toEqual(['["local|local",2]']);
    });

    it('says calmly when nothing answers or nothing is there', async () => {
        const { view, wrapper } = await start({ bindings: [] });
        expect(view()).toBe('none');
        expect(wrapper.find('.harness-badge').exists()).toBe(false);
        await wrapper.get('[data-action]').trigger('click');
        expect(page).toHaveBeenCalledWith('sidebar-agents');
        session.state.status = 'unavailable';
        await flushPromises();
        expect(view()).toBe('lost');
        expect(wrapper.find('[data-action]').exists()).toBe(false);
    });
});

describe('on a linked device', () => {
    const device = (patch = {}) => linked.device = reactive({
        saved: { hostName: 'Office Mac' }, lock: { state: 'unlocked' }, locked: false, busy: false, showAgents: false, unlock: vi.fn(), ...patch,
    });

    it('offers to link one that is not, without naming anything', async () => {
        device({ saved: undefined });
        const { view, wrapper } = await start({ connect: false });
        expect(view()).toBe('loading');
        linked.device!.saved = null;
        await flushPromises();
        expect(view()).toBe('unlinked');
        expect(wrapper.get('[data-action]').text()).toBe('Link your device');
    });

    it('goes straight to the Mac app’s own list when it is not linked there', async () => {
        const showAgents = vi.fn();
        device({ saved: null, showAgents });
        const { wrapper } = await start({ connect: false });
        expect(wrapper.get('[data-action]').text()).toBe('Choose agents');
        await wrapper.get('[data-action]').trigger('click');
        expect(showAgents).toHaveBeenCalledOnce();
        expect(page).not.toHaveBeenCalled();
    });

    it('opens the waiting chat while only sending is locked and leaves new chats disabled', async () => {
        linked.state = reactive({ lockReading: false });
        device({ lock: { state: 'locked', method: 'pin' }, locked: true });
        const { rows, lines } = await start();
        session.state.threads.push(agentThread({ id: 'old', title: 'Older chat', updatedAt: 1 }));
        session.state.approvals.push(approvalRequest({ threadId: 'old' }));
        await flushPromises();
        expect(lines()).toEqual([['Hermes', 'Needs permission', false], ['Codex', 'No chats yet', true]]);
        await rows()[0]!.trigger('click');
        await flushPromises();
        expect(pane).toHaveBeenLastCalledWith('or3-agents', 'old', 'active');
        linked.state.lockReading = true;
        await flushPromises();
        expect(rows()).toHaveLength(0);
    });

    it('hides names and last words, and reads none, while locked', async () => {
        device({ lock: { state: 'locked', method: 'pin' }, locked: true });
        const { view, wrapper, previews } = await start();
        expect(view()).toBe('locked');
        expect(wrapper.html()).not.toMatch(/Hermes|Codex|flight|Office Mac|binding-/);
        expect(previews()).toBe(0);
        // A PIN is typed on the Agents page.
        await wrapper.get('[data-action]').trigger('click');
        expect(linked.device!.unlock).not.toHaveBeenCalled();
        expect(page).toHaveBeenCalledWith('sidebar-agents');
        linked.device!.locked = false;
        await flushPromises();
        expect([view(), previews()]).toEqual(['agents', 1]);
    });

    it('hides them too when the computer locked reading', async () => {
        const { view, wrapper } = await start();
        session.hideUntilUnlocked('ready');
        await flushPromises();
        expect(view()).toBe('locked');
        expect(wrapper.html()).not.toMatch(/Hermes|Codex|flight/);
    });

    it('asks for a passkey right here, and a closed prompt is not an error', async () => {
        const unlock = vi.fn().mockResolvedValue({ ok: false, reason: 'passkey_failed' });
        device({ lock: { state: 'locked', method: 'passkey' }, locked: true, unlock });
        const { wrapper } = await start();
        await wrapper.get('[data-action]').trigger('click');
        await flushPromises();
        expect(unlock).toHaveBeenCalledTimes(1);
        expect(page).not.toHaveBeenCalled();
        unlock.mockResolvedValue({ ok: false, reason: 'device_blocked' });
        await wrapper.get('[data-action]').trigger('click');
        await flushPromises();
        expect(page).toHaveBeenCalledWith('sidebar-agents');
    });
});

describe('privacy', () => {
    it('drops one account’s agents when another signs in', async () => {
        const { wrapper, view } = await start();
        session.disconnect('scope');
        await flushPromises();
        expect(view()).not.toBe('agents');
        expect(wrapper.html()).not.toMatch(/Hermes|Codex|flight|binding-/);
    });

    it('shows samples in the editor, never the owner’s own agents', async () => {
        const { wrapper, view, previews } = await start({ preview: true, bindings: [agentBinding({ displayName: 'Private helper' })] });
        expect(view()).toBe('sample');
        expect(wrapper.find('.harness-badge').exists()).toBe(false);
        expect(wrapper.html()).not.toMatch(/Private helper|flight|binding-/);
        expect(wrapper.find('button').exists()).toBe(false);
        expect(wrapper.findAll('.agent-identity__name').map(name => name.text())).toEqual(['Codex', 'Hermes', 'OpenClaw']);
        expect(wrapper.text()).not.toContain('Everyone sees only their own agents.');
        expect(previews()).toBe(0);
        expect(savedRoom()).toBe(0);
    });

    it('reads no messages while Home is out of sight', async () => {
        active.value = false;
        const { previews } = await start();
        expect(previews()).toBe(0);
        active.value = true;
        await flushPromises();
        expect(previews()).toBe(1);
    });
});
