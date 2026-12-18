import { images, videos, registerFixtures } from '~~/shared/or-media/__tests__/fixtures';
import { expect, it, vi } from 'vitest';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { requestMedia, routerBase } from '~~/shared/or-media/provider';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import { priorOutputs } from '../references';

vi.mock('~/composables/plugins/portable-workspace-files', () => ({}));
vi.mock('~/db/files', () => ({}));
vi.mock('~/db/workspace-files', () => ({}));
vi.mock('~/utils/chat/compaction/history', () => ({}));

// OR3_MEDIA_BENCH=1 bunx vitest run app/utils/or-media/__tests__/performance.test.ts
const bench = process.env.OR3_MEDIA_BENCH === '1';
async function measure(label: string, work: () => Promise<void>) {
    if (!bench) return work();
    const times: number[] = [];
    for (let i = 0; i < 25; i++) {
        const start = performance.now();
        await work();
        if (i >= 4) times.push(performance.now() - start);
    }
    console.info(label, 'median ms', times.sort((a, b) => a - b)[10]!.toFixed(4));
}

it('resolves the newest verified image and video in a long thread', async ({ onTestFinished }) => {
    onTestFinished(registerFixtures());
    const results = new Map();
    const rows = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
        const id = String(index);
        const kind = index % 2 ? 'video' : 'image';
        const fileId = 'workspace-file-' + id.padStart(32, '0');
        const stored = await prepareToolResultStorage(JSON.stringify({ workspaceId: 'ws', kind, fileId }),
            { threadId: 't', parentAssistantId: id, callId: 'c' });
        for (const part of stored.rows) results.set(part.id, part);
        const call = { status: 'complete', name: (kind === 'video' ? videos : images).tool.name, id: 'c', result: stored.result };
        return { id, role: 'assistant', thread_id: 't', data: { tool_calls: [call] } };
    }));
    let reads = 0;
    const scope = { workspaceId: 'ws', db: { kv: { get: async (key: string) => { reads++; return results.get(key); } } } } as unknown as WorkspaceOperationScope;
    for (const kind of ['image', 'video'] as const) {
        const requested = new Map([['latest:' + kind, kind]]);
        let id: string | undefined;
        await measure(kind + ' latest reference', async () => {
            reads = 0;
            const outputs = await priorOutputs(rows, 't', scope, requested);
            id = outputs.findLast(file => file.kind === kind)?.fileId;
        });
        expect(id?.slice(-2)).toBe(kind === 'image' ? '98' : '99');
        expect(reads).toBe(1);
        if (bench) console.info(kind, 'artifact reads', reads);
    }
});

if (bench) it('measures local response processing without a network request', async () => {
    const data = new TextEncoder().encode(JSON.stringify({ data: [{ b64_json: 'AAAA'.repeat(1398101) }] }));
    const clip = new Uint8Array(8 * 1024 * 1024);
    // Model complete top-level MP4 boxes while keeping the payload at 8 MiB.
    const view = new DataView(clip.buffer);
    for (const [offset, type, size] of [[0, 'ftypisom', 16], [16, 'moov', 16], [32, 'mdat', clip.length - 32]] as const) {
        view.setUint32(offset, size);
        clip.set(new TextEncoder().encode(type), offset + 4);
    }
    const poll = routerBase + '/videos/example';
    const signal = new AbortController().signal;
    vi.stubGlobal('fetch', async (url: string) => url.endsWith('/images') ? new Response(data)
        : url === poll ? Response.json({ status: 'completed' }) : new Response(clip));
    try {
        await measure('4 MiB image response', async () => {
            await requestMedia('fixture', routerBase, signal, { kind: 'image', body: {} });
        });
        await measure('8 MiB video response', async () => {
            await requestMedia('fixture', routerBase, signal, { poll });
        });
    } finally { vi.unstubAllGlobals(); }
});
