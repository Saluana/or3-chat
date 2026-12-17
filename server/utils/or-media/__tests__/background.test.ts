import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { createDurableTools } from '../../background-jobs/tool-plugins';
import { planDurableBatch, runDurableBatch, type Receipt } from '../../background-jobs/durable-tools';
import { getChatJobExecution, type BackgroundJob } from '../../background-jobs/types';
import { readLimitedJsonBody } from '../../security/limited-json-body';
import { requireCloudMutation } from '../../security/cloud-mutation';
import { resolveSessionContext } from '../../../auth/session';

const env = vi.hoisted(() => ({
    credential: 'account', member: true, generation: 'generation',
    snapshot: vi.fn(), parameters: {} as Record<string, unknown>, push: vi.fn(), reference: vi.fn(), lookup: vi.fn(), prior: [] as unknown[],
    presign: vi.fn(), commit: vi.fn(), fetch: vi.fn(), download: vi.fn(), signedReads: false,
}));
const authorizePackages = vi.hoisted(() => vi.fn());
vi.mock('../packages', () => ({ authorizeMediaPackages: authorizePackages }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ security: { allowedOrigins: [], proxy: {} }, auth: { provider: 'auth' }, public: { sync: { provider: 'sync' } } }) }));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('../../../auth/store/registry', () => ({ getAuthWorkspaceStore: () => ({
    listUserWorkspaces: async () => env.member ? [{ id: 'space', role: 'owner' }] : [],
}) }));
vi.mock('../../account-deletion/registry', () => ({ assertAccountOpen: vi.fn() }));
vi.mock('../../../cloud/access', () => ({ requireCloudAccess: vi.fn() }));
vi.mock('../../chat/project-policy', () => ({ assertServerProjectExecutionSupported: vi.fn() }));
vi.mock('../../chat/workspace-models', () => ({ requireWorkspaceModel: vi.fn() }));
vi.mock('../limits', () => ({ chargeMediaRequest: vi.fn() }));
vi.mock('../admission', () => ({
    mediaCredential: async () => ({ apiKey: 'test-secret', credential: env.credential }),
}));
vi.mock('../../../sync/gateway/registry', () => ({ getActiveSyncGatewayAdapter: () => ({
    getHistoryIncarnation: async () => 'current', push: env.push, snapshot: env.snapshot, queryCanonicalStorage: env.lookup,
    readChatHistory: async () => ({ status: 'ok', messages: [{ id: 'msg', thread_id: 'thread', role: 'assistant',
        pending: true, data: { generation_id: env.generation } }, ...env.prior] }),
}) }));
vi.mock('../../../storage/gateway/registry', () => ({ getActiveStorageGatewayAdapter: () => ({
    id: 'disk', commit: env.commit, presignDownload: env.download,
    readChatAttachment: env.signedReads ? undefined : env.reference,
}) }));
const localHandler = vi.hoisted(() => vi.fn());
vi.mock('nitropack/runtime', () => ({ useNitroApp: () => ({ h3App: { handler: localHandler } }) }));
vi.mock('../../../api/storage/presign-upload.post', () => ({ default: env.presign }));
vi.mock('../../../api/storage/commit.post', () => ({ default: env.commit }));
vi.mock('~~/shared/or-media/catalog', async load => ({
    ...await load<Record<string, unknown>>(), publicCatalog: async (kind: string) => [{
        id: 'fixture/' + kind, audio: 'automatic', parameters: env.parameters, inputs: ['image', 'text'], frames: ['first_frame'], required: [],
    }],
}));

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
const image = Buffer.from(png, 'base64');
const hash = 'sha256:' + createHash('sha256').update(image).digest('hex');
const fileId = 'workspace-file-' + hash.replace(':', '-');
const snapshot = (trashed = false) => ({
    workspaceId: 'space', historyIncarnation: 'current', snapshotId: 'page', nextPageToken: null,
    items: [{ tableName: 'posts', pk: fileId, kind: 'row', payload: { id: fileId, post_type: 'or3:file',
        title: 'Custom title', file_hashes: JSON.stringify([hash]),
        meta: { 'or3.workspace-item': { version: 1, trashed_at: trashed ? 42 : null } } } }],
});
const poll = 'https://openrouter.ai/api/v1/videos/abc';
const proofs: { message: string; call: string; result: string }[] = [];
const job = { id: 'job', threadId: 'thread', messageId: 'msg', userId: 'alice', syncProviderId: 'sync',
    execution: { workspaceId: 'space', history: { generationId: 'generation' }, media: { packages: { image: 'images@1', video: 'videos@1' }, defaults: {
        image: 'fixture/image', video: 'fixture/video', prior: proofs,
    }, credential: 'account', provider: 'auth', providerUserId: 'external', incarnation: 'current', storage: 'disk' } },
} as unknown as BackgroundJob;
const call = (id: string, kind = 'image', args = {}) => ({ type: 'function' as const, id,
    function: { name: 'generate_' + kind, arguments: JSON.stringify({ prompt: id, ...args }) } });
