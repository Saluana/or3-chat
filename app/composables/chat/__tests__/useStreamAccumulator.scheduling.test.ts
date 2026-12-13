import { afterEach, expect, it, vi } from 'vitest';
import { createStreamAccumulator } from '../useStreamAccumulator';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('waits for the short reply deadline without polling every frame', () => {
    vi.useFakeTimers();
    const raf = vi.fn((callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 16));
    vi.stubGlobal('requestAnimationFrame', raf);
    const acc = createStreamAccumulator();
    acc.append('a', { kind: 'text' });
    vi.advanceTimersByTime(16);
    raf.mockClear();
    acc.append('b', { kind: 'text' });
    vi.advanceTimersByTime(31);
    expect(raf).not.toHaveBeenCalled();
    vi.advanceTimersByTime(17);
    expect(raf).toHaveBeenCalledTimes(1);
    expect(acc.state.text).toBe('ab');
});

it('wakes eight milliseconds before the deadline after first-token microtask delivery', async () => {
    vi.useFakeTimers();
    const raf = vi.fn((callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 8));
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const acc = createStreamAccumulator();
    acc.append('a', { kind: 'text' });
    await Promise.resolve();
    expect(acc.state.text).toBe('a');
    raf.mockClear();
    acc.append('b', { kind: 'text' });
    vi.advanceTimersByTime(39);
    expect(raf).not.toHaveBeenCalled();
    vi.advanceTimersByTime(9);
    expect(raf).toHaveBeenCalledTimes(1);
    expect(acc.state.text).toBe('ab');
});

it('does not subtract committed reasoning from the pending text budget', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 16));
    const acc = createStreamAccumulator();
    acc.hydrate({ text: 'a', reasoningText: 'r'.repeat(20_000) });
    acc.append('b', { kind: 'text' });
    vi.advanceTimersByTime(16);
    acc.replaceReasoning('');
    vi.advanceTimersByTime(64);
    expect(acc.state.reasoningText).toHaveLength(20_000);
    vi.advanceTimersByTime(32);
    expect(acc.state.reasoningText).toBe('');
});
