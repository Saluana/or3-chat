import { expect, it, vi } from 'vitest';
import { runDurableBatch, planDurableBatch, resumableCall, type DurableTool, type Receipt } from '../durable-tools';
import type { ToolCall } from '~~/shared/ai/types';
import { images } from '~~/shared/or-media/__tests__/fixtures';
import { videos } from '~~/shared/or-media/__tests__/fixtures';
import { independentMedia } from '~~/shared/or-media/tools';
import { TOOL_ROUTING_TOOL } from '~~/shared/chat/tool-routing';
import { mediaSlot } from '../../or-media/slots';
import type { BackgroundJobExecution } from '../types';
import { fileWrites } from '../tool-files';

const call = (id: string, name = 'paint_picture', args = {}) : ToolCall => ({
    type: 'function', id, function: { name, arguments: JSON.stringify({ prompt: id, ...args }) },
});
function plan(calls: ToolCall[], execute: DurableTool['execute'], known?: Set<string>) {
    const tools = new Map<string, DurableTool>();
    for (const plugin of [images, videos]) tools.set(plugin.tool.name, {
        definition: { type: 'function', function: plugin.tool },
        execute, parallel: args => independentMedia(plugin.kind, args),
    });
    return planDurableBatch(calls, tools, new Map([...tools].map(([name, t]) => [name, t.definition])), known, () => true);
}

it('bounds mixed parallel calls and fences dependencies and duplicate IDs', () => {
    const run = async () => ({ result: 'ok' });
    expect(plan([call('a'), call('b', 'render_clip'), call('c', 'paint_picture', { references: ['latest:image'] })], run)).toHaveLength(2);
    expect(plan([call('a'), call('b', 'render_clip', { firstFrame: 'latest:image' })], run)).toHaveLength(1);
    expect(plan([call('a'), call('a')], run)).toHaveLength(1);
    expect(plan(Array.from({ length: 8 }, (_, i) => call(String(i))), run)).toHaveLength(5);
    const routed = call('x', TOOL_ROUTING_TOOL);
    routed.function.arguments = JSON.stringify({ action: 'call', name: 'paint_picture', arguments: { prompt: 'x' } });
    expect(plan([routed], run, new Set())).toHaveLength(0);
    expect(plan([routed], run, new Set(['paint_picture']))).toHaveLength(1);
});

it('reserves duplicate image numbers once, persists before charging, and replays after a restart', async () => {
    const submitted: string[] = [];
    let rows: Receipt[] = [];
    const calls = [call('a', undefined, { imageIndex: 1 }), call('b', undefined, { imageIndex: 1 }), call('c', 'render_clip')];
    const persist = async (value: Receipt[]) => { rows = structuredClone(value); };
    const batch = plan(calls, async step => {
        const claim = await step.reserve(records => mediaSlot(step.receipt.name === 'paint_picture' ? 'image' : 'video', step.args, records, 6, [images, videos]));
        if (!claim) return { error: 'duplicate' };
        expect(rows.find(r => r.id === step.receipt.id)?.state.submitted).toBe(true);
        submitted.push(step.receipt.id);
        return { result: 'ok' };
    });
    const execute = () => runDurableBatch(batch, new AbortController().signal, rows, persist, async () => {});
    const results = await execute();
    expect(results.get('b')).toEqual({ error: 'duplicate' });
    expect(await execute()).toEqual(results);
    expect(submitted).toEqual(['a', 'c']);
    const execution = { pendingToolCalls: calls, toolReceipts: rows } as BackgroundJobExecution;
    expect(resumableCall(execution, 'a', rows[0]!.fingerprint)).toBe(true);
    expect(resumableCall(execution, 'a', 'tampered')).toBe(false);
});

it('never submits on a lost lease or cancelled turn', async () => {
    const execute = vi.fn(async () => ({ result: 'ok' }));
    const batch = plan([call('a'), call('b')], execute);
    const controller = new AbortController();
    const persist = vi.fn(async () => { throw new Error('lost lease'); });
    await expect(runDurableBatch(batch, controller.signal, [], persist, vi.fn())).rejects.toThrow('lost lease');
    controller.abort();
    await expect(runDurableBatch(batch, controller.signal, [], persist, vi.fn())).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
});

it('produces stable sync records for an uploaded MP4', () => {
    const hash = 'sha256:' + 'a'.repeat(64);
    const writes = () => fileWrites({ hash, storageId: 'file', metadataId: '12345678-1234-4789-8123-123456789abc',
        postId: '22345678-1234-4789-8123-123456789abc', reused: false }, 'fs', 'clip.mp4', 'video/mp4', 500, 1700000000000);
    const { fileId, ops } = writes();
    expect(writes()).toEqual({ fileId, ops });
    expect(ops[0]?.payload).toMatchObject({ hash, storage_id: 'file', kind: 'file' });
    expect(ops[1]?.payload).toMatchObject({ id: fileId, post_type: 'or3:file', file_hashes: JSON.stringify([hash]) });
});

it('persists parallel starts together before dispatching any sibling', async () => {
    const starts: string[][] = [];
    const batch = plan([call('a'), call('b')], async () => {
        expect(starts[0]).toEqual(['a', 'b']);
        return { result: 'ok' };
    });
    await runDurableBatch(batch, new AbortController().signal, [], async rows => {
        if (rows.every(row => !row.outcome)) starts.push(rows.map(row => row.id));
    }, async () => {});
    expect(starts).toEqual([['a', 'b']]);
});
