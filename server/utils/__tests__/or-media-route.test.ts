import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setResponseStatus, type H3Event } from 'h3';

const state = vi.hoisted(() => ({
    body: {} as Record<string, unknown>, key: 'personal' as string | undefined, allowed: true,
    narrow: false, user: 'alice', access: vi.fn(), plan: vi.fn(), read: vi.fn(), model: vi.fn(), mutation: vi.fn(), fetch: vi.fn(), rate: vi.fn(),
}));
vi.mock('../or-media/packages', () => ({ selectedMedia: async (_event: unknown, _workspace: string, kind?: string) => {
    const { fixtures } = await import('~~/shared/or-media/__tests__/fixtures');
    return fixtures.filter(b => !kind || b.kind === kind).map(({ build: _build, ...binding }) =>
        ({ ...binding, ...(state.narrow && { tool: { ...binding.tool, parameters: {
            ...binding.tool.parameters, properties: { prompt: { type: 'string' } },
        } } }), identity: binding.kind + 's@1' }));
} }));
const pause = vi.hoisted(() => vi.fn());
const storage = vi.hoisted(() => ({ enabled: true, allowedMimeTypes: [] as string[] }));
vi.mock('../../admin/pauses', () => ({ requireNotPaused: pause }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ storage, limits: { enabled: true, requestsPerMinute: 5, maxMessagesPerDay: 50 } }) }));
vi.mock('h3', async load => ({ ...await load<Record<string, unknown>>(), defineEventHandler: (h: unknown) => h, setResponseHeader: vi.fn(), setResponseStatus: vi.fn() }));
vi.mock('~~/shared/or-media/catalog', async load => ({
    ...await load<Record<string, unknown>>(),
    publicCatalog: async (kind: string) => (kind === 'video' ? ['google/gemini-omni-1.2-flash', 'other/video']
        : ['bytedance-seed/seedream-4.5', 'google/gemini-nano-banana-3']).map(id => ({
            id, parameters: {}, required: [], inputs: ['text'], frames: [], audio: 'automatic',
            ...(id === 'google/gemini-omni-1.2-flash' && { inlineVideo: true, inputs: ['text', 'video'],
                parameters: { task: { values: ['generate', 'extend'] }, duration: { values: [5] } } }),
        })),
}));
vi.mock('../security/limited-json-body', () => ({ MODEL_REQUEST_BODY_LIMIT_BYTES: 10000, readLimitedJsonBody: state.read }));
vi.mock('../security/cloud-mutation', () => ({ requireCloudMutation: state.mutation }));
vi.mock('../auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../auth/session', () => ({ resolveSessionContext: async () => ({
    authenticated: true, user: { id: state.user }, workspace: { id: 'space' },
}) }));
vi.mock('../../auth/can', () => ({ requireCan: state.access }));
vi.mock('../../cloud/access', () => ({ requireCloudAccess: state.plan }));
vi.mock('../../secrets/openrouter', () => ({ resolveOpenRouterCredential: async () => ({ apiKey: state.key }) }));
vi.mock('../chat/workspace-models', () => ({
    requireWorkspaceModel: state.model,
    readWorkspaceModels: async () => ({ hidden: ['bytedance-seed/seedream-4.5'] }),
}));
vi.mock('../llm/rate-limiter', () => ({ checkAndRecordLlmRequest: () => ({ allowed: state.allowed }) }));
vi.mock('../rate-limit/store', () => ({ getRateLimitProvider: () => ({ checkAndRecord: state.rate }) }));
vi.mock('../or-media/admission', () => ({ mediaCredential: async () => ({ apiKey: state.key, credential: 'bound-' + state.key }) }));
import { sealVideo } from '../or-media-receipt';
import route from '../../api/openrouter/media.post';

