import Dexie from 'dexie';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { ref } from 'vue';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { continueMessageImpl, type ContinueMessageContext } from '../continue';
import { cancelRequest, createChatRequest } from '../requestController';
import { createStreamAccumulator } from '~/composables/chat/useStreamAccumulator';
import { CANONICAL_MESSAGE_FIXED_BYTES, MAX_CANONICAL_MESSAGE_OUTPUT_BYTES, utf8Bytes } from '~~/shared/chat/tool-limits';
import { BackgroundTrackerConflict } from '../background-tracker-conflict';
import { storedMessagesToCanonicalTranscript } from '~/utils/chat/transcript';
import { captureUsagePrefix, attachRequestUsage } from '~~/shared/chat/request-usage';
import { countTokensApprox } from '~/utils/chat/tokens';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import type { ORStreamEvent } from '~~/shared/openrouter/parseOpenRouterSSE';
import { openRouterCatalogLookupId } from '~~/shared/openrouter/selection';
const provider = vi.hoisted(() => vi.fn());
const backgroundProvider = vi.hoisted(() => vi.fn());
vi.mock('~/utils/chat/openrouterStream', async (original) => ({
    ...await original<typeof import('~/utils/chat/openrouterStream')>(),
    openRouterStreamWithRetry: provider, startBackgroundStream: backgroundProvider,
}));
let workspace: string;
beforeEach(async () => {
    workspace = `continue-usage-${crypto.randomUUID()}`; await setActiveWorkspaceDb(workspace).open();
    setHookEngine(createTypedHookEngine(createHookEngine())); provider.mockReset(); backgroundProvider.mockReset();
    await getDb().threads.put({ id: 'thread', status: 'ready', clock: 1, created_at: 1, updated_at: 1, deleted: false, pinned: false, forked: false });
    await getDb().messages.bulkPut([
        { id: 'user', thread_id: 'thread', role: 'user', index: 0, clock: 1, created_at: 1, updated_at: 1, pending: false, deleted: false, data: { content: 'Continue this' } },
        { id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1, clock: 1, created_at: 1, updated_at: 1, pending: false, deleted: false,
            data: { content: 'Hello', plugin_owned: 'preserve' } },
    ]);
});
afterEach(async () => { const db = getDb(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name); setHookEngine(null); });
function continuationFixture() {
    const db = getDb(); const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'continue', kind: 'continue', originDb: db, workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const ctx: ContinueMessageContext = { request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(),
        effectiveApiKey: ref('scripted'), hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 },
            userMaxContextTokens: null, source: 'openrouter-live' }) };
    return { db, request, ctx, accumulator };
}

it('settles a continuation stopped as its pending claim commits', async () => {
    const { db, request, ctx } = continuationFixture();
    useHooks()._engine.addAction('db.messages.upsert:action:after', () => cancelRequest(request));
    await continueMessageImpl(ctx, 'assistant');
    expect(provider).not.toHaveBeenCalled();
    expect(await db.messages.get('assistant')).toMatchObject({
        pending: false, error: 'stopped', data: { content: 'Hello', generation_state: 'aborted' },
    });
});

it('keeps repeated digits in the visible and saved continuation', async () => {
    const { db, ctx, accumulator } = continuationFixture();
    await db.messages.update('assistant', { error: 'stream_interrupted', data: { content: 'Total: 100' } });
    provider.mockImplementationOnce(async function* () {
        for (const text of ['>', '>0', '0 items.']) yield { type: 'text', text };
    });
    await continueMessageImpl(ctx, 'assistant');
    const stored = (await db.messages.get('assistant'))!;
    expect(storedMessagesToCanonicalTranscript([stored])[0]?.content).toBe('Total: 10000 items.');
    expect(accumulator.append.mock.calls.map(([text]) => text).join('')).toBe('Total: 10000 items.');
});

