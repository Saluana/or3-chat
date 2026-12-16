import { afterEach, expect, it, vi } from 'vitest';
import { readMemory, updateMemory } from '~/components/chat/home/widget-memory';
import { workspaceHomeAssetIds, WorkspaceHomeLayoutSchema } from '~~/shared/workspace-chat-home/schema';
import { widgetDesign, widgetPrompt } from '~~/shared/workspace-chat-home/generated';
import { reconcileHomeWidgets, timerFields } from '~/components/chat/home/home-widget-draft';
import { widgetIssues } from '../widget-authoring';
import { registerHomeWidgetTools } from '../home-widget-tools';
import { useToolRegistry } from '../tool-registry';

const workspaceId = 'test-workspace';
const role = vi.hoisted(() => ({ value: 'owner' }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    getCachedSessionPayload: () => ({
        session: { workspace: { id: 'test-workspace' }, role: role.value },
        workspaceHome: { canUploadArtwork: true },
    }),
}));
vi.mock('../workspace-access', () => ({
    workspaceToolsAvailable: () => true,
    captureWorkspaceOperation: () => ({ workspaceId, assertCurrent: vi.fn() }),
}));
const prefs = vi.hoisted(() => ({ enabled: true, connectorsEnabled: true, tools: { 'or3_connector_grant_private-grant': true } }));
vi.mock('../tool-preferences', async original => ({
    ...await original<typeof import('../tool-preferences')>(), readChatToolPreferences: async () => prefs,
}));
const serviceId = crypto.randomUUID();
vi.mock('~/composables/connectors/useConnectors', () => ({
    widgetReads: () => [{ id: serviceId, name: 'Notes', grant: 'private-grant',
        action: { name: 'list_notes', label: 'Notes', parameters: {
            type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false,
        } } }],
}));
const design = {
    title: 'Studio', html: '<span data-field="event"></span>',
    fields: [{ key: 'event', label: 'Event', type: 'text' as const, value: 'Launch' }],
    action: { label: 'Plan', prompt: 'Plan {{event}}' },
};
afterEach(() => {
    vi.unstubAllGlobals();
    role.value = 'owner';
});

