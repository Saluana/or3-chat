import { images, videos, registerFixtures } from '~~/shared/or-media/__tests__/fixtures';
import { beforeEach, expect, it, vi } from 'vitest';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { TOOL_ROUTING_TOOL } from '~~/shared/chat/tool-routing';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { ToolExecutionContext } from '~/utils/chat/types';
import type { MediaModel } from '~~/shared/or-media/catalog';
import { collectReferences, priorOutputs, priorMediaProofs } from '../references';

beforeEach(() => registerFixtures());

const mocks = vi.hoisted(() => ({ blob: vi.fn(), history: vi.fn() }));
vi.mock('~/composables/plugins/portable-workspace-files', () => ({
    portableChatFileAccess: async () => ({ resolve: (ref: string) => ref, attachments: new Map([
        ['attachment:1', 'a'], ['attachment:2', 'b'],
    ]) }),
}));
vi.mock('~/db/files', () => ({ getFileBlob: mocks.blob }));
vi.mock('~/utils/chat/compaction/history', () => ({ resolveThreadProjection: mocks.history }));

it('preflights the entire batch, skips history and preserves source order across concurrent reads', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    let size = 11 * 1024 * 1024;
    const scope = { assertCurrent() {}, db: { file_meta: { get: async () => ({ size_bytes: size }) } } } as unknown as WorkspaceOperationScope;
    const context = { threadId: 't', messageId: 'a' } as ToolExecutionContext;
    const run = () => collectReferences(images, { prompt: 'blend', references: ['attachment:1', 'attachment:2'] },
        scope, context, { parameters: {} } as MediaModel);
    await expect(run()).rejects.toThrow('20 MiB');
    expect(mocks.blob).not.toHaveBeenCalled();
    size = png.length + 1;
    const first = Promise.withResolvers<Blob>();
    mocks.blob.mockImplementationOnce(() => first.promise).mockResolvedValueOnce(new Blob([png, 'b']));
    const result = run();
    await vi.waitFor(() => expect(mocks.blob).toHaveBeenCalledTimes(2));
    first.resolve(new Blob([png, 'a']));
    const { parents, refs } = await result;
    expect(mocks.history).not.toHaveBeenCalled();
    expect(parents).toEqual(['attachment:1', 'attachment:2']);
    expect(Object.values(refs).map(url => atob(url.split(',')[1]!).at(-1))).toEqual(['a', 'b']);
});

it('authorizes only intact, completed media outputs in the originating message, thread and workspace', async () => {
    const id = 'workspace-file-' + 'a'.repeat(32);
    const value = JSON.stringify({ workspaceId: 'ws', fileId: id, kind: 'image' });
    const artifact = await prepareToolResultStorage(value, { threadId: 't', parentAssistantId: 'a', callId: 'c' });
    const scope = { workspaceId: 'ws', db: { kv: { get: async (key: string) => artifact.rows.find(row => row.id === key) } } } as unknown as WorkspaceOperationScope;
    const call = { status: 'complete', name: images.tool.name, id: 'c', result: artifact.result };
    const message = { id: 'a', thread_id: 't', role: 'assistant', data: { tool_calls: [call] } };
    const result = [{ fileId: id, kind: 'image' }];
    expect(await priorOutputs([message], 't', scope)).toEqual(result);
    const newer = { ...message, id: 'b' };
    const latest = new Map([['latest:image', 'image' as const]]);
    await expect(priorOutputs([message, newer], 't', scope, latest)).rejects.toThrow('cannot be verified');
    expect(await priorOutputs([newer, message], 't', scope, latest)).toEqual(result);
    expect(await priorOutputs([message, newer], 't', scope)).toEqual(result);
    const recovered = { ...newer, data: { tool_calls: [{ ...call, name: videos.tool.name, status: 'error' }],
        tool_cards: { c: { v: 1, updated_at: 1, state: { recoveredFileId: id } } } } };
    await expect(priorOutputs([recovered], 't', scope, new Map([['latest:video', 'video']]))).rejects.toThrow('Attach');
    expect(await priorOutputs([recovered], 't', scope)).toEqual([]);
    const older = { ...message, data: { tool_calls: [{ ...call, name: videos.tool.name }] } };
    expect(await priorMediaProofs([older], 't', 'next', scope)).toHaveLength(1);
    expect(await priorMediaProofs([older, recovered], 't', 'next', scope)).toEqual([]);
    expect(await priorMediaProofs([message, recovered], 't', 'next', scope)).toHaveLength(1);
    expect(await priorOutputs([{ ...message, data: { tool_calls: [{ ...call, name: TOOL_ROUTING_TOOL,
        args: JSON.stringify({ action: 'call', name: call.name, arguments: {} }) }] } }], 't', scope)).toEqual(result);
    expect(await priorOutputs([message], 't', { ...scope, workspaceId: 'other' })).toEqual([]);
    for (const changes of [{ role: 'user' }, { id: 'other' }, { thread_id: 'other' }, { deleted: true }])
        expect(await priorOutputs([{ ...message, ...changes }], 't', scope)).toEqual([]);
    for (const changes of [{ status: 'error' }, { id: 'other' }, { result: value }, { name: videos.tool.name }, { name: 'unknown' }])
        expect(await priorOutputs([{ ...message, data: { tool_calls: [{ ...call, ...changes }] } }], 't', scope)).toEqual([]);
});