it.each(['disconnect', 'lost view', 'complete'])('handles buffered continuation on %s', async (end) => {
    const { db, request, ctx, accumulator } = continuationFixture();
    const base = 'She opened the door and he';
    const tail = ' opened the door';
    await db.messages.update('assistant', { error: 'stream_interrupted', data: { content: base } });
    provider.mockImplementation(async function* () {
        for (const text of ['>', '> opened', ' the door']) yield { type: 'text', text };
        if (end === 'complete') return;
        if (end === 'lost view') request.ownsView = () => false;
        throw new Error('Provider disconnected');
    });
    await continueMessageImpl(ctx, 'assistant');
    const stored = (await db.messages.get('assistant'))!;
    const expected = end === 'lost view' ? base : base + tail;
    expect(stored.pending).toBe(false);
    expect(stored.error ?? null).toBe(end === 'complete' ? null : 'stream_interrupted');
    expect(storedMessagesToCanonicalTranscript([stored])[0]?.content).toBe(expected);
    expect(accumulator.append.mock.calls.map(([text]) => text).join('')).toBe(expected);
});

it.each([['>', 'Hello'], ['!', 'Hello!']])('handles a disconnect after just %s', async (text, expected) => {
    const { db, ctx } = continuationFixture();
    provider.mockImplementation(async function* () {
        yield { type: 'text', text };
        throw new Error('Provider disconnected');
    });
    await continueMessageImpl(ctx, 'assistant');
    const stored = (await db.messages.get('assistant'))!;
    expect(stored.error).toBe('stream_interrupted');
    expect(storedMessagesToCanonicalTranscript([stored])[0]?.content).toBe(expected);
});

const STOP_BASE = 'She opened the door and he';
/** Stop a Continue whose text is still held, in the order abortChat() uses. */
async function stopHeldContinuation(parts: string[], options: {
    base?: string; spareBytes?: number; end?: 'error' | 'return' | 'late event'; failFirst?: boolean;
    beforeStop?: (fixture: ReturnType<typeof continuationFixture>) => unknown;
    afterStop?: (fixture: ReturnType<typeof continuationFixture>, accumulator: ReturnType<typeof createStreamAccumulator>) => void;
} = {}) {
    const fixture = continuationFixture();
    const { db, request, ctx } = fixture;
    const accumulator = createStreamAccumulator();
    Object.assign(request, { accumulator });
    ctx.streamAcc = accumulator; ctx.streamState = accumulator.state;
    // As in useAi, Stop alone does not release the view.
    request.ownsView = () => true;
    await db.messages.update('assistant', { error: 'stream_interrupted',
        data: { content: options.base ?? STOP_BASE, reasoning_text: '' } });
    if (options.spareBytes !== undefined) {
        // Metadata counts once and text twice toward the output limit. Pad until about this much text fits.
        const row = (await db.messages.get('assistant'))!;
        const data = { ...row.data as object, plugin_owned: '' };
        const used = utf8Bytes(JSON.stringify({ ...row, data: { ...data, content: '' }, content: '' }))
            + utf8Bytes(options.base ?? STOP_BASE) * 2 + CANONICAL_MESSAGE_FIXED_BYTES;
        await db.messages.update('assistant', { data: { ...data,
            plugin_owned: 'x'.repeat(MAX_CANONICAL_MESSAGE_OUTPUT_BYTES - used - options.spareBytes * 2) } });
    }
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    provider.mockImplementation(async function* ({ signal }: { signal: AbortSignal }) {
        const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
        for (const text of parts) yield { type: 'text', text };
        if (options.failFirst) { setTimeout(release, 0); throw new Error('Provider disconnected'); }
        release();
        await stopped;
        // The provider settles only after Stop has finalized the view.
        await new Promise(resolve => setTimeout(resolve, 5));
        if (options.end === 'late event') yield { type: 'text', text: ' LATE' };
        if (options.end !== 'return') throw new DOMException('Stop', 'AbortError');
    });
    const done = continueMessageImpl(ctx, 'assistant');
    await Promise.race([held, done]);
    await options.beforeStop?.(fixture);
    cancelRequest(request);
    accumulator.finalize({ aborted: true });
    const shown = accumulator.state.text;
    options.afterStop?.(fixture, accumulator);
    await done;
    const row = (await db.messages.get('assistant'))!;
    return { shown, saved: (row.data as { content: string }).content, row, accumulator };
}