it('registers owner-only previews, preserves the placement on edits and never writes from a tool', async () => {
    const registry = useToolRegistry();
    const dispose = registerHomeWidgetTools();
    const context = { workspaceId, threadId: 'chat', abortSignal: new AbortController().signal,
        subject: null, callId: 'call', messageId: null, requestId: 'request' };
    const fetch = vi.fn().mockResolvedValue({ revision: 7, canEdit: true, canUploadArtwork: true });
    vi.stubGlobal('$fetch', fetch);
    try {
        const create = registry.getTool('create_home_widget')!;
        expect(create.available?.(context)).toBe(true);
        const guide = registry.getTool('get_widget_guide')!;
        const validate = registry.getTool('validate_widget')!;
        const sections = ['design', 'layout', 'images', 'theming', 'data', 'tools', 'memory', 'animation', 'examples', 'editing'];
        for (const topic of sections) {
            const section = String(await guide.handler({ topic }, context));
            expect(section).toContain('<img data-src=');
            expect(section).toContain('source.imageHost');
            expect(section.startsWith('## ' + topic)).toBe(true);
            expect(section.match(/^## /gm)).toHaveLength(1);
        }
        expect(String(await guide.handler({}, context)).match(/^## /gm)).toHaveLength(sections.length);
        expect(fetch).not.toHaveBeenCalled();
        const examples = String(await guide.handler({ topic: 'examples' }, context)).split('\n').filter(line => line.startsWith('{'));
        expect(examples.length).toBeGreaterThan(2);
        for (const sample of examples) {
            expect(JSON.parse(String(await validate.handler(JSON.parse(sample), context)))).toEqual({ valid: true, issues: [] });
        }
        for (const html of ['<script>foo()</script>', '<div data-field="missing"></div>', '<button data-timer="a"></button>',
            '<div data-news></div>', '<div data-countdown="event"></div>', '<span style="background:url(https://example.com)">Test</span>']) {
            const invalid = { ...design, html };
            const result = JSON.parse(String(await validate.handler(invalid, context)));
            expect(result.valid).toBe(false);
            await expect(create.handler(invalid, context)).rejects.toThrow(result.issues[0]);
        }
        const catalog = registry.getTool('list_widget_connectors')!;
        const tools = String(await catalog.handler({}, context));
        expect(tools).toContain(serviceId);
        expect(tools).not.toContain('private-grant');
        const pick = { id: serviceId, tool: 'list_notes' };
        expect(String(await catalog.handler(pick, context))).toContain('count');
        const notes = { title: 'Notes', fields: [], html: '<div data-bind="title" data-format="markdown"></div>',
            connector: { ...pick, args: { count: 1 } } };
        for (const disabled of [true, false]) {
            prefs.connectorsEnabled = !disabled;
            prefs.tools['or3_connector_grant_private-grant'] = disabled;
            expect(await catalog.handler(pick, context)).toBe('[]');
            await expect(create.handler(notes, context)).rejects.toThrow('list_widget_connectors');
        }
        prefs.connectorsEnabled = prefs.tools['or3_connector_grant_private-grant'] = true;
        const draft = JSON.parse(String(await create.handler(notes, context)));
        expect(draft.block.connector).toEqual({ ...notes.connector, bindings: [{ path: 'title' }] });
        for (const invalid of [{ ...notes, connector: { ...pick, args: {} } }, { ...notes, action: design.action },
            { ...notes, source: { format: 'json', url: 'https://example.org/data' } }]) {
            await expect(create.handler(invalid, context)).rejects.toThrow();
        }
        const images = String(await guide.handler({ topic: 'images' }, context));
        const sprite = JSON.parse(images.split('\n').find(line => line.startsWith('{'))!);
        expect(JSON.parse(String(await validate.handler(sprite, context)))).toEqual({ valid: true, issues: [] });
        const card = JSON.parse(String(await create.handler(sprite, context)));
        expect(card.block.source).toMatchObject({ imageHost: 'raw.githubusercontent.com',
            bindings: expect.arrayContaining([{ path: 'sprites.front_default', image: true }]) });
        const live = JSON.parse(String(await create.handler({
            ...design, html: '<strong data-bind="btc.usd"></strong>',
            source: { format: 'json', url: 'https://example.org/data' },
        }, context)));
        expect(live.block.source.bindings).toEqual([{ path: 'btc.usd' }]);
        const preview = JSON.parse(String(await create.handler(design, context)));
        expect(preview).toMatchObject({ workspaceId, revision: 7, replace: false, block: { title: 'Studio' } });
        expect(widgetPrompt(preview.block)).toBe('Plan Launch');
        const layout = { version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks: [preview.block] }] }] };
        expect(workspaceHomeAssetIds(WorkspaceHomeLayoutSchema.parse(layout))).toEqual([preview.block.assetId]);
        expect(WorkspaceHomeLayoutSchema.safeParse({ ...layout, backdrop: { light: { assetId: preview.block.assetId } } }).success).toBe(false);
        fetch.mockResolvedValue({ revision: 8, canEdit: true, canUploadArtwork: true, layout });
        const update = registry.getTool('update_home_widget')!;
        const inspect = registry.getTool('get_chat_home')!;
        fetch.mockResolvedValueOnce({ revision: 7, canEdit: true, canUploadArtwork: true, layout })
            .mockResolvedValueOnce(design.html);
        const inspected = JSON.parse(String(await inspect.handler({ id: preview.block.id }, context)));
        expect(inspected.revision).toBe(7);
        for (const revision of [undefined, inspected.revision]) {
            const stale = { ...design, title: 'Stale', id: inspected.id, revision };
            expect(JSON.parse(String(await validate.handler(stale, context))).valid).toBe(false);
            await expect(update.handler(stale, context)).rejects.toThrow(/revision/);
        }
        expect(JSON.parse(String(await create.handler(design, context)))).toMatchObject({ revision: 8, replace: false });
        fetch.mockResolvedValueOnce({ revision: 8, canEdit: true, canUploadArtwork: true, layout })
            .mockResolvedValueOnce(design.html);
        await expect(update.handler({ ...design, id: preview.block.id, revision: 8 }, context)).rejects.toThrow(/No changes/);
        fetch.mockResolvedValueOnce({ revision: 8, canEdit: true, canUploadArtwork: true, layout })
            .mockResolvedValueOnce(design.html);
        const edit = JSON.parse(String(await update.handler({ ...design, title: 'Edited', id: preview.block.id, revision: 8 }, context)));
        expect(edit.block.id).toBe(preview.block.id);
        expect(edit.block.assetId).not.toBe(preview.block.assetId);
        const source = { format: 'feed', url: 'https://example.org/rss' };
        fetch.mockResolvedValueOnce({ revision: 8, canEdit: true, canUploadArtwork: true, layout })
            .mockResolvedValueOnce(design.html);
        const changed = JSON.parse(String(await update.handler({ ...design, source, id: preview.block.id, revision: 8 }, context)));
        expect(changed.block.source).toEqual(source);
        expect(fetch.mock.calls.every(([url]) => String(url).startsWith('/api/workspaces/home'))).toBe(true);
        expect(fetch.mock.calls.every(([, options]) => !options.method && !options.body)).toBe(true);
        fetch.mockResolvedValueOnce({ revision: 8, canEdit: true, canUploadArtwork: true, layout })
            .mockResolvedValueOnce(design.html);
        expect(String(await validate.handler({ ...design, id: preview.block.id, revision: 8 }, context))).toContain('No changes');
        role.value = 'viewer';
        await expect(guide.handler({}, context)).rejects.toThrow(/owner/);
        await expect(validate.handler(design, context)).rejects.toThrow(/owner/);
        expect(create.available?.(context)).toBe(false);
        await expect(create.handler(design, context)).rejects.toThrow(/owner/);
    } finally { dispose(); }
    expect(registry.getTool('create_home_widget')).toBeUndefined();
});

