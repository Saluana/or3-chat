import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { evictWorkspaceDb, getDb, setActiveWorkspaceDb } from '~/db/client';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { registerAppearanceTools } from '~/utils/chat/appearance-tools';
import { useUserThemeOverrides } from '~/core/theme/useUserThemeOverrides';
import { registerWorkspaceChatTools } from '~/utils/chat/workspace-chat-tools';
import { readWidgetTool, runWidgetAction, widgetTarget } from '~/utils/chat/widget-tools';
import { projectedTools, widgetIssues } from '~/utils/chat/widget-authoring';
import { generatedBlock, widgetDesign } from '~~/shared/workspace-chat-home/generated';
import { createWorkspacePluginApi } from '~/composables/plugins/workspace-runtime';
import HomeTools from '../HomeTools.vue';

const identity = { userId: 'member', workspaceId: 'home-tools' };
const session = ref({ appAccessAllowed: true, session: { authenticated: true, user: { id: identity.userId },
    workspace: { id: identity.workspaceId }, role: 'owner', authorizationRevision: 1 } });
vi.mock('~/composables/auth/useLocalWorkspaceSession', () => ({
    useLocalWorkspaceSession: () => session, getLocalWorkspacePayload: () => session.value,
    getLocalWorkspaceSession: () => session.value.session,
}));
vi.mock('@vueuse/core', async original => ({
    ...await original<typeof import('@vueuse/core')>(), useDocumentVisibility: () => ref('visible'),
}));
const registry = useToolRegistry();
const theme = useUserThemeOverrides();
const cleanups: Array<() => void> = [];
const signal = new AbortController().signal;
const trusted = { isTrusted: true } as MouseEvent;
const current = () => true;
const target = (tool: string, pluginId?: string) => widgetTarget({ tool, pluginId }, identity.workspaceId)!;
const read = { tool: 'get_appearance', args: {}, bindings: [{ path: 'mode' }] };
const action = { tool: 'set_appearance_mode', args: { mode: 'dark' } };
const props = { ...identity, blockId: 'block', assetId: 'design', preview: false, visible: true, tools: { read, actions: [action] } };
const global = { stubs: { UModal: true, UButton: { name: 'HostButton', emits: ['click'], template: '<button @click="$emit(\'click\', $event)"><slot/></button>' } } };
beforeEach(async () => {
    localStorage.clear();
    session.value.session.role = 'owner';
    setHookEngine(createTypedHookEngine(createHookEngine()));
    await setActiveWorkspaceDb(identity.workspaceId).open();
    theme.switchMode('light');
    cleanups.push(registerAppearanceTools(theme), registerWorkspaceChatTools());
});
afterEach(async () => {
    while (cleanups.length) cleanups.pop()?.();
    vi.restoreAllMocks();
    const name = getDb().name;
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(identity.workspaceId);
    await Dexie.delete(name);
    setHookEngine(null);
});

it('runs opted-in native tools with no chat, rejecting synthetic clicks and incorrect modes', async () => {
    expect(target('update_appearance')).toBeUndefined();
    expect(target('get_appearance').definition).not.toHaveProperty('widget');
    const inspect = () => readWidgetTool(target(read.tool), read, identity, signal, current);
    expect(await inspect()).toEqual({ ':mode': ['light'] });
    const change = target(action.tool);
    expect(await runWidgetAction(new MouseEvent('click'), change, action, identity, signal, current)).toBe(false);
    await expect(readWidgetTool(change, { ...action, bindings: read.bindings }, identity, signal, current)).rejects.toThrow();
    expect(theme.activeMode.value).toBe('light');
    expect(await runWidgetAction(trusted, change, action, identity, signal, current)).toBe(true);
    expect(await inspect()).toEqual({ ':mode': ['dark'] });
    expect(await getDb().threads.count()).toBe(0);
    expect(await getDb().messages.count()).toBe(0);
});

