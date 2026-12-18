import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { createToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import { getForecast } from '~/utils/weather';
import HomeWeather from '../HomeWeather.vue';
import { initialWidgetMemory, prefetchWidgetMemories, readMemory, updateMemory } from '../widget-memory';
import { subscribeSource } from '../widget-source-runtime';

vi.mock('~/utils/weather', () => ({ getForecast: vi.fn() }));
afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
});

it('allows explicit activation above twelve visible frames without cycling', async () => {
    const budget = createToolCardFrameBudget();
    const live = new Set<symbol>();
    const ids = Array.from({ length: 13 }, () => Symbol());
    for (const id of ids) {
        if (budget.acquire(id, () => live.delete(id), true, () => live.add(id), true)) live.add(id);
    }
    const last = ids[12]!;
    expect(live.has(last)).toBe(false);
    budget.activate(last);
    budget.touch(last, true);
    await Promise.resolve();
    expect(live.has(last)).toBe(true);
    expect(live.size).toBe(12);
    budget.release(last);
    live.delete(last);
    await Promise.resolve();
    expect(live.size).toBe(12);
});

it('prefetches initial progress by exact scope and releases it after the batch', async () => {
    const scopes = Array.from({ length: 9 }, () => crypto.randomUUID());
    await updateMemory(scopes[0]!, { key: 'first', value: true });
    prefetchWidgetMemories([...scopes, scopes[0]!]);
    const states = await Promise.all(scopes.map(initialWidgetMemory));
    expect(states).toEqual([{ first: true }, ...Array(8).fill({})]);
    await updateMemory(scopes[0]!, null);
    expect(await initialWidgetMemory(scopes[0]!)).toEqual({});
});

it('restores retired keys on redesign and clears archived progress on reset', async () => {
    const scope = crypto.randomUUID();
    const keys = Array.from({ length: 50 }, (_, index) => 'k' + index);
    await Promise.all(keys.map(key => updateMemory(scope, { key, value: true })));
    expect(await updateMemory(scope, { key: 'fresh', value: false }, ['k1', 'fresh']))
        .toEqual({ k1: true, fresh: false });
    expect(Object.keys(await readMemory(scope, keys))).toHaveLength(50);
    await updateMemory(scope, null);
    expect(await readMemory(scope, keys)).toEqual({});
});

it('shares reads and deadlines, cancels on last hide and discards revoked rows', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (_signal: AbortSignal) => ({ rows: [{ title: 'One' }] }));
    const a = subscribeSource('alice', signal => read(signal));
    const b = subscribeSource('alice', signal => read(signal));
    const c = subscribeSource('bob', signal => read(signal));
    a.visible(true);
    b.visible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(b.state.rows).toHaveLength(1);
    expect(c.state.rows).toHaveLength(0);
    a.visible(false);
    b.visible(false);
    await vi.advanceTimersByTimeAsync(899_000);
    a.visible(true);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(read).toHaveBeenCalledTimes(2);
    a.dispose();
    expect(read.mock.calls[1]![0].aborted).toBe(true);
    b.dispose();
    c.dispose();
    const fresh = subscribeSource('alice', read);
    expect(fresh.state.rows).toHaveLength(0);
    fresh.dispose();
});

