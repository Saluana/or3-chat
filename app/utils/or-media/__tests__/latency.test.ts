import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { FULL_HISTORY_PULL_RETENTION } from '~~/shared/sync/types';
import { createGatewaySyncProvider } from '~/core/sync/providers/gateway-sync-provider';
import { images } from '~~/shared/or-media/__tests__/fixtures';
import { registerMediaPlugin } from '../runtime';
import { warmMediaCatalog } from '../models';
import { offerPreview, takePreview } from '../preview-cache';
import MediaCard from '../MediaCard.vue';

const fixture = vi.hoisted(() => ({
    scope: { workspaceId: 'space', generation: 1, subject: null, assertCurrent() {}, signal: new AbortController().signal },
    register: vi.fn(() => ({ dispose() {} })), generate: vi.fn(),
    read: vi.fn(), blob: vi.fn(), change: () => {},
}));
vi.mock('~/db/client', () => ({
    getActiveWorkspaceId: () => 'space',
    subscribeActiveWorkspaceDb: (callback: () => void) => { fixture.change = callback; return () => {}; },
}));
vi.mock('~/utils/chat/workspace-access', () => ({ workspaceFilesAvailable: () => true, captureWorkspaceOperation: () => fixture.scope }));
vi.mock('~/utils/chat/tools-public', () => ({
    defineTool: (value: unknown) => value, useToolRegistry: () => ({ registerTool: fixture.register }),
}));
vi.mock('~/composables/chat/tool-cards', () => ({ registerToolCardBinding: () => ({ dispose() {} }) }));
vi.mock('~/db/workspace-files', () => ({}));
vi.mock('~/utils/chat/compaction/history', () => ({}));
vi.mock('~/db/kv', () => ({}));
vi.mock('~/composables/chat/tool-card-chat-bridge', () => ({
    mediaPaneKey: Symbol(), useToolCardChatBridge: () => ({ threadId: { value: 'thread' } }),
}));
vi.mock('~/composables/plugins/portable-workspace-files', () => ({ readPortableWorkspaceFile: fixture.read }));
vi.mock('~/db/files', () => ({ getFileBlob: fixture.blob }));
vi.mock('../transport', () => ({ generate: fixture.generate, receiptKey: () => 'job' }));
vi.mock('dexie', () => ({ liveQuery: (query: () => Promise<unknown>) => ({
    subscribe(observer: { next(value: unknown): void }) {
        let active = true;
        void query().then(value => { if (active) observer.next(value); });
        return { unsubscribe() { active = false; } };
    },
}) }));

const scope = fixture.scope as import('~/utils/chat/workspace-access').WorkspaceOperationScope;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const blob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])], { type: 'image/png' });
const id = 'workspace-file-fixture';
const preview = { blob, hash: 'hash', filename: 'file.png' };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('expires unclaimed handoffs and fences them by job, workspace, generation and kind', () => {
    vi.useFakeTimers();
    offerPreview(scope, 'job', id, preview);
    expect(takePreview({ ...scope, generation: 2 }, 'job', id, 'image')).toBeUndefined();
    expect(takePreview({ ...scope, workspaceId: 'other' }, 'job', id, 'image')).toBeUndefined();
    expect(takePreview(scope, 'other', id, 'image')).toBeUndefined();
    expect(takePreview(scope, 'job', id, 'image')?.blob).toBe(blob);
    expect(takePreview(scope, 'job', id, 'image')).toBeUndefined();
    offerPreview(scope, 'job', id, preview);
    expect(takePreview(scope, 'job', id, 'video')).toBeUndefined();
    offerPreview(scope, 'job', id, preview);
    vi.advanceTimersByTime(60001);
    expect(takePreview(scope, 'job', id, 'image')).toBeUndefined();
    offerPreview(scope, 'job', id, preview);
    fixture.change();
    expect(takePreview(scope, 'job', id, 'image')).toBeUndefined();
});

// Controlled latency fixtures. Measure the client boundary at preview mount,
// excluding browser decoding, provider time and physical network variance.
const bench = process.env.OR3_MEDIA_BENCH === '1';
function report(label: string, before: number, after: number) {
    if (bench) console.info(label, before.toFixed(2), '->', after.toFixed(2), 'ms');
    if (bench) expect(after).toBeLessThan(before * 0.2);
}