it('requires confirmation for native document writes and checks the role and account', async () => {
    const call = { tool: 'workspace_create_document', args: { title: 'Daily notes',
        content: { type: 'doc', content: [{ type: 'paragraph' }] } } };
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const run = () => runWidgetAction(trusted, target(call.tool), call, identity, signal, current);
    expect(await run()).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Daily notes'));
    confirm.mockReturnValue(true);
    session.value.session.role = 'viewer';
    await expect(run()).rejects.toThrow();
    session.value.session.role = 'owner';
    await expect(runWidgetAction(trusted, target(call.tool), call, { ...identity, userId: 'other' }, signal, current)).rejects.toThrow();
    expect(await getDb().posts.count()).toBe(0);
    expect(await run()).toBe(true);
    expect((await getDb().posts.toArray()).map(p => p.title)).toEqual(['Daily notes']);
    const { registerPaletteSource } = await import('~/core/search/command-palette/registry');
    const { createDocumentPaletteSource } = await import('~/core/search/command-palette/sources/document-source');
    const { useCommandPalette, disposeCommandPalette } = await import('~/composables/search/useCommandPalette');
    const source = registerPaletteSource(createDocumentPaletteSource());
    cleanups.push(() => { disposeCommandPalette(); source.dispose(); });
    await useCommandPalette().warm();
    const search = { tool: 'workspace_search', args: { query: 'Daily', kinds: ['document'] },
        bindings: [{ repeat: 'results', path: 'source.title' }] };
    expect(await readWidgetTool(target(search.tool), search, identity, signal, current))
        .toEqual({ 'results:source.title': ['Daily notes'] });
});

it('requires personal consent, clears on revocation and never executes preview actions', async () => {
    const view = mount(HomeTools, { props, global });
    cleanups.push(() => view.unmount());
    await vi.waitFor(() => expect(view.get('button').attributes('disabled')).toBeUndefined());
    expect(view.emitted('values')).toBeUndefined();
    await view.get('button').trigger('click');
    await vi.waitFor(() => expect(view.emitted('values')?.at(-1)).toEqual([{ ':mode': ['light'] }]));
    // The registry independently persists tool names in or3.tools.enabled on a timer.
    // Widget consent must store only a digest, even after that write completes.
    const consentKey = 'or3:widget-tool:' + JSON.stringify([
        props.userId, props.workspaceId, props.blockId, props.assetId,
    ]);
    expect(localStorage.getItem(consentKey)).toMatch(/^\d{1,3}(?:-\d{1,3}){31}$/);
    const { ['or3.tools.enabled']: _preferences, ...otherStorage } = localStorage;
    expect(JSON.stringify(otherStorage)).not.toContain(read.tool);
    await view.get('button').trigger('click');
    expect(localStorage.getItem(consentKey)).toBeNull();
    expect(view.emitted('values')?.at(-1)).toEqual([undefined]);
    const changeMode = vi.spyOn(target(action.tool), 'handler');
    const modeButton = () => view.findAllComponents({ name: 'HostButton' })
        .find(button => button.text().includes('mode: dark'))!;
    await view.setProps({ preview: true });
    expect(modeButton().attributes('disabled')).toBeDefined();
    // A DOM click on a disabled button never reaches the preview guard.
    // Deliver the same host event in both modes to exercise that guard.
    modeButton().vm.$emit('click', trusted);
    await flushPromises();
    expect(changeMode).not.toHaveBeenCalled();
    expect(theme.activeMode.value).toBe('light');
    await view.setProps({ preview: false });
    expect(modeButton().attributes('disabled')).toBeUndefined();
    modeButton().vm.$emit('click', trusted);
    await vi.waitFor(() => expect(theme.activeMode.value).toBe('dark'));
    expect(changeMode).toHaveBeenCalledTimes(1);
});

