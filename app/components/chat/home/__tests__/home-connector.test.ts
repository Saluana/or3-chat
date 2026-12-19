import { subscribeSource } from '../widget-source-runtime';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import HomeConnector from '../HomeConnector.vue';
import { connectorValues as project } from '~~/shared/workspace-chat-home/connector';

const connectorValues = (spec: Parameters<typeof project>[0], result: Record<string, unknown>) => project(spec, result, vi.fn());
const read = vi.fn();
const row = { cloud: true, id: crypto.randomUUID(), name: 'Notes', grant: 'member', revision: 'one',
    action: { name: 'search', toolName: 'notes_search' } };
const rows = ref([row]);
vi.mock('~/composables/connectors/useConnectors', () => ({
    widgetReads: () => rows.value, readWidgetConnector: (...args: unknown[]) => read(...args),
    useConnectors: () => ({ ready: ref(true) }),
}));
vi.mock('@vueuse/core', async original => ({
    ...await original<typeof import('@vueuse/core')>(), useDocumentVisibility: () => ref('visible'),
}));
const connector = { id: row.id, tool: 'search', args: {}, bindings: [{ path: 'title' }] };
const render = () => mount(HomeConnector, {
    props: { userId: 'user', workspaceId: 'ws', blockId: 'block', assetId: 'asset', connector, visible: true, preview: false },
    global: { stubs: { UButton: { template: '<button><slot/></button>' } } },
});

it('requires scoped consent, shares reads, pauses hidden panes and clears data on disconnect', async () => {
    localStorage.clear();
    const values = { ':title': ['private'] };
    read.mockResolvedValueOnce(values);
    const a = render();
    const b = render();
    await vi.waitFor(() => expect(a.get('button').attributes('disabled')).toBeUndefined());
    expect(read).not.toHaveBeenCalled();
    await a.get('button').trigger('click');
    await vi.waitFor(() => expect(b.emitted('values')?.at(-1)).toEqual([values]));
    expect(read).toHaveBeenCalledTimes(1);
    a.unmount();
    b.unmount();
    read.mockImplementation(() => new Promise(() => {}));
    const c = render();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await c.setProps({ visible: false });
    expect(read.mock.calls[1]![3].aborted).toBe(true);
    await c.setProps({ visible: true });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    rows.value = [];
    await vi.waitFor(() => expect(c.text()).toContain('Dashboard'));
    expect(read.mock.calls[2]![3].aborted).toBe(true);
    rows.value = [{ ...row, grant: 'different' }];
    await vi.waitFor(() => expect(c.get('button').attributes('disabled')).toBeUndefined());
    expect(c.text()).toContain('Allow automatic reads');
    expect(read).toHaveBeenCalledTimes(3);
    c.unmount();
});

it('projects only requested scalars from structured, JSON and plain responses', () => {
    expect(connectorValues(connector, { content: [{ type: 'text', text: '{"title":"A","hidden":"B"}' }] }))
        .toEqual({ ':title': ['A'] });
    expect(connectorValues({ ...connector, bindings: [{ path: 'text' }] }, { content: [{ type: 'text', text: 'hello' }] }))
        .toEqual({ ':text': ['hello'] });
    expect(connectorValues({ ...connector, bindings: [{ repeat: 'list', path: 'title' }], limit: 1 },
        { structuredContent: { list: [{ title: 'A' }, { title: 'B' }] } })).toEqual({ 'list:title': ['A'] });
});

it('does not replay private values while retrying a failed connector refresh', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ rows: [], values: { ':title': ['sensitive'] } })
        .mockRejectedValueOnce(Error('Denied')).mockImplementation(() => new Promise(() => {}));
    const reader = subscribeSource('connector:failure', fetch);
    try {
        reader.visible(true);
        await vi.waitFor(() => expect(reader.state.values).toBeDefined());
        reader.retry();
        await vi.waitFor(() => expect(reader.state.error).toBeTruthy());
        reader.retry();
        expect(reader.state.busy).toBe(true);
        expect(reader.state.values).toBeUndefined();
    } finally { reader.dispose(); }
});

it('keeps checking an approval instead of asking for one while its digest is computed', async () => {
    localStorage.clear();
    rows.value = [row];
    let release!: () => void;
    const original = crypto.subtle.digest.bind(crypto.subtle);
    const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce((...args) =>
        new Promise(resolve => { release = () => resolve(original(...args)); }));
    const c = render();
    try {
        await vi.waitFor(() => expect(digest).toHaveBeenCalled());
        expect(c.text()).toContain('Checking connectors');
        expect(c.text()).not.toContain('Allow automatic reads');
        release();
        await vi.waitFor(() => expect(c.text()).toContain('Allow automatic reads'));
        expect(c.text()).not.toContain('Checking connectors');
    } finally {
        digest.mockRestore();
        c.unmount();
    }
});