let journal: Receipt[] = [];
async function run(calls = [call('a')], interrupt?: (rows: Receipt[]) => boolean) {
    const tools = await createDurableTools(job, async () => {});
    const batch = planDurableBatch(calls, tools, new Map([...tools].map(([k, t]) => [k, t.definition])), undefined, () => true);
    expect(batch).toHaveLength(calls.length);
    return runDurableBatch(batch, new AbortController().signal, journal, async rows => {
        if (interrupt?.(rows)) throw new Error('lease lost');
        journal = structuredClone(rows);
    }, async () => {});
}

beforeEach(async () => {
    vi.resetAllMocks();
    authorizePackages.mockResolvedValue({ image: 'images@1', video: 'videos@1' });
    journal = []; proofs.length = 0; env.prior = []; env.signedReads = false;
    env.credential = 'account'; env.member = true; env.generation = 'generation';
    env.parameters = {};
    env.snapshot.mockResolvedValue({ ...snapshot(), items: [] });
    env.lookup.mockResolvedValue({ items: [] });
    env.push.mockImplementation(async (_, { ops }) => ({ results: [{ success: true, applied: true, opId: ops[0].stamp.opId }] }));
    env.presign.mockImplementation(async (event: H3Event) => {
        requireCloudMutation(event);
        expect((await resolveSessionContext(event)).user?.id).toBe('alice');
        expect(await readLimitedJsonBody(event)).toMatchObject({ workspace_id: 'space' });
        return { url: 'https://storage.example/put', method: 'PUT', storageId: 'object', intentId: 'intent' };
    });
    env.commit.mockImplementation(async (event: H3Event) => {
        expect(await readLimitedJsonBody(event)).toMatchObject({ storage_id: 'object', intent_id: 'intent' });
    });
    env.fetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/images')) return Response.json({ data: [{ b64_json: png }] });
        if (url.endsWith('/videos')) return Response.json({ polling_url: poll });
        if (url === poll) return Response.json({ status: 'completed' });
        if (url === poll + '/content?index=0') return new Response('0000ftypisom');
        if (url === 'https://storage.example/put') return new Response();
        throw new Error('unexpected network request');
    });
    vi.stubGlobal('fetch', env.fetch);
});
afterEach(async () => {
    vi.unstubAllGlobals();
});

it('overlaps five independent generations and returns results in call order', async () => {
    let active = 0;
    let peak = 0;
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string, ...args: unknown[]) => {
        if (!url.endsWith('/images')) return send(url, ...args);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 40));
        active--;
        return send(url, ...args);
    });
    const calls = Array.from({ length: 5 }, (_, i) => call(String(i), 'image', { imageIndex: i + 1 }));
    const results = await run(calls);
    expect(peak).toBe(5);
    expect([...results.keys()]).toEqual(calls.map(c => c.id));
    expect([...results.values()].every(row => row.result?.includes('workspace-file-'))).toBe(true);
});

it('delivers signed filesystem uploads through the job session without a network hop', async () => {
    env.presign.mockResolvedValue({ url: '/api/storage/fs/upload?token=sign.test', storageId: 'object', intentId: 'intent' });
    localHandler.mockImplementation(async (event: H3Event) => {
        expect(event.method).toBe('PUT');
        expect((await resolveSessionContext(event)).user?.id).toBe('alice');
        const chunks: Buffer[] = [];
        for await (const part of event.node.req) chunks.push(part);
        expect(Buffer.concat(chunks)).toEqual(image);
    });
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(localHandler).toHaveBeenCalledOnce();
    expect(env.fetch).toHaveBeenCalledOnce();
});

