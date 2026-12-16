import { expect, it, vi } from 'vitest';
import { runDurableBatch, planDurableBatch, resumableCall, type DurableTool, type Receipt } from '../durable-tools';
import type { ToolCall } from '~~/shared/ai/types';
import { images } from '~~/shared/or-media/images';
import { videos } from '~~/shared/or-media/videos';
import { independentMedia } from '~~/shared/or-media/tools';
import { TOOL_ROUTING_TOOL } from '~~/shared/chat/tool-routing';
import { mediaSlot } from '../../or-media/slots';
import type { BackgroundJobExecution } from '../types';
import { fileWrites } from '../tool-files';

const call = (id: string, name = 'generate_image', args = {}) : ToolCall => ({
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
    expect(plan([call('a'), call('b', 'generate_video'), call('c', 'generate_image', { references: ['latest:image'] })], run)).toHaveLength(2);
    expect(plan([call('a'), call('b', 'generate_video', { firstFrame: 'latest:image' })], run)).toHaveLength(1);
    expect(plan([call('a'), call('a')], run)).toHaveLength(1);
    expect(plan(Array.from({ length: 8 }, (_, i) => call(String(i))), run)).toHaveLength(5);
    const routed = call('x', TOOL_ROUTING_TOOL);
    routed.function.arguments = JSON.stringify({ action: 'call', name: 'generate_image', arguments: { prompt: 'x' } });
    expect(plan([routed], run, new Set())).toHaveLength(0);
    expect(plan([routed], run, new Set(['generate_image']))).toHaveLength(1);
});

it('reserves duplicate image numbers once, persists before charging, and replays after a restart', async () => {
    const submitted: string[] = [];
    let rows: Receipt[] = [];
    const calls = [call('a', undefined, { imageIndex: 1 }), call('b', undefined, { imageIndex: 1 }), call('c', 'generate_video')];
    const persist = async (value: Receipt[]) => { rows = structuredClone(value); };
    const batch = plan(calls, async step => {
        const claim = await step.reserve(records => mediaSlot(step.receipt.name === 'generate_image' ? 'image' : 'video', step.args, records, 6));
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