function weather(scope?: string) {
    return mount(HomeWeather, {
        props: { scope, visible: false },
        global: { stubs: {
            UIcon: true, UButton: true,
            UInput: { props: ['modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">' },
        } },
    });
}
it('waits for visibility, aborts hidden weather, and synchronizes forget while loading', async () => {
    const scope = crypto.randomUUID();
    await updateMemory(scope + ':weather', { key: 'city', value: 'Victoria' });
    const fetch = vi.mocked(getForecast).mockImplementation(() => new Promise(() => {}));
    const first = weather(scope);
    const second = weather(scope);
    try {
        await vi.waitFor(() => expect(second.get('input').element.value).toBe('Victoria'));
        expect(fetch).not.toHaveBeenCalled();
        await first.setProps({ visible: true });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        await first.setProps({ visible: false });
        expect(fetch.mock.calls[0]![1]?.aborted).toBe(true);
        await first.setProps({ visible: true });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        await first.get('button').trigger('click');
        expect(first.emitted('city')).toEqual([['']]);
        expect(fetch.mock.calls[1]![1]?.aborted).toBe(true);
        await vi.waitFor(() => expect(second.get('input').element.value).toBe(''));
        expect(first.get('input').element.disabled).toBe(false);
    } finally {
        first.unmount();
        second.unmount();
    }
});

it('keeps the picker usable after a failed saved-city request', async () => {
    const scope = crypto.randomUUID();
    await updateMemory(scope + ':weather', { key: 'city', value: 'Victoria' });
    vi.mocked(getForecast).mockRejectedValue(new Error('offline'));
    const picker = weather(scope);
    try {
        await picker.setProps({ visible: true });
        await vi.waitFor(() => expect(picker.text()).toContain('Weather unavailable'));
        await picker.get('button').trigger('click');
        expect(picker.get('input').element.value).toBe('');
        expect(picker.get('input').element.disabled).toBe(false);
        await vi.waitFor(async () => expect(await readMemory(scope + ':weather')).toEqual({}));
    } finally { picker.unmount(); }
});

it('keeps an unsaved preview city when a device city arrives', async () => {
    const readScope = crypto.randomUUID();
    const picker = weather();
    try {
        await picker.setProps({ readScope, visible: true });
        await picker.get('input').setValue('Osaka');
        await updateMemory(readScope + ':weather', { key: 'city', value: 'Victoria' });
        await vi.waitFor(() => expect(picker.text()).toContain('Forget city'));
        expect(picker.get('input').element.value).toBe('Osaka');
        expect(getForecast).not.toHaveBeenCalled();
        await picker.get('button').trigger('click');
        expect(picker.emitted('city')).toEqual([['']]);
        expect(await readMemory(readScope + ':weather')).toEqual({ city: 'Victoria' });
    } finally { picker.unmount(); }
});

async function sandbox(origin = 'null') {
    const { homeWidgetScript } = await import('~~/shared/workspace-chat-home/frame');
    const doc = document.implementation.createHTMLDocument();
    const root = doc.createElement('main');
    doc.body.append(root);
    const host = {};
    const frame = Object.assign(new EventTarget(), { origin });
    const port = { postMessage: vi.fn(), onmessage: undefined as undefined | ((event: { data: unknown }) => void) };
    // Execute only the fixed renderer against an isolated test document.
    const observe = vi.fn();
    new Function('window', 'document', 'parent', 'ResizeObserver', homeWidgetScript)(
        frame, doc, host, class { observe = observe; },
    );
    frame.dispatchEvent(Object.assign(new Event('message'), { source: host, data: 'widget', ports: [port] }));
    return { port, root, observe };
}

it('refuses to accept a widget port in a non-opaque renderer', async () => {
    const { port } = await sandbox('https://host.example');
    expect(port.onmessage).toBeUndefined();
    expect(port.postMessage).not.toHaveBeenCalled();
});

it('applies initial memory and live values before returning one combined measurement', async () => {
    const { port, root, observe } = await sandbox();
    const bounds = vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 171.5 } as DOMRect);
    port.onmessage!({ data: {
        html: '<button data-check="done">Task</button><span data-bind="news"></span><div data-weather="animated"></div>',
        fields: [], state: { done: true }, values: { ':news': ['<img src=x>'] },
    } });
    expect(root.querySelector('button')?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('span')?.textContent).toBe('<img src=x>');
    expect(root.querySelector('img')).toBeNull();
    expect(bounds).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledExactlyOnceWith(root);
    expect(port.postMessage).toHaveBeenCalledBefore(observe);
    expect(port.postMessage.mock.calls).toEqual([[{ keys: ['done'], height: 172, weather: 'animated' }]]);
});

it('refreshes clocks introduced by a later binding even when the initial repeat was empty', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 23, 59, 59));
    const { port, root } = await sandbox();
    port.onmessage!({ data: {
        html: '<p data-repeat="items"><time data-date></time></p>', fields: [], values: {}, state: {},
    } });
    expect(root.querySelector('time')).toBeNull();
    port.onmessage!({ data: { values: { 'items:value': ['First'] } } });
    expect(root.querySelector('time')?.textContent).toBe(new Date().toDateString());
    await vi.advanceTimersByTimeAsync(1000);
    expect(root.querySelector('time')?.textContent).toBe(new Date().toDateString());
});

