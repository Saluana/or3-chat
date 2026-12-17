import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';

const state = vi.hoisted(() => ({
    body: {} as Record<string, unknown>, key: 'personal' as string | undefined, allowed: true,
    user: 'alice', access: vi.fn(), model: vi.fn(), mutation: vi.fn(), fetch: vi.fn(), rate: vi.fn(),
}));
vi.mock('../or-media/packages', () => ({ authorizeMediaPackages: async () => ({ image: 'images@1', video: 'videos@1' }) }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ limits: { enabled: true, requestsPerMinute: 5, maxMessagesPerDay: 50 } }) }));
vi.mock('h3', async load => ({ ...await load<Record<string, unknown>>(), defineEventHandler: (h: unknown) => h, setResponseHeader: vi.fn(), setResponseStatus: vi.fn() }));
vi.mock('~~/shared/or-media/catalog', async load => ({
    ...await load<Record<string, unknown>>(),
    publicCatalog: async (kind: string) => (kind === 'video' ? ['google/gemini-omni-1.2-flash', 'other/video']
        : ['bytedance-seed/seedream-4.5', 'google/gemini-nano-banana-3']).map(id => ({
            id, parameters: {}, required: [], inputs: ['text'], frames: [], audio: 'automatic',
        })),
}));
vi.mock('../security/limited-json-body', () => ({ MODEL_REQUEST_BODY_LIMIT_BYTES: 10000, readLimitedJsonBody: async () => state.body }));
vi.mock('../security/cloud-mutation', () => ({ requireCloudMutation: state.mutation }));
vi.mock('../auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../auth/session', () => ({ resolveSessionContext: async () => ({
    authenticated: true, user: { id: state.user }, workspace: { id: 'space' },
}) }));
vi.mock('../../auth/can', () => ({ requireCan: state.access }));
vi.mock('../../cloud/access', () => ({ requireCloudAccess: vi.fn() }));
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
    state.user = 'alice';
    state.allowed = true;
    state.rate.mockImplementation(async () => ({ allowed: state.allowed }));
    state.key = 'personal';
    state.fetch.mockReset();
    vi.stubGlobal('fetch', state.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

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

it('does not automatically replay a paid submission on upstream failure', async () => {
    state.fetch.mockRejectedValue(new Error('secret'));
    await expect(route(event)).resolves.toMatchObject({ mediaError: expect.stringContaining('outcome is unknown') });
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
    for (const recovery of ['broken', token('bob'), token('alice', 'rotated'), token('alice', 'personal', 'wrong'),
        token('alice', 'personal', 'space', -100)]) {
        state.body.recovery = recovery;
        await expect(route(event)).rejects.toMatchObject({ statusCode: 410 });
    }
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