const atStage = (stage: string) => (rows: Receipt[]) =>
    (rows[0]?.state.upload as { stage?: string } | undefined)?.stage === stage;
const requests = (suffix: string) => env.fetch.mock.calls.filter(([url]) => url.endsWith(suffix));

it.each(['Content-Type', 'content-type', 'CONTENT-TYPE', undefined])(
    'sends one WebP media type with signed upload header %s', async header => {
        const webp = Buffer.from('RIFF0000WEBPVP8 ');
        const checksum = createHash('sha256').update(webp).digest('base64');
        env.fetch.mockResolvedValueOnce(Response.json({ data: [{ b64_json: webp.toString('base64') }] }));
        env.presign.mockResolvedValue({
            url: 'https://storage.example/put', method: 'PUT', storageId: 'object', intentId: 'intent',
            headers: { ...(header ? { [header]: 'image/webp' } : {}), 'x-amz-checksum-sha256': checksum },
        });
        const result = await run();
        expect(requests('/put')).toHaveLength(1);
        const [url, init] = requests('/put')[0]!;
        const request = new Request(url, init);
        expect(request.headers.get('content-type')).toBe('image/webp');
        expect(request.headers.get('x-amz-checksum-sha256')).toBe(checksum);
        expect((await request.arrayBuffer()).byteLength).toBe(webp.length);
        expect(result.get('a')?.result).toContain('workspace-file-sha256-');
        expect(requests('/images')).toHaveLength(1);
    }
);

it.each(['uploaded', 'committed', 'outcome'])('recovers an image after losing the %s checkpoint', async stage => {
    await expect(run(undefined, stage === 'outcome' ? rows => !!rows[0]?.outcome : atStage(stage))).rejects.toThrow('lease lost');
    if (stage !== 'outcome') expect(env.push).not.toHaveBeenCalled();
    const firstOps = env.push.mock.calls.map(([, batch]) => batch.ops[0]);
    journal = JSON.parse(JSON.stringify(journal));
    const result = await run();
    expect(result.get('a')?.result).toContain('workspace-file-sha256-');
    expect(await run()).toEqual(result);
    expect(requests('/images')).toHaveLength(1);
    expect(requests('/put')).toHaveLength(1);
    expect(env.presign).toHaveBeenCalledOnce();
    expect(env.commit).toHaveBeenCalledTimes(stage === 'committed' ? 2 : 1);
    if (stage === 'outcome') expect(env.push.mock.calls.slice(2).map(([, batch]) => batch.ops[0])).toEqual(firstOps);
    expect(JSON.stringify(journal)).not.toMatch(/test-secret|storage\.example|iVBOR/);
});

it('stops before upload on lease loss and refuses to regenerate a lost image', async () => {
    await expect(run(undefined, atStage('pending'))).rejects.toThrow('lease lost');
    expect((await run()).get('a')?.error).toContain('unknown');
    expect(requests('/images')).toHaveLength(1);
    expect(requests('/put')).toHaveLength(0);
    expect(env.push).not.toHaveBeenCalled();
});

it('uses a storage ID returned by the upload even after a crash before commit', async () => {
    env.presign.mockResolvedValue({ url: 'https://storage.example/put', intentId: 'intent' });
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => url.endsWith('/put')
        ? Response.json({ storageId: 'object' }) : send(url));
    await expect(run(undefined, atStage('committed'))).rejects.toThrow('lease lost');
    expect(journal[0]?.state.upload).toMatchObject({ stage: 'uploaded', storageId: 'object' });
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(requests('/put')).toHaveLength(1);
    expect(requests('/images')).toHaveLength(1);
});

it('recovers a lost storage ID by hash when canonical metadata already exists', async () => {
    env.presign.mockResolvedValue({ url: 'https://storage.example/put', intentId: 'intent' });
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => url.endsWith('/put')
        ? Response.json({ storageId: 'object' }) : send(url));
    await expect(run(undefined, atStage('uploaded'))).rejects.toThrow('lease lost');
    const hash = 'sha256:' + createHash('sha256').update(image).digest('hex');
    env.lookup.mockResolvedValue({ items: [{ kind: 'metadata', hash, storageId: 'object', sizeBytes: image.length }] });
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(env.commit).not.toHaveBeenCalled();
    expect(env.push).toHaveBeenCalledOnce();
    expect(requests('/put')).toHaveLength(1);
    expect(requests('/images')).toHaveLength(1);
});

