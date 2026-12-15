import type { WidgetPayload, WidgetSource } from '~~/shared/workspace-chat-home/source';
import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import HomeSource from '../HomeSource.vue';

const url = 'https://example.org/feed?q=local';
const props = { userId: 'alice', workspaceId: 'one', id: 'first', source: { url, format: 'feed' } as WidgetSource,
    preview: false, visible: true };
const fetchRows = vi.fn(async (): Promise<WidgetPayload> => ({ rows: [{ title: 'Front page' }] }));
const render = (changes: Partial<typeof props> = {}) => {
    vi.stubGlobal('$fetch', fetchRows);
    return mount(HomeSource, { props: { ...props, ...changes },
        global: { stubs: { UButton: { template: '<button><slot /></button>' } } } });
};
afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    fetchRows.mockClear();
});

it('allows once without granting future widget loads', async () => {
    const widget = render();
    await widget.get('button').trigger('click');
    await vi.waitFor(() => expect(widget.text()).toContain('Front page'));
    widget.unmount();
    const fresh = render();
    await vi.waitFor(() => expect(fresh.findAll('button')[1]?.element.disabled).toBe(false));
    expect(fetchRows).toHaveBeenCalledTimes(1);
    fresh.unmount();
});

it('remembers the exact source across widget ids and revokes access across open views', async () => {
    const widget = render({ preview: true });
    await vi.waitFor(() => expect(widget.findAll('button')[1]?.element.disabled).toBe(false));
    await widget.findAll('button')[1]!.trigger('click');
    await vi.waitFor(() => expect(widget.text()).toContain('Front page'));
    widget.unmount();
    const home = render({ id: 'second' });
    const other = render({ id: 'third' });
    await vi.waitFor(() => expect(home.text() + other.text()).toMatch(/Front page.*Front page/));
    for (const change of [{ userId: 'bob' }, { workspaceId: 'two' }, { source: { ...props.source, url: url + '2' } }]) {
        const unrelated = render(change);
        await vi.waitFor(() => expect(unrelated.findAll('button')[1]?.element.disabled).toBe(false));
        expect(unrelated.text()).toContain('Always allow');
        unrelated.unmount();
    }
    expect(fetchRows).toHaveBeenCalledTimes(3);
    await home.get('button').trigger('click');
    expect(other.text()).toContain('Always allow');
    home.unmount();
    other.unmount();
});

it('delivers only approved live data and clears the snapshot on disconnect', async () => {
    const values = { ':price': [42] };
    fetchRows.mockResolvedValueOnce({ rows: [], values });
    const widget = render({ source: { url, format: 'json', bindings: [{ path: 'price' }] } });
    expect(fetchRows).not.toHaveBeenCalled();
    await widget.get('button').trigger('click');
    await vi.waitFor(() => expect(widget.emitted('values')).toEqual([[values]]));
    expect(widget.find('ul').exists()).toBe(false);
    await widget.get('button').trigger('click');
    expect(widget.emitted('values')?.at(-1)).toEqual([undefined]);
    widget.unmount();
});