it('does not replace a measured height with zero while the pane is hidden', async () => {
    const { port, root } = await sandbox();
    const bounds = vi.spyOn(root, 'getBoundingClientRect');
    const send = (data: unknown) => port.onmessage!({ data });
    send({ html: '<span data-bind="title"></span>', fields: [], state: {} });
    bounds.mockReturnValue({ width: 400, height: 174 } as DOMRect);
    send({ state: {}, values: { ':title': ['Headline'] } });
    expect(root.textContent).toBe('Headline');
    expect(port.postMessage).toHaveBeenLastCalledWith({ height: 174, weather: false });
    bounds.mockReturnValue({ width: 0, height: 0 } as DOMRect);
    send({ state: {} });
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    bounds.mockReturnValue({ width: 280, height: 214 } as DOMRect);
    send({ state: {} });
    expect(port.postMessage).toHaveBeenLastCalledWith({ height: 214, weather: false });
});

it('updates frame colors and width without rebuilding controls or losing progress', async () => {
    const { port, root } = await sandbox();
    port.onmessage!({ data: {
        html: '<button data-check="done">Task</button><script>bad()</script><div data-weather></div>',
        fields: [], state: {}, width: 400, color: 'blue', primary: 'green',
    } });
    expect(port.postMessage).toHaveBeenCalledWith({ keys: ['done'] });
    port.onmessage!({ data: { state: { done: true } } });
    const button = root.querySelector('button');
    port.onmessage!({ data: { color: 'red', primary: 'yellow', width: 247 } });
    expect(root.style.color).toBe('red');
    expect(root.style.getPropertyValue('--primary')).toBe('yellow');
    expect(root.style.maxWidth).toBe('247px');
    expect(root.querySelector('button')).toBe(button);
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('script,[data-weather]')).toBeNull();
});

it('binds live card data as inert text and replaces repeats, conditions and gauges on refresh', async () => {
    const { port, root } = await sandbox();
    const html = `<strong data-bind="bitcoin.usd" data-format="currency:USD"></strong>
        <progress max="10" data-progress="score"></progress>
        <section data-if="active"><article data-repeat="items" data-class-if="move lt 0 down">
          <span data-bind="label"></span><small data-bind="move" data-format="percent"></small>
        </article></section><button data-check="read">Read</button>`;
    const send = (data: unknown) => port.onmessage!({ data });
    send({ html, state: {}, fields: [] });
    send({ state: { read: true } });
    const button = root.querySelector('button');
    expect(root.querySelector('section')?.hidden).toBe(true);
    const hostile = '<style>body{display:none}</style><img src=x>';
    send({ values: { ':bitcoin.usd': [17], ':active': [true], ':score': [22],
        'items:label': [hostile, 'Second'], 'items:move': [-2, 0] } });
    expect(port.postMessage).not.toHaveBeenCalledWith({ failed: true });
    expect(root.querySelector('strong')?.textContent).toMatch(/17/);
    expect(root.querySelector('progress')?.value).toBe(10);
    expect(root.querySelector('section')?.hidden).toBe(false);
    expect(root.querySelectorAll('article')).toHaveLength(2);
    expect(root.querySelector('.down span')?.textContent).toBe(hostile);
    expect(root.querySelector('style,img')).toBeNull();
    expect(root.querySelector('article:last-child small')?.textContent).toBe('0%');
    send({ values: { ':active': [false], 'items:label': ['Updated'], 'items:move': [1] } });
    expect(root.querySelectorAll('article')).toHaveLength(1);
    expect(root.querySelector('span')?.textContent).toBe('Updated');
    expect(root.querySelector('.down')).toBeNull();
    expect(root.querySelector('section')?.hidden).toBe(true);
    send({ values: {} });
    expect(root.querySelector('article')).toBeNull();
    expect(root.querySelector('progress')?.hasAttribute('value')).toBe(false);
    expect(root.querySelector('strong')?.textContent).toBe('—');
    expect(root.querySelector('button')).toBe(button);
    expect(button?.getAttribute('aria-pressed')).toBe('true');
});