it('retries upload, commit and sync independently without paying again', async () => {
    const send = env.fetch.getMockImplementation()!;
    let first = true;
    env.fetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/put') && first) {
            first = false;
            return new Response(null, { status: 503 });
        }
        return send(url);
    });
    env.commit.mockRejectedValueOnce(new Error('lost commit acknowledgement'));
    env.push.mockRejectedValueOnce(new Error('lost sync acknowledgement'));
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(env.presign).toHaveBeenCalledOnce();
    expect(env.commit).toHaveBeenCalledTimes(2);
    expect(requests('/put')).toHaveLength(2);
    expect(requests('/images')).toHaveLength(1);
    expect(env.push.mock.calls[0]?.[1]).toEqual(env.push.mock.calls[1]?.[1]);
});

it('recovers a lost PUT acknowledgement when the same one-use URL rejects a retry', async () => {
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => {
        if (!url.endsWith('/put')) return send(url);
        if (requests('/put').length === 1) throw new TypeError('connection lost');
        return new Response(null, { status: 409 });
    });
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(env.presign).toHaveBeenCalledOnce();
    expect(env.commit).toHaveBeenCalledOnce();
    expect(requests('/images')).toHaveLength(1);
});

it('refuses to publish a changed storage binding during recovery', async () => {
    await expect(run(undefined, atStage('committed'))).rejects.toThrow('lease lost');
    const hash = 'sha256:' + createHash('sha256').update(image).digest('hex');
    env.lookup.mockResolvedValue({ items: [{ kind: 'metadata', hash, storageId: 'different', sizeBytes: image.length }] });
    expect((await run()).get('a')?.error).toContain('could not be saved');
    expect(env.push).not.toHaveBeenCalled();
    expect(requests('/images')).toHaveLength(1);
});

it('stops on a denied commit and never registers the missing file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env.commit.mockRejectedValue(Object.assign(new Error('denied'), { statusCode: 403 }));
    expect((await run()).get('a')?.error).toContain('could not be saved');
    expect((await run()).get('a')?.error).toContain('could not be saved');
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(warn.mock.calls[0]![0])).toEqual({
        level: 'warn', timestamp: expect.any(String), event: 'background.media.save.failed',
        jobId: 'job', kind: 'image', statusCode: 403, stage: 'uploaded',
    });
    warn.mockRestore();
    expect(env.commit).toHaveBeenCalledOnce();
    expect(env.push).not.toHaveBeenCalled();
    expect(requests('/images')).toHaveLength(1);
});

it('reuses a verified storage generation without another upload or commit', async () => {
    env.presign.mockResolvedValue({ reused: true, storageId: 'known', url: '' });
    expect((await run()).get('a')?.result).toContain('workspace-file-sha256-');
    expect(env.commit).not.toHaveBeenCalled();
    expect(env.fetch).toHaveBeenCalledOnce();
    expect(env.push.mock.calls[0]?.[1].ops[0].payload.storage_id).toBe('known');
});

it('resumes video polling when the storage provider confirms the upload is missing', async () => {
    const calls = [call('movie', 'video')];
    await expect(run(calls, atStage('uploaded'))).rejects.toThrow('lease lost');
    env.commit.mockRejectedValueOnce(Object.assign(new Error('no object'), { statusCode: 404 }));
    expect(journal[0]?.state.poll).toBe(poll);
    expect((await run(calls)).get('movie')?.result).toContain('fixture/video');
    expect(requests('/videos')).toHaveLength(1);
    expect(requests('/abc')).toHaveLength(2);
});

it('publishes an uploaded video without contacting OpenRouter on restart', async () => {
    const calls = [call('movie', 'video')];
    await expect(run(calls, atStage('committed'))).rejects.toThrow('lease lost');
    env.fetch.mockClear();
    expect((await run(calls)).get('movie')?.result).toContain('fixture/video');
    expect(env.fetch).not.toHaveBeenCalled();
});

it('does not retry an ambiguous submission when no poll handle was saved', async () => {
    const calls = [call('movie', 'video')];
    await expect(run(calls, rows => !!rows[0]?.state.poll)).rejects.toThrow('lease lost');
    expect((await run(calls)).get('movie')?.error).toContain('unknown');
    expect(env.fetch).toHaveBeenCalledTimes(1);
});

