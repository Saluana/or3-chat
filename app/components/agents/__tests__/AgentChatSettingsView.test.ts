import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive, type ComponentPublicInstance } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import * as transport from '~/composables/agents/agentTransport';
import * as linkedDevice from '~/composables/agents/linked/useLinkedDevice';
import AgentChatSettingsView from '../AgentChatSettingsView.vue';
import { createAgentSession, setAgentSession } from '../../../composables/agents/useAgentSession';
import { THREAD, agentBinding, agentThread, fakeConnector } from '../../../composables/agents/__tests__/fake-connector';

enableAutoUnmount(afterEach);
afterEach(() => setAgentSession(null));

vi.mock('~/composables/useIcon', async () => {
    const { ref } = await import('vue');
    return { useIcon: (name: string) => ref(name) };
});

async function open(binding = agentBinding(), isResponsibleDevice = false) {
    const connector = fakeConnector({ binding, threads: [agentThread(), agentThread({ id: 'thread-2' })] });
    const session = createAgentSession({ transport: connector.transport });
    setAgentSession(session);
    await session.connect();
    const wrapper = mount(AgentChatSettingsView, {
        attachTo: document.body,
        props: { threadId: THREAD, isResponsibleDevice },
        global: { stubs: { USwitch: true } },
    });
    return { wrapper, connector, session };
}

const withDashboard = () => {
    const binding = agentBinding();
    return { ...binding, capabilities: { ...binding.capabilities, localDashboardUrl: 'http://127.0.0.1:9119/' } };
};