it('rejects oversized UTF-8, invalid dates and ambiguous fields', () => {
    expect(widgetDesign.safeParse({ ...design, html: '🌿'.repeat(16385) }).success).toBe(false);
    expect(widgetDesign.safeParse({ ...design, fields: [...design.fields, ...design.fields] }).success).toBe(false);
    expect(widgetDesign.safeParse({ ...design, fields: [{ ...design.fields[0], type: 'date', value: '2026-02-30' }] }).success).toBe(false);
});

it('stores isolated personal progress, merges concurrent keys and bounds retained data', async () => {
    const id = crypto.randomUUID();
    const key = JSON.stringify(['alice', workspaceId, id]);
    await Promise.all(Array.from({ length: 50 }, (_, i) => updateMemory(key, { key: 'k' + i, value: true })));
    await expect(updateMemory(key, { key: 'extra', value: true })).rejects.toThrow();
    expect(Object.keys(await readMemory(key))).toHaveLength(50);
    expect(await readMemory(JSON.stringify(['bob', workspaceId, id]))).toEqual({});
    await updateMemory(key, null);
    expect(await readMemory(key)).toEqual({});
});

it('bounds check and timer memory together and validates only timer durations', () => {
    const checks = Array.from({ length: 49 }, (_, i) => '<button data-check="c' + i + '">Check</button>').join('');
    const html = checks + '<button data-timer="focus" data-minutes="duration"></button>';
    expect(timerFields(html)).toEqual(new Set(['duration']));
    const timer = (value: string) => widgetDesign.parse({ title: 'Timer', html, fields: [
        { key: 'duration', label: 'Minutes', type: 'number', value },
        { key: 'offset', label: 'Offset', type: 'number', value: '-5' },
    ] });
    for (const value of ['1', '1440']) expect(widgetIssues(timer(value))).toEqual([]);
    for (const value of ['0.5', '0', '1441']) expect(widgetIssues(timer(value)).join()).toContain('1440');
    expect(widgetIssues({ ...timer('1'), html: html + '<button data-check="extra">Extra</button>' }).join()).toContain('50');
});

it('keeps local layout edits while reconciling added, retired and replaced widgets without mutating the draft', () => {
    const widget = () => ({ kind: 'generated', title: crypto.randomUUID(), id: crypto.randomUUID(), assetId: crypto.randomUUID(), fields: [] });
    const old = { ...widget(), action: design.action };
    const replacement = { ...widget(), id: old.id };
    const added = widget();
    const removed = widget();
    const text = { kind: 'text', id: 'text', text: 'Local copy' };
    const layout = (...blocks: unknown[]) => WorkspaceHomeLayoutSchema.parse({
        version: 1, rows: [{ id: 'row', columns: 1, cells: [{ id: 'cell', span: 1, blocks }] }],
    });
    const draft = layout(text, old, removed);
    const result = reconcileHomeWidgets(draft, layout(replacement, added));
    expect(result.retired).toEqual([old.title, removed.title]);
    expect(result.added).toBe(1);
    expect(result.layout?.rows.flatMap(row => row.cells.flatMap(cell => cell.blocks))).toEqual([text, replacement, added]);
    expect(draft).toEqual(layout(text, old, removed));
    const custom = { ...old, fields: [{ key: 'event', label: 'Event', type: 'text', value: 'Local' }] };
    const duplicate = { ...custom, id: crypto.randomUUID() };
    expect(reconcileHomeWidgets(layout(old, duplicate), layout(old)).layout).toEqual(layout(old, duplicate));
    const settings = reconcileHomeWidgets(layout(custom), layout(old));
    expect(settings.settings).toEqual([old.title]);
    expect(settings.layout).toEqual(layout(custom));
    const full = layout(...Array.from({ length: 32 }, (_, i) => ({ ...text, id: 'text' + i })));
    expect(reconcileHomeWidgets(full, layout(added)).layout).toBeUndefined();
});