it('only registers durable generators admitted for the job', async () => {
    const imageOnly = structuredClone(job);
    getChatJobExecution(imageOnly)!.media!.packages = { image: 'images@1' };
    const tools = await createDurableTools(imageOnly, async () => {});
    expect(tools.has('generate_image')).toBe(true);
    expect(tools.has('generate_video')).toBe(false);
});

it.each(['membership', 'credential', 'superseded', 'package'])('blocks dispatch on changed %s', async change => {
    if (change === 'package') authorizePackages.mockRejectedValue(new Error('Disabled'));
    if (change === 'membership') env.member = false;
    if (change === 'credential') env.credential = 'other';
    if (change === 'superseded') env.generation = 'replacement';
    expect((await run()).get('a')?.error).toBeTruthy();
    expect(env.fetch).not.toHaveBeenCalled();
});

it.each([true, false])('verifies same-chat references and rejects a different parent (signed reads=%s)', async signed => {
    const hash = 'sha256:' + createHash('sha256').update(image).digest('hex');
    const result = JSON.stringify({ kind: 'image', workspaceId: 'space', fileId: 'workspace-file-' + hash.replace(':', '-') });
    proofs.push({ message: 'old', call: 'original', result });
    const stored = await prepareToolResultStorage(result, { threadId: 'thread', parentAssistantId: 'old', callId: 'original' });
    const parent = { id: 'old', role: 'assistant', thread_id: 'elsewhere', data: { tool_calls: [
        { id: 'original', name: 'generate_image', status: 'complete', result: stored.result },
    ] } };
    env.prior.push(parent);
    env.signedReads = signed;
    env.reference.mockImplementation(async () => new Response(new Uint8Array(image)));
    env.download.mockResolvedValue({ storageId: 'old-object', url: 'https://storage.example/original' });
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => url.endsWith('/original') ? env.reference() : send(url));
    env.lookup.mockResolvedValue({ items: [{ hash, storageId: 'old-object', kind: 'metadata', sizeBytes: image.length }] });
    const edit = (id: string) => call(id, 'image', { action: 'edit', references: ['latest:image'] });
    expect((await run([edit('bad')])).get('bad')?.error).toBeTruthy();
    expect(env.fetch).not.toHaveBeenCalled();
    parent.thread_id = 'thread';
    env.snapshot.mockResolvedValue(snapshot(true));
    journal = [];
    expect((await run([edit('trashed')])).get('trashed')?.error).toBeTruthy();
    expect(env.reference).not.toHaveBeenCalled();
    env.snapshot.mockResolvedValueOnce(snapshot());
    journal = [];
    expect((await run([edit('moved')])).get('moved')?.error).toBeTruthy();
    expect(requests('/images')).toHaveLength(0);
    env.snapshot.mockResolvedValue(snapshot());
    env.parameters = { input_references: { min_edge: 32 } };
    journal = [];
    expect((await run([edit('small')])).get('small')?.error).toBeTruthy();
    expect(requests('/images')).toHaveLength(0);
    expect(journal[0]?.state.submitted).toBeUndefined();
    env.parameters = { input_references: { min_edge: 1 } };
    journal = [];
    expect((await run([edit('ok')])).get('ok')?.result).toContain('fixture/image');
    expect(requests('/images')[0]?.[1].body).toContain(png);
    // The agent passed the exact saved image ID as source on a new video.
    journal = [];
    const animate = call('animate', 'video', { source: fileId });
    await run([animate]);
    expect(requests('/videos')).toHaveLength(1);
    const body = JSON.parse(requests('/videos')[0]![1].body as string);
    expect(body.frame_images).toEqual([{ frame_type: 'first_frame', type: 'image_url',
        image_url: { url: 'data:image/png;base64,' + png } }]);
    expect(body.input_references).toBeUndefined();
    if (signed) expect(requests('/original')[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error' });
});

it.each([false, true])('preserves existing Files metadata and Trash on duplicate output (trashed=%s)', async trashed => {
    env.lookup.mockResolvedValue({ items: [{ hash, storageId: 'object', kind: 'metadata', sizeBytes: image.length }] });
    env.snapshot.mockResolvedValueOnce({ ...snapshot(), items: [], nextPageToken: 'more' }).mockResolvedValue(snapshot(trashed));
    const result = (await run()).get('a');
    if (trashed) expect(result?.error).toBeTruthy();
    else expect(result?.result).toContain(fileId);
    expect(env.snapshot).toHaveBeenCalledTimes(2);
    expect(env.push).not.toHaveBeenCalled();
    expect(env.presign).not.toHaveBeenCalled();
});

it('returns a private retrieval handle after failed polls and cannot re-submit on replay', async () => {
    const calls = [call('movie', 'video')];
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => url === poll ? new Response(null, { status: 503 }) : send(url));
    const outcome = (await run(calls)).get('movie')!;
    expect(outcome.modelResult).toContain('Retrieve existing video');
    const result = JSON.parse(outcome.result!);
    expect(result.recovery).toMatch(/^v1[.]/);
    expect(outcome.result).not.toContain(poll);
    expect(outcome.modelResult).not.toContain(result.recovery);
    expect((await run(calls)).get('movie')).toEqual(outcome);
    expect(requests('/videos')).toHaveLength(1);
    expect(requests('/abc')).toHaveLength(3);
});