it('projects declared plugin fields, derives row IDs, and fences disposed or changed registrations', async () => {
    const pluginId = 'example.tasks';
    const plugin = createWorkspacePluginApi(pluginId);
    cleanups.push(plugin.dispose);
    const tool = 'tasks_list';
    const handler = vi.fn(async () => JSON.stringify({ tasks: [{ id: 42, title: 'Walk', hidden: 'private' }] }));
    const registration = plugin.api.registerTool({
        type: 'function', function: { name: tool, description: 'List tasks', parameters: { type: 'object' } },
        widget: { mode: 'read', outputSchema: { 'tasks[].title': 'string', 'tasks[].id': 'number' } },
    }, handler);
    const operation = Promise.withResolvers<string>();
    const complete = vi.fn(() => operation.promise);
    plugin.api.registerTool({
        type: 'function', function: { name: 'tasks_complete', description: 'Complete', parameters: {
            type: 'object', properties: { id: { type: 'integer' } }, required: ['id'],
        } }, widget: { mode: 'interactive' },
    }, complete);
    const design = widgetDesign.parse({
        title: 'Tasks', fields: [], html: '<div data-repeat="tasks"><b data-bind="title"></b></div>',
        tools: { read: { tool, pluginId, args: {} }, actions: [{ tool: 'tasks_complete', pluginId, args: {},
            row: { repeat: 'tasks', path: 'id', label: 'title', argument: 'id' } }] },
    });
    expect(widgetIssues(design)).toEqual([]);
    const tools = projectedTools(design)!;
    const reader = target(tool, pluginId);
    expect(target(tool)).toBeUndefined();
    expect(target(tool, 'another')).toBeUndefined();
    const spec = tools.read!;
    await expect(readWidgetTool(reader, { ...spec, bindings: [{ repeat: 'tasks', path: 'hidden' }] }, identity, signal, current)).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
    const view = mount(HomeTools, { props: { ...props, tools }, global });
    cleanups.push(() => view.unmount());
    await vi.waitFor(() => expect(view.get('button').attributes('disabled')).toBeUndefined());
    await view.get('button').trigger('click');
    await vi.waitFor(() => expect(view.text()).toContain('Walk'));
    expect(view.emitted('values')?.at(-1)).toEqual([{ 'tasks:title': ['Walk'], 'tasks:id': [42] }]);
    expect(complete).not.toHaveBeenCalled();
    // Component boundary simulation only. DOM-dispatched clicks are untrusted.
    view.findAllComponents({ name: 'HostButton' }).at(-1)!.vm.$emit('click', trusted);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith({ id: 42 }, expect.objectContaining({ origin: 'widget', threadId: null })));
    // The host may rebuild row buttons while the original action is in flight.
    await view.setProps({ tools: structuredClone(tools) });
    session.value = { ...session.value, session: { ...session.value.session } };
    operation.resolve('{}');
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    expect(view.text()).toContain('Done');
    registration.dispose();
    await vi.waitFor(() => expect(view.emitted('values')?.at(-1)).toEqual([undefined]));
    await expect(readWidgetTool(reader, spec, identity, signal, current)).rejects.toThrow();
});

it('rejects mixed sources, credentials, cross-plugin wiring and publisher-controlled policies', () => {
    const block = { kind: 'generated', id: crypto.randomUUID(), assetId: crypto.randomUUID(), title: 'Test', fields: [], tools: props.tools };
    expect(generatedBlock.parse(block)).toEqual(block);
    for (const patch of [
        { source: { format: 'json', url: 'https://example.org/' } },
        { action: { label: 'Prompt', prompt: 'Run' } },
        { tools: { read: { ...read, args: { apiKey: 'secret' } } } },
        { tools: { actions: [{ ...action, mode: 'read' }] } },
        { tools: { read, actions: [{ ...action, row: { repeat: 'tasks', path: 'id', label: 'title', argument: 'id' } }] } },
    ]) expect(generatedBlock.safeParse({ ...block, ...patch }).success).toBe(false);
});

it('shares a read between panes, refreshes after an action, and invalidates approval when the design changes', async () => {
    const a = mount(HomeTools, { props, global });
    const b = mount(HomeTools, { props, global });
    cleanups.push(() => a.unmount(), () => b.unmount());
    const handler = vi.spyOn(target(read.tool), 'handler');
    await vi.waitFor(() => expect(a.get('button').attributes('disabled')).toBeUndefined());
    await a.get('button').trigger('click');
    await vi.waitFor(() => expect(b.emitted('values')?.at(-1)).toEqual([{ ':mode': ['light'] }]));
    expect(handler).toHaveBeenCalledTimes(1);
    a.findAllComponents({ name: 'HostButton' }).at(-1)!.vm.$emit('click', trusted);
    await vi.waitFor(() => expect(b.emitted('values')?.at(-1)).toEqual([{ ':mode': ['dark'] }]));
    expect(handler).toHaveBeenCalledTimes(2);
    await b.setProps({ assetId: 'updated' });
    expect(b.emitted('values')?.at(-1)).toEqual([undefined]);
    expect(b.text()).toContain('Allow automatic reads');
    session.value.session.authorizationRevision++;
    await vi.waitFor(() => expect(a.emitted('values')?.at(-1)).toEqual([undefined]));
});

