import { describe, expect, it, vi } from 'vitest';
import { useTouchActivation } from '../useTouchActivation';

const target = new EventTarget();
const point = (clientX = 10, clientY = 30, identifier = 1) => ({ clientX, clientY, identifier } as Touch);

function event(touches: Touch[], changed: Touch[], overrides: Partial<TouchEvent> = {}): TouchEvent {
    return {
        currentTarget: target,
        cancelable: true,
        defaultPrevented: false,
        touches: { length: touches.length, item: (index: number) => touches[index] ?? null },
        changedTouches: { length: changed.length, item: (index: number) => changed[index] ?? null },
        preventDefault: vi.fn(),
        ...overrides,
    } as unknown as TouchEvent;
}

describe('useTouchActivation', () => {
    it('activates the starting control on release before the browser synthesizes a click', () => {
        const activate = vi.fn();
        const tap = useTouchActivation(activate);
        tap.onTouchstart(event([point()], [point()]));
        const end = event([], [point(11, 30)]);
        tap.onTouchend(end, 'files');
        expect(end.preventDefault).toHaveBeenCalledOnce();
        expect(activate).toHaveBeenCalledExactlyOnceWith('files');
        tap.onTouchend(end, 'files');
        expect(activate).toHaveBeenCalledOnce();
    });

    it('preserves scrolling, canceled touches, and unhandled touch gestures', () => {
        const activate = vi.fn();
        const tap = useTouchActivation(activate);
        const start = () => tap.onTouchstart(event([point()], [point()]));
        const moved = event([point(10, 90)], [point(10, 90)]);
        const end = event([], [point()]);
        start();
        tap.onTouchmove(moved);
        tap.onTouchend(end, 'files');
        start();
        tap.onTouchcancel();
        tap.onTouchend(end, 'files');
        start();
        tap.onTouchend(event([], [point()], { cancelable: false }), 'files');
        start();
        tap.onTouchend(event([], [point()], { currentTarget: new EventTarget() }), 'files');
        start();
        tap.onTouchmove(event([point(), point(10, 30, 2)], [point(10, 30, 2)]));
        tap.onTouchend(end, 'files');
        expect(activate).not.toHaveBeenCalled();
        expect(moved.preventDefault).not.toHaveBeenCalled();
        expect(end.preventDefault).not.toHaveBeenCalled();
    });
});