it('asks for OpenRouter only on generation and never charges a later connection', async () => {
    const media = getChatJobExecution(job)!.media!;
    const original = media.credential;
    try {
        media.credential = null;
        expect((await run()).get('a')?.error).toContain('Connect OpenRouter');
        expect(env.fetch).not.toHaveBeenCalled();
        expect(journal[0]?.state.submitted).toBeUndefined();
    } finally { media.credential = original; }
});

it.each(['status', 'download', 'truncated download'])('retains the job after an interrupted %s', async stage => {
    const send = env.fetch.getMockImplementation()!;
    const target = stage === 'status' ? poll : poll + '/content?index=0';
    env.fetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/videos')) return Response.json({ status: 'completed', polling_url: poll });
        if (url !== target) return send(url);
        if (stage === 'truncated download') return new Response('0000ftyp');
        return new Response(new ReadableStream({ start(controller) {
            controller.error(new TypeError('connection lost'));
        } }));
    });
    const calls = [call('movie', 'video')];
    const outcome = (await run(calls)).get('movie')!;
    expect(JSON.parse(outcome.result!).recovery).toMatch(/^v1[.]/);
    expect(outcome.modelResult).toContain('Retrieve existing video');
    expect(journal[0]?.state.poll).toBe(poll);
    expect(await run(calls)).toEqual(new Map([['movie', outcome]]));
    expect(requests('/videos')).toHaveLength(1);
    expect(requests(target).map(([, init]) => init.method)).toEqual(['GET', 'GET', 'GET']);
});

it('finishes after a brief download disconnect without repeating the paid request', async () => {
    const send = env.fetch.getMockImplementation()!;
    env.fetch.mockImplementation(async (url: string) => {
        if (url.includes('/content') && requests('/content?index=0').length === 1)
            return new Response(new ReadableStream({ start(controller) { controller.error(new Error('offline')); } }));
        return send(url);
    });
    const outcome = (await run([call('movie', 'video')])).get('movie');
    expect(outcome?.result).toContain('workspace-file-');
    expect(requests('/videos')).toHaveLength(1);
    expect(requests('/content?index=0')).toHaveLength(2);
});

it('stops on a terminal provider failure without offering retrieval or resubmitting', async () => {
    env.fetch.mockResolvedValueOnce(Response.json({ polling_url: poll }))
        .mockResolvedValueOnce(Response.json({ status: 'failed' }));
    const calls = [call('movie', 'video')];
    const result = await run(calls);
    expect(result.get('movie')?.error).toContain('Video generation failed');
    expect(await run(calls)).toEqual(result);
    expect(requests('/videos')).toHaveLength(1);
    expect(requests('/abc')).toHaveLength(1);
});

it('submits once with automatic audio and preserves the result on replay', async () => {
    const calls = [call('movie', 'video', { generateAudio: false })];
    const result = await run(calls);
    expect(result.get('movie')?.result).toContain('includes sound automatically');
    expect(await run(calls)).toEqual(result);
    expect(requests('/videos')).toHaveLength(1);
    expect(JSON.parse(requests('/videos')[0]![1].body)).not.toHaveProperty('generate_audio');
});
