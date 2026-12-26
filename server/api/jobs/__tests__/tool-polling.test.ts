import { afterEach, expect, it, vi } from 'vitest';
import * as h3 from 'h3';

const read = vi.hoisted(() => vi.fn());
const access = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/background-jobs/viewers', () => ({ readViewerSnapshot: read, getJobLiveState: () => null }));
vi.mock('../../../utils/background-jobs/access', () => ({ requireJobWorkspaceAccess: access }));
vi.mock('../../../utils/background-jobs/store', () => ({ getJobProvider: () => ({}) }));
vi.mock('../../../utils/background-jobs/delegation-child', () => ({}));
vi.mock('../../../utils/auth/is-ssr-auth-enabled', () => ({ isSsrAuthEnabled: () => true }));
vi.mock('../../../auth/session', () => ({ resolveSessionContext: () => ({ authenticated: true, user: { id: 'u' } }) }));

afterEach(() => vi.unstubAllGlobals());

it('only omits exact, opted-in, same-attempt projected tools on streaming offset polls', async () => {
    for (const key of ['defineEventHandler', 'getRouterParam', 'getQuery', 'setHeader', 'setResponseStatus'] as const)
        vi.stubGlobal(key, h3[key]);
    const handler = (await import('../[id]/status.get')).default;
    const send = h3.toWebHandler(h3.createApp().use(h3.createRouter().get('/jobs/:id', handler)));
    const call = { name: 'lookup', status: 'complete', result: 'x'.repeat(8192), transcript: 'private' };
    const job = { id: 'j', attempts: 1, content: '', reasoning: '', status: 'streaming', tool_calls: [call] };
    read.mockResolvedValue(job);
    const poll = async (token?: string, attempt = 1, offset = 0) => {
        const url = new URL(`http://test/jobs/j?offset=${offset}&attempt=${attempt}&reasoning_offset=0`);
        if (token) url.searchParams.set('tv', token);
        return await (await send(new Request(url))).json() as {
            tool_calls?: unknown[]; tool_validator?: string; tools_unchanged?: string;
        };
    };
    const first = await poll('1');
    expect(first.tool_validator).toMatch(/^[a-f0-9]{64}$/);
    expect(first.tool_calls).toEqual([{ name: call.name, status: call.status, result: call.result }]);
    for (const token of [undefined, 'invalid']) {
        const legacy = await poll(token);
        expect(legacy.tool_calls).toEqual(first.tool_calls);
        expect(legacy.tool_validator).toBeUndefined();
    }
    call.transcript = 'changed private data';
    access.mockClear();
    const same = await poll(first.tool_validator);
    expect(access).toHaveBeenCalledTimes(1);
    expect(same.tools_unchanged).toBe(first.tool_validator);
    expect(same.tool_calls).toBeUndefined();
    access.mockRejectedValueOnce(h3.createError({ statusCode: 403 }));
    const denied = await send(new Request(
        `http://test/jobs/j?offset=0&attempt=1&reasoning_offset=0&tv=${first.tool_validator}`
    ));
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(call.result);
    expect((await poll(first.tool_validator, 1, 1)).tool_calls).toEqual(first.tool_calls);
    call.result = 'y'.repeat(8192);
    const edit = await poll(first.tool_validator);
    expect(edit.tool_calls).toMatchObject([{ result: call.result }]);
    // Identical concatenated results with different field boundaries,
    // and lone surrogates that would collide under UTF-8 replacement.
    const prefix = 'x'.repeat(4096);
    job.tool_calls = [{ ...call, result: prefix + 'a' }, { ...call, result: 'b' }];
    const pair = await poll('1');
    job.tool_calls = [{ ...call, result: prefix }, { ...call, result: 'ab' }];
    expect((await poll(pair.tool_validator)).tool_calls).toHaveLength(2);
    job.tool_calls = [{ ...call, result: prefix + '\ud800' }];
    const surrogate = await poll('1');
    job.tool_calls = [{ ...call, result: prefix + '\ud801' }];
    expect((await poll(surrogate.tool_validator)).tool_calls).toHaveLength(1);
    job.tool_calls = [call];
    job.attempts++;
    expect((await poll(edit.tool_validator)).tool_calls).toEqual(edit.tool_calls);
    const next = await poll(edit.tool_validator, 2);
    expect(next.tool_calls).toEqual(edit.tool_calls);
    for (const terminal of ['complete', 'aborted', 'error']) {
        job.status = terminal;
        const response = await poll(next.tool_validator, 2);
        expect(response.tool_calls).toEqual(edit.tool_calls);
        expect(response.tools_unchanged).toBeUndefined();
    }
    job.status = 'streaming';
    for (const list of [
        Array.from({ length: 17 }, () => call),
        Array.from({ length: 9 }, () => ({ ...call, result: 'z'.repeat(32768) })),
        [call, { ...call, status: 'pending' }],
        [call, { ...call, status: 'error' }],
        [Object.assign({}, call, { delegation: { version: 2 } })],
    ]) {
        job.tool_calls = list;
        const response = await poll(next.tool_validator, 2);
        expect(response.tool_validator).toBeUndefined();
        expect(response.tool_calls).toHaveLength(list.length);
    }
    job.tool_calls = [call];
    call.result = 'small';
    expect((await poll(next.tool_validator, 2)).tool_validator).toBeUndefined();
    job.tool_calls = [];
    expect((await poll(next.tool_validator, 2)).tool_calls).toEqual([]);
});