it.each([
    ['a held phrase', STOP_BASE, ['>', '> opened', ' the door'], STOP_BASE + ' opened the door'],
    ['a held character', 'Hello', ['!'], 'Hello!'],
    ['a finished replay', STOP_BASE, ['>>and he'], STOP_BASE],
    ['half a marker', STOP_BASE, ['>'], STOP_BASE],
    ['a long unfinished replay', 'The quick brown fox jumps over the lazy dog', ['>>The quick brown fox jumps over'], 'The quick brown fox jumps over the lazy dog'],
] as const)('settles %s when Continue is stopped', async (_name, base, parts, expected) => {
    for (const end of ['error', 'return'] as const) {
        const { shown, saved, row } = await stopHeldContinuation([...parts], { base, end });
        expect({ shown, saved }).toEqual({ shown: expected, saved: expected });
        expect(row).toMatchObject({ pending: false, error: 'stopped' });
    }
});

it.each([
    ['a second Stop', { afterStop: ({ request }) => cancelRequest(request) }],
    ['a late event', { end: 'late event' }],
    ['a provider error before Stop', { failFirst: true }],
] as [string, Parameters<typeof stopHeldContinuation>[1]][])('keeps one copy of held text after %s', async (_name, options) => {
    const { shown, saved } = await stopHeldContinuation(['>> opened the door'], options);
    expect({ shown, saved }).toEqual({ shown: STOP_BASE + ' opened the door', saved: STOP_BASE + ' opened the door' });
});

it('leaves a row owned by another generation unchanged on Stop', async () => {
    const successor = { content: 'SUCCESSOR', generation_id: 'other', generation_lease_id: 'other', generation_state: 'streaming' };
    const { row } = await stopHeldContinuation(['>> opened the door'], {
        beforeStop: ({ db }) => db.messages.update('assistant', { data: successor }),
    });
    expect(row).toMatchObject({ pending: true, data: successor });
});

it('does not write held text after the view changes owner', async () => {
    const { shown, saved } = await stopHeldContinuation(['>> opened the door'], {
        beforeStop: ({ request }) => { request.ownsView = () => false; },
    });
    expect({ shown, saved }).toEqual({ shown: STOP_BASE, saved: STOP_BASE });
});

it('keeps stopped text out of a new turn that reuses the accumulator', async () => {
    const { saved, accumulator } = await stopHeldContinuation(['>> opened the door'], {
        afterStop: ({ request }, next) => {
            request.ownsView = () => false;
            next.reset();
            next.append('NEXT TURN', { kind: 'text' });
        },
    });
    expect(saved).toBe(STOP_BASE + ' opened the door');
    expect(accumulator.getText()).toBe('NEXT TURN');
});

it('saves the accepted text when held text exceeds the output limit on Stop', async () => {
    // 24 held characters need 72 bytes, well clear of the few bytes Continue adds to the row.
    const held = '界'.repeat(24);
    const base = `Start ${held} end`;
    for (const [spareBytes, expected] of [[200, base + held], [40, base]] as const) {
        const { shown, saved, row } = await stopHeldContinuation(['>>' + held], { base, spareBytes });
        expect({ shown, saved }).toEqual({ shown: expected, saved: expected });
        expect(row).toMatchObject({ pending: false, error: 'stopped' });
    }
});

it('deduplicates replay after a second disconnect and recovers on the same reply', async () => {
    const db = getDb();
    const base = 'She opened the door and he';
    await db.messages.update('assistant', { error: 'stream_interrupted', data: { content: base } });
    const partial = base + ' opened the door';
    for (const [delta, expected, interrupted] of [
        [' opened the door', partial, true],
        ['the door', partial, true],
        ['the door again.', partial + ' again.', false],
    ] as const) {
        provider.mockImplementationOnce(async function* () {
            yield { type: 'text', text: '>>' + delta };
            if (interrupted) throw new Error('Provider disconnected');
        });
        const { ctx } = continuationFixture();
        await continueMessageImpl(ctx, 'assistant');
        const stored = (await db.messages.get('assistant'))!;
        expect(storedMessagesToCanonicalTranscript([stored])[0]?.content).toBe(expected);
        expect(stored.error ?? null).toBe(interrupted ? 'stream_interrupted' : null);
        expect(stored.pending).toBe(false);
    }
    expect(provider).toHaveBeenCalledTimes(3);
});

