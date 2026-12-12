import { afterEach, expect, it, vi } from 'vitest';
import { createStreamAccumulator } from '../useStreamAccumulator';

afterEach(() => vi.unstubAllGlobals());

it('publishes first reasoning and text before a frame, even during a reasoning throttle', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const stream = createStreamAccumulator();
    stream.append('thought', { kind: 'reasoning' });
    await Promise.resolve();
    expect(stream.state.reasoningText).toBe('thought');
    stream.append(' more', { kind: 'reasoning' });
    await Promise.resolve();
    expect(stream.state.reasoningText).toBe('thought');
    stream.append('answer', { kind: 'text' });
    await Promise.resolve();
    expect(stream.state.text).toBe('answer');
    expect(stream.state.reasoningText).toBe('thought more');
    stream.append(' later', { kind: 'text' });
    await Promise.resolve();
    expect(stream.state.text).toBe('answer');
    stream.finalize();
    expect(stream.state.text).toBe('answer later');
});
