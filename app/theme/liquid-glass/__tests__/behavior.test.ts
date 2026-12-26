import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThemeBehaviorHost } from '../../_shared/theme-behavior';
import behavior from '../behavior';
import { createRefractionMap } from '../optics/refractionMap';

vi.mock('../optics/refractionMap', () => ({
    createRefractionMap: vi.fn(() => ({ href: 'data:image/png;base64,AA==', scale: 2 })),
}));

describe('Liquid Glass effects', () => {
    const host = createThemeBehaviorHost({
        '../liquid-glass/behavior.ts': async () => ({ default: behavior }),
    });
    const activate = () => host.activate('liquid-glass', 'liquid-glass', './behavior.ts');
    const observed = new Set<Element>();
    let resize: (...targets: Element[]) => void;
    let effects: EventTarget & { matches: boolean };

    beforeEach(() => {
        vi.useFakeTimers();
        effects = Object.assign(new EventTarget(), { matches: false });
        vi.stubGlobal('matchMedia', () => effects);
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: ResizeObserverCallback) {
                resize = (...targets) => callback(targets.map(target => ({ target } as ResizeObserverEntry)), this);
            }
            observe(target: Element) { observed.add(target); }
            unobserve(target: Element) { observed.delete(target); }
            disconnect() { observed.clear(); }
        });
    });

    afterEach(() => {
        host.deactivate();
        document.body.replaceChildren();
        delete document.documentElement.dataset.motionResolved;
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    function card() {
        const el = document.createElement('button');
        el.className = 'chat-empty-action';
        Object.defineProperties(el, {
            offsetWidth: { configurable: true, value: 200 },
            offsetHeight: { value: 100 },
        });
        document.body.append(el);
        return el;
    }

    it('measures every lens before writing filters or styles', async () => {
        const a = card(), b = card();
        await activate();
        const order: string[] = [];
        for (const el of [a, b]) {
            Object.defineProperty(el, 'offsetWidth', { get: () => { order.push('read'); return 200; } });
            vi.spyOn(el.style, 'setProperty').mockImplementation(() => { order.push('style'); });
        }
        for (const filter of document.querySelectorAll('filter')) {
            vi.spyOn(filter, 'replaceChildren').mockImplementation(() => { order.push('filter'); });
        }
        resize(a, b);
        vi.advanceTimersByTime(100);
        expect(order).toEqual(['read', 'read', 'filter', 'style', 'filter', 'style']);
    });

    it('draws one map per settled size and cancels pending work on deactivation', async () => {
        const a = card(), b = card();
        await activate();
        resize(a, b);
        for (const width of [205, 210, 215]) {
            vi.advanceTimersByTime(32);
            for (const el of [a, b]) Object.defineProperty(el, 'offsetWidth', { value: width });
            resize(a, b);
        }
        expect(createRefractionMap).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(createRefractionMap).toHaveBeenCalledOnce();
        expect(vi.mocked(createRefractionMap).mock.calls[0]?.[1]).toBe(215);
        for (const el of [a, b]) expect(el.style.getPropertyValue('--lg-lens')).toContain('url(');

        Object.defineProperty(a, 'offsetWidth', { value: 250 });
        resize(a);
        expect(a.style.getPropertyValue('--lg-lens')).toBe('');
        host.deactivate();
        vi.advanceTimersByTime(100);
        expect(createRefractionMap).toHaveBeenCalledOnce();
        expect(b.style.getPropertyValue('--lg-lens')).toBe('');
        expect(document.querySelector('filter')).toBeNull();
    });

    it('draws Scroll to bottom only when shown and releases it on unmount', async () => {
        const button = document.createElement('button');
        button.className = 'chat-scroll-to-bottom';
        button.style.display = 'none';
        const size = () => button.style.display === 'none' ? 0 : 32;
        Object.defineProperties(button, { offsetWidth: { get: size }, offsetHeight: { get: size } });
        document.body.append(button);
        await activate();
        resize(button);
        vi.advanceTimersByTime(100);
        expect(createRefractionMap).not.toHaveBeenCalled();
        expect(button.style.getPropertyValue('--lg-lens')).toBe('');

        button.style.display = '';
        resize(button);
        vi.advanceTimersByTime(100);
        expect(createRefractionMap).toHaveBeenCalledOnce();
        expect(button.style.getPropertyValue('--lg-lens')).toContain('url(');

        button.remove();
        await vi.advanceTimersByTimeAsync(32);
        expect(observed.has(button)).toBe(false);
        expect(button.style.getPropertyValue('--lg-lens')).toBe('');
        expect(document.querySelector('filter')).toBeNull();
    });

    it('follows already mounted tabs and cached panes as they become visible', async () => {
        const pane = document.createElement('div');
        pane.className = 'workspace-pane-cached-view workspace-pane-cached-hidden';
        pane.setAttribute('inert', '');
        const action = card();
        pane.append(action);
        const tab = document.createElement('div');
        tab.className = 'workspace-tab-wrap';
        const button = document.createElement('button');
        button.className = 'workspace-tab';
        tab.append(button);
        document.body.append(tab, pane);
        await activate();
        expect(observed.size).toBe(0);

        pane.classList.remove('workspace-pane-cached-hidden');
        pane.removeAttribute('inert');
        tab.classList.add('is-visible');
        button.setAttribute('aria-controls', 'pane');
        await vi.advanceTimersByTimeAsync(32);
        expect(observed).toEqual(new Set([tab, action]));

        resize(action);
        pane.classList.add('workspace-pane-cached-hidden');
        pane.setAttribute('inert', '');
        tab.classList.remove('is-visible');
        button.removeAttribute('aria-controls');
        await vi.advanceTimersByTimeAsync(100);
        expect(observed.size).toBe(0);
        expect(createRefractionMap).not.toHaveBeenCalled();
    });

    it('tracks the pointer at interface zoom and respects changes to accessibility preferences', async () => {
        const el = card();
        const bounds = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 10, 180, 90));
        const move = () => el.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true, pointerType: 'mouse', clientX: 155, clientY: 55,
        }));
        await activate();
        move();
        vi.advanceTimersByTime(32);
        expect(el.style.getPropertyValue('--lg-px')).toBe('75%');
        expect(el.style.getPropertyValue('--lg-py')).toBe('50%');

        bounds.mockReturnValue(new DOMRect(20, -80, 180, 180));
        resize(el);
        move();
        vi.advanceTimersByTime(32);
        expect(el.style.getPropertyValue('--lg-py')).toBe('75%');

        document.documentElement.dataset.motionResolved = 'reduced';
        move();
        vi.advanceTimersByTime(32);
        expect(el.hasAttribute('data-lg-lit')).toBe(false);
        document.documentElement.dataset.motionResolved = 'normal';
        resize(el);
        move();
        effects.matches = true;
        effects.dispatchEvent(new Event('change'));
        vi.advanceTimersByTime(100);
        expect(el.hasAttribute('data-lg-lit')).toBe(false);
        expect(observed.size).toBe(0);
        expect(createRefractionMap).not.toHaveBeenCalled();

        effects.matches = false;
        effects.dispatchEvent(new Event('change'));
        expect(observed.has(el)).toBe(true);
        resize(el);
        move();
        vi.advanceTimersByTime(100);
        expect(createRefractionMap).toHaveBeenCalledOnce();
        expect(el.hasAttribute('data-lg-lit')).toBe(true);
        host.deactivate();
        expect(el.hasAttribute('data-lg-lit')).toBe(false);
        expect(el.style.getPropertyValue('--lg-px')).toBe('');
        expect(el.style.getPropertyValue('--lg-py')).toBe('');
        effects.dispatchEvent(new Event('change'));
        expect(observed.size).toBe(0);
    });
});