it('derives bounded paths from the template and rejects unsupported bindings', async () => {
    const { projectedSource } = await import('../widget-authoring');
    const source = { format: 'json' as const, url: 'https://example.org/data' };
    const html = '<span data-bind="btc.usd"></span><article data-repeat="items" data-class-if="move gt 0 up"><span data-bind="move"></span></article>';
    expect(widgetIssues({ ...design, html, source })).toEqual([]);
    expect(projectedSource({ ...design, html, source })?.bindings).toEqual([
        { path: 'btc.usd' }, { path: 'move', repeat: 'items' },
    ]);
    expect(widgetIssues({ ...design, html })).toContain('Live bindings require a source.');
    for (const invalid of ['<style data-bind="css"></style>', '<b data-bind="constructor.name"></b>',
        '<article data-repeat="$"><button data-check="x" data-bind="name"></button></article>',
        '<span data-format="bogus" data-bind="x"></span>', '<span data-progress="x"></span>',
        '<span data-if="eval(x)"></span>', '<div data-repeat="$"><b data-repeat="inner" data-bind="x"></b></div>']) {
        expect(widgetIssues({ ...design, source, html: invalid }).length).toBeGreaterThan(0);
    }
});

it('derives image, link and style paths and rejects unapproved destinations and unbound alerts', async () => {
    const { projectedSource } = await import('../widget-authoring');
    const source = { format: 'json' as const, url: 'https://example.org/data', imageHost: 'cdn.example.org',
        alert: { path: 'price', when: 'change' as const } };
    const html = '<img data-src="photo" alt="Cover"><a data-href="page" data-classes="price gt 10 high;price lt 5 low" data-bind="name"></a>';
    expect(widgetIssues({ ...design, html, source })).toEqual([]);
    expect(projectedSource({ ...design, html, source })?.bindings).toEqual(expect.arrayContaining([
        { path: 'photo', image: true }, { path: 'price' }, { path: 'page', link: true },
    ]));
    for (const invalid of [html.replace('data-href', 'href'), html.replace('data-src', 'src'),
        html.replaceAll('price', 'cost'), html.replace('gt 10', 'bad syntax')]) {
        expect(widgetIssues({ ...design, html: invalid, source }).length).toBeGreaterThan(0);
    }
});

it('discovers and validates selected widget tools without executing them', async () => {
    const registry = useToolRegistry();
    const dispose = registerHomeWidgetTools();
    const handler = vi.fn(() => '{"total":5}');
    const name = 'example_count';
    const pluginId = 'example';
    const tool = registry.registerTool({
        type: 'function', function: { name, description: 'Count items', parameters: {
            type: 'object', additionalProperties: false, properties: { count: { type: 'number' } },
        } },
        widget: { mode: 'read', outputSchema: { total: 'number' } },
    }, handler, { ownerPluginId: pluginId });
    const context = { workspaceId, threadId: 'chat', abortSignal: new AbortController().signal,
        subject: null, callId: 'call', messageId: null, requestId: 'request' };
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ revision: 7, canEdit: true, canUploadArtwork: true }));
    const catalog = () => registry.getTool('list_widget_tools')!.handler({ tool: name }, context);
    const read = { tool: name, pluginId, args: {} };
    const widget = { title: 'Counter', fields: [], html: '<span data-bind="total"></span>', tools: { read } };
    const create = (args: Record<string, unknown>) => registry.getTool('create_home_widget')!.handler(args, context);
    try {
        expect(JSON.parse(await catalog())).toMatchObject([{ tool: name, pluginId, mode: 'read', outputSchema: { total: 'number' } }]);
        expect(JSON.parse(await create(widget)).block.tools.read).toEqual({ ...read, bindings: [{ path: 'total' }] });
        for (const invalid of [
            { ...widget, html: '<span data-bind="unknown"></span>' },
            { ...widget, tools: { read: { ...read, args: { count: 'no' } } } },
            { ...widget, tools: { read: { ...read, pluginId: undefined } } },
            { ...widget, tools: { actions: [read] }, html: '<div>Counter</div>' },
        ]) await expect(create(invalid)).rejects.toThrow();
        Object.assign(prefs.tools, { [name]: false });
        expect(await catalog()).toBe('[]');
        await expect(create(widget)).rejects.toThrow(/list_widget_tools/);
        expect(handler).not.toHaveBeenCalled();
    } finally {
        Reflect.deleteProperty(prefs.tools, name);
        tool.dispose();
        dispose();
    }
});
