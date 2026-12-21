import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { firstPaint, loadBootPlugins } from '../stages';

vi.mock('../stage-schemas', () => { throw new Error('warm-up unavailable'); });
vi.mock('../stage-data', () => ({}));
vi.mock('../stage-session', () => ({}));
vi.mock('../stage-plugins', () => ({ default: ['plugin'] }));

const yieldTask = vi.fn(async () => {});
const observe = vi.fn();
const disconnect = vi.fn();
const frame = vi.fn<(callback: FrameRequestCallback) => number>();
let page: EventTarget & { hidden: boolean };
let paint: (name: string) => void;

beforeEach(() => {
    vi.useFakeTimers();
    page = Object.assign(new EventTarget(), {
        hidden: false,
        getElementById: (id: string) => id === '__nuxt' ? { firstElementChild: {} } : null,
    });
    vi.stubGlobal('document', page);
    vi.stubGlobal('scheduler', { yield: yieldTask });
    vi.stubGlobal('requestAnimationFrame', frame);
    vi.spyOn(performance, 'getEntriesByName').mockReturnValue([]);
    vi.stubGlobal('PerformanceObserver', class {
        observe = observe;
        disconnect = disconnect;
        constructor(callback: (list: Pick<PerformanceObserverEntryList, 'getEntriesByName'>) => void) {
            paint = name => callback({
                getEntriesByName: key => key === name ? [{ name } as PerformanceEntry] : [],
            });
        }
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('yields without observing paint for an empty static shell', async () => {
    Object.assign(page, { getElementById: () => ({ firstElementChild: null }) });
    await firstPaint();
    expect(yieldTask).toHaveBeenCalledOnce();
    expect(observe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
});

it('returns the plugin list even if a speculative import rejects', async () => {
    page.hidden = true;
    await expect(loadBootPlugins()).resolves.toEqual(['plugin']);
});

it.each(['hidden', 'painted'])('yields immediately when already %s', async state => {
    page.hidden = state === 'hidden';
    if (!page.hidden) {
        vi.mocked(performance.getEntriesByName).mockImplementation(name =>
            name === 'first-contentful-paint' ? [{ name } as PerformanceEntry] : []);
    }
    const result = firstPaint();
    expect(yieldTask).toHaveBeenCalledOnce();
    expect(observe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await result;
});

it('waits for buffered contentful paint and finishes only once', async () => {
    const result = firstPaint();
    expect(observe).toHaveBeenCalledWith({ type: 'paint', buffered: true });
    paint('first-paint');
    expect(yieldTask).not.toHaveBeenCalled();
    paint('first-contentful-paint');
    paint('first-contentful-paint');
    await result;
    expect(yieldTask).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});

it('stops observing when the page becomes hidden', async () => {
    const add = vi.spyOn(page, 'addEventListener');
    const remove = vi.spyOn(page, 'removeEventListener');
    const result = firstPaint();
    page.dispatchEvent(new Event('visibilitychange'));
    expect(yieldTask).not.toHaveBeenCalled();
    page.hidden = true;
    page.dispatchEvent(new Event('visibilitychange'));
    await result;
    expect(remove).toHaveBeenCalledWith('visibilitychange', add.mock.calls[0]?.[1]);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});

it.each(['missing', 'unsupported', 'throws'])('uses a frame and task when observation is %s', async mode => {
    if (mode === 'missing') vi.stubGlobal('PerformanceObserver', undefined);
    if (mode === 'unsupported') Object.assign(PerformanceObserver, { supportedEntryTypes: [] });
    if (mode === 'throws') observe.mockImplementationOnce(() => { throw new Error('unsupported'); });
    const result = firstPaint();
    expect(frame).toHaveBeenCalledOnce();
    frame.mock.calls[0]?.[0](0);
    expect(yieldTask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(yieldTask).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await result;
});

it('caps the wait at 300ms if paint never arrives', async () => {
    const result = firstPaint();
    vi.advanceTimersByTime(299);
    expect(yieldTask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await result;
    expect(yieldTask).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
});