it.each([false, true])('persists measured continuation usage through canonical reload (provider interruption %s)', async (interrupted) => {
    provider.mockImplementation(async function* (input: Parameters<typeof captureUsagePrefix>[0] & { orMessages: Parameters<typeof captureUsagePrefix>[0]['messages'] }): AsyncGenerator<ORStreamEvent> {
        const prefix = await captureUsagePrefix({ model: input.model, messages: input.orMessages, countText: countTokensApprox });
        yield { type: 'text', text: '>> world' };
        const usage = { prompt_tokens: 456, completion_tokens: 12, response_id: 'continued-request' };
        yield { type: 'usage', usage, requestUsage: attachRequestUsage(prefix, usage, { requestId: 'host', iteration: 1, measuredAt: 123 }) };
        if (interrupted) throw new Error('Scripted interruption after measurement');
        yield { type: 'done' };
    });
    const { db, request, ctx } = continuationFixture();
    const priorPrefix = await captureUsagePrefix({ model: 'model', messages: [{ role: 'user', content: 'Continue this' }], countText: countTokensApprox });
    const prior = attachRequestUsage(priorPrefix, { prompt_tokens: 100, completion_tokens: 10 }, { requestId: 'first', iteration: 1, measuredAt: 1 });
    await db.messages.update('assistant', { data: { content: 'Hello', plugin_owned: 'preserve', usage: prior } });
    await continueMessageImpl(ctx, 'assistant');
    const wire = provider.mock.calls[0]?.[0].orMessages;
    expect(wire).toEqual([
        { role: 'system', content: [{ type: 'text', text: expect.stringContaining('text autocomplete engine') }] },
        { role: 'user', content: [
            { type: 'text', text: 'Continue this' },
            { type: 'text', text: expect.stringContaining('<<CONTEXT>>\nHello\n<<END CONTEXT>>') },
        ] },
    ]);
    const stored = (await db.messages.get('assistant'))!; const canonical = storedMessagesToCanonicalTranscript([stored])[0]!;
    expect(canonical.content).toBe('Hello world');
    expect(canonical.usage).toMatchObject({ prompt_tokens: 456, completion_tokens: 12, request_id: 'continued-request', iteration: 1, prefix_message_count: 2 });
    expect(canonical.usage?.totals).toMatchObject({ requests: 2, prompt_tokens: 556, completion_tokens: 22 });
    expect(stored.data).toMatchObject({ plugin_owned: 'preserve' }); expect(stored.pending).toBe(false);
    expect(provider).toHaveBeenCalledOnce(); expect((await db.messages.toArray()).map((row) => row.id).sort()).toEqual(['assistant', 'user']);
    expect(request.phase.value).toBe('terminal');
});

it('keeps saved tool results when continuing before the message view has hydrated', async () => {
    const { db, ctx } = continuationFixture();
    const tool_calls = [{ id: 'lookup-1', name: 'lookup', args: '{}', status: 'complete', result: 'Saved evidence' }];
    await db.messages.update('assistant', { data: { content: 'Hello', tool_calls } });
    provider.mockImplementationOnce(async function* () { yield { type: 'text', text: '>> world' }; });

    await continueMessageImpl(ctx, 'assistant');

    expect(await db.messages.get('assistant')).toMatchObject({
        pending: false, data: { content: 'Hello world', tool_calls },
    });
});

it('adds a continuation request to the totals already spent on the reply', async () => {
    const db = getDb();
    const priorPrefix = await captureUsagePrefix({ model: 'model', messages: [{ role: 'user', content: 'Continue this' }], countText: countTokensApprox });
    const prior = attachRequestUsage(priorPrefix, { prompt_tokens: 100, completion_tokens: 10, cost: 0.01 }, { requestId: 'first', iteration: 1, measuredAt: 1 })!;
    await db.messages.update('assistant', { data: { content: 'Hello', usage: { ...prior, totals: { requests: 1, prompt_tokens: 100, completion_tokens: 10, cost: 0.01 } } } });
    provider.mockImplementation(async function* (input: Parameters<typeof captureUsagePrefix>[0] & { orMessages: Parameters<typeof captureUsagePrefix>[0]['messages'] }): AsyncGenerator<ORStreamEvent> {
        const prefix = await captureUsagePrefix({ model: input.model, messages: input.orMessages, countText: countTokensApprox });
        yield { type: 'text', text: '>> world' };
        const usage = { prompt_tokens: 456, completion_tokens: 12, response_id: 'continued-request', cost: 0.02 };
        yield { type: 'usage', usage, requestUsage: attachRequestUsage(prefix, usage, { requestId: 'host', iteration: 1, measuredAt: 123 }) };
        yield { type: 'done' };
    });
    const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'continue-totals', kind: 'continue', originDb: db, workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const ctx: ContinueMessageContext = { request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(),
        effectiveApiKey: ref('scripted'), hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 },
            userMaxContextTokens: null, source: 'openrouter-live' }) };
    await continueMessageImpl(ctx, 'assistant');
    const usage = storedMessagesToCanonicalTranscript([(await db.messages.get('assistant'))!])[0]!.usage;
    expect(usage).toMatchObject({ prompt_tokens: 456, completion_tokens: 12, cost: 0.02, totals: { requests: 2, prompt_tokens: 556, completion_tokens: 22 } });
    expect(usage?.totals?.cost).toBeCloseTo(0.03, 10);
});

