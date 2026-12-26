import { widgetStorage } from '../widget-alert-state';
import type { WidgetPayload, WidgetSource } from '~~/shared/workspace-chat-home/source';
import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import HomeSource from '../HomeSource.vue';
import WidgetAlerts from '../WidgetAlerts.vue';
const push = vi.fn();
vi.mock('~/composables/notifications/useNotifications', () => ({ useNotifications: () => ({ push }) }));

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

it('requires a fresh grant before reading a different parameter or adding an image host', async () => {
    const source = { ...props.source, parameter: { key: 'q', label: 'City', options: ['Toronto', 'Dublin'] } };
    const widget = render({ source });
    await vi.waitFor(() => expect(widget.findAll('button')[1]?.element.disabled).toBe(false));
    await widget.findAll('button')[1]!.trigger('click');
    await vi.waitFor(() => expect(fetchRows).toHaveBeenCalledTimes(1));
    await widget.get('select').setValue('1');
    await vi.waitFor(() => expect(widget.text()).toContain('q=Dublin'));
    expect(fetchRows).toHaveBeenCalledTimes(1);
    await widget.get('button').trigger('click');
    await vi.waitFor(() => expect(fetchRows).toHaveBeenCalledTimes(2));
    await widget.setProps({ source: { ...source, imageHost: 'cdn.example.org' } });
    await vi.waitFor(() => expect(widget.text()).toContain('Includes images'));
    expect(fetchRows).toHaveBeenCalledTimes(2);
    widget.unmount();
});

it('continues opted-in alerts after Home closes, fires once per crossing and stops on disconnect', async () => {
    const source = { ...props.source, format: 'json' as const, refreshMinutes: 1, bindings: [{ path: 'price' }],
        alert: { path: 'price', when: 'below' as const, value: 10 } };
    const desktop = vi.fn();
    const requestPermission = vi.fn().mockResolvedValue('granted');
    vi.stubGlobal('Notification', class {
        static requestPermission = requestPermission;
        static permission = 'granted';
        constructor() { desktop(); }
    });
    for (const price of [11, 9, 8, 10, 7]) fetchRows.mockResolvedValueOnce({ rows: [], values: { ':price': [price] } });
    const widget = render({ source });
    await vi.waitFor(() => expect(widget.findAll('button')[1]?.element.disabled).toBe(false));
    await widget.findAll('button')[1]!.trigger('click');
    await vi.waitFor(() => expect(fetchRows).toHaveBeenCalledTimes(1));
    await widget.get('input').setValue(true);
    expect(requestPermission).not.toHaveBeenCalled();
    await widget.get('button').trigger('click');
    await vi.waitFor(() => expect(widget.text()).toContain('Disable desktop'));
    const background = mount(WidgetAlerts, { props: {
        user: 'alice', workspace: 'one', layout: { version: 1, rows: [{ id: 'r', columns: 1, cells: [
            { id: 'c', span: 1, blocks: [{ kind: 'generated', id: props.id, assetId: crypto.randomUUID(),
                title: 'Price', fields: [], source }] },
        ] }] },
    }, global: { stubs: { UButton: true } } });
    await vi.waitFor(() => expect(localStorage.getItem('or3:widget-source:["alice","one","first"]:sample')).toBe('false'));
    vi.useFakeTimers();
    try {
        widget.unmount();
        await vi.advanceTimersByTimeAsync(240001);
        expect(push).toHaveBeenCalledTimes(2);
        expect(push).toHaveBeenCalledWith({ type: 'widget', title: 'Price', body: 'price went below 10.' });
        expect(desktop).toHaveBeenCalledTimes(2);
        const visible = render({ source });
        await vi.waitFor(() => expect(visible.text()).toContain('Disconnect'));
        await visible.findAll('button').at(-1)!.trigger('click');
        visible.unmount();
        const count = fetchRows.mock.calls.length;
        await vi.advanceTimersByTimeAsync(120000);
        expect(fetchRows).toHaveBeenCalledTimes(count);
    } finally {
        background.unmount();
        vi.useRealTimers();
    }
});