const event = {} as H3Event;
beforeEach(() => {
    state.body = { workspaceId: 'space', args: { prompt: 'snow' }, kind: 'image', refs: {} };
    state.narrow = false;
    state.user = 'alice';
    state.allowed = true;
    state.rate.mockImplementation(async () => ({ allowed: state.allowed }));
    state.key = 'personal';
    state.fetch.mockReset();
    state.read.mockImplementation(async () => state.body);
    vi.stubGlobal('fetch', state.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('never reads the upload of a caller who may not write in the workspace', async () => {
    state.access.mockImplementationOnce(() => { throw Object.assign(new Error('Unauthorized'), { statusCode: 401 }); });
    await expect(route(event)).rejects.toMatchObject({ statusCode: 401 });
    expect(state.read).not.toHaveBeenCalled();
});

it('never reads the upload of a caller whose plan does not allow it', async () => {
    state.plan.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        throw Object.assign(new Error('Payment required'), { statusCode: 402 });
    });
    await expect(route(event)).rejects.toMatchObject({ statusCode: 402 });
    expect(state.read).not.toHaveBeenCalled();
});

it('blocks new work during upload pauses or known format bans but still retrieves existing jobs', async () => {
    pause.mockRejectedValueOnce(new Error('paused'));
    await expect(route(event)).resolves.toMatchObject({ mediaError: expect.stringContaining('No generation') as unknown });
    state.body.kind = 'video';
    storage.allowedMimeTypes.push('image/jpeg');
    try {
        await expect(route(event)).resolves.toMatchObject({ mediaError: expect.stringContaining('format') as unknown });
        expect(state.fetch).not.toHaveBeenCalled();
        expect(state.rate).not.toHaveBeenCalled();
        state.body.args = {};
        state.body.recovery = sealVideo('bound-personal', 'alice', 'space', 'https://openrouter.ai/api/v1/videos/job',
            'other/video', Date.now() + 60000);
        state.fetch.mockResolvedValueOnce(Response.json({ status: 'pending' }));
        await expect(route(event)).resolves.toMatchObject({ poll: expect.stringContaining('/videos/job') as unknown });
        expect(state.fetch.mock.calls[0]?.[1].method).toBe('GET');
    } finally { storage.allowedMimeTypes.length = 0; }
});

it('keeps the image and video submission limits independent for mixed batches', async () => {
    const { chargeMediaRequest } = await import('../or-media/limits');
    const { MemoryRateLimitProvider } = await import('../rate-limit/providers/memory');
    const store = new MemoryRateLimitProvider();
    state.rate.mockImplementation(store.checkAndRecord.bind(store));
    const submit = (kind: 'image' | 'video') => chargeMediaRequest(event, 'mixed-batch', kind, false);

    await Promise.all(Array.from({ length: 6 }, () => submit('image')));
    await expect(submit('image')).rejects.toMatchObject({ statusCode: 429 });
    await Promise.all(Array.from({ length: 4 }, () => submit('video')));
    await expect(submit('video')).rejects.toMatchObject({ statusCode: 429 });
});

it('allows five image submissions in a minute and strips local numbering at the provider boundary', async () => {
    let submits = 0;
    state.rate.mockImplementation(async (name, options) => ({
        allowed: !name.startsWith('media-submit:') || ++submits <= options.maxRequests,
    }));
    state.fetch.mockImplementation(async () => Response.json({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' }] }));
    for (let imageIndex = 1; imageIndex <= 5; imageIndex++) {
        state.body.args = { prompt: 'mockup', imageIndex };
        expect(Buffer.isBuffer(await route(event))).toBe(true);
    }
    expect(state.fetch).toHaveBeenCalledTimes(5);
    for (const [, init] of state.fetch.mock.calls) {
        expect(JSON.parse(init.body)).not.toHaveProperty('imageIndex');
        expect(JSON.parse(init.body).n).toBe(1);
    }
});

it.each(['personal', 'instance'])('uses only the credential selected by host policy (%s)', async key => {
    state.key = key;
    state.fetch.mockResolvedValue(Response.json({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' }] }));
    const bytes = await route(event);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(state.mutation).toHaveBeenCalledWith(event);
    expect(state.access).toHaveBeenCalledWith(expect.anything(), 'workspace.write', { kind: 'workspace', id: 'space' });
    expect(state.model).toHaveBeenCalledWith(event, 'space', 'bytedance-seed/seedream-4.5');
    expect(state.fetch.mock.calls[0]).toMatchObject(['https://openrouter.ai/api/v1/images',
        { headers: { Authorization: 'Bearer ' + key } }]);
});

it('refuses a missing credential, exhausted limit, wrong workspace and unapproved model parameters before dispatch', async () => {
    state.key = undefined;
    await expect(route(event)).rejects.toMatchObject({ statusCode: 401 });
    state.key = 'instance';
    state.allowed = false;
    await expect(route(event)).rejects.toMatchObject({ statusCode: 429 });
    state.allowed = true;
    state.body.workspaceId = 'other';
    await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
    state.body.workspaceId = 'space';
    state.body.args = { prompt: 'snow', model: 'other' };
    await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
    expect(state.fetch).not.toHaveBeenCalled();
});

it('returns only workspace-visible catalog entries without a generation credential', async () => {
    state.key = undefined;
    state.body.catalog = true;
    await expect(route(event)).resolves.toMatchObject({ models: [{ id: 'google/gemini-nano-banana-3' }] });
    expect(state.fetch).not.toHaveBeenCalled();
});

it('prevents cross-user polling on the site credential without exposing it', async () => {
    state.key = 'site-test-secret';
    state.body.kind = 'video';
    state.fetch.mockResolvedValue(Response.json({ status: 'pending', polling_url: 'https://openrouter.ai/api/v1/videos/job' }));
    const receipt = await route(event);
    expect(JSON.stringify(receipt)).not.toContain(state.key);
    state.body.receipt = receipt;
    state.user = 'bob';
    await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
    expect(state.fetch).toHaveBeenCalledOnce();
});

it.skipIf(!process.env.OR3_FFMPEG_TEST)('binds a join to the original and only submits the new scene once', async () => {
    const clip = (color: string) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'color=c=' + color + ':s=160x90:r=24:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
    const original = 'data:video/mp4;base64,' + clip('red').toString('base64');
    const scene = clip('blue');
    state.body.kind = 'video';
    state.body.args = { prompt: 'Next shot', appendTo: 'latest:video' };
    state.body.refs = { 'latest:video': original };
    state.fetch.mockResolvedValueOnce(Response.json({ status: 'pending', polling_url: 'https://openrouter.ai/api/v1/videos/cut' }))
        .mockResolvedValueOnce(Response.json({ status: 'completed' }))
        .mockResolvedValueOnce(Response.json({ status: 'completed' }))
        .mockResolvedValueOnce(new Response(new Uint8Array(scene)));
    const receipt = await route(event);
    expect(receipt).toHaveProperty('appendHash');
    expect(state.fetch.mock.calls[0]![1].body).not.toContain('base64');
    Object.assign(state.body, { args: {}, refs: {}, receipt });
    await expect(route(event)).resolves.toMatchObject({ needsOriginal: true });
    state.body.refs = { original: 'data:video/mp4;base64,' + scene.toString('base64') };
    await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
    state.body.refs = { original };
    const result = await route(event);
    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result).not.toEqual(scene);
    expect(state.fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
}, 20000);

it('does not automatically replay a paid submission on upstream failure', async () => {
    state.fetch.mockRejectedValue(new Error('secret'));
    await expect(route(event)).resolves.toMatchObject({ mediaError: expect.stringContaining('outcome is unknown') as unknown });
    expect(state.fetch).toHaveBeenCalledOnce();
});

it('checks the selected model and preserves a safe provider explanation', async () => {
    state.body.args = { prompt: 'test', model: 'google/gemini-nano-banana-3' };
    state.fetch.mockResolvedValue(Response.json({ error: { message: 'Insufficient credits for personal https://signed.example/x' } }, { status: 402 }));
    const result = await route(event);
    expect(state.model).toHaveBeenCalledWith(event, 'space', 'google/gemini-nano-banana-3');
    expect(JSON.stringify(result)).toContain('HTTP 402: Insufficient credits');
    expect(JSON.stringify(result)).not.toMatch(/personal|signed.example/);
});

it('binds video access to the actual chosen model', async () => {
    state.body.kind = 'video';
    state.body.args = { prompt: 'test', model: 'other/video' };
    state.fetch.mockImplementation(async () => Response.json({ status: 'pending', polling_url: 'https://openrouter.ai/api/v1/videos/job' }));
    const receipt = await route(event);
    state.body.receipt = receipt;
    await route(event);
    expect(state.model).toHaveBeenLastCalledWith(event, 'space', 'other/video');
    state.body.receipt = { ...receipt, model: 'google/gemini-omni-1.2-flash' };
    await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
});

it('opens only a current user-bound background handle and never posts a generation on retrieval', async () => {
    const poll = 'https://openrouter.ai/api/v1/videos/job';
    const token = (user = 'alice', key = 'personal', space = 'space', ms = 10000) =>
        sealVideo('bound-' + key, user, space, poll, 'other/video', Date.now() + ms);
    state.body.kind = 'video';
    for (const recovery of ['broken', token('bob'), token('alice', 'rotated'), token('alice', 'personal', 'wrong')]) {
        state.body.recovery = recovery;
        await expect(route(event)).rejects.toMatchObject({ statusCode: 410 });
    }
    expect(state.fetch).not.toHaveBeenCalled();
    expect(setResponseStatus).not.toHaveBeenCalled();
    state.body.recovery = token('alice', 'personal', 'space', -100);
    await expect(route(event)).resolves.toEqual({ mediaError: 'This video job expired.' });
    expect(setResponseStatus).toHaveBeenCalledWith(event, 410);
    expect(state.fetch).not.toHaveBeenCalled();
    state.body.recovery = token();
    state.fetch.mockResolvedValue(Response.json({ status: 'pending' }));
    expect(await route(event)).toMatchObject({ poll, model: 'other/video' });
    expect(state.model).toHaveBeenCalledWith(event, 'space', 'other/video');
    expect(state.fetch).toHaveBeenCalledExactlyOnceWith(poll, expect.objectContaining({ method: 'GET' }));
});

it('normalizes stale video audio flags before the hosted route makes its only submission', async () => {
    state.body.kind = 'video';
    state.body.args = { model: 'other/video', prompt: 'snow', generateAudio: false };
    state.fetch.mockResolvedValue(Response.json({ polling_url: 'https://openrouter.ai/api/v1/videos/clip' }));
    await expect(route(event)).resolves.toMatchObject({ model: 'other/video' });
    expect(state.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(state.fetch.mock.calls[0]![1].body)).toEqual({ model: 'other/video', prompt: 'snow' });
});

it('extends the exact returned clip by job handle and uses inline data after an account change', async () => {
    const poll = 'https://openrouter.ai/api/v1/videos/prior';
    const clip = Buffer.from('\0\0\0\x10ftypisom\0\0\0\0\0\0\0\x09moovx\0\0\0\x09mdatx');
    state.body.kind = 'video';
    state.fetch.mockResolvedValueOnce(Response.json({ status: 'completed', polling_url: poll }))
        .mockResolvedValueOnce(Response.json({ status: 'completed' }))
        .mockResolvedValueOnce(new Response(new Uint8Array(clip)))
        .mockImplementation(async () => Response.json({ status: 'pending', polling_url: poll + '2' }));
    state.body.receipt = await route(event);
    expect(await route(event)).toEqual(clip);
    delete state.body.receipt;
    state.body.args = { prompt: 'Continue', action: 'extend', source: 'latest:video', aspectRatio: '9:16' };
    state.body.refs = { 'latest:video': 'data:video/mp4;base64,' + clip.toString('base64') };
    await route(event);
    expect(JSON.parse(state.fetch.mock.calls[3]![1].body)).toEqual({
        task: 'extend', prompt: 'Continue', previous_job_id: 'prior', model: 'google/gemini-omni-1.2-flash', duration: 5,
    });
    state.user = 'other';
    await route(event);
    const body = JSON.parse(state.fetch.mock.calls[4]![1].body);
    expect(body).not.toHaveProperty('previous_job_id');
    expect(body.input_references).toHaveLength(1);
});

it('round-trips the immediate completion hint without bypassing video proof verification', async () => {
    const poll = 'https://openrouter.ai/api/v1/videos/clip';
    state.body.kind = 'video';
    state.fetch.mockResolvedValueOnce(Response.json({ status: 'completed', polling_url: poll }))
        .mockResolvedValueOnce(Response.json({ status: 'pending' }));
    const receipt = await route(event);
    expect(receipt).toMatchObject({ ready: true, poll });
    state.body.receipt = { ...receipt, proof: 'wrong' };
    await expect(route(event)).rejects.toMatchObject({ statusCode: 403 });
    state.body.receipt = receipt;
    await expect(route(event)).resolves.toMatchObject({ poll });
    expect(state.fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET']);
});

it('rejects undeclared options and mixed polling modes before contacting the provider', async () => {
    state.narrow = true;
    state.body.args = { prompt: 'snow', seed: 5 };
    await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
    Object.assign(state.body, { kind: 'video', catalog: true, receipt: { poll: 'job', expires: 42, proof: 'handle' } });
    await expect(route(event)).rejects.toMatchObject({ statusCode: 400 });
    expect(state.fetch).not.toHaveBeenCalled();
});