it('warms the scoped model catalog outside the tool invocation', async () => {
    const fetch = vi.fn(async () => {
        await pause(bench ? 120 : 1);
        return Response.json({ models: [{ id: 'fixture/model', parameters: {}, required: [] }] });
    });
    vi.stubGlobal('fetch', fetch);
    const dispose = registerMediaPlugin({ plugin: images, execute: args => args });
    const [, invoke] = fixture.register.mock.calls[0] as unknown as [unknown,
        (args: object, context: object) => Promise<string>];
    async function timeTool(messageId: string) {
        const authorize = vi.fn(async () => {});
        let elapsed = -1;
        fixture.generate.mockImplementationOnce(() => {
            elapsed = performance.now() - start;
            throw new Error('fixture reached transport');
        });
        const start = performance.now();
        await expect(invoke({ prompt: 'fixture', model: 'fixture/model' },
            { messageId, threadId: 'thread', callId: messageId, assertToolAuthorized: authorize }))
            .rejects.toThrow('fixture reached transport');
        expect(authorize).toHaveBeenCalledOnce();
        expect(elapsed).toBeGreaterThan(0);
        return elapsed;
    }
    try {
        const cold = await timeTool('cold');
        fixture.scope.generation++;
        await warmMediaCatalog('space', 'thread', 'message', scope.signal, 'image');
        report('tool invocation to generation transport', cold, await timeTool('warm'));
    } finally { dispose(); }
    expect(fetch).toHaveBeenCalledTimes(2);
});

async function display(handoff: boolean) {
    const mounted = Promise.withResolvers<void>();
    const card = { tool: 'paint_picture', status: 'complete', messageId: 'message', callId: 'call',
        signal: scope.signal, result: { workspaceId: 'space', kind: 'image', fileId: id } } as unknown as ToolCardContext;
    if (handoff) offerPreview(scope, 'job', id, preview);
    const wrapper = mount(MediaCard, { props: { card }, global: { stubs: {
        MediaLoading: true, MediaPreview: { template: '<img />', mounted() { mounted.resolve(); } },
    } } });
    await mounted.promise;
    wrapper.unmount();
}

it('mounts a saved foreground preview without waiting for catalog and blob readback', async () => {
    fixture.read.mockImplementation(async () => { await pause(bench ? 40 : 1); return { hash: 'hash', name: 'file.png' }; });
    fixture.blob.mockImplementation(async () => { await pause(bench ? 80 : 1); return blob; });
    const start = performance.now();
    await display(false);
    const cold = performance.now() - start;
    const warm = performance.now();
    await display(true);
    report('file ID to preview mount', cold, performance.now() - warm);
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.blob).toHaveBeenCalledOnce();
});

it('wakes the gateway and mounts a background preview without waiting for periodic polling', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.stubGlobal('fetch', async () => {
        await pause(15);
        return Response.json({ ...FULL_HISTORY_PULL_RETENTION, historyIncarnation: 'I', changes: [], nextCursor: 1, hasMore: false });
    });
    fixture.read.mockResolvedValue({ hash: 'hash', name: 'file.png' });
    fixture.blob.mockImplementation(async (_hash, _db, options) => {
        expect(options.returnBeforeCache).toBe(true);
        await pause(20);
        return blob;
    });
    async function run(wake: boolean) {
        const gateway = createGatewaySyncProvider({ pollIntervalMs: bench ? 2000 : 50 });
        const page = Promise.withResolvers<void>();
        const stop = await gateway.subscribe({ workspaceId: 'space' }, ['kv'], () => {},
            { cursor: 1, historyIncarnation: 'I', onPage: async () => { page.resolve(); } });
        const start = performance.now();
        try {
            if (wake) (stop as { nudge(): void } & typeof stop).nudge();
            await page.promise;
            await display(false);
            return performance.now() - start;
        } finally { stop(); await gateway.dispose(); }
    }
    report('gateway wake to preview mount', await run(false), await run(true));
});