it('refuses an unbound continuation without model policy before any target mutation or provider call', async () => {
    provider.mockImplementation(async function* () { yield { type: 'text', text: 'Must not run' }; yield { type: 'done' }; });
    const db = getDb(); const before = await db.messages.toArray();
    const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'missing-policy', kind: 'continue', originDb: db,
        workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const ctx: ContinueMessageContext = { request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(), effectiveApiKey: ref('scripted'),
        hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn() };
    await continueMessageImpl(ctx, 'assistant');
    expect(await db.messages.toArray()).toEqual(before);
    expect(provider).not.toHaveBeenCalled();
    expect(request.publicState.value).toMatchObject({ status: 'terminal', result: { reason: 'model_metadata_unavailable' } });
});

it('preserves canonical continuation state when admission recovery is uncertain', async () => {
    backgroundProvider.mockImplementationOnce(async ({ admissionId }: { admissionId: string }) => {
        throw Object.assign(new Error('Admission recovery unavailable'), { backgroundAdmissionUncertain: true, admissionId });
    });
    const db = getDb();
    const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'uncertain', kind: 'continue', originDb: db,
        workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const notify = vi.fn();
    const ctx: ContinueMessageContext = {
        request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(),
        effectiveApiKey: ref('scripted'), hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model',
        getSystemPromptContent: async () => null, useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 }, userMaxContextTokens: null, source: 'openrouter-live' }),
        backgroundStreamingAllowed: true, workspaceId: workspace, userId: 'user',
        attachBackgroundJob: vi.fn(), onBackgroundAdmissionUncertain: notify,
    };
    await continueMessageImpl(ctx, 'assistant');
    expect(backgroundProvider).toHaveBeenCalledOnce();
    expect(provider).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
    expect(ctx.attachBackgroundJob).not.toHaveBeenCalled();
    expect(request.attached.value).toBe(false);
    const stored = (await db.messages.get('assistant'))!;
    expect(stored.pending).toBe(true);
    expect(stored.error ?? null).toBeNull();
    expect(stored.data).toMatchObject({ content: 'Hello', generation_mode: 'background',
        generation_state: 'streaming', background_admission_id: expect.any(String), plugin_owned: 'preserve' });
});

it('does not overwrite a replacement job when an earlier continuation admission returns late', async () => {
    const { db, ctx } = continuationFixture();
    const replacement = { content: 'New attempt', generation_id: 'new-generation',
        background_admission_id: 'new-admission', background_job_id: 'new-job', background_job_status: 'streaming' };
    backgroundProvider.mockImplementationOnce(async () => {
        await db.messages.update('assistant', { pending: true, data: replacement });
        return { status: 'streaming', jobId: 'old-job', historyVersion: 1 };
    });
    await continueMessageImpl({ ...ctx, backgroundStreamingAllowed: true, workspaceId: workspace,
        userId: 'user', attachBackgroundJob: () => { throw new BackgroundTrackerConflict(); } }, 'assistant');
    expect((await db.messages.get('assistant'))?.data).toEqual(replacement);
});

it('leaves an accepted continuation pending when its tracker belongs to another scope', async () => {
    backgroundProvider.mockResolvedValueOnce({ jobId: 'accepted-job' });
    const db = getDb();
    const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'tracker-conflict', kind: 'continue', originDb: db,
        workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const ctx: ContinueMessageContext = {
        request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(), effectiveApiKey: ref('scripted'),
        hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 }, userMaxContextTokens: null, source: 'openrouter-live' }),
        backgroundStreamingAllowed: true, workspaceId: workspace, userId: 'user',
        attachBackgroundJob: vi.fn(() => { throw new BackgroundTrackerConflict(); }),
    };
    await continueMessageImpl(ctx, 'assistant');
    expect(backgroundProvider).toHaveBeenCalledOnce();
    expect(ctx.attachBackgroundJob).toHaveBeenCalledOnce();
    expect(request.attached.value).toBe(false);
    const stored = await db.messages.get('assistant');
    expect(stored).toMatchObject({ pending: true, data: { content: 'Hello' } });
    expect(stored?.error).toBeFalsy();
});

