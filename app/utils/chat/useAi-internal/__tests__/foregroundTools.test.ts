import { expect, it } from 'vitest';
import type { ToolCall } from '../../types';
import { runForegroundTools } from '../foregroundTools';

function call(id: string): ToolCall {
    return { id, type: 'function', function: { name: id, arguments: '{}' } };
}

it('caps concurrency, drains before exclusive calls and serializes duplicate IDs', async () => {
    const calls = ['a', 'b', 'c', 'd', 'e', 'f', 'exclusive', 'g', 'g'].map(call);
    const active = new Set<string>();
    let peak = 0;
    const done: string[] = [];
    await runForegroundTools(calls, tool => tool.id !== 'exclusive', async ({ id }) => {
        expect(active.has(id)).toBe(false);
        if (id === 'exclusive') {
            expect(active.size).toBe(0);
            expect(done).toHaveLength(6);
        }
        if (id === 'g') expect(done).toContain('exclusive');
        active.add(id);
        peak = Math.max(peak, active.size);
        await Promise.resolve();
        active.delete(id);
        done.push(id);
    });
    expect(peak).toBe(5);
    expect(done).toHaveLength(9);
});

it('stops queued starts on journal failure and drains in-flight work', async () => {
    const trace: string[] = [];
    const calls = ['a', 'b', 'c', 'd', 'e', 'f'].map(call);
    await expect(runForegroundTools(calls, () => true, async ({ id }, _, journal) => {
        await journal('start', async () => {
            trace.push('save ' + id);
            if (id === 'b') throw new Error('disk full');
        });
        await journal('finish', async () => { trace.push('finish ' + id); });
    })).rejects.toThrow('disk full');
    expect(trace).toEqual(['save a', 'save b', 'finish a']);
});