it('renders brokered images, destination controls and changing classes without external DOM URLs', async () => {
    const { port, root } = await sandbox();
    const send = (data: unknown) => port.onmessage!({ data });
    send({ html: '<img alt="Photo" data-src="photo" src="https://example.org/raw"><a data-href="url" data-classes="price gt 0 up;price lt 0 down">Visit</a>',
        fields: [], state: {} });
    const image = root.querySelector('img')!;
    const link = root.querySelector('a')!;
    send({ state: {}, values: { '@image:photo': ['data:image/png;base64,AAAA'], ':url': ['https://example.org/'], ':price': [2] } });
    expect(image.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(link.className).toBe('up');
    expect(link.getAttribute('role')).toBe('link');
    expect(link.getAttribute('href')).toBeNull();
    send({ values: { '@image:photo': ['https://example.org/raw'], ':price': [-3] } });
    expect(image.hasAttribute('src')).toBe(false);
    expect(link.className).toBe('down');
    expect(link.hasAttribute('role')).toBe(false);
});

it('honors an explicit one-minute refresh interval and pauses when hidden', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => ({ rows: [{ title: 'Headline' }] }));
    const sub = subscribeSource('fast', read, undefined, 1);
    sub.visible(true);
    await vi.advanceTimersByTimeAsync(59999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    sub.dispose();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(2);
});

it('formats opt-in Markdown with inert nodes and clears them on refresh', async () => {
    const { port, root } = await sandbox();
    const send = (data: unknown) => port.onmessage!({ data });
    send({ html: '<div data-bind="text" data-format="markdown"></div><div data-bind="text"></div>', fields: [], state: {} });
    const text = ['## Overview', '- **Author:** _OR3_', '- *Items* `count`', '1. First',
        '| Name | Count |', '| --- | --- |', '| Stars | 4 |', '```html', '<img src=x>', '```',
        '<script>alert(1)</script> ![x](https://example.org) [go](https://example.org)'].join('\n');
    send({ state: {}, values: { ':text': [text] } });
    expect(root.querySelector('h2')?.textContent).toBe('Overview');
    expect(root.querySelector('ul strong')?.textContent).toBe('Author:');
    expect(root.querySelector('li em')?.textContent).toBe('OR3');
    expect(root.querySelector('ol li')?.textContent).toBe('First');
    expect(root.querySelector('td:last-child')?.textContent).toBe('4');
    expect(root.querySelector('pre code')?.textContent).toBe('<img src=x>');
    expect(root.querySelector('img,script,a,iframe')).toBeNull();
    expect(root.lastElementChild?.textContent).toBe(text);
    send({ values: { ':text': ['**Fresh**'] } });
    expect(root.querySelector('strong')?.textContent).toBe('Fresh');
    expect(root.querySelector('table')).toBeNull();
    send({ values: {} });
    expect(root.querySelector('strong')).toBeNull();
});

it('falls back to literal text for dense Markdown in repeats', async () => {
    const { port, root } = await sandbox();
    const html = '<div data-repeat="items" data-bind="value" data-format="markdown"></div>';
    port.onmessage!({ data: { html, fields: [], state: {} } });
    const dense = '- a\n'.repeat(128);
    port.onmessage!({ data: { state: {}, values: { 'items:value': [dense, '**ok**'] } } });
    expect(root.firstElementChild?.textContent).toBe(dense);
    expect(root.querySelector('strong')?.textContent).toBe('ok');
});

it('charges discarded formatting work against the shared frame budget', async () => {
    const { port, root } = await sandbox();
    const html = '<div data-repeat="items" data-bind="value" data-format="markdown"></div>';
    port.onmessage!({ data: { html, fields: [], state: {} } });
    port.onmessage!({ data: { values: { 'items:value': [...Array(4).fill('- a\n'.repeat(128)), '**literal**'] } } });
    expect(root.lastElementChild?.textContent).toBe('**literal**');
    expect(root.querySelector('strong')).toBeNull();
});