it('keeps preview parameters and published alert preferences separate', async () => {
    const key = widgetStorage(props.userId, props.workspaceId, props.id);
    const source = { ...props.source, parameter: { key: 'q', label: 'City', options: ['Toronto', 'Dublin'] } };
    for (const suffix of ['option', 'sample', 'desktop', 'alerts']) localStorage.setItem(key + ':' + suffix, '0');
    const preview = render({ preview: true, source });
    await preview.get('select').setValue('1');
    window.dispatchEvent(new Event('or3-widget-options'));
    expect(preview.get('select').element.value).toBe('1');
    for (const suffix of ['option', 'sample', 'desktop', 'alerts']) expect(localStorage.getItem(key + ':' + suffix)).toBe('0');
    preview.unmount();
});

it('pauses alerts for an unapproved option, then keeps that selection and alert after reordering', async () => {
    const parameter = { key: 'q', label: 'ID', options: ['14', '25'] };
    const source = { ...props.source, url: 'https://example.org/choices', format: 'json' as const, parameter,
        bindings: [{ path: 'price' }], alert: { path: 'price', when: 'change' as const } };
    const widget = render({ source });
    const allow = async () => {
        await vi.waitFor(() => expect(widget.findAll('button')[1]?.element.disabled).toBe(false));
        await widget.findAll('button')[1]!.trigger('click');
        await vi.waitFor(() => expect(widget.find('input').exists()).toBe(true));
    };
    try {
        await allow();
        await widget.get('input').setValue(true);
        const key = widgetStorage(props.userId, props.workspaceId, props.id);
        localStorage.setItem(key + ':sample', '44');
        await widget.get('select').setValue('1');
        await vi.waitFor(() => expect(widget.text()).toContain('Alerts paused'));
        expect(localStorage.getItem(key + ':sample')).toBeNull();
        expect(fetchRows).toHaveBeenCalledTimes(1);
        await allow();
        expect(widget.get('input').element.checked).toBe(true);
        await widget.setProps({ source: { ...source, parameter: { ...parameter, options: ['25', '14'] } } });
        expect(widget.get('select').element.value).toBe('0');
        expect(widget.get('input').element.checked).toBe(true);
    } finally { widget.unmount(); }
});

it('revoking a remembered address stops matching one-time grants too', async () => {
    const a = render({ id: 'once' });
    const b = render({ id: 'always' });
    try {
        await vi.waitFor(() => expect(a.findAll('button')[1]?.element.disabled).toBe(false));
        await a.get('button').trigger('click');
        await vi.waitFor(() => expect(a.text()).toContain('Front page'));
        await b.findAll('button')[1]!.trigger('click');
        await vi.waitFor(() => expect(b.text()).toContain('Disconnect all'));
        await b.get('button').trigger('click');
        expect(a.text()).toContain('Always allow');
        expect(a.text()).not.toContain('Front page');
    } finally { a.unmount(); b.unmount(); }
});

it('shows a safe error for each source failure and clears it after a successful retry', async () => {
    fetchRows.mockRejectedValueOnce({ status: 502, data: { data: { reason: 'timeout' }, message: 'secret' } })
        .mockRejectedValueOnce({ status: 429 })
        .mockResolvedValueOnce({ rows: [], values: { ':title': [null] } });
    const widget = render({ id: 'failed' });
    try {
        await widget.get('button').trigger('click');
        for (const message of ['too long', 'Too many refreshes', 'no matching fields']) {
            await vi.waitFor(() => expect(widget.text()).toContain(message));
            expect(widget.text()).not.toContain('secret');
            await widget.findAll('button').at(-1)!.trigger('click');
        }
        await vi.waitFor(() => expect(widget.text()).toContain('Front page'));
        expect(widget.text()).not.toContain('Retry');
    } finally { widget.unmount(); }
});
