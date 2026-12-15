import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { createToolCardFrameBudget } from '~/composables/chat/tool-card-frame-budget';
import { getForecast } from '~/utils/weather';
import HomeWeather from '../HomeWeather.vue';
import { readMemory, updateMemory } from '../widget-memory';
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

async function sandbox() {
    const { homeWidgetScript } = await import('~~/shared/workspace-chat-home/frame');
    const doc = document.implementation.createHTMLDocument();
    const root = doc.createElement('main');
    doc.body.append(root);
    const host = {};
    const frame = new EventTarget();
    const port = { postMessage: vi.fn(), onmessage: undefined as undefined | ((event: { data: unknown }) => void) };
    // Execute only the fixed renderer against an isolated test document.
    new Function('window', 'document', 'parent', 'ResizeObserver', homeWidgetScript)(
        frame, doc, host, class { observe() {} },
    );
    frame.dispatchEvent(Object.assign(new Event('message'), { source: host, data: 'widget', ports: [port] }));
    return { port, root };
}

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