it('does not dispatch a continuation after view ownership changes during history capture', async () => {
    const db = getDb();
    let release!: () => void, captured!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { captured = resolve; });
    const originalGet = db.messages.get.bind(db.messages);
    const read = vi.spyOn(db.messages, 'get').mockImplementation((async (id: string) => {
        const row = await originalGet(id);
        const data = row?.data as Record<string, unknown> | undefined;
        if (row?.id === 'assistant' && row.pending && data?.generation_mode === 'background') {
            captured();
            await held;
        }
        return row;
    }) as unknown as typeof db.messages.get);
    backgroundProvider.mockRejectedValueOnce(new Error('unexpected dispatch'));
    const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'ownership', kind: 'continue', originDb: db,
        workspaceId: workspace, threadId: 'thread', accumulator });
    let ownsView = true;
    request.ownsView = () => ownsView;
    const ctx: ContinueMessageContext = {
        request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(), effectiveApiKey: ref('scripted'),
        hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 }, userMaxContextTokens: null, source: 'openrouter-live' }),
        backgroundStreamingAllowed: true, workspaceId: workspace, userId: 'origin-user', attachBackgroundJob: vi.fn(),
    };
    try {
        const continuation = continueMessageImpl(ctx, 'assistant');
        await entered;
        ownsView = false;
        release();
        await continuation;
        expect(backgroundProvider).not.toHaveBeenCalled();
        expect(ctx.attachBackgroundJob).not.toHaveBeenCalled();
        expect(request.attached.value).toBe(false);
        const stored = await originalGet('assistant');
        expect(stored).toMatchObject({ pending: true, data: { content: 'Hello' } });
        expect(stored?.error).toBeFalsy();
    } finally { release(); read.mockRestore(); }
});

it.each([
    ['provider/reasoner:nitro:thinking', undefined, 'high'],
    ['provider/reasoner:nitro', { thinking: true, reasoningEffort: 'low' }, 'low'],
] as const)('continues with the selected reasoning effort for %s', async (model, options, effort) => {
    provider.mockImplementation(async function* (): AsyncGenerator<ORStreamEvent> {
        yield { type: 'text', text: '>> world' }; yield { type: 'done' };
    });
    const db = getDb(); const accumulator = { reset: vi.fn(), append: vi.fn(), finalize: vi.fn(), state: { finalized: false } };
    const request = createChatRequest({ requestId: 'continue-thinking', kind: 'continue', originDb: db, workspaceId: workspace, threadId: 'thread', accumulator });
    request.ownsView = () => !request.cancelled;
    const ctx: ContinueMessageContext = { request, loading: ref(false), aborted: ref(false), abortController: ref(null),
        threadIdRef: ref('thread'), tailAssistant: ref(null), rawMessages: ref([]), messages: ref([]), streamId: ref(undefined),
        streamAcc: accumulator, streamState: accumulator.state, hooks: useHooks(),
        effectiveApiKey: ref('scripted'), hasInstanceKey: ref(false), hasUserKey: ref(false), defaultModelId: 'model', getSystemPromptContent: async () => null,
        useAiSettings: () => ({ settings: ref(undefined) }), resetStream: vi.fn(),
        catalogModel: (id) => openRouterCatalogLookupId(id) === 'provider/reasoner' ? { reasoning: { supported_efforts: ['low', 'high'], default_effort: 'high' } } : undefined,
        resolveContextPolicy: async () => ({ model: { context_length: 1_000_000 }, userMaxContextTokens: null, source: 'openrouter-live' }) };
    await continueMessageImpl(ctx, 'assistant', model, options);
    expect(provider).toHaveBeenCalledOnce();
    expect(provider.mock.calls[0]![0]).toMatchObject({ model: 'provider/reasoner:nitro', reasoning: { effort } });
});