describe('AgentChatSettingsView', () => {
    it('hides controls the agent does not support', async () => {
        const binding = agentBinding();
        const { wrapper } = await open({ ...binding, capabilities: { ...binding.capabilities, sessionResume: false }, protocol: 'channel' });
        expect(wrapper.find('[data-agent-model]').exists()).toBe(false);
    });

    it('shares the composer model and effort without asking the agent a second time', async () => {
        const { wrapper, session } = await open();
        const load = vi.spyOn(session, 'sessionModels');
        session.state.modelCatalogs[THREAD] = {
            models: [{ id: 'a', label: 'Model A' }], currentModelId: 'a',
            effort: { current: 'low', options: [{ id: 'low', label: 'low' }] },
        };
        await flushPromises();
        expect(wrapper.get('[data-agent-model]').attributes('title')).toBe('Model A · Low');
        expect(load).not.toHaveBeenCalled();
    });

    it('keeps long explanations out of the panel and behind one info button', async () => {
        const { wrapper } = await open();
        expect(wrapper.text()).toContain('Office Mac');
        expect(wrapper.text()).not.toMatch(/separate OR3|\.or3|provider|synced/i);
        const tip = wrapper.get('[data-about]').element.parentElement!;
        expect(tip.getAttribute('text')).toContain('aren’t synced to OR3');
        expect(tip.getAttribute('text')).toContain('permissions on that computer');
    });

    it('keeps the bird awake while busy and shows sleep until both the connector and agent are back', async () => {
        const { wrapper, session } = await open();
        const asleep = () => wrapper.find('.agent-avatar.sleeping .dream').exists();
        const binding = session.state.bindings[0]!;
        session.state.turns[THREAD] = { requestId: 'working', threadId: THREAD, state: 'agent_accepted' };
        await flushPromises();
        expect(asleep()).toBe(false);
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(asleep()).toBe(true);
        expect(wrapper.get('.agent-settings__status').text()).toContain('Reconnecting');
        binding.status = 'offline';
        session.state.status = 'ready';
        await flushPromises();
        expect(asleep()).toBe(true);
        expect(wrapper.get('.agent-settings__status').text()).toContain('Offline');
        binding.status = 'connected';
        await flushPromises();
        expect(asleep()).toBe(false);
        session.state.host!.paused = true;
        await flushPromises();
        expect(asleep()).toBe(true);
    });

    const openclaw = { agentKey: 'openclaw', displayName: 'OpenClaw', protocol: 'channel' } as const;

    it('lets the owner start a new conversation with a connected OpenClaw channel', async () => {
        const { wrapper, connector } = await open(agentBinding(openclaw));
        const button = wrapper.get('[data-new-session]');
        expect(button.attributes('disabled')).toBeUndefined();
        await button.trigger('click');
        await flushPromises();
        expect(connector.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/threads', body: { bindingId: 'binding-1' } }));
    });

    it('holds a new conversation while the channel is offline, and hides it where the connector can’t start one', async () => {
        const offline = await open(agentBinding({ ...openclaw, status: 'offline' }));
        expect(offline.wrapper.get('[data-new-session]').attributes('disabled')).toBeDefined();
        offline.wrapper.unmount();
        const unsupported = await open(agentBinding({ ...openclaw, supportsNewSession: false }));
        expect(unsupported.wrapper.find('[data-new-session]').exists()).toBe(false);
    });

    it('opens the connected profile using its current generations', async () => {
        const binding = agentBinding({ canOpenApp: true });
        const { wrapper, connector } = await open(binding, true);
        const request = vi.spyOn(connector.transport, 'request').mockResolvedValueOnce({ opened: true });
        expect(wrapper.get('[data-open-app]').text()).toBe('Open Hermes');
        await wrapper.get('[data-open-app]').trigger('click');
        await flushPromises();
        expect(request).toHaveBeenCalledWith('POST', '/api/bindings/binding-1/open-app', {
            hostGeneration: binding.hostGeneration, bindingGeneration: binding.bindingGeneration,
        }, undefined);
        expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('opens agent settings only on the computer that runs the agent', async () => {
        const remote = await open(withDashboard(), false);
        expect(remote.wrapper.find('[data-open-dashboard]').exists()).toBe(false);
        remote.wrapper.unmount();
        const local = await open(withDashboard(), true);
        expect(local.wrapper.find('[data-open-dashboard]').exists()).toBe(true);
    });

    it('returns to the main view on a thread switch and reassures before disconnecting', async () => {
        const { wrapper } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        await wrapper.get('[data-disconnect]').trigger('click');
        expect(wrapper.text()).toMatch(/files/i);
        expect(wrapper.find('[data-confirm-disconnect]').exists()).toBe(true);
        await wrapper.setProps({ threadId: 'thread-2' });
        expect(wrapper.find('[data-disconnect]').exists()).toBe(false);
        expect(wrapper.find('[data-connection]').exists()).toBe(true);
    });

    it('returns focus to the opening row after Back or cancelling a disconnect', async () => {
        const { wrapper, connector } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-back]').element);
        await wrapper.get('[data-disconnect]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-keep-connected]').element);
        await wrapper.get('[data-keep-connected]').trigger('keydown', { key: 'Escape' });
        expect(document.activeElement).toBe(wrapper.get('[data-disconnect]').element);
        expect(connector.calls.some(call => call.method === 'DELETE')).toBe(false);
        await wrapper.get('[data-back]').trigger('click');
        expect(document.activeElement).toBe(wrapper.get('[data-connection]').element);
    });

    it('keeps the rename error with the field and restores focus on cancel', async () => {
        const { wrapper, connector } = await open();
        connector.on('PATCH /api/bindings/binding-1', () => { throw Error('offline'); });
        await wrapper.get('[data-rename]').trigger('click');
        const input = wrapper.get<HTMLInputElement>('[aria-label="Agent name"]');
        expect(document.activeElement).toBe(input.element);
        await input.setValue('Workspace');
        await wrapper.get('form').trigger('submit');
        await flushPromises();
        expect(input.element.value).toBe('Workspace');
        expect(input.attributes('aria-describedby')).toBe(wrapper.get('form [role="alert"]').attributes('id'));
        await input.trigger('keydown', { key: 'Escape' });
        expect(wrapper.find('[role="alert"]').exists()).toBe(false);
        expect(document.activeElement).toBe(wrapper.get('[data-rename]').element);
    });

    it('pauses and resumes from one switch', async () => {
        const { wrapper, connector } = await open();
        await wrapper.get('[data-connection]').trigger('click');
        wrapper.getComponent<ComponentPublicInstance>('[data-pause]').vm.$emit('update:modelValue', true);
        await flushPromises();
        expect(connector.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/bindings/binding-1/pause' }));
    });

    it('never writes OR3 model preferences', async () => {
        const before = JSON.stringify({ ...localStorage });
        const { wrapper } = await open();
        await wrapper.get('[data-new-session]').trigger('click');
        await wrapper.get('[data-connection]').trigger('click');
        await wrapper.get('[data-pause]').trigger('click');
        expect(JSON.stringify({ ...localStorage })).toBe(before);
    });
});

describe('Rename agent', () => {
    afterEach(() => { vi.restoreAllMocks(); });

    it('offers Open on Mac only while unlocked and online, without a local URL', async () => {
        vi.spyOn(transport, 'agentClientKind').mockReturnValue('linked');
        const device = reactive<Pick<NonNullable<ReturnType<typeof linkedDevice.useLinkedDevice>>, 'lock'>>({ lock: null });
        vi.mocked(vi.spyOn(linkedDevice, 'useLinkedDevice'), { partial: true }).mockReturnValue(device);
        const { wrapper, session } = await open({ ...withDashboard(), canOpenApp: true });
        expect(wrapper.find('[data-open-app]').exists()).toBe(false);
        device.lock = { state: 'unlocked', method: 'pin', until: Date.now() + 5000, remainingMs: 5000 };
        await flushPromises();
        expect(wrapper.find('[data-open-dashboard]').exists()).toBe(false);
        expect(wrapper.get('[data-open-app]').text()).toBe('Open on Mac');
        const action = vi.spyOn(session, 'openApp').mockResolvedValue({ ok: false, error: 'Couldn’t open the app.' });
        await wrapper.get('[data-open-app]').trigger('click');
        await flushPromises();
        expect(action).toHaveBeenCalledOnce();
        expect(wrapper.text()).toContain('Couldn’t open the app.');
        session.state.status = 'reconnecting';
        await flushPromises();
        expect(wrapper.find('[data-open-app]').exists()).toBe(false);
    });

    it('is asked of the Mac app from a workspace, and hidden where nobody can', async () => {
        vi.spyOn(transport, 'agentClientKind').mockReturnValue('linked');
        const showRename = vi.fn();
        const mock = vi.mocked(vi.spyOn(linkedDevice, 'useLinkedDevice'), { partial: true });
        mock.mockReturnValue({ showRename });
        const { wrapper } = await open();
        await wrapper.get('[data-rename]').trigger('click');
        expect(showRename.mock.calls).toEqual([['binding-1']]);
        expect(wrapper.emitted('close')).toHaveLength(1);
        expect(wrapper.find('[aria-label="Agent name"]').exists()).toBe(false);
        mock.mockReturnValue(undefined);
        expect((await open()).wrapper.find('[data-rename]').exists()).toBe(false);
    });
});

describe('Change bird', () => {
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it('opens the Mac picker for this binding only in a supported workspace', async () => {
        vi.spyOn(transport, 'agentClientKind').mockReturnValue('linked');
        const showBird = vi.fn();
        const mock = vi.mocked(vi.spyOn(linkedDevice, 'useLinkedDevice'), { partial: true });
        mock.mockReturnValue({ showBird });
        const { wrapper, connector } = await open();
        await wrapper.get('[data-change-bird]').trigger('click');
        expect(showBird.mock.calls).toEqual([['binding-1']]);
        expect(wrapper.emitted('close')).toHaveLength(1);
        expect(connector.calls.some(call => call.method === 'PATCH')).toBe(false);
        mock.mockReturnValue(undefined);
        const browser = await open();
        expect(browser.wrapper.find('[data-change-bird]').exists()).toBe(false);
    });

    it('resumes a saved hatch once when multiple avatars appear after reload', async () => {
        const id = 'custom-12345678-1234-4123-8123-123456789abc';
        const { connector, session } = await open(agentBinding({ bird: { mode: 'hatched', lastHatch: id } }));
        const recipe = { version: 1, config: { bodyColor: '#ccff00' } };
        const poses = 'data:image/webp;base64,AQ==';
        const render = vi.fn();
        vi.stubGlobal('Worker', class {
            onmessage?: (value: unknown) => void;
            postMessage(input: unknown) {
                render(input);
                this.onmessage?.({ data: { recipe, image: poses } });
            }
            terminate() {}
        });
        const route = `/api/bindings/binding-1/pending-hatch/${id}`;
        connector.on('GET ' + route, () => ({ recipe: JSON.stringify(recipe) }));
        // Linked clients never fetch a private recipe.
        await session.loadBird(id, 'poses');
        expect(connector.calls.some(call => call.path === route)).toBe(false);
        session.state.canHatch = true;
        await Promise.all([session.loadBird(id, 'poses'), session.loadBird(id, 'poses')]);
        await flushPromises();
        expect(render.mock.calls).toEqual([[recipe]]);
        expect(connector.calls.filter(call => call.path === route)).toHaveLength(1);
        expect(connector.calls.filter(c => c.method === 'PATCH').map(c => c.body))
            .toEqual([{ birdAnimation: { id, poses } }]);
        expect(await session.loadBird(id, 'poses')).toBe(poses);
    });

    it('drops a pending export if the user disconnects before the recipe arrives', async () => {
        const id = 'custom-12345678-1234-4123-8123-123456789abc';
        const { connector, session } = await open(agentBinding({ bird: { mode: 'hatched', lastHatch: id } }));
        session.state.canHatch = true;
        const worker = vi.fn();
        vi.stubGlobal('Worker', worker);
        connector.on(`GET /api/bindings/binding-1/pending-hatch/${id}`, () => {
            session.disconnect();
            return { recipe: '{"version":1}' };
        });
        await session.loadBird(id, 'poses');
        await flushPromises();
        expect(worker).not.toHaveBeenCalled();
        expect(connector.calls.some(call => call.method === 'PATCH')).toBe(false);
    });

    it('keeps previews local and saves the exact result after Skip', async () => {
        vi.stubGlobal('Image', class { decode = async () => {}; });
        const id = 'custom-12345678-1234-4123-8123-123456789abc';
        const art = { portrait: 'data:image/webp;base64,AQ==', recipe: '{"version":1}' };
        vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('02345678-1234-4123-8123-123456789abc')
            .mockReturnValue('12345678-1234-4123-8123-123456789abc');
        vi.stubGlobal('Worker', class {
            onmessage?: (value: unknown) => void;
            postMessage(input: unknown) {
                this.onmessage?.({ data: { recipe: JSON.parse(art.recipe), image: input ? 'poses' : art.portrait } });
            }
            terminate() {}
        });
        const { wrapper, connector, session } = await open();
        expect(wrapper.find('[data-change-bird]').exists()).toBe(false);
        session.state.canHatch = true;
        session.state.birdIds = ['pip'];
        await flushPromises();
        const patches = () => connector.calls.filter(c => c.method === 'PATCH');
        await wrapper.get('[data-change-bird]').trigger('click');
        await wrapper.get('[data-hatch]').trigger('click');
        await flushPromises();
        expect(wrapper.get('.shell').attributes('style')).toContain('/agent-birds/hatch-');
        await wrapper.get('.agent-settings__back').trigger('click');
        expect(patches()).toHaveLength(0);
        expect(wrapper.find('.flock').exists()).toBe(true);
        await wrapper.get('[data-hatch]').trigger('click');
        await flushPromises();
        await wrapper.get('.bird-settings button').trigger('click');
        expect(wrapper.text()).toContain('Keep Poppy');
        const updated = agentBinding({ bird: { mode: 'hatched', lastHatch: id } });
        connector.on('PATCH /api/bindings/binding-1', () => ({ binding: updated }));
        await wrapper.get('.bird-settings button').trigger('click');
        await flushPromises();
        expect(patches().map(call => call.body)).toEqual([
            { bird: { kind: 'hatched', id, art } }, { birdAnimation: { id, poses: 'poses' } },
        ]);
        expect(session.bindingFor(THREAD)?.bird).toMatchObject({ lastHatch: id, animated: true });
        expect(wrapper.find('.bird-settings').exists()).toBe(false);
    });

    it.each([['codex', 'gpt'], ['hermes', 'barry'], ['openclaw', 'berry'], ['simulated', 'sprout']])(
        'offers Hatch first, a single default and shared presets for %s', async (agentKey, base) => {
            const { wrapper, session, connector } = await open(agentBinding({
                agentKey, bird: { mode: 'base', lastHatch: 'pip' },
            }));
            session.state.canHatch = true;
            session.state.birdIds = ['pip', 'maple', 'pebble'];
            session.state.birdPresetIds = ['pip', 'maple', base, 'unrecognized'];
            await flushPromises();
            await wrapper.get('[data-change-bird]').trigger('click');
            const items = wrapper.findAll('.flock button');
            expect(items.map(item => item.text())).toEqual(['Hatch', 'Default', 'Pip', 'Maple']);
            expect(items[1]!.attributes('aria-pressed')).toBe('true');
            expect(items[1]!.get('img').attributes('src')).toContain('/' + base + '-portrait-');
            expect(wrapper.findAll('.flock img').every(img => img.attributes('src')?.includes('-portrait-'))).toBe(true);
            const updated = agentBinding({ agentKey, bird: { mode: 'preset', id: 'maple', lastHatch: 'pip' } });
            connector.on('PATCH /api/bindings/binding-1', () => ({ binding: updated }));
            await wrapper.get('[data-bird="maple"]').trigger('click');
            await flushPromises();
            expect(connector.calls.filter(c => c.method === 'PATCH').map(c => c.body))
                .toEqual([{ bird: { kind: 'preset', id: 'maple' } }]);
            await wrapper.get('[data-change-bird]').trigger('click');
            expect(wrapper.get('[aria-pressed="true"]').text()).toBe('Maple');
            expect(wrapper.find('[data-bird="pip"]').exists()).toBe(true);
        },
    );

    it('does not mistake an older preset for an interrupted save', async () => {
        const { connector, session } = await open(agentBinding({ bird: { mode: 'preset', id: 'maple' } }));
        connector.on('PATCH /api/bindings/binding-1', () => { throw new Error('response lost'); });
        expect((await session.chooseBird('binding-1', { kind: 'preset', id: 'pip' })).ok).toBe(false);
        expect(connector.calls.filter(c => c.method === 'PATCH')).toHaveLength(1);
    });

    it('reconciles an interrupted confirmation without replaying the save', async () => {
        const { connector, session } = await open();
        connector.on('PATCH /api/bindings/binding-1', () => {
            connector.snapshot.bindings[0]!.bird = { mode: 'hatched', lastHatch: 'pip' };
            throw new Error('response lost');
        });
        expect(await session.chooseBird('binding-1', { kind: 'hatched', id: 'pip' })).toEqual({ ok: true });
        expect(connector.calls.filter(c => c.method === 'PATCH')).toHaveLength(1);
        expect(session.bindingFor(THREAD)?.bird?.lastHatch).toBe('pip');
    });
});