it('does not run disabled, chat-only, conflicting or server tools or show a result after revocation', async () => {
    const handler = vi.fn(() => '{"mode":"light"}');
    for (const options of [
        { enabled: false }, { requiresChatOptIn: true }, { runtime: 'server' as const },
        { workflowPolicy: { sideEffect: 'destructive' as const } },
    ]) {
        const handle = registry.registerTool({
            ...target(read.tool).definition, function: { ...target(read.tool).definition.function, name: 'private_tool' },
            widget: { mode: 'read', outputSchema: { mode: 'string' } },
        }, handler, { enabled: true, ...options });
        expect(target('private_tool')).toBeUndefined();
        handle.dispose();
    }
    const tool = target(read.tool);
    vi.spyOn(tool, 'handler').mockImplementationOnce(() => {
        tool.enabled.value = false;
        return '{"mode":"private"}';
    });
    await expect(readWidgetTool(tool, read, identity, signal, current)).rejects.toThrow();
    tool.enabled.value = true;
    expect(handler).not.toHaveBeenCalled();
});

it('keeps portable tools off in chat and requires an editor gesture for each manual invocation', async () => {
    const handler = vi.fn(() => '{"mode":"light"}');
    const pluginId = 'tasks.example';
    const spec = { ...read, tool: 'portable_read', pluginId };
    const handle = registry.registerTool({
        ...target(read.tool).definition, function: { ...target(read.tool).definition.function, name: spec.tool },
        widget: { mode: 'read', outputSchema: { mode: 'string' } }, ui: { defaultEnabled: false },
    }, handler, { manualWidget: true, ownerPluginId: pluginId });
    cleanups.push(() => handle.dispose());
    const tool = target(spec.tool, pluginId);
    expect(tool.enabled.value).toBe(false);
    const view = mount(HomeTools, { props: { ...props, tools: { read: spec } }, global: { stubs: {
        ...global.stubs, UModal: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
    } } });
    cleanups.push(() => view.unmount());
    expect(view.text()).not.toContain('Allow automatic reads');
    await view.get('button').trigger('click');
    expect(handler).not.toHaveBeenCalled();
    view.getComponent({ name: 'HostButton' }).vm.$emit('click', trusted);
    await vi.waitFor(() => expect(view.text()).toContain('Run once'));
    expect(handler).not.toHaveBeenCalled();
    view.findAllComponents({ name: 'HostButton' }).at(-1)!.vm.$emit('click', trusted);
    await vi.waitFor(() => expect(view.emitted('values')?.at(-1)).toEqual([{ ':mode': ['light'] }]));
    expect(handler).toHaveBeenCalledTimes(1);
    handler.mockClear();
    const run = (event?: MouseEvent) => readWidgetTool(tool, spec, identity, signal, current, event);
    await expect(run()).rejects.toThrow();
    await expect(run(new MouseEvent('click'))).rejects.toThrow();
    session.value.session.role = 'viewer';
    await expect(run(trusted)).rejects.toThrow();
    session.value.session.role = 'owner';
    expect(handler).not.toHaveBeenCalled();
    await expect(run(trusted)).resolves.toEqual({ ':mode': ['light'] });
    registry.setEnabled(spec.tool, false);
    expect(target(spec.tool, pluginId)).toBeUndefined();
    await expect(run(trusted)).rejects.toThrow();
    expect(handler).toHaveBeenCalledTimes(1);
});

it('discards a pre-action result even if the old reader ignores cancellation', async () => {
    const { subscribeSource } = await import('../widget-source-runtime');
    const pending = Promise.withResolvers<{ rows: []; values: { ':state': string[] } }>();
    const reader = vi.fn().mockReturnValueOnce(pending.promise)
        .mockResolvedValue({ rows: [], values: { ':state': ['completed'] } });
    const sub = subscribeSource('tool:stale', reader);
    try {
        sub.visible(true);
        sub.retry();
        await vi.waitFor(() => expect(sub.state.values).toEqual({ ':state': ['completed'] }));
        pending.resolve({ rows: [], values: { ':state': ['pending'] } });
        await pending.promise;
        expect(sub.state.values).toEqual({ ':state': ['completed'] });
        expect(reader).toHaveBeenCalledTimes(2);
    } finally { sub.dispose(); }
});
