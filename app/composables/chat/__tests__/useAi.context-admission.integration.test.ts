import { stubImageDecoder } from '~~/tests/utils/image-decoder';
import { readToolResultStorage } from '~~/shared/chat/tool-result-artifact';
vi.unmock('~/utils/errors');
import { setErrorToastApi } from '~/utils/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, effectScope, ref, nextTick, onUpdated, type EffectScope, type PropType } from 'vue';
import { mount } from '@vue/test-utils';
import Dexie from 'dexie';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { useChatModelSelection } from '../useChatModelSelection';
import { useAiSettings } from '../useAiSettings';
import { useModelStore } from '../useModelStore';
import { createThreadInDb } from '~/db/threads';
import { forkThread } from '~/db/branching';
import { captureCompaction, validateCompactionSummary, createCompactedFork } from '~/db/compaction';
import { userTranscriptData } from '~/utils/chat/transcript';
import { consumeChatSendHandled, markChatSendHandled } from '~/utils/chat/send-interception';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { registerHistoryTools } from '~/utils/chat/history-tools';
import { createOrRefFile } from '~/db/files';
import { catalogWorkspaceFile } from '~/db/workspace-files';
import { captureProjectOperation } from '~/utils/projects/context';
import { addProjectDocument } from '~/utils/projects/source-intake';
import { PROJECT_POST_TYPES } from '~~/shared/projects/workspace';
import { moveChatToProject, saveProjectSource, saveProjectSettings } from '~/db/project-workspace';
import type { ChatMessage } from '~/utils/chat/types';
import type { UiChatMessage } from '~/utils/chat/uiMessages';

const external = vi.hoisted(() => ({ capacity: 1_000_000, bodies: [] as Record<string, unknown>[], notices: [] as Array<{ title?: string }>,
    workspace: '', catalogGate: undefined as Promise<void> | undefined, catalogEntered: undefined as (() => void) | undefined,
    toolCall: false, background: false, role: 'owner' }));
vi.unmock('~/composables/chat/useAi');
vi.mock('#imports', async (original) => ({
    ...await original<typeof import('#imports')>(),
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: external.background, sync: { enabled: external.background },
        backgroundStreaming: { enabled: external.background }, limits: { enabled: false },
        openRouter: { allowUserOverride: true, hasInstanceKey: false, requireUserKey: false } } }),
    useToast: () => ({ add(value: { title?: string }) { external.notices.push(value); } }), useAppConfig: () => ({}),
    useUserApiKey: () => ({ apiKey: ref('scripted-key'), connected: ref(true), setKey() {} }),
    useActivePrompt: () => ({ activePromptContent: ref(null) }),
    useHooks: () => useHooks(),
}));
vi.mock('~/core/auth/useOpenrouter', () => ({ useOpenRouterAuth: () => ({ startLogin() {} }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({ getCachedSessionContext: () => external.background ? { authenticated: true, user: { id: 'fixture-user' }, workspace: { id: external.workspace }, role: external.role } : null, getCachedSessionPayload: () => null, useSessionContext: () => ({ data: ref(external.background
    ? { session: { authenticated: true, user: { id: 'fixture-user' }, workspace: { id: 'scripted-workspace' } } } : null) }) }));
vi.mock('@openrouter/sdk/sdk/models.js', () => ({
    Models: class { list = async () => ({
        async *[Symbol.asyncIterator]() { external.catalogEntered?.(); await external.catalogGate; yield { result: { data: [{
            id: 'fixture/model', name: 'Fixture', canonicalSlug: 'fixture/model', contextLength: external.capacity,
            // Image-capable: the attachment-retention case sends image bytes.
            architecture: { inputModalities: ['text', 'image'], outputModalities: ['text'] },
            topProvider: { contextLength: external.capacity, maxCompletionTokens: 4096, isModerated: false },
            pricing: { prompt: '0', completion: '0' }, supportedParameters: ['tools'],
        }] } }; },
    }); },
}));
import { useChat } from '../useAi';

async function scriptedCloudCatalog() {
    external.catalogEntered?.(); await external.catalogGate;
    return Response.json([{ id: 'fixture/model', name: 'Fixture', canonical_slug: 'fixture/model', context_length: external.capacity,
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
        top_provider: { context_length: external.capacity, max_completion_tokens: 4096, is_moderated: false },
        pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] }]);
}

let workspace: string; let scope: EffectScope | undefined;
beforeEach(async () => {
    workspace = `native-context-${crypto.randomUUID()}`; external.workspace = workspace;
    await setActiveWorkspaceDb(workspace).open();
    setHookEngine(createTypedHookEngine(createHookEngine()));
    localStorage.clear(); external.capacity = 1_000_000; external.bodies = []; external.notices = [];
    external.catalogGate = undefined; external.catalogEntered = undefined;
    external.toolCall = false; external.background = false; external.role = 'owner';
    await useModelStore().invalidate();
    await useAiSettings().ensureLoaded();
    // Direct and routed admission each have separate fixtures in this suite.
    await useAiSettings().set({ defaultToolsEnabled: true, experimentalToolRouting: false });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/media' && JSON.parse(init?.body as string).catalog === true)
                return Response.json({ models: [] });
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
        external.bodies.push(JSON.parse(init?.body as string));
        const body = external.toolCall && external.bodies.length === 1
            ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"accepted-call","type":"function","function":{"name":"fixture_context_output","arguments":"{}"}}]}}]}\n\n'
                + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' + 'data: [DONE]\n\n'
            : 'data: {"choices":[{"delta":{"content":"Scripted answer"}}]}\n\n'
            + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            + 'data: [DONE]\n\n';
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }));
});
afterEach(async () => {
    scope?.stop(); scope = undefined; vi.unstubAllGlobals();
    const db = getDb(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
    setHookEngine(null);
    consumeChatSendHandled();
    useToolRegistry().unregisterTool('fixture_context_output');
    useToolRegistry().unregisterTool('fixture_sibling');
});
function chat(threadId?: string) { scope = effectScope(); return scope.run(() => useChat([], threadId))!; }

it('requires every attached file before accepting a turn and injects its text only once', async () => {
    const db = getDb();
    const thread = await createThreadInDb(db, { title: 'Attached text' });
    const owner = chat(thread.id);
    // jsdom uses Node's TextEncoder with a different Uint8Array realm.
    vi.stubGlobal('Uint8Array', new TextEncoder().encode('').constructor);
    const text = 'Attached quartz evidence';
    const file = await createOrRefFile(new NodeBlob([text], { type: 'text/plain' }) as unknown as Blob, 'notes.txt');
    const item = await catalogWorkspaceFile(captureProjectOperation(undefined, thread.id), file.hash, {
        text: { text, coverage: 'full', indexed_bytes: text.length },
    });
    const send = (...ids: string[]) => owner.sendMessage('Read @notes.txt', {
        model: 'fixture/model',
        editorDoc: { type: 'doc', content: [{ type: 'paragraph', content: ids.map(id => ({
            type: 'mention', attrs: { source: 'file', id, label: 'notes.txt' },
        })) }] },
    });
    const rejected = { status: 'rejected', reason: 'unavailable', error: expect.stringContaining('attached file') };
    expect(await send(item.post.id)).toMatchObject(rejected);
    const plugin = (await import('~/plugins/mentions.client')).default;
    let dispose: (() => void) | undefined;
    await (plugin as unknown as (app: unknown) => Promise<void>)({ vueApp: { onUnmount: (fn: () => void) => { dispose = fn; } } });
    try {
        expect(await send(item.post.id, 'missing')).toMatchObject(rejected);
        const remove = useHooks().on('ai.chat.send:filter:prepare', payload => ({ ...payload,
            delegation: { pluginId: 'fixture', generation: 1, intent: 'intent' } }));
        try { expect(await send(item.post.id)).toMatchObject({ ...rejected, error: expect.stringContaining('workflow') }); }
        finally { remove(); }
        expect(await db.messages.count()).toBe(0);
        expect(external.bodies).toHaveLength(0);
        expect(await send(item.post.id, item.post.id)).toMatchObject({ status: 'complete' });
        expect(external.bodies).toHaveLength(1);
        expect(JSON.stringify(external.bodies[0]?.messages).split(text)).toHaveLength(2);
    } finally { dispose?.(); }
});

it.each([false, true])('resends an empty failed turn only on explicit Retry (background=%s)', async background => {
    external.background = background;
    const thread = await createThreadInDb(getDb(), { title: 'Failed send' });
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (url !== '/api/openrouter/stream' && !String(url).endsWith('/chat/completions')) return fallback(url, init);
        external.bodies.push(JSON.parse(init?.body as string));
        return Response.json({ code: 'context_full', error: 'Scripted refusal', retryable: false }, { status: 400 });
    });
    const owner = chat(thread.id);
    const failed = await owner.sendMessage('Run the calculator', { model: 'fixture/model' });
    if (failed.status !== 'failed' || !failed.assistantMessageId) throw new Error('Expected a saved failure');
    expect(await owner.retryMessage(failed.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(external.bodies[1]?.messages).match(/Run the calculator/g)).toHaveLength(1);
    await owner.sendMessage('Count words instead', { model: 'fixture/model' });
    expect(external.bodies).toHaveLength(3);
    expect(!!external.bodies[2]?._background).toBe(background);
    const wire = JSON.stringify(external.bodies[2]?.messages);
    expect(wire).toContain('Count words instead');
    expect(wire).not.toContain('Run the calculator');
});

it('retains an early Stop across navigation without reviving the question', async () => {
    const [thread, other] = await Promise.all(['Here', 'Other'].map(title => createThreadInDb(getDb(), { title })));
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let started = false;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (url !== '/api/openrouter/stream' && !String(url).endsWith('/chat/completions')) return fallback(url, init);
        started = true;
        return new Response(new ReadableStream({ start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
        } }), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const owner = chat(thread!.id);
    const pending = owner.sendMessage('Stopped instruction', { model: 'fixture/model' });
    await vi.waitFor(() => expect(started).toBe(true));
    await owner.abort();
    expect(await pending).toMatchObject({ status: 'aborted' });
    vi.mocked(fetch).mockImplementation(fallback);
    await owner.switchThread(other!.id);
    await owner.switchThread(thread!.id);
    expect(owner.messages.value).toMatchObject([{ role: 'user' }, { role: 'assistant', pending: false, error: 'stopped' }]);
    expect(await owner.sendMessage('New instruction', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
    const wire = JSON.stringify(external.bodies.at(-1)?.messages);
    expect(wire).toContain('New instruction');
    expect(wire).not.toContain('Stopped instruction');
});

it('recovers an interrupted send read without duplicating a message or provider call', async () => {
    const db = getDb();
    const thread = await createThreadInDb(db, { title: 'Interrupted read' });
    const owner = chat(thread.id);
    const read = vi.spyOn(db.chat_request_recoveries, 'get')
        .mockRejectedValueOnce(new DOMException('Interrupted', 'TransactionInactiveError'));
    try {
        expect(await owner.sendMessage('Single turn', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(external.bodies).toHaveLength(1);
        const rows = await db.messages.where('thread_id').equals(thread.id).toArray();
        expect(rows.filter(row => row.role === 'user')).toHaveLength(1);
        expect(rows.filter(row => row.role === 'assistant')).toHaveLength(1);
    } finally { read.mockRestore(); }
});

it('fails closed when a required recovery read stays interrupted', async () => {
    const db = getDb();
    const thread = await createThreadInDb(db, { title: 'Required inputs' });
    const owner = chat(thread.id);
    const read = vi.spyOn(db.chat_request_recoveries, 'get')
        .mockRejectedValue(new DOMException('Interrupted', 'TransactionInactiveError'));
    try {
        expect(await owner.sendMessage('Keep this draft', { model: 'fixture/model' })).toMatchObject({ status: 'failed' });
        expect(read).toHaveBeenCalledTimes(2);
        expect(external.bodies).toHaveLength(0);
        expect(await db.messages.where('thread_id').equals(thread.id).count()).toBe(0);
    } finally { read.mockRestore(); }
});

it.each(['paint_picture', 'render_clip'])('keeps %s out of the short-lived background client claim', async name => {
    const { registerFixtures } = await import('~~/shared/or-media/__tests__/fixtures');
    // The real media registrar loads the catalog module before offering either tool.
    await import('~/utils/or-media/models');
    const unregister = registerFixtures();
    vi.stubGlobal('$fetch', async () => ({ toolIterations: 10, generatedImages: 6 }));
    external.background = true;
    const thread = await createThreadInDb(getDb(), { title: 'Media' });
    const tool = useToolRegistry().registerTool({ type: 'function', function: { name, description: 'Generate media',
        parameters: { type: 'object', properties: {} } } }, () => 'unused', { runtime: 'client', enabled: true });
    try {
        const result = await chat(thread.id).sendMessage('Use media', { model: 'fixture/model' });
        // The catalog warms in the background. A quick reply can finish first.
        await vi.waitFor(() => {
            const catalogs = vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/openrouter/media');
            expect(catalogs.map(([, init]) => JSON.parse(init?.body as string))).toEqual([
                { workspaceId: workspace, kind: name === 'paint_picture' ? 'image' : 'video', catalog: true, args: {}, refs: {} },
            ]);
        }, { timeout: 5000 });
        expect(external.bodies[0]?.tools).toMatchObject([{ function: { name } }]);
        expect(external.bodies[0]?._background).toBeFalsy();
        expect(result.status, JSON.stringify(result)).toBe('complete');
    } finally { unregister(); tool.dispose(); }
});

it.each([false, true])('sends private media defaults only on capable workers (routing=%s)', async routed => {
    const { images, registerFixtures } = await import('~~/shared/or-media/__tests__/fixtures');
    const unregister = registerFixtures();
    const files = vi.spyOn(await import('~/utils/chat/workspace-access'), 'workspaceFilesAvailable').mockReturnValue(true);
    await useAiSettings().set({ experimentalToolRouting: routed });
    vi.stubGlobal('$fetch', async () => ({ toolIterations: 10, generatedImages: 6 }));
    external.background = true;
    const thread = await createThreadInDb(getDb(), { title: 'Durable media' });
    const tool = useToolRegistry().registerTool({ type: 'function', function: images.tool },
        () => 'unused', { runtime: 'client', enabled: true });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/openrouter/models') return scriptedCloudCatalog();
        if (url === '/api/openai/models') return Response.json([]);
        if (url === '/api/openrouter/title') return Response.json({ title: 'Durable media' });
        if (url === '/api/openrouter/media' && JSON.parse(init?.body as string).catalog === true)
            return Response.json({ models: [] });
        if (url === '/api/jobs/client-tool/capability') return Response.json({ available: true, durableMediaVersion: 1 });
        external.bodies.push(JSON.parse(init?.body as string));
        return Response.json({ code: 'context_full', error: 'Scripted refusal before job', retryable: false }, { status: 400 });
    }));
    try {
        const result = await chat(thread.id).sendMessage('Make an image', { model: 'fixture/model' });
        const body = external.bodies.find(row => row._background);
        expect(body, JSON.stringify(result)).toMatchObject({ _background: true,
            _mediaDefaults: { prior: [] }, tools: [{ function: images.tool }] });
        // Each signed binding carries its own fallback, only send explicit user choices.
        expect(body?._mediaDefaults).not.toHaveProperty('image');
        expect(JSON.stringify(body?.messages)).not.toContain('_mediaDefaults');
    } finally { unregister(); tool.dispose(); files.mockRestore(); }
});

describe('canonical history presentation at the controller boundary', () => {
    it('keeps unchanged rows idle while applying canonical edits, metadata, ordering and removal', async () => {
        const controller = chat();
        const seed: ChatMessage[] = [
            { id: 'user', role: 'user', content: 'hello' },
            { id: 'assistant', role: 'assistant', content: 'reply' },
        ];
        controller.replaceCanonicalHistory(seed);
        const updates: string[] = [];
        const Row = defineComponent({
            props: { message: { type: Object as PropType<UiChatMessage>, required: true } },
            setup(props) {
                onUpdated(() => updates.push(props.message.id));
                return () => h('p', { 'data-id': props.message.id }, [
                    props.message.text, props.message.reasoning_text ?? '',
                    props.message.toolCalls?.[0]?.status ?? '',
                    props.message.file_hashes?.join(',') ?? '',
                ].join('|'));
            },
        });
        const wrapper = mount(defineComponent({
            setup: () => () => h('div', controller.messages.value.map(message =>
                h(Row, { key: message.id, message }))),
        }));
        try {
            // Canonical-only fields must refresh without rerendering identical
            // presentation rows. These are real controller and projection paths.
            controller.replaceCanonicalHistory(seed.map((message, index) => ({ ...message, index })));
            await nextTick();
            expect(updates).toEqual([]);
            expect(controller.rawMessages.value.map(message => message.index)).toEqual([0, 1]);

            const assistantElement = wrapper.get('[data-id="assistant"]').element;
            controller.replaceCanonicalHistory([
                seed[1]!, seed[0]!, { id: 'new', role: 'assistant', content: 'new reply' },
            ]);
            await nextTick();
            expect(wrapper.findAll('p').map(row => row.attributes('data-id'))).toEqual(['assistant', 'user', 'new']);
            expect(wrapper.get('[data-id="assistant"]').element).toBe(assistantElement);
            expect(updates).toEqual([]);

            controller.replaceCanonicalHistory([
                { ...seed[1]!, content: 'REPLY', reasoning_text: 'Reason',
                    file_hashes: JSON.stringify(['file-a']),
                    data: { tool_calls: [{ id: 'call', name: 'search', status: 'loading' }] } },
                seed[0]!,
            ]);
            await nextTick();
            expect(wrapper.get('[data-id="assistant"]').text()).toContain('REPLY');
            expect(wrapper.get('[data-id="assistant"]').text()).toContain('|Reason|loading|file-a');
            expect(updates).toEqual(['assistant']);
            controller.messages.value[0]!.toolCalls![0]!.status = 'complete';
            await nextTick();
            expect(wrapper.get('[data-id="assistant"]').text()).toContain('|Reason|complete|file-a');

            controller.replaceCanonicalHistory([seed[1]!]);
            await nextTick();
            expect(wrapper.findAll('p')).toHaveLength(1);
            expect(wrapper.get('p').text()).toBe('reply|||');
            expect(controller.rawMessages.value.map(message => message.id)).toEqual(['assistant']);
        } finally { wrapper.unmount(); }
    });
});

// A distinct acceptance owner is necessary: existing background-detach tests
// mock DB appends and the message builder. Here DB, builder, catalog, policy,
// hooks and actual foreground transport remain production code; external
// catalog/network inference and credential UI alone are scripted.
describe('native context admission at the actual durable boundary', () => {
    // Failure inventory: pasted text and project briefs can enter the decision request
    // alongside filtered composer text, and a find call can undo initial budget trimming.
    // A later sibling result can consume space the finder assumed was free. A repeated
    // call ID can put the same schema in the continuation twice, and an unmatched
    // category-free search can send unrelated action schemas to the provider.
    // Capture both transports and finish the tool iteration to check disclosure and admission.
    it.each(['redacted draft', 'paste only', 'project brief', 'tight context', 'multi-call context', 'replayed discovery', 'unmatched keywords'] as const)(
        'safely selects tools for %s through the local server', async scenario => {
            const { setKvByName } = await import('~/db/kv');
            await setKvByName('openai_api_key', 'fixture-device-key');
            const multiCall = scenario === 'multi-call context';
            const replay = scenario === 'replayed discovery';
            const noMatch = scenario === 'unmatched keywords';
            const tight = scenario === 'tight context' || multiCall || replay;
            const siblingResult = 'Other tool output. '.repeat(145);
            if (multiCall) useToolRegistry().registerTool({ type: 'function', function: { name: 'fixture_sibling',
                description: 'Fetch a second result.', parameters: { type: 'object' } } },
                () => siblingResult, { enabled: true });
            await useAiSettings().set({ experimentalToolRouting: true, titleGenerationModel: '@openai/gpt-4o-mini',
                maxContextTokens: multiCall || replay ? 1400 : tight ? 700 : null });
            useHooks().addFilter('ui.chat.message:filter:outgoing', text => text.replace('private-customer-id', '[redacted]'));
            const name = 'fixture_context_output';
            useToolRegistry().registerTool({ type: 'function', function: { name, description: 'Read a record.',
                parameters: { type: 'object', properties: { query: { type: 'string',
                    description: 'Detailed schema instructions. '.repeat(multiCall || replay || noMatch ? 95 : 700) } } } } }, () => 'unused', { enabled: true });
            const fallback = vi.mocked(fetch).getMockImplementation()!;
            const decisions: unknown[] = [];
            const publicDecisions: unknown[] = [];
            vi.mocked(fetch).mockImplementation(async (url, init) => {
                if (url === '/api/openrouter/route-tools') {
                    const body = JSON.parse(init?.body as string);
                    decisions.push({ body, key: new Headers(init?.headers).get('x-or3-openai-key') });
                    const selected = multiCall ? body.state.actions.findIndex((action: string) => action.includes('Fetch a second result.')) : 0;
                    return Response.json({ decision: { selected: replay || noMatch ? [] : [selected], noTool: false } });
                }
                if (String(url).endsWith('/decisions')) {
                    const body = JSON.parse(init?.body as string);
                    publicDecisions.push(body);
                    return Response.json({ model: body.model, answers: [{ name: 'connector', type: 'choice',
                        probabilities: [{ value: 'action_0', probability: 1 }] }] });
                }
                if ((tight || noMatch) && url === '/api/openrouter/stream' && external.bodies.length < (replay ? 2 : 1)) {
                    external.bodies.push(JSON.parse(init?.body as string));
                    const toolCall = { index: 0, id: 'find-schema', type: 'function', function: {
                        name: 'or3_find_or_use', arguments: JSON.stringify(noMatch
                            ? { action: 'find', category: 'Tools', query: 'weather' } : { action: 'describe', name }),
                    } };
                    const calls = [toolCall];
                    if (multiCall) calls.push({ index: 1, id: 'sibling', type: 'function', function: {
                        name: 'or3_find_or_use', arguments: JSON.stringify({ action: 'call', name: 'fixture_sibling', arguments: {} }),
                    } });
                    return new Response(
                        'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: calls } }] }) + '\n\n'
                        + 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
                        { headers: { 'Content-Type': 'text/event-stream' } });
                }
                return fallback(url, init);
            });
            let routedAtPersistence = false;
            const paste = scenario === 'paste only';
            const project = scenario === 'project brief';
            let threadId: string | undefined;
            if (project) {
                const db = getDb();
                await db.projects.put({ id: 'decision-project', name: 'Project', data: [], clock: 0,
                    created_at: 1, updated_at: 1, deleted: false });
                threadId = (await createThreadInDb(db, { title: 'Project chat', project_id: 'decision-project' })).id;
                const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
                await saveProjectSettings(captureProjectOperation(undefined, threadId), 'decision-project',
                    { ...defaultProjectSettings(), brief: 'Confidential brief material. '.repeat(100) }, null);
            }
            const request = multiCall ? 'Read the record and fetch a second result for private-customer-id.'
                : 'Read the record for private-customer-id.';
            expect(await chat(threadId).sendMessage(paste ? '' : request, {
                model: 'fixture/model', maxCompletionTokens: 100,
                onUserPersisted: async () => { routedAtPersistence = decisions.length === 1; },
                ...(paste ? { extraTextParts: ['private-customer-id ' + 'pasted data '.repeat(700)] } : {}),
            })).toMatchObject({ status: 'complete' });
            expect(routedAtPersistence).toBe(!paste);
            expect(publicDecisions).toEqual([]);
            expect(decisions).toEqual(paste ? [] : [expect.objectContaining({ key: 'fixture-device-key', body: expect.objectContaining({
                state: expect.objectContaining({ request: request.replace('private-customer-id', '[redacted]') }),
            }) })]);
            expect(JSON.stringify(decisions)).not.toMatch(/private-customer-id|Confidential brief/);
            expect(external.bodies).toHaveLength(replay ? 3 : tight || noMatch ? 2 : 1);
            const messages = JSON.stringify(external.bodies[0]?.messages);
            expect(messages.includes('private-customer-id')).toBe(paste);
            expect(messages.includes('Confidential brief')).toBe(project);
            if (scenario === 'redacted draft') {
                const owner = chat(threadId);
                await owner.sendMessage('Read the record again.', { model: 'fixture/model', maxCompletionTokens: 100 });
                await owner.sendMessage('Read the record once more.', { model: 'fixture/model', maxCompletionTokens: 100 });
                // The reply is sent as text only. Earlier user messages stay out.
                expect((decisions.at(-1) as { body: { state: unknown } }).body.state).toEqual({ request: 'Read the record once more.',
                    previousReply: 'Scripted answer', recentRequests: [], actions: [expect.stringContaining('Read a record.')] });
            }
            if (tight || noMatch) {
                const continuation = external.bodies.at(-1)?.messages as { role: string; content: unknown }[];
                const lastResult = JSON.stringify(continuation.findLast(message => message.role === 'tool')?.content);
                expect(lastResult).toContain(noMatch ? 'No matching action was available' : 'Action details exceed the remaining context');
                expect(lastResult).not.toContain('Detailed schema instructions');
                if (multiCall) expect(JSON.stringify(continuation)).toContain(siblingResult.trim());
                if (replay) expect(JSON.stringify(external.bodies[1]?.messages)).toContain('Detailed schema instructions');
            }
        },
    );

    // Failure inventory: an unconfirmed grant looks enabled, or Retry replays the
    // stale enable. A fresh picker choice must use the normal explicit grant path.
    // An unrelated settings edit or a lost acknowledgement can leave an active
    // server grant looking off. A stale status reply can also undo a newer opt-out.
    // A recovery read can race an in-flight grant, and an opt-out can commit before
    // its response is lost. Repeated KV conflicts can retry forever or keep
    // writing after Stop or navigation. A repeated finder result can expose an action revoked since
    // the first search, even when another browser's opt-out leaves local state on.
    it.each(['denied', 'confirmed', 'other pane', 'lost response', 'newer opt-out', 'empty recovery read',
        'lost explicit opt-out', 'repeated conflicts', 'stop during merge', 'switch during merge', 'revoked replay'] as const)(
        'reflects the first-turn Cloud grant outcome (%s) in the picker', async scenario => {
        const { setKvByName } = await import('~/db/kv');
        const { chatToolPreferenceKey, readChatToolPreferences } = await import('~/utils/chat/tool-preferences');
        const { cloudConnectors, startCloudConnectors } = await import('~/utils/connectors/cloud-client');
        const { useChatConnectors } = await import('~/composables/connectors/useConnectors');
        external.background = true;
        vi.stubGlobal('$fetch', async () => ({ toolIterations: 10, generatedImages: 6 }));
        await useAiSettings().set({ experimentalToolRouting: true });
        const [id, grant, revision] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
        const toolName = 'or3_connector_' + crypto.randomUUID();
        const row = { id, grant, revision, status: 'ready', name: 'Notes', anonymous: true, selectedActions: ['search', 'list'],
            actions: [{ name: 'search', toolName, label: 'Search Notes', description: 'Search internal notes.',
                parameters: { type: 'object' }, readOnly: true },
            { name: 'list', toolName: 'or3_connector_' + crypto.randomUUID(), label: 'List Notes',
                description: 'List confidential notes.', parameters: { type: 'object' }, readOnly: true }] };
        const preferences = { enabled: true, tools: { ['or3_connector_grant_' + grant]: true } };
        await setKvByName(chatToolPreferenceKey(), JSON.stringify(preferences));
        const fallback = vi.mocked(fetch).getMockImplementation()!;
        const grants: unknown[] = [];
        const statusChecks: string[] = [];
        const key = 'or3_connector_grant_' + grant;
        let grantActive = false;
        let mergeAttempts = 0;
        let providerFinds = 0;
        let stopSend: () => void;
        let switching: Promise<void> | undefined;
        let admittedThreadId: string | undefined;
        const offeredDescriptions: string[][] = [];
        let revoked = false;
        const stream = (delta: object, finish: string) => new Response(
            'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n'
            + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] }) + '\n\n'
            + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        vi.mocked(fetch).mockImplementation(async (url, init) => {
            if (url === '/api/connectors') {
                const request = JSON.parse(init?.body as string);
                if (request.operation === 'list') return Response.json({ connectors: [row], canManage: true });
                if (request.operation === 'grant') {
                    grants.push(request);
                    if (request.initial && scenario === 'denied') return new Response(null, { status: 403 });
                    if (request.initial && scenario === 'empty recovery read')
                        throw new TypeError('Connection lost while the server is still handling the grant');
                    grantActive = request.entries[0].enabled;
                    if (request.initial) admittedThreadId = request.threadId;
                    if (request.initial && (scenario === 'repeated conflicts' || scenario === 'stop during merge' || scenario === 'switch during merge')) {
                        useHooks().addFilter('db.kv.upsertByName:filter:input', async record => {
                            if (record.name !== chatToolPreferenceKey(request.threadId)) return record;
                            const count = ++mergeAttempts;
                            if (count <= 4) {
                                const db = getDb();
                                const stored = await db.kv.get('kv:' + record.name);
                                if (!stored) throw new Error('Missing thread tool preferences');
                                await db.kv.put({ ...stored, clock: stored.clock + 1 });
                                if (scenario !== 'repeated conflicts' && count === 1) stopSend();
                            }
                            return record;
                        });
                    }
                    if (request.initial && scenario === 'other pane') {
                        await setKvByName(chatToolPreferenceKey(request.threadId), JSON.stringify({
                            enabled: true, tools: { fixture_ordinary_tool: true },
                        }));
                    }
                    if (request.initial && (scenario === 'lost response' || scenario === 'newer opt-out') ||
                        !request.initial && !grantActive && scenario === 'lost explicit opt-out')
                        throw new TypeError('Connection lost after the server committed');
                    return Response.json({ ok: true });
                }
                if (request.operation === 'read-grants') {
                    statusChecks.push(request.threadId);
                    const saved = grantActive ? { [id]: grant } : {};
                    if (scenario === 'newer opt-out') {
                        const picker = scope?.run(() => useChatConnectors({ threadId: () => request.threadId }))!;
                        await vi.waitFor(() => expect(picker.ready.value).toBe(true));
                        await picker.setEnabled(id, false);
                    }
                    if (scenario === 'empty recovery read') grantActive = true;
                    return Response.json({ grants: saved });
                }
                if (request.operation === 'verify-offers')
                    return Response.json({ offers: revoked || !grantActive ? {} : { [toolName]: { grant, revision } } });
            }
            if (url === '/api/openrouter/route-tools') {
                offeredDescriptions.push(JSON.parse(init?.body as string).state.actions);
                return Response.json({ decision: { selected: [], noTool: false } });
            }
            if (url === '/api/openrouter/stream' && scenario === 'revoked replay' && providerFinds < 2) {
                external.bodies.push(JSON.parse(init?.body as string));
                if (++providerFinds === 2) grantActive = false;
                return stream({ tool_calls: [{ index: 0, id: 'repeat-find', type: 'function',
                    function: { name: 'or3_find_or_use', arguments: JSON.stringify({ action: 'find', query: 'search' }) } }] }, 'tool_calls');
            }
            if (url === '/api/openrouter/stream' && scenario === 'denied' && grants.length === 2) {
                const body = JSON.parse(init?.body as string);
                external.bodies.push(body);
                if (external.bodies.length === 2) {
                    revoked = true;
                    return stream({ tool_calls: [{ index: 0, id: 'find-notes', type: 'function',
                        function: { name: 'or3_find_or_use', arguments: JSON.stringify({ action: 'find', query: 'search' }) } }] }, 'tool_calls');
                }
                return stream({ content: 'Done' }, 'stop');
            }
            return fallback(url, init);
        });
        const stop = startCloudConnectors(ref({ authenticated: true, user: { id: 'fixture-user' }, workspace: { id: workspace, name: 'Fixture workspace' } }));
        try {
            await vi.waitFor(() => expect(cloudConnectors.ready.value).toBe(true));
            scope = effectScope();
            const owner = scope.run(() => useChat([], undefined, undefined, { forceForeground: true }))!;
            const destination = scenario === 'switch during merge' ? await createThreadInDb(getDb(), { title: 'Another chat' }) : undefined;
            stopSend = destination ? () => { switching = owner.switchThread(destination.id); } : owner.abort;
            const first = await owner.sendMessage('Search notes.', { model: 'fixture/model' });
            await switching;
            const threadId = admittedThreadId ?? owner.threadId.value!;
            const unconfirmedNotice = 'Couldn’t confirm the connector change. Check the picker before retrying.';
            if (scenario === 'empty recovery read' || scenario === 'repeated conflicts' || scenario === 'stop during merge' || scenario === 'switch during merge') {
                expect(grantActive).toBe(true);
                expect(external.bodies).toEqual([]);
                expect((await readChatToolPreferences(getDb(), threadId)).tools[key]).toBeFalsy();
                if (scenario === 'stop during merge' || scenario === 'switch during merge') {
                    if (destination) expect(owner.threadId.value).toBe(destination.id);
                    expect(first).toMatchObject({ status: 'aborted' });
                    expect(mergeAttempts).toBe(1);
                    expect(external.notices).toEqual([]);
                } else {
                    expect(first).toMatchObject({ status: 'failed' });
                    expect(external.notices).toEqual([expect.objectContaining({ title: scenario === 'empty recovery read'
                        ? unconfirmedNotice : 'Couldn’t update the picker for Notes. Check the picker before retrying.' })]);
                    if (scenario === 'empty recovery read') expect(statusChecks).toEqual([threadId]);
                    else expect(mergeAttempts).toBe(3);
                }
                return;
            }
            if (scenario === 'revoked replay') {
                expect(first).toMatchObject({ status: 'complete' });
                expect(external.bodies).toHaveLength(3);
                const results = (index: number) => (external.bodies[index]?.messages as { role: string; content: unknown }[])
                    .filter(message => message.role === 'tool');
                expect(JSON.stringify(external.bodies[0]?.tools)).toContain(toolName);
                expect(JSON.stringify(external.bodies[2]?.tools)).not.toContain(toolName);
                expect(JSON.stringify(results(1).at(-1)?.content)).toContain('Search internal notes.');
                const replay = JSON.stringify(results(2).at(-1)?.content);
                expect(replay).toContain('No matching action was available');
                expect(replay).not.toContain('Search internal notes.');
                return;
            }
            if (scenario === 'lost explicit opt-out') {
                expect(first).toMatchObject({ status: 'complete' });
                const picker = scope.run(() => useChatConnectors({ threadId: () => threadId }))!;
                await vi.waitFor(() => {
                    expect(picker.ready.value).toBe(true);
                    expect(picker.connectors.value).toContainEqual(expect.objectContaining({ id, selected: true }));
                });
                await picker.setEnabled(id, false);
                expect(grantActive).toBe(false);
                expect((await readChatToolPreferences(getDb(), threadId)).tools[key]).toBe(false);
                expect(statusChecks).toEqual([threadId]);
                expect(picker.error.value).toBe('');
                return;
            }
            if (scenario !== 'denied') {
                expect(first).toMatchObject({ status: 'complete' });
                const saved = await readChatToolPreferences(getDb(), threadId);
                expect(saved.tools[key]).toBe(scenario !== 'newer opt-out');
                if (scenario === 'other pane') expect(saved.tools.fixture_ordinary_tool).toBe(true);
                expect(grants[0]).toEqual({ operation: 'grant', threadId, initial: true, entries: [{ id, grant, enabled: true }] });
                expect(grants).toHaveLength(scenario === 'newer opt-out' ? 2 : 1);
                expect(statusChecks).toEqual(scenario === 'lost response' || scenario === 'newer opt-out' ? [threadId] : []);
                expect(grantActive).toBe(scenario !== 'newer opt-out');
                if (scenario === 'newer opt-out') expect(offeredDescriptions).toEqual([]);
                else expect(JSON.stringify(external.bodies[0]?.tools)).toContain('or3_find_or_use');
                return;
            }
            expect(first).toMatchObject({ status: 'failed' });
            expect(external.bodies).toEqual([]);
            expect((await readChatToolPreferences(getDb(), threadId)).tools[key]).toBeFalsy();
            expect(external.notices).toEqual([expect.objectContaining({
                title: unconfirmedNotice,
            })]);
            if (!('userMessageId' in first) || !first.userMessageId) throw new Error('The first turn was not saved.');
            const retry = await owner.retryMessage(first.userMessageId, 'fixture/model');
            expect(retry).toMatchObject({ status: 'complete' });
            expect(grants).toEqual([expect.objectContaining({ initial: true })]);
            expect(JSON.stringify(external.bodies.at(-1)?.tools ?? [])).not.toContain('or3_find_or_use');
            const picker = scope.run(() => useChatConnectors({ threadId: () => threadId }))!;
            await vi.waitFor(() => {
                expect(picker.ready.value).toBe(true);
                expect(picker.connectors.value).toContainEqual(expect.objectContaining({ id, selected: false }));
            });
            await picker.setEnabled(id, true);
            await vi.waitFor(() => expect(picker.connectors.value).toContainEqual(expect.objectContaining({ id, selected: true })));
            expect(grants[1]).toEqual({ operation: 'grant', threadId, entries: [{ id, grant, enabled: true }] });
            if (!retry || !('userMessageId' in retry) || !retry.userMessageId) throw new Error('The retry was not saved.');
            expect(await owner.retryMessage(retry.userMessageId, 'fixture/model')).toMatchObject({ status: 'complete' });
            expect(grants).toHaveLength(2);
            const result = JSON.stringify(external.bodies.at(-1)?.messages);
            expect(result).toContain('No matching action was available');
            expect(result).not.toContain('Search internal notes.');
            revoked = false;
            expect(await owner.sendMessage('Search current notes.', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
            expect(offeredDescriptions).toEqual([]);
            expect(JSON.stringify(external.bodies.at(-1)?.tools)).toContain(toolName);
        } finally { stop(); }
    });

    it('sends a direct OpenAI reply without consulting the rate-limited credential status route', async () => {
        external.background = true;
        await useAiSettings().set({ defaultToolsEnabled: false });
        const model = '@openai/gpt-4o-mini';
        const originalFetch = vi.mocked(fetch).getMockImplementation()!;
        vi.stubGlobal('$fetch', async () => ({ toolIterations: 10, generatedImages: 6 }));
        const transport = vi.mocked(fetch).mockImplementation(async (url, init) => {
            if (url === '/api/openai/credentials') return new Response(null, { status: 429 });
            if (url === '/api/openai/models') return Response.json([{
                id: model, name: 'Direct OpenAI fixture', context_length: 128_000,
                top_provider: { context_length: 128_000, max_completion_tokens: 4096 },
                architecture: { input_modalities: ['text'], output_modalities: ['text'] },
                supported_parameters: ['tools'],
            }]);
            if (url === '/api/openrouter/stream') {
                external.bodies.push(JSON.parse(init?.body as string));
                return new Response('data: {"type":"response.output_text.delta","delta":"Reply"}\n\n'
                    + 'data: {"type":"response.completed","response":{"output":[]}}\n\n',
                    { headers: { 'Content-Type': 'text/event-stream' } });
            }
            return originalFetch(url, init);
        });
        scope = effectScope();
        const owner = scope.run(() => useChat([], undefined, undefined, { forceForeground: true }))!;

        await expect(owner.sendMessage('Hello', { model })).resolves.toMatchObject({ status: 'complete' });
        expect(transport).not.toHaveBeenCalledWith('/api/openai/credentials', expect.anything());
        expect(external.bodies).toEqual([expect.objectContaining({ model })]);
        expect(external.bodies[0]?.tools).toBeUndefined();
    });

    // Failure inventory: background reconciliation changes sync bookkeeping
    // while preparation is in flight; a real transcript edit must still stop
    // the stale request before the provider is contacted.
    it.each(['background metadata', 'message content'] as const)(
        'distinguishes %s updates during request preparation', async change => {
            const owner = chat();
            await expect(owner.sendMessage('First message', { model: 'fixture/model' }))
                .resolves.toMatchObject({ status: 'complete' });
            const db = getDb();
            const assistant = (await db.messages.toArray()).find(row => row.role === 'assistant')!;
            const requestCount = external.bodies.length;
            useHooks().addFilter('ai.chat.send:filter:prepare', async preparation => {
                const current = (await db.messages.get(assistant.id))!;
                const data = current.data as Record<string, unknown>;
                await db.messages.put(change === 'background metadata'
                    ? { ...current, clock: current.clock + 1, hlc: 'sync-hlc', op_id: 'sync-operation',
                        order_key: 'synced-order', data: { ...data, background_job_id: 'job', background_job_attempt: 2 } }
                    : { ...current, data: { ...data, content: 'Edited reply from another tab' } });
                return preparation;
            });

            const result = await owner.sendMessage('Next message', { model: 'fixture/model' });
            if (change === 'background metadata') {
                expect(result).toMatchObject({ status: 'complete' });
                expect(external.bodies).toHaveLength(requestCount + 1);
                expect(JSON.stringify(external.bodies.at(-1))).toContain('Scripted answer');
            } else {
                expect(result).toMatchObject({ status: 'rejected', reason: 'unavailable' });
                expect(external.bodies).toHaveLength(requestCount);
            }
            owner.dispose();
        },
    );

    it.each([false, true])('finishes a main reply independently of pending naming and saves the title once (provider failure: %s)', async providerFailure => {
        let finishTitle!: (response: Response) => void;
        const naming = new Promise<Response>(done => { finishTitle = done; });
        const original = vi.mocked(fetch).getMockImplementation()!;
        const titleRequests = vi.fn(() => naming);
        vi.mocked(fetch).mockImplementation((...args) => args[0] === '/api/openrouter/title' ? titleRequests()
            : providerFailure ? Promise.resolve(Response.json({ error: { message: 'Unavailable' } }, { status: 503 })) : original(...args));
        const owner = chat();
        const sending = owner.sendMessage('Explain OR3 plugin architecture', { model: 'fixture/model' });
        // The foreground request must finish without releasing the title provider.
        await expect(sending).resolves.toMatchObject({ status: providerFailure ? 'failed' : 'complete' });
        await vi.waitFor(() => expect(titleRequests).toHaveBeenCalledTimes(1));
        const db = getDb();
        const thread = (await db.threads.toArray())[0]!;
        expect(thread.title_source).toBe('generating');
        expect((await db.messages.where('thread_id').equals(thread.id).toArray()).some(row => row.role === 'assistant')).toBe(true);
        // Finish naming during the next request's preparation: display metadata
        // must not invalidate its transcript/lineage admission fingerprint.
        useHooks().addFilter('ai.chat.send:filter:prepare', async messages => {
            finishTitle(Response.json({ title: 'Understanding OR3 Plugin Architecture' }));
            await vi.waitFor(async () => expect((await db.threads.get(thread.id))?.title_source).toBe('generated'));
            return messages;
        });
        await expect(owner.sendMessage('Discuss another detailed subject', { model: 'fixture/model' })).resolves.toMatchObject({ status: providerFailure ? 'failed' : 'complete' });
        expect(titleRequests).toHaveBeenCalledTimes(1);
        owner.dispose();
    });

    // Failure inventory: a stalled file-policy hook strands Stop/thread switches;
    // its late completion writes knowledge or starts inference after cancellation;
    // coupling extraction to send cancellation strands an already-bound source.
    it.each(['stop', 'switch'] as const)('settles %s while project attachment intake is stalled', async action => {
        vi.stubGlobal('Blob', NodeBlob);
        vi.stubGlobal('File', NodeFile);
        const db = getDb();
        await db.projects.put({ id: 'knowledge', name: 'Knowledge', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Intake', project_id: 'knowledge' });
        const destination = await createThreadInDb(db, { title: 'Destination' });
        const file = await createOrRefFile(new NodeBlob(['Delayed attachment'], { type: 'text/plain' }) as Blob, 'delayed.txt');
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const entered = vi.fn();
        useHooks().addFilter('files.attach:filter:input', async value => {
            entered();
            await gate;
            return value;
        });
        const owner = chat(thread.id);
        const sending = owner.sendMessage('Use my attachment', { model: 'fixture/model', file_hashes: [file.hash] });
        let switching: Promise<void> | undefined;
        try {
            await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
            if (action === 'switch') switching = owner.switchThread(destination.id);
            else owner.abort();
            await vi.waitFor(() => expect(owner.loading.value).toBe(false), { timeout: 500 });
            expect(await sending).toMatchObject({ status: 'aborted' });
            if (action === 'stop') {
                expect(owner.messages.value).toMatchObject([
                    { role: 'user', text: 'Use my attachment' },
                    { role: 'assistant', pending: false, error: 'stopped', text: '', parentTurnId: owner.messages.value[0]?.id },
                ]);
            }
            if (switching) {
                await switching;
                expect(owner.threadId.value).toBe(destination.id);
            }
            expect(external.bodies).toEqual([]);
        } finally {
            release();
            await sending;
            await switching;
        }
        // Let the held hook resume: the canceled scope must fence its writes.
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(await db.posts.where('postType').equals(PROJECT_POST_TYPES.source).count()).toBe(0);
        const rows = await db.messages.where('thread_id').equals(thread.id).sortBy('index');
        expect(rows).toMatchObject([
            { role: 'user', data: { content: 'Use my attachment' } },
            { role: 'assistant', pending: false, error: 'stopped', data: { generation_state: 'aborted', content: '' } },
        ]);
        expect(external.bodies).toEqual([]);
    });

    it('finishes bound project source extraction after its send has settled', async () => {
        vi.stubGlobal('Blob', NodeBlob);
        vi.stubGlobal('File', NodeFile);
        let finishExtraction: (() => void) | undefined;
        vi.stubGlobal('Worker', class {
            onmessage?: (event: { data: unknown }) => void;
            postMessage() {
                finishExtraction = () => this.onmessage?.({ data: {
                    ok: true, text: 'Reusable attachment', partial: false, locations: [],
                } });
            }
            terminate() {}
        });
        const db = getDb();
        await db.projects.put({ id: 'knowledge', name: 'Knowledge', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Extraction', project_id: 'knowledge' });
        const file = await createOrRefFile(new NodeBlob(['Reusable attachment'], { type: 'text/plain' }) as Blob, 'reusable.txt');
        expect(await chat(thread.id).sendMessage('Use my attachment', { model: 'fixture/model', file_hashes: [file.hash] }))
            .toMatchObject({ status: 'complete' });
        try {
            await vi.waitFor(() => expect(finishExtraction).toBeTypeOf('function'));
        } finally { finishExtraction?.(); }
        await vi.waitFor(async () => {
            const source = await db.posts.where('postType').equals(PROJECT_POST_TYPES.source).first();
            expect(JSON.parse(source!.content).revisions[0]).toMatchObject({ status: 'ready', coverage: 'full' });
        });
    });

    // A required failed source must explain how to unblock the preserved draft,
    // without persisting a turn or contacting the model.
    it('presents actionable required-source failures before model dispatch', async () => {
        const db = getDb();
        await db.projects.put({ id: 'failed-source-project', name: 'Failed source QA', data: [], clock: 1,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Blocked draft', project_id: 'failed-source-project' });
        await db.posts.put({ id: 'failed-source', title: 'failed-source-project', postType: PROJECT_POST_TYPES.source,
            content: JSON.stringify({ version: 1, item_id: 'failed-file', title: 'broken-reference.pdf', kind: 'file',
                mode: 'always', current_revision_id: 'r1', revisions: [{ id: 'r1', status: 'failed', coverage: 'none', created_at: 1 }] }),
            clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const add = vi.fn(); setErrorToastApi({ add });
        try {
            const result = await chat(thread.id).sendMessage('Keep my draft', { model: 'fixture/model' });
            expect(result.status).toBe('failed');
            expect(await db.messages.where('thread_id').equals(thread.id).count()).toBe(0);
            expect(external.bodies).toHaveLength(0);
            expect(add).toHaveBeenCalledWith(expect.objectContaining({
                description: expect.stringContaining('broken-reference.pdf'),
            }));
            expect(add.mock.calls[0]?.[0].description).toContain('context mode');
        } finally { setErrorToastApi(null); }
    });

    // Diagnostics must not block valid provider input, and a prepared receipt
    // must distinguish a held dispatch, successful acceptance and network failure.
    it('dispatches project round 33 and keeps the newest 32 receipts', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Project rounds', project_id: 'project' });
        db.messages.hook('creating', (_, row) => {
            if (row.role !== 'assistant') return;
            row.data = { ...(typeof row.data === 'object' ? row.data : {}), project_context_iterations: Array.from({ length: 32 }, (_, index) => ({
                request_id: String(index), project_id: 'project', request_state: 'accepted', instructions: false,
                brief: false, memory_count: 0, source_changes: [], chat_changes: [],
            })) };
        });
        expect(await chat(thread.id).sendMessage('Round 33', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        const rows = await db.messages.where('thread_id').equals(thread.id).toArray();
        const data = rows.find(row => row.role === 'assistant')?.data as Record<string, unknown>;
        expect(data.project_context_iteration_count).toBe(33);
        const history = data.project_context_iterations as Array<{ request_id: string; request_state: string }>;
        expect(history).toHaveLength(32);
        expect(history[0]?.request_id).toBe('1');
        expect(history.at(-1)?.request_state).toBe('accepted');
    });

    it('bounds large saved memory in provider input and its diagnostic preview budget', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Memory', project_id: 'project' });
        await db.posts.bulkPut(Array.from({ length: 500 }, (_, i) => ({ id: 'memory-' + i, title: 'project',
            postType: PROJECT_POST_TYPES.memory, content: JSON.stringify({ version: 1, text: ('Fact ' + i + ': full durable content. ').padEnd(4000, 'x'), kind: 'fact' }),
            clock: 1, created_at: 1, updated_at: 1, deleted: false })));
        const result = await chat(thread.id).sendMessage('Use the saved facts', { model: 'fixture/model' });
        expect(result.status, JSON.stringify(result)).toBe('complete');
        // 500 explicit memories exceed the 12 KiB selection budget: only a bounded subset is sent.
        const included = JSON.stringify(external.bodies.at(-1)?.messages).match(/full durable content\./g) ?? [];
        expect(included.length).toBeGreaterThan(0);
        expect(included.length).toBeLessThanOrEqual(3);
        const assistant = (await db.messages.where('thread_id').equals(thread.id).toArray()).find(row => row.role === 'assistant')!;
        const data = assistant.data as Record<string, unknown>;
        const receipt = data.project_context as { memories: Array<{ id: string }>; omitted_memory_count: number };
        expect(receipt.memories).toHaveLength(included.length);
        expect(receipt.omitted_memory_count + receipt.memories.length).toBe(500);
        expect(new TextEncoder().encode(JSON.stringify({ project_context: receipt, project_context_iterations: data.project_context_iterations })).byteLength).toBeLessThanOrEqual(128 * 1024);
    });

    it.each(['success', 'network'] as const)('records actual project dispatch state (%s)', async outcome => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Dispatch', project_id: 'project' });
        localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        let release!: () => void;
        let requests = 0;
        vi.stubGlobal('fetch', vi.fn(() => ++requests > 1 ? Promise.reject(new TypeError('Connection refused')) : new Promise<Response>((resolve, reject) => {
            release = () => outcome === 'network' ? reject(new TypeError('Connection refused')) : resolve(new Response(
                'data: {"choices":[{"delta":{"content":"Accepted"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
                { headers: { 'Content-Type': 'text/event-stream' } }));
        })));
        const iterations = async () => {
            const rows = await db.messages.where('thread_id').equals(thread.id).toArray();
            return (rows.find(row => row.role === 'assistant')?.data as Record<string, unknown>)?.project_context_iterations as Array<{ request_state: string }> | undefined;
        };
        let failureState: string | undefined;
        useHooks().addAction('ai.chat.stream:action:error', async () => {
            failureState = (await iterations())?.at(-1)?.request_state;
        });
        const sending = chat(thread.id).sendMessage('Hello', { model: 'fixture/model' });
        try {
            await vi.waitFor(() => expect(release).toBeTypeOf('function'));
            expect((await iterations())?.at(-1)?.request_state).toBe('dispatched');
        } finally { release(); await sending; }
        if (outcome === 'success') expect((await iterations())?.at(-1)?.request_state).toBe('accepted');
        else {
            expect(failureState).toBe('failed');
            // Cloud retains interrupted responses for recovery after reload,
            // including the outcome of each project-context dispatch attempt.
            const retained = await iterations();
            expect(retained?.length).toBeGreaterThan(0);
            expect(retained?.every(iteration => iteration.request_state === 'failed')).toBe(true);
            const assistant = (await db.messages.where('thread_id').equals(thread.id).toArray())
                .find(row => row.role === 'assistant')!;
            expect(assistant.data).toEqual(expect.objectContaining({
                generation_state: 'interrupted',
            }));
        }
    });
    // Failure inventory: rejected preparation or a stale omission token promotes
    // temporary attachments before the user's request has been admitted.
    it.each(['preparation', 'lossy-confirmation'] as const)('does not promote knowledge on rejected %s', async reason => {
        vi.stubGlobal('Blob', NodeBlob);
        vi.stubGlobal('File', NodeFile);
        vi.stubGlobal('Worker', class {
            onmessage?: (event: { data: unknown }) => void;
            postMessage() { queueMicrotask(() => this.onmessage?.({ data: { ok: true, text: 'Temporary attachment', partial: false, locations: [] } })); }
            terminate() {}
        });
        const db = getDb();
        await db.projects.put({ id: 'knowledge', name: 'Knowledge', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Admission', project_id: 'knowledge' });
        const file = await createOrRefFile(new NodeBlob(['Temporary attachment'], { type: 'text/plain' }) as Blob, 'temporary.txt');
        if (reason === 'preparation') useHooks().addFilter('ai.chat.send:filter:prepare', value => ({ ...value, error: { code: 'unavailable', message: 'Refused preparation' } }));
        const owner = chat(thread.id);
        const result = await owner.sendMessage('Use my attachment', { model: 'fixture/model', file_hashes: [file.hash], knowledge_project_id: 'knowledge',
            ...(reason === 'lossy-confirmation' ? { lossyConfirmation: {} as import('~~/shared/chat/context-budget').LossyRequestPreview } : {}) });
        expect(result.status).not.toBe('complete');
        expect(external.bodies).toEqual([]);
        expect(await db.posts.where('postType').equals(PROJECT_POST_TYPES.source).count()).toBe(0);
        expect(await db.messages.count()).toBe(0);
    });
    // Project CRUD's actual hook/Dexie boundary: switches and read-only access
    // must refuse without leaking writes to either workspace. The persistence
    // suite's identity hook fixture cannot exercise delayed plugin preparation.
    // Concurrent membership must survive a narrow rename/document association.
    it.each(['create', 'rename', 'thread', 'document'] as const)('fences project %s CRUD during a workspace switch', async operation => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Before', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const otherWorkspace = `crud-other-${crypto.randomUUID()}`;
        const filter = operation === 'thread' ? 'db.threads.create:filter:input'
            : operation === 'document' ? 'db.documents.create:filter:input'
            : operation === 'create' ? 'db.projects.create:filter:input' : 'db.projects.upsert:filter:input';
        let otherDb: ReturnType<typeof getDb> | undefined;
        useHooks().addFilter(filter, async value => {
            otherDb = setActiveWorkspaceDb(otherWorkspace);
            await otherDb.open();
            return value;
        });
        const { useProjectsCrud } = await import('~/composables/projects/useProjectsCrud');
        const crud = useProjectsCrud();
        const action = () => operation === 'create' ? crud.createProject({ id: 'created', name: 'Created' })
            : operation === 'rename' ? crud.renameProject('project', 'After')
            : operation === 'thread' ? crud.createThreadEntry('project') : crud.createDocumentEntry('project');
        try {
            await expect(action()).rejects.toThrow(/workspace|origin/i);
            expect(await db.projects.count()).toBe(1);
            expect((await db.projects.get('project'))?.name).toBe('Before');
            expect(await db.posts.count()).toBe(0);
            expect(await db.threads.count()).toBe(0);
            expect(await otherDb!.projects.count()).toBe(0);
            expect(await otherDb!.posts.count()).toBe(0);
            expect(await otherDb!.threads.count()).toBe(0);
        } finally {
            await setActiveWorkspaceDb(workspace).open();
            evictWorkspaceDb(otherWorkspace);
            if (otherDb) await Dexie.delete(otherDb.name);
        }
    });
    it.each(['create', 'rename', 'thread', 'document'] as const)('refuses project %s CRUD in a viewer workspace', async operation => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Before', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        external.background = true; external.role = 'viewer';
        const { useProjectsCrud } = await import('~/composables/projects/useProjectsCrud');
        const crud = useProjectsCrud();
        const action = () => operation === 'create' ? crud.createProject({ id: 'created', name: 'Created' })
            : operation === 'rename' ? crud.renameProject('project', 'After')
            : operation === 'thread' ? crud.createThreadEntry('project') : crud.createDocumentEntry('project');
        await expect(action()).rejects.toThrow(/read-only/);
        expect(await db.projects.count()).toBe(1);
        expect((await db.projects.get('project'))?.name).toBe('Before');
        expect(await db.posts.count()).toBe(0);
        expect(await db.threads.count()).toBe(0);
    });
    it.each(['viewer', 'demoted'] as const)('does not create a document when access is %s', async access => {
        const db = getDb();
        external.background = true;
        external.role = access === 'viewer' ? 'viewer' : 'owner';
        if (access === 'demoted') {
            useHooks().addFilter('db.documents.create:filter:input', value => {
                external.role = 'viewer';
                return value;
            });
        }
        const { newDocument } = await import('~/composables/documents/useDocumentsStore');
        await expect(newDocument({ title: 'Must not be saved' })).rejects.toThrow(/read-only|access changed/i);
        expect(await db.posts.count()).toBe(0);
    });
    it.each(['rename', 'document'] as const)('preserves concurrent membership during project %s preparation', async operation => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Before', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        useHooks().addFilter(operation === 'rename' ? 'db.projects.upsert:filter:input' : 'db.documents.create:filter:input', async value => {
            await db.projects.update('project', { data: [{ kind: 'doc', id: 'other', name: 'Other', color: 'blue' }], clock: 1 });
            return value;
        });
        const { useProjectsCrud } = await import('~/composables/projects/useProjectsCrud');
        const crud = useProjectsCrud();
        if (operation === 'rename') await crud.renameProject('project', 'After');
        else await crud.createDocumentEntry('project');
        const project = (await db.projects.get('project'))!;
        expect(project.data).toContainEqual({ kind: 'doc', id: 'other', name: 'Other', color: 'blue' });
        if (operation === 'rename') expect(project.name).toBe('After');
        else expect((project.data as unknown[]).length).toBe(2);
        expect(project.clock).toBeGreaterThan(1);
    });
    it.each([false, true])('keeps delayed project hooks outside membership transactions (invalid target: %s)', async invalid => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Move' });
        const wait = () => new Promise<void>(resolve => setTimeout(resolve, 5));
        useHooks().addFilter('db.projects.upsert:filter:input', async value => { await wait(); return value; });
        useHooks().addAction('db.projects.upsert:action:after', wait);
        const { useProjectsCrud } = await import('~/composables/projects/useProjectsCrud');
        const entries = [{ id: thread.id, name: 'Move', kind: 'chat' as const },
            ...(invalid ? [{ id: 'missing', name: 'Missing', kind: 'chat' as const }] : [])];
        const pending = useProjectsCrud().updateProjectEntries('project', entries);
        if (invalid) await expect(pending).rejects.toThrow();
        else await pending;
        expect((await db.threads.get(thread.id))?.project_id ?? null).toBe(invalid ? null : 'project');
        expect((await db.projects.get('project'))?.data).toEqual(invalid ? [] : entries);
    });

    // Project discovery must see the effective prompt, including detached large
    // pastes, and reuse that user intent when continuing a persisted response.
    // Existing admission cases exercise continuations without project sources.
    it.each(['paste', 'continue', 'filtered'] as const)('retrieves project evidence for %s at provider dispatch', async (kind) => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Research', project_id: 'project' });
        await db.posts.put({ id: 'evidence', title: 'Reference', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nebulacode launch is September 2032.' }] }] }),
            meta: '', file_hashes: '[]', clock: 0, created_at: 1, updated_at: 1, deleted: false });
        await addProjectDocument(captureProjectOperation(undefined, thread.id), 'project', 'evidence');
        const owner = chat(thread.id);
        if (kind === 'filtered') useHooks().addFilter('ui.chat.message:filter:outgoing', () => 'Explain nebulacode');
        const result = await owner.sendMessage(kind === 'paste' ? '' : kind === 'filtered' ? 'Unrelated original' : 'Explain nebulacode', {
            model: 'fixture/model', ...(kind === 'paste' ? { extraTextParts: ['Explain nebulacode'] } : {}),
        });
        expect(result.status).toBe('complete');
        if (kind === 'continue' && result.status === 'complete')
            await owner.continueMessage(result.assistantMessageId, 'fixture/model');
        expect(JSON.stringify(external.bodies.at(-1)?.messages)).toContain('launch is September 2032');
    });

    it('reuses the same project prompt opening when a later question changes retrieval ranking', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Research', project_id: 'project' });
        const project = captureProjectOperation(undefined, thread.id);
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        await saveProjectSettings(project, 'project', { ...defaultProjectSettings(),
            instructions: 'Use the color index.', brief: 'Read-only evidence.' }, null);
        for (const [id, title, text, mode] of [
            ['a', 'Saffron', 'Saffron catalog badge: amber.', 'always'],
            ['z', 'Indigo', 'Indigo catalog badge: violet.', 'always'],
            ['r', 'Indigo Saffron supplement', 'Current retrieval evidence.', 'relevant'],
        ] as const) {
            await db.posts.put({ id: `doc-${id}`, title, postType: 'doc', meta: '', file_hashes: '[]',
                content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }),
                clock: 0, created_at: 1, updated_at: 1, deleted: false });
            await saveProjectSource(project, 'project', { item_id: `doc-${id}`, title, kind: 'document', mode,
                current_revision_id: '1', revisions: [{ id: '1', status: 'ready', coverage: 'full', created_at: 1 }] }, id);
        }
        const owner = chat(thread.id);
        const first = 'Explain Indigo';
        const second = 'Explain Saffron';
        expect(await owner.sendMessage(first, { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        const result = await owner.sendMessage(second, { model: 'fixture/model' });
        expect(result).toMatchObject({ status: 'complete' });
        const wire = (body: Record<string, unknown>) => (body.messages as Array<{
            role: string; content: Array<{ text: string }>;
        }>).flatMap(({ role, content }) => content.map(({ text }) => ({ role, text })));
        const [opening, followup] = external.bodies.map(wire);
        const sources = (messages: ReturnType<typeof wire>) => messages.filter(({ text }) => text.includes('catalog badge:'));
        expect(sources(followup!)).toEqual(sources(opening!));
        expect(sources(followup!).map(({ role, text }) => [role, text.split('\n').at(-1)])).toEqual([
            ['user', 'Saffron catalog badge: amber.'], ['user', 'Indigo catalog badge: violet.'],
        ]);
        const firstTurn = followup!.findIndex(({ text }) => text === first);
        expect(followup!.slice(0, firstTurn)).toEqual(expect.arrayContaining(sources(followup!)));
        expect(followup!.slice(firstTurn).map(({ text }) => text).join('\n')).toContain('Current retrieval evidence.');
        expect(followup!.at(-1)?.text).toBe(second);

        if (result.status !== 'complete') throw new Error('Second turn did not complete');
        await owner.continueMessage(result.assistantMessageId, 'fixture/model');
        expect(external.bodies).toHaveLength(3);
        const continuation = wire(external.bodies[2]!);
        expect(continuation.slice(0, continuation.findIndex(({ text }) => text === first)))
            .toEqual(expect.arrayContaining(sources(followup!)));
        expect(continuation.at(-1)).toMatchObject({ role: 'user', text: expect.stringContaining('Scripted answer') });
    });
    // Preparation hooks are another authorization boundary after registry
    // admission. Refusal must precede durable host mutations, not just delivery.
    it.each(['unchanged', 'owner', 'policy', 'registration', 'enabled', 'legacy-enabled'] as const)('refuses a host document write after %s changes during preparation', async change => {
        const db = getDb();
        await db.projects.bulkPut(['project', 'other'].map(id => ({ id, name: id, data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false })));
        const thread = await createThreadInDb(db, { title: 'Tool origin', project_id: 'project' });
        const { registerWorkspaceChatTools } = await import('~/utils/chat/workspace-chat-tools');
        const dispose = registerWorkspaceChatTools();
        const registry = useToolRegistry();
        const name = 'workspace_create_document';
        // Each case starts enabled; unload now intentionally retains the prior
        // case's explicit disabled preference. This fixture tests revocation later.
        registry.setEnabled(name, true);
        const tool = registry.getTool(name)!;
        let prepared = false;
        useHooks().addFilter('db.documents.create:filter:input', async value => {
            prepared = true;
            if (change === 'owner') await db.threads.update(thread.id, { project_id: 'other' });
            if (change === 'policy') {
                const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
                await saveProjectSettings(captureProjectOperation(undefined, thread.id), 'project',
                    { ...defaultProjectSettings(), tools: { [name]: { mode: 'disabled', resources: [] } } }, null);
            }
            if (change === 'registration') registry.unregisterTool(name);
            if (change === 'enabled' || change === 'legacy-enabled') {
                const { setKvByName } = await import('~/db/kv');
                await setKvByName('chat-tools:' + thread.id, JSON.stringify({ enabled: false, tools: {} }), db);
            }
            return value;
        });
        try {
            const result = await registry.executeTool(name, JSON.stringify({ title: 'Must not be saved', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Requested document' }] }] } }), {
                projectId: 'project', subject: null, workspaceId: workspace, threadId: thread.id, messageId: null,
                callId: 'guarded-create', requestId: 'guarded-request', abortSignal: new AbortController().signal,
            }, change === 'legacy-enabled' ? undefined : { definition: tool.definition });
            expect(prepared, JSON.stringify(result)).toBe(true);
            if (change === 'unchanged') expect(result.error, JSON.stringify(result)).toBeUndefined();
            else expect(result.error, JSON.stringify(result)).toMatch(/changed|disabled|registration|availability/);
            expect(await db.posts.where('postType').equals('doc').count()).toBe(change === 'unchanged' ? 1 : 0);
        } finally { tool.enabled.value = true; dispose(); }
    });

    // These registered host boundaries protect durable writes after preparation,
    // including old plugin callers that omit projectId. Existing native cases
    // start in a project and cannot catch ordinary-to-project transitions.
    // Failure modes: a moved owner still saves a legacy create/copy, a registry
    // omits the nullable-owner fence, or a receipt commits after revocation.
    // Real registry, hooks and Dexie writes are used; no production test seam.
    it.each(['duplicate_document', 'workspace_create_document'] as const)(
        'fences ordinary ownership during preparation of %s', async name => {
            const db = getDb();
            await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
                created_at: 1, updated_at: 1, deleted: false });
            const thread = await createThreadInDb(db, { title: 'Ordinary origin' });
            const { createDocumentInDb } = await import('~/db/documents');
            const source = await createDocumentInDb(db, { title: 'Source' });
            const { registerDocumentChatTools } = await import('~/utils/documents/document-chat-tools');
            const { registerWorkspaceChatTools } = await import('~/utils/chat/workspace-chat-tools');
            const dispose = name === 'workspace_create_document' ? registerWorkspaceChatTools() : registerDocumentChatTools();
            useHooks().addFilter('db.documents.create:filter:input', async value => {
                await moveChatToProject(captureProjectOperation(undefined, thread.id), thread.id, 'project');
                return value;
            });
            try {
                const registry = useToolRegistry();
                const args = name === 'duplicate_document' ? { documentId: source.id }
                    : { title: 'Output', content: { type: 'doc', content: [{ type: 'paragraph' }] } };
                const result = await registry.executeTool(name, JSON.stringify(args), {
                    subject: null, workspaceId: workspace, threadId: thread.id, messageId: null,
                    callId: 'ordinary-create', requestId: 'ordinary-request', abortSignal: new AbortController().signal,
                }, { definition: registry.getTool(name)!.definition });
                expect(result.error, JSON.stringify(result)).toMatch(/owning project changed/);
                expect(await db.posts.where('postType').equals('doc').count()).toBe(1);
            } finally { dispose(); }
        },
    );
    it.each(['unchanged', 'owner'] as const)('checks %s ownership before a registered read receipt commits', async change => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Receipt origin' });
        const { createDocumentInDb } = await import('~/db/documents');
        const source = await createDocumentInDb(db, { title: 'Reference', content: {
            type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Evidence' }] }],
        } });
        await db.messages.put({ id: 'receipt-message', thread_id: thread.id, role: 'assistant', index: 1,
            data: { content: 'Answer' }, clock: 0, created_at: 1, updated_at: 1, deleted: false });
        let prepared = false;
        useHooks().addFilter('db.messages.upsert:filter:input', async value => {
            prepared = true;
            if (change === 'owner') await moveChatToProject(captureProjectOperation(undefined, thread.id), thread.id, 'project');
            return value;
        });
        const { registerWorkspaceChatTools } = await import('~/utils/chat/workspace-chat-tools');
        const dispose = registerWorkspaceChatTools();
        try {
            const registry = useToolRegistry();
            const result = await registry.executeTool('workspace_read', JSON.stringify({ item: { kind: 'document', id: source.id } }), {
                projectId: null, subject: null, workspaceId: workspace, threadId: thread.id, messageId: 'receipt-message',
                callId: 'receipt-read', requestId: 'receipt-request', abortSignal: new AbortController().signal,
            }, { definition: registry.getTool('workspace_read')!.definition });
            expect(prepared, JSON.stringify(result)).toBe(true);
            if (change === 'owner') expect(result.error, JSON.stringify(result)).toMatch(/owning project changed/);
            else expect(result.error, JSON.stringify(result)).toBeUndefined();
            const data = (await db.messages.get('receipt-message'))!.data as Record<string, unknown>;
            expect(Object.keys(data).some(key => key.startsWith('or3.workspace-read'))).toBe(change === 'unchanged');
        } finally { dispose(); }
    });

    // Populated chats must inherit project policy across navigation/remount;
    // a user's explicit per-chat model choice must survive those same boundaries.
    it('retains project model inheritance and durable chat overrides after navigation and remount', async () => {
        vi.stubGlobal('process', { ...process, client: true });
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const first = await createThreadInDb(db, { title: 'First', project_id: 'project' });
        const second = await createThreadInDb(db, { title: 'Second', project_id: 'project' });
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        await saveProjectSettings(captureProjectOperation(undefined, first.id), 'project',
            { ...defaultProjectSettings(), default_model: 'fixture/project-model' }, null);
        await db.messages.put({ id: 'populated', thread_id: first.id, role: 'assistant', index: 1,
            data: { content: 'Previous answer' }, clock: 0, created_at: 1, updated_at: 1, deleted: false });
        localStorage.setItem('last_selected_model', 'fixture/model');
        const threadId = ref(first.id);
        let selection!: ReturnType<typeof useChatModelSelection>;
        const component = defineComponent({ setup() {
            selection = useChatModelSelection({ threadId: () => threadId.value, onChange() {} });
            return () => h('div', selection.selectedModel.value);
        } });
        let wrapper = mount(component);
        try {
            await vi.waitFor(() => expect(selection.selectedModel.value).toBe('fixture/project-model'));
            selection.selectedModel.value = 'fixture/explicit-model';
            selection.modelVariant.value = 'nitro';
            await vi.waitFor(() => expect(db.kv.where('name').equals('chat-model:' + first.id).count()).resolves.toBe(1));
            threadId.value = second.id;
            await vi.waitFor(() => expect(selection.selectedModel.value).toBe('fixture/project-model'));
            expect(selection.modelVariant.value).toBe('off');
            threadId.value = first.id;
            await vi.waitFor(() => expect(selection.selectedModel.value).toBe('fixture/explicit-model'));
            expect(selection.modelVariant.value).toBe('nitro');
            wrapper.unmount();
            wrapper = mount(component);
            await vi.waitFor(() => expect(selection.selectedModel.value).toBe('fixture/explicit-model'));
            expect(selection.modelVariant.value).toBe('nitro');
        } finally { wrapper.unmount(); }
    });

    it('restores a delegated model when its history arrives and preserves later user choices', async () => {
        vi.stubGlobal('process', { ...process, client: true });
        const db = getDb();
        localStorage.setItem('last_selected_model', 'fixture/default');
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0, created_at: 1, updated_at: 1, deleted: false });
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        await saveProjectSettings(captureProjectOperation(), 'project',
            { ...defaultProjectSettings(), default_model: 'fixture/default' }, null);
        const thread = await createThreadInDb(db, { title: 'Delegated', project_id: 'project' });
        let selection!: ReturnType<typeof useChatModelSelection>;
        const component = defineComponent({ setup() {
            selection = useChatModelSelection({ threadId: () => thread.id, onChange() {} });
            return () => h('div', selection.selectedModel.value);
        } });
        let wrapper = mount(component);
        try {
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/default'));
            await db.messages.put({ id: 'delegated-answer', thread_id: thread.id, role: 'assistant', index: 1,
                data: { content: 'Answer', delegated_model: 'fixture/child:nitro' }, clock: 0,
                created_at: 1, updated_at: 1, deleted: false });
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/child'));
            expect(selection.modelVariant.value).toBe('nitro');
            selection.selectedModel.value = 'fixture/explicit';
            await vi.waitFor(() => expect(db.kv.where('name').equals('chat-model:' + thread.id).count()).resolves.toBe(1));
            wrapper.unmount(); wrapper = mount(component);
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/explicit'));
            await selection.useInheritedModel();
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/default'));
            wrapper.unmount(); wrapper = mount(component);
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/default'));
        } finally { wrapper.unmount(); }
    });

    it('updates inherited models on policy changes and project moves without overwriting explicit choices', async () => {
        vi.stubGlobal('process', { ...process, client: true });
        const db = getDb();
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        for (const id of ['first-project', 'second-project']) {
            await db.projects.put({ id, name: id, data: [], clock: 0, created_at: 1, updated_at: 1, deleted: false });
            await saveProjectSettings(captureProjectOperation(), id,
                { ...defaultProjectSettings(), default_model: 'fixture/' + id }, null);
        }
        const thread = await createThreadInDb(db, { title: 'Inherited', project_id: 'first-project' });
        let selection!: ReturnType<typeof useChatModelSelection>;
        const wrapper = mount(defineComponent({ setup() {
            selection = useChatModelSelection({ threadId: () => thread.id, onChange() {} });
            return () => h('div', selection.selectedModel.value);
        } }));
        try {
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/first-project'));
            const settings = await db.posts.get('project-settings-first-project');
            await saveProjectSettings(captureProjectOperation(), 'first-project',
                { ...defaultProjectSettings(), default_model: 'fixture/revised' }, settings!.clock);
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/revised'));
            await moveChatToProject(captureProjectOperation(), thread.id, 'second-project');
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/second-project'));
            selection.selectedModel.value = 'fixture/explicit';
            selection.modelVariant.value = 'nitro';
            await vi.waitFor(async () => expect((await db.kv.where('name').equals('chat-model:' + thread.id).first())?.value)
                .toBe(JSON.stringify({ model: 'fixture/explicit', variant: 'nitro', thinking: true })));
            await moveChatToProject(captureProjectOperation(), thread.id, 'first-project');
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(wrapper.text()).toBe('fixture/explicit');
            expect(selection.modelVariant.value).toBe('nitro');
        } finally { wrapper.unmount(); }
    });

    it('can clear a durable model override and resume inheritance across remounts', async () => {
        vi.stubGlobal('process', { ...process, client: true });
        const db = getDb();
        const { defaultProjectSettings } = await import('~~/shared/projects/workspace');
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0, created_at: 1, updated_at: 1, deleted: false });
        await saveProjectSettings(captureProjectOperation(), 'project',
            { ...defaultProjectSettings(), default_model: 'fixture/inherited' }, null);
        const thread = await createThreadInDb(db, { title: 'Reset', project_id: 'project' });
        let selection!: ReturnType<typeof useChatModelSelection>;
        const component = defineComponent({ setup() {
            selection = useChatModelSelection({ threadId: () => thread.id, onChange() {} });
            return () => h('div', selection.selectedModel.value);
        } });
        let wrapper = mount(component);
        try {
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/inherited'));
            selection.selectedModel.value = 'fixture/explicit';
            await vi.waitFor(() => expect(db.kv.where('name').equals('chat-model:' + thread.id).count()).resolves.toBe(1));
            await selection.useInheritedModel();
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/inherited'));
            wrapper.unmount(); wrapper = mount(component);
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/inherited'));
            const settings = await db.posts.get('project-settings-project');
            await saveProjectSettings(captureProjectOperation(), 'project',
                { ...defaultProjectSettings(), default_model: 'fixture/revised' }, settings!.clock);
            await vi.waitFor(() => expect(wrapper.text()).toBe('fixture/revised'));
        } finally { wrapper.unmount(); }
    });

    // The full extracted text already exists as a blob; the bounded catalog
    // preview must not make facts later in that extraction undiscoverable.
    it('retrieves file evidence beyond the catalog preview at actual dispatch', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Long reference', project_id: 'project' });
        const text = 'General reference material. '.repeat(1800) + '\nNebulacode launch is September 2032.';
        const file = await createOrRefFile(new NodeBlob([text], { type: 'text/plain' }) as unknown as Blob, 'reference.txt');
        const captured = captureProjectOperation(undefined, thread.id);
        const item = await catalogWorkspaceFile(captured, file.hash, { text: {
            text: text.slice(0, 16000), coverage: 'prefix', indexed_bytes: 16000,
        } });
        await saveProjectSource(captured, 'project', {
            item_id: item.post.id, kind: 'file', title: 'Reference', mode: 'relevant',
            current_revision_id: 'extracted', revisions: [{ id: 'extracted', item_id: item.post.id,
                original_hash: file.hash, text_hash: file.hash, status: 'ready', coverage: 'full', created_at: 1 }],
        });
        const result = await chat(thread.id).sendMessage('Explain nebulacode', { model: 'fixture/model' });
        expect(result.status, JSON.stringify(result)).toBe('complete');
        expect(JSON.stringify(external.bodies.at(-1)?.messages)).toContain('launch is September 2032');
    });
    // Unselected knowledge is diagnostic inventory, not model context. Hundreds
    // of catalog entries must not prevent an otherwise small request dispatch.
    it('dispatches with a large unselected project inventory and bounded receipts', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Inventory', project_id: 'project' });
        await db.posts.bulkPut(Array.from({ length: 300 }, (_, index) => ({
            id: 'source-' + index, title: 'project', postType: PROJECT_POST_TYPES.source,
            content: JSON.stringify({ version: 1, item_id: 'deleted-item-' + index, kind: 'document',
                title: 'Reference '.repeat(50), mode: 'off', current_revision_id: 'revision-' + index,
                revisions: [{ id: 'revision-' + index, status: 'ready', coverage: 'full', created_at: 1, locations: [] }] }),
            meta: '', file_hashes: '[]', clock: 0, created_at: 1, updated_at: 1, deleted: false,
        })));
        const result = await chat(thread.id).sendMessage('Hello', { model: 'fixture/model' });
        expect(result.status, JSON.stringify(result)).toBe('complete');
        expect(external.bodies).toHaveLength(1);
        if (result.status !== 'complete') throw new Error('Expected completed turn');
        const receipt = (await db.messages.get(result.assistantMessageId))?.data as Record<string, unknown>;
        expect(new TextEncoder().encode(JSON.stringify(receipt.project_context)).length).toBeLessThan(16 * 1024);
        expect(receipt.project_context).toMatchObject({ available_source_count: 300, sources: [] });
    });
    it('does not dispatch a continuation assigned to a project during model selection', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Ordinary continuation' });
        const owner = chat(thread.id);
        const first = await owner.sendMessage('Start', { model: 'fixture/model' });
        expect(first.status).toBe('complete');
        if (first.status !== 'complete') throw new Error('Expected first response');
        external.bodies = [];
        useHooks().addFilter('ai.chat.model:filter:select', async model => {
            await moveChatToProject(captureProjectOperation(undefined, thread.id), thread.id, 'project');
            return model;
        });
        await owner.continueMessage(first.assistantMessageId, 'fixture/model');
        expect(external.bodies).toHaveLength(0);
        expect((await db.messages.get(first.assistantMessageId))?.pending).toBe(false);
    });
    it('uses the selected model reasoning policy after a model filter changes models', async () => {
        const store = useModelStore();
        const shared = { context_length: 1_000_000, top_provider: { max_completion_tokens: 4096 },
            supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' } };
        await store.addFavoriteModel({ ...shared, id: 'fixture/original', name: 'Original',
            reasoning: { supported_efforts: ['high'] } });
        await store.addFavoriteModel({ ...shared, id: 'fixture/selected', name: 'Selected',
            reasoning: { supported_efforts: ['low'] } });
        useHooks().addFilter('ai.chat.model:filter:select', async () => 'fixture/selected');
        const result = await chat().sendMessage('Use the selected model', {
            model: 'fixture/original', thinking: true, reasoningEffort: 'high',
        });
        expect(result.status, JSON.stringify(result)).toBe('complete');
        expect(external.bodies.at(-1)).toMatchObject({ model: 'fixture/selected', reasoning: { effort: 'low' } });
    });
    it.each([
        { online: false, variant: undefined, model: 'fixture/model', wireModel: 'fixture/model', search: false },
        { online: true, variant: undefined, model: 'fixture/model', wireModel: 'fixture/model', search: true },
        { online: true, variant: 'off' as const, model: 'fixture/model', wireModel: 'fixture/model', search: false },
        { online: true, variant: 'nitro' as const, model: 'fixture/model', wireModel: 'fixture/model:nitro', search: false },
        { online: false, variant: 'off' as const, model: 'fixture/model:online', wireModel: 'fixture/model', search: true },
    ])('preserves saved routing precedence in the provider request: $model / $variant / $online', async ({ online, variant, model, wireModel, search }) => {
        localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
        const result = await chat().sendMessage('Routing selection', { model, online, modelVariant: variant });
        expect(result.status, JSON.stringify(result)).toBe('complete');
        expect(external.bodies).toHaveLength(1);
        const wire = external.bodies[0]!;
        expect(wire.model).toBe(wireModel);
        const tools = Array.isArray(wire.tools) ? wire.tools : [];
        expect(tools.filter((tool: { type?: string }) => tool.type === 'openrouter:web_search')).toHaveLength(search ? 1 : 0);
    });
    it('rejects a chat assigned to a project while its outgoing filter is pending', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Ordinary' });
        const owner = chat(thread.id);
        useHooks().addFilter('ui.chat.message:filter:outgoing', async text => {
            await moveChatToProject(captureProjectOperation(undefined, thread.id), thread.id, 'project');
            return text;
        });
        expect(await owner.sendMessage('Question', { model: 'fixture/model' })).toMatchObject({ status: 'rejected' });
        expect(external.bodies).toHaveLength(0);
        expect(await db.messages.where('thread_id').equals(thread.id).count()).toBe(0);
    });
    it.each(['complete', 'stop', 'switch'] as const)('keeps incoming-filter settlement consistent with %s at the public and durable boundary', async (action) => {
        let release!: (text: string) => void; let entered!: () => void;
        const gate = new Promise<string>(resolve => { release = resolve; });
        const arrival = new Promise<void>(resolve => { entered = resolve; });
        const hooks = useHooks();
        const after: Array<{ aborted?: boolean }> = []; const complete = vi.fn();
        hooks.addFilter('ui.chat.message:filter:incoming', async () => { entered(); return gate; });
        hooks.addAction('ai.chat.send:action:after', payload => { after.push(payload); });
        hooks.addAction('ai.chat.stream:action:complete', complete);
        const owner = chat(); const db = getDb();
        const destination = action === 'switch' ? await createThreadInDb(db, { title: 'Other thread' }) : undefined;
        const run = owner.sendMessage('Synthetic cancellation', { model: 'fixture/model' });
        await arrival;
        const partial = (await db.messages.toArray()).find(row => row.role === 'assistant')!;
        expect(partial.data).toMatchObject({ content: 'Scripted answer' });
        let switching: Promise<unknown> | undefined;
        if (action === 'stop') owner.abort();
        if (destination) switching = owner.switchThread(destination.id);
        release('Filtered answer');
        const result = await run; await switching;
        expect(result.status).toBe(action === 'complete' ? 'complete' : 'aborted');
        expect(await db.messages.get(partial.id)).toMatchObject({ data: {
            content: action === 'complete' ? 'Filtered answer' : 'Scripted answer',
            generation_state: action === 'complete' ? 'complete' : 'aborted',
        } });
        expect(after).toHaveLength(1); expect(after[0]?.aborted).toBe(action !== 'complete');
        expect(complete).toHaveBeenCalledTimes(action === 'complete' ? 1 : 0);
        if (destination) expect(await db.messages.where('thread_id').equals(destination.id).count()).toBe(0);
    });
    it.runIf(Boolean(process.env.OR3_WORKFLOWS_SOURCE))('integrates the separately owned Workflows pure source with real host admission and durable commit', async () => {
        const source = process.env.OR3_WORKFLOWS_SOURCE!;
        const { registerWorkflowSendHooks } = await import(/* @vite-ignore */ source);
        const hooks = useHooks(); const lifetime = new AbortController(); const cleanups: Array<() => void> = [];
        const workflow = { id: 'source-flow', title: 'Flow', updated_at: 12, meta: {
            meta: { id: 'source-flow', version: '2.0.0', name: 'Flow' },
            nodes: [{ id: 'start', type: 'start', data: { label: 'Start' }, position: { x: 0, y: 0 } },
                { id: 'output', type: 'output', data: { label: 'Output', mode: 'combine', sources: ['start'] }, position: { x: 1, y: 0 } }],
            edges: [{ id: 'edge', source: 'start', target: 'output' }],
        } };
        const writes: string[] = []; const starts: Array<{ messageId: string; threadId: string }> = []; let workflowAvailable = false;
        const register = (action: boolean, name: string, callback: (...args: any[]) => any) => {
            const engine = hooks as any;
            engine[action ? 'addAction' : 'addFilter'](name, callback);
            return { dispose: () => engine[action ? 'removeAction' : 'removeFilter'](name, callback) };
        };
        const controller = registerWorkflowSendHooks({ pluginId: 'or3-workflows', generation: 7, signal: lifetime.signal,
            features: { has: (name: string) => name === 'chat.send.prepare-commit-v1' },
            hooks: { onFilter: (name: string, callback: (...args: any[]) => any) => register(false, name, callback),
                onAction: (name: string, callback: (...args: any[]) => any) => register(true, name, callback) },
            onCleanup: (callback: () => void) => cleanups.push(callback) }, {
            getApiKey: () => 'scripted-key', requestApiKeyLogin() {}, getWorkflowById: async () => workflow,
            getWorkflowByName: async () => { expect(await getDb().messages.count()).toBe(0); expect(writes).toEqual([]); expect(starts).toEqual([]); return workflowAvailable ? workflow : null; }, listWorkflowNames: async () => ['Flow'],
            getMessage: async (id: string) => { const row = await getDb().messages.get(id); return row && { id, threadId: row.thread_id, streamId: row.stream_id ?? '', data: row.data }; },
            upsertWorkflowMessage: async (input: { id: string; threadId: string; data: Record<string, unknown>; pending: boolean }) => {
                const saved = await getDb().messages.get(input.id);
                expect(saved).toMatchObject({ role: 'assistant', thread_id: input.threadId });
                writes.push(input.id); await getDb().messages.update(input.id, { data: input.data, pending: input.pending });
            }, markChatSendHandled() { throw new Error('Paired commit must not mark a global send handled'); },
            emitWorkflowState() {}, emitNodeComplete() {}, emitRunStart() {}, emitRunComplete() {},
            canStartBackground: () => true, getModelCatalog: () => [], loadModelCatalog: async () => [],
            startBackground: async (input: { messageId: string; threadId: string }) => { starts.push(input); return { jobId: 'scripted-workflow-job' }; },
            trackBackground() {}, abortBackground: async () => true, backgroundStatus: async () => 'missing',
            completeCaption: async () => { throw new Error('No live caption inference'); }, respondBackgroundHitl: async () => false,
            reportError(error: unknown) { throw error; }, notify() {},
        }, { slashEnabled: true, executionEnabled: true });
        try {
            await useAiSettings().set({ maxContextTokens: 1 });
            expect(await chat().sendMessage('/Flow unavailable source', { model: 'fixture/model' })).toMatchObject({ status: 'rejected', reason: 'unavailable' });
            expect(await getDb().messages.count()).toBe(0); expect(await getDb().threads.count()).toBe(0);
            expect(writes).toEqual([]); expect(starts).toEqual([]); expect(external.bodies).toEqual([]);
            // Delegated workflows prepare their own node requests; the unused
            // native model's maximum must not become an unrelated workflow quota.
            workflowAvailable = true;
            const result = await chat().sendMessage('/Flow admitted work', { model: 'fixture/model' });
            expect(result).toMatchObject({ status: 'detached' }); expect(starts).toHaveLength(1); expect(external.bodies).toEqual([]);
            expect(new Set(writes).size).toBe(1);
            const rows = await getDb().messages.toArray(); expect(rows).toHaveLength(2);
            expect(rows.find((row) => row.id === starts[0]!.messageId)).toMatchObject({ role: 'assistant',
                data: { type: 'workflow-execution', workflowId: 'source-flow', background_job_id: 'scripted-workflow-job' } });
        } finally { lifetime.abort(); cleanups.forEach((cleanup) => cleanup()); await controller.dispose(); }
    });
    it('shows the saved stopped reply after switching away and back before it settles', async () => {
        const [thread, other] = await Promise.all(['Here', 'Other'].map(title => createThreadInDb(getDb(), { title })));
        const fallback = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (url, init) => url !== '/api/openrouter/stream' && !String(url).endsWith('/chat/completions')
            ? fallback(url, init) : new Response(new ReadableStream({ start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n\n'));
                init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
            } }), { headers: { 'Content-Type': 'text/event-stream' } }));
        const owner = chat(thread!.id);
        const sending = owner.sendMessage('Question', { model: 'fixture/model' });
        await vi.waitFor(() => expect(owner.streamState.text).toBe('Partial answer'), { timeout: 5000 });
        await Promise.all([owner.switchThread(other!.id), owner.switchThread(thread!.id)]);
        expect(await sending).toMatchObject({ status: 'aborted' });
        expect(owner.threadId.value).toBe(thread!.id);
        expect(owner.tailAssistant.value).toBeNull();
        expect(owner.messages.value).toMatchObject([{ role: 'user' }, { text: 'Partial answer', pending: false, error: 'stopped' }]);
    });

    it('saves the full reply this page still holds when its lease expires', async () => {
        const db = getDb();
        const [thread, other] = await Promise.all(['Here', 'Other'].map(title => createThreadInDb(db, { title })));
        const transaction = db.transaction.bind(db) as (...args: unknown[]) => unknown;
        let full = true;
        const writes = vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => full && external.bodies.length && args[0] === 'rw'
            ? Promise.reject(new Dexie.QuotaExceededError('Synthetic full storage')) : transaction(...args)) as never);
        const now = Date.now.bind(Date);
        const clock = vi.spyOn(Date, 'now');
        try {
            const owner = chat(thread!.id);
            expect(await owner.sendMessage('Question', { model: 'fixture/model' })).toMatchObject({ status: 'failed' });
            full = false;
            clock.mockImplementation(() => now() + 31_000);
            await owner.switchThread(other!.id);
            await owner.switchThread(thread!.id);
            const saved = (await db.messages.where('thread_id').equals(thread!.id).toArray()).find(row => row.role === 'assistant');
            expect(saved).toMatchObject({ pending: false, data: { content: 'Scripted answer' } });
            expect(owner.messages.value.at(-1)).toMatchObject({ text: 'Scripted answer', pending: false });
            expect(external.bodies).toHaveLength(1);
        } finally { clock.mockRestore(); writes.mockRestore(); }
    });

    it('retains saved image identity and exact hydrated bytes through initial denial, reload and same-ID recovery', async () => {
        // jsdom's Blob lacks arrayBuffer and does not survive native structuredClone.
        // The embedded PNG is one pixel. Supply the browser decode and reader events.
        stubImageDecoder({ width: 1, height: 1 });
        vi.stubGlobal('FileReader', class {
            result = ''; onload?: () => void; onerror?: () => void;
            readAsDataURL(blob: Blob) { void blob.arrayBuffer().then((buffer) => {
                this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`; this.onload?.();
            }, () => this.onerror?.()); }
        });
        const blob = new NodeBlob([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF1sAAAAASUVORK5CYII='), (byte) => byte.charCodeAt(0))], { type: 'image/png' });
        const { hash } = await createOrRefFile(blob as unknown as Blob, 'fixture.png');
        await useAiSettings().set({ maxContextTokens: 1 });
        const owner = chat();
        expect(await owner.sendMessage('Retain attachment', { model: 'fixture/model', file_hashes: [hash] })).toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await getDb().messages.count()).toBe(0); expect(await getDb().file_meta.get(hash)).toMatchObject({ width: 1, height: 1 }); expect(external.bodies).toEqual([]);
        await useAiSettings().set({ maxContextTokens: null });
        const normalTransport = vi.mocked(fetch).getMockImplementation()!;
        let denied = false;
        vi.mocked(fetch).mockImplementation(async (_url, init) => {
            if (_url === '/api/openrouter/title' || denied) return normalTransport(_url, init);
            denied = true;
            external.bodies.push(JSON.parse(init!.body as string));
            return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
        });
        expect(await owner.sendMessage('Retain attachment', { model: 'fixture/model', file_hashes: [hash] })).toMatchObject({ status: 'failed', reason: 'context_full' });
        const checkpoint = (await getDb().chat_request_recoveries.toArray())[0]!;
        expect(JSON.parse((await getDb().messages.get(checkpoint.user_message_id))!.file_hashes!)).toEqual([hash]);
        scope!.stop(); scope = undefined;
        expect(await chat(checkpoint.thread_id).retryMessage(checkpoint.assistant_message_id, 'fixture/model')).toMatchObject({ status: 'complete',
            userMessageId: checkpoint.user_message_id, assistantMessageId: checkpoint.assistant_message_id });
        expect(external.bodies).toHaveLength(2); expect(external.bodies[1]!.messages).toEqual(external.bodies[0]!.messages);
        expect(JSON.stringify(external.bodies[1]!.messages)).toContain('data:image/png;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64'));
        expect(await getDb().messages.count()).toBe(2);
    });
    it('retains a compacted reference ancestor in native retry and restores it after rejected retry', async () => {
        const db = getDb(); const source = await createThreadInDb(db, { title: 'Original' });
        for (const [index, role] of ['user', 'assistant', 'user', 'assistant'].entries()) await db.messages.add({
            id: `source-${index}`, thread_id: source.id, role, index, created_at: 1, updated_at: 1, clock: 1,
            deleted: false, pending: false, data: { content: `Original source turn ${index} `.repeat(100) } });
        const capture = await captureCompaction({ sourceThreadId: source.id, anchorMessageId: 'source-3', model: 'fixture/model' });
        const summary = await validateCompactionSummary(capture, JSON.stringify({
            summary_markdown: '## Objective\nRetain inherited summary.\n## Important Details\nKeep ancestral decisions.\n## Work State\nReady.\n## Next Move\nRetry safely.\n## Relevant Files\nNone.',
            landmarks: [{ message_id: 'source-3', kind: 'decision', summary: 'Original source decision' }] }),
            { targetTokens: 4096, countText: async (text) => Math.ceil(text.length / 4) });
        const parent = await createCompactedFork({ capture, summary });
        await db.messages.add({ id: 'parent-followup', thread_id: parent.thread.id, role: 'user', index: 1,
            created_at: 2, updated_at: 2, clock: 1, deleted: false, pending: false, data: { content: 'Inherited later parent decision' } });
        const child = await forkThread({ sourceThreadId: parent.thread.id, anchorMessageId: 'parent-followup', mode: 'reference' });
        const owner = chat(child.thread.id);
        const first = await owner.sendMessage('Local descendant question', { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Reference fixture send failed');
        expect(await owner.retryMessage(first.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'complete' });
        const sent = JSON.stringify(external.bodies.at(-1)?.messages);
        expect(sent).toContain('Retain inherited summary.'); expect(sent).toContain('Inherited later parent decision');
        expect(sent).not.toContain('Original source turn');
        const latest = (await db.messages.where('thread_id').equals(child.thread.id).toArray()).findLast((row) => row.role === 'assistant' && !(row.data as Record<string, unknown>)?.superseded_by)!;
        await owner.continueMessage(latest.id, 'fixture/model');
        expect(JSON.stringify(external.bodies.at(-1)?.messages)).toContain('Retain inherited summary.');
        expect(JSON.stringify(external.bodies.at(-1)?.messages)).toContain('Inherited later parent decision');
        expect(JSON.stringify(external.bodies.at(-1)?.messages)).not.toContain('Original source turn');
        const before = await db.messages.toArray(); const calls = external.bodies.length;
        await useAiSettings().set({ maxContextTokens: 1 });
        expect(await owner.retryMessage(latest.id, 'fixture/model')).toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await db.messages.toArray()).toEqual(before); expect(external.bodies).toHaveLength(calls);
        expect(JSON.stringify(owner.messages.value)).toContain('Retain inherited summary.');
        expect(JSON.stringify(owner.messages.value)).toContain('Inherited later parent decision');
        await useAiSettings().set({ maxContextTokens: null }); external.bodies = []; external.toolCall = true;
        const tool = vi.fn(() => 'An accepted canonical tool result');
        const registration = useToolRegistry().registerTool({ type: 'function', function: { name: 'fixture_context_output', description: 'Read scoped evidence', parameters: { type: 'object', properties: {} } } }, tool, { runtime: 'client' });
        try {
            expect(await owner.sendMessage('Use the inherited evidence', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
            expect(tool).toHaveBeenCalledOnce(); expect(external.bodies).toHaveLength(2);
            const loopBody = external.bodies[1]!;
            expect(JSON.stringify(loopBody.messages)).toContain('Retain inherited summary.'); expect(JSON.stringify(loopBody.messages)).toContain('Inherited later parent decision');
            expect((loopBody.messages as Array<{ role: string }>).some(row => row.role === 'tool')).toBe(true); expect(JSON.stringify(loopBody.messages)).not.toContain('Original source turn');
        } finally { registration.dispose(); }
        scope?.stop(); external.toolCall = false; external.background = true; external.bodies = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            return Response.json({ code: 'context_full', error: 'Scripted background refusal before job', retryable: false }, { status: 400 });
        }));
        const backgroundOwner = chat(child.thread.id);
        const backgroundResult = await backgroundOwner.sendMessage('Background inherited evidence', { model: 'fixture/model' });
        if (backgroundResult.status !== 'failed' || !backgroundResult.assistantMessageId) throw new Error('Expected scripted background refusal');
        expect(await backgroundOwner.retryMessage(backgroundResult.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'failed', reason: 'context_full' });
        await backgroundOwner.continueMessage(latest.id, 'fixture/model');
        expect(external.bodies).toHaveLength(3);
        for (const body of external.bodies) {
            expect(body._background).toBe(true); expect(JSON.stringify(body.messages)).toContain('Retain inherited summary.');
            expect(JSON.stringify(body.messages)).toContain('Inherited later parent decision'); expect(JSON.stringify(body.messages)).not.toContain('Original source turn');
        }
    });
    it.each([{ ready: true, bridge: true, runtime: 'hybrid', background: true },
        { ready: false, bridge: true, runtime: 'client', background: true },
        { ready: false, bridge: false, runtime: 'client', background: false }])('freezes actual native history placement for %j', async scenario => {
        external.background = true; const db = getDb(); const source = await createThreadInDb(db, { title: 'History placement' });
        for (const [index, role] of ['user', 'assistant', 'user', 'assistant'].entries()) await db.messages.add({
            id: 'placement-source-' + index, thread_id: source.id, role, index, created_at: 1, updated_at: 1, clock: 1,
            deleted: false, pending: false, data: { content: ('Placement source ' + index).repeat(100) } });
        const capture = await captureCompaction({ sourceThreadId: source.id, anchorMessageId: 'placement-source-3', model: 'fixture/model' });
        const summary = await validateCompactionSummary(capture, JSON.stringify({ summary_markdown: '## Objective\nRead history.\n## Important Details\nKeep scope.\n## Work State\nReady.\n## Next Move\nAnswer.\n## Relevant Files\nNone.', landmarks: [{ message_id: 'placement-source-3', kind: 'decision', summary: 'Read source' }] }),
            { targetTokens: 4096, countText: async text => Math.ceil(text.length / 4) });
        const child = await createCompactedFork({ capture, summary }); const dispose = registerHistoryTools();
        try {
            await vi.waitFor(() => expect(useToolRegistry().getEnabledDefinitions({ workspaceId: workspace, threadId: child.thread.id }).map(tool => tool.function.name)).toContain('get_message'));
            const readiness = vi.fn(async (url: string, options: { query: { thread_id: string } }) => {
                expect(url).toBe('/api/chat/history-readiness'); expect(options.query.thread_id).toBe(child.thread.id); return { ready: scenario.ready };
            });
            vi.stubGlobal('$fetch', (url: string, options: { query: { thread_id: string } }) =>
                url === '/api/chat/limits' ? Promise.resolve({ toolIterations: 10, generatedImages: 6 }) : readiness(url, options));
            let bridgeChecks = 0;
            vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
                if (url === '/api/openrouter/models') return scriptedCloudCatalog();
                if (url === '/api/openai/models') return Response.json([]);
                if (url === '/api/jobs/client-tool/capability') { bridgeChecks++; return Response.json({ available: scenario.bridge }); }
                external.bodies.push(JSON.parse(init?.body as string));
                return scenario.background ? Response.json({ code: 'context_full', error: 'Scripted refusal before job', retryable: false }, { status: 400 })
                    : new Response('data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
            }));
            const result = await chat(child.thread.id).sendMessage('Retrieve original evidence', { model: 'fixture/model' });
            expect(result.status, JSON.stringify(result)).toBe(scenario.background ? 'failed' : 'complete'); expect(readiness).toHaveBeenCalledTimes(1);
            expect(bridgeChecks).toBe(scenario.ready ? 0 : 1); expect(external.bodies).toHaveLength(1);
            const body = external.bodies[0]!; expect(Boolean(body._background)).toBe(scenario.background);
            expect((body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name)).toEqual(['get_message', 'search_parent']);
            if (scenario.background) expect(body._toolRuntime).toEqual({ get_message: scenario.runtime, search_parent: scenario.runtime });
            expect(JSON.stringify(body.messages)).toContain('Read history.'); expect(JSON.stringify(body.messages)).not.toContain('Placement source');
        } finally { dispose(); }
    });
    it.each(['durable', 'durable-model-search', 'modified-model-search', 'old-server-model-search', 'builtin-mentions-unchanged', 'builtin-mentions-changed', 'builtin-mentions-throws', 'builtin-and-plugin-filter', 'durable-browser-tool', 'supported', 'old-server', 'browser-hook', 'late-once-action', 'late-once-filter'] as const)(
        'sends selected delegation defaults without historical system content (%s)', async scenario => {
            external.background = true;
            await useAiSettings().set({ masterSystemPrompt: 'Selected instruction' });
            const db = getDb();
            const thread = await createThreadInDb(db, { title: 'Delegation defaults' });
            await db.messages.add({ id: 'historical-system', thread_id: thread.id, role: 'system', index: 0,
                created_at: 1, updated_at: 1, clock: 1, deleted: false, pending: false,
                data: { content: 'Private historical summary' } });
            const { delegationDefinition, modelSearchDefinition } = await import('~/utils/chat/delegation-tool');
            const registration = useToolRegistry().registerTool(delegationDefinition, () => 'unused', { runtime: 'client' });
            const modelSearch = scenario === 'durable-model-search' || scenario === 'modified-model-search' || scenario === 'old-server-model-search'
                ? useToolRegistry().registerTool(scenario === 'modified-model-search' ? { ...modelSearchDefinition,
                    function: { ...modelSearchDefinition.function, description: 'Different search' } } : modelSearchDefinition,
                () => 'unused', { runtime: 'client' }) : undefined;
            const isBuiltin = scenario === 'builtin-mentions-unchanged' || scenario === 'builtin-mentions-changed' || scenario === 'builtin-mentions-throws' || scenario === 'builtin-and-plugin-filter';
            const { registerBuiltinMentionFilter } = await import('~/utils/chat/mention-filter-identity');
            const removeBuiltin = isBuiltin ? registerBuiltinMentionFilter(useHooks(), payload => {
                if (scenario === 'builtin-mentions-throws') throw new Error('Mention preparation failed');
                if (scenario !== 'builtin-mentions-changed' || Array.isArray(payload)) return payload;
                return { messages: [...payload.messages, { role: 'system', content: [{ type: 'text', text: 'Mention context' }] }] };
            }) : undefined;
            if (scenario === 'builtin-and-plugin-filter') useHooks().addFilter('ai.chat.messages:filter:before_send', value => value);
            const browserTool = scenario === 'durable-browser-tool' ? useToolRegistry().registerTool({ type: 'function',
                function: { name: 'fixture_browser_tool', description: 'Browser tool', parameters: { type: 'object', properties: {} } } },
            () => 'unused', { runtime: 'client' }) : undefined;
            if (scenario === 'browser-hook') useHooks().addFilter('ai.chat.send:filter:prepare', value => value);
            let capabilityRequests = 0;
            const lateAction = vi.fn();
            const lateFilter = vi.fn((value: import('~/core/hooks/hook-types').InferHookParams<'ai.chat.messages:filter:before_send'>[0]) => {
                useHooks().removeFilter('ai.chat.messages:filter:before_send', lateFilter);
                return value;
            });
            if (scenario === 'late-once-filter') useHooks().onceAction('db.messages.append:action:after', () => {
                useHooks().addFilter('ai.chat.messages:filter:before_send', lateFilter);
            });
            vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
                if (url === '/api/openrouter/models') return scriptedCloudCatalog();
                if (url === '/api/openai/models') return Response.json([]);
                if (url === '/api/openrouter/title') return Response.json({ title: 'Delegation defaults' });
                if (url === '/api/jobs/client-tool/capability') {
                    capabilityRequests++;
                    if (scenario === 'late-once-action') useHooks().onceAction('ai.chat.send:action:before', lateAction);
                    return Response.json({ available: true, ...(scenario === 'old-server' || scenario === 'old-server-model-search' ? {} : { delegationDefaultsCaptureVersion: 1 }),
                        ...(scenario === 'durable' || scenario === 'durable-model-search' || scenario === 'modified-model-search' || isBuiltin || scenario === 'durable-browser-tool' || scenario === 'browser-hook' ? { durableDelegationVersion: 1 } : {}),
                        ...(scenario === 'durable-model-search' || scenario === 'modified-model-search' ? { serverModelSearchVersion: 1 } : {}) });
                }
                external.bodies.push(JSON.parse(init?.body as string));
                return Response.json({ code: 'context_full', error: 'Scripted refusal before job', retryable: false }, { status: 400 });
            }));
            try {
                const result = await chat(thread.id).sendMessage('Research this task', { model: 'fixture/model' });
                expect(result.status, JSON.stringify(result)).toBe('failed');
                expect(capabilityRequests).toBe(1);
                if (scenario === 'late-once-action') expect(lateAction).toHaveBeenCalledOnce();
                if (scenario === 'late-once-filter') expect(lateFilter).toHaveBeenCalledOnce();
                const body = external.bodies[0]!;
                expect(JSON.stringify(body.messages)).toContain('Private historical summary');
                if (scenario === 'supported' || scenario === 'durable' || scenario === 'durable-model-search' || scenario === 'modified-model-search' || scenario === 'builtin-mentions-unchanged' || scenario === 'durable-browser-tool') {
                    expect(body._delegationDefaults).toEqual({ version: 1, instructions: [
                        { role: 'system', content: [{ type: 'text', text: 'Selected instruction' }] },
                    ] });
                    expect(JSON.stringify(body._delegationDefaults)).not.toContain('Private historical summary');
                } else expect(body).not.toHaveProperty('_delegationDefaults');
                if (scenario === 'durable' || scenario === 'durable-model-search' || scenario === 'builtin-mentions-unchanged') {
                    expect(body._durableDelegation).toBe(1);
                    if (scenario === 'durable-model-search') expect(body._toolRuntime).toMatchObject({ search_models: 'hybrid' });
                } else {
                    expect(body).not.toHaveProperty('_durableDelegation');
                    if (scenario === 'old-server-model-search' || scenario === 'modified-model-search') expect(body._toolRuntime).toMatchObject({ search_models: 'client' });
                }
                expect(external.notices).not.toContainEqual(expect.objectContaining({ title: 'Keep this page open for delegated chats' }));
            } finally { removeBuiltin?.(); modelSearch?.dispose(); browserTool?.dispose(); registration.dispose(); }
        });
    it.each(['supported', 'durable', 'durable-downgrade', 'server-downgrade', 'browser-hook'] as const)(
        'preserves only eligible delegation defaults across initial request recovery (%s)', async scenario => {
            external.background = true;
            await useAiSettings().set({ masterSystemPrompt: 'Selected instruction' });
            const db = getDb();
            const thread = await createThreadInDb(db, { title: 'Recover delegation defaults' });
            await db.messages.add({ id: 'historical-system', thread_id: thread.id, role: 'system', index: 0,
                created_at: 1, updated_at: 1, clock: 1, deleted: false, pending: false,
                data: { content: 'Private historical summary' } });
            const { delegationDefinition } = await import('~/utils/chat/delegation-tool');
            const registration = useToolRegistry().registerTool(delegationDefinition, () => 'unused', { runtime: 'client' });
            if (scenario === 'browser-hook') useHooks().addFilter('ai.chat.send:filter:prepare', value => value);
            let capabilityRequests = 0;
            vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
                if (url === '/api/openrouter/models') return scriptedCloudCatalog();
                if (url === '/api/openai/models') return Response.json([]);
                if (url === '/api/openrouter/title') return Response.json({ title: 'Recover delegation defaults' });
                if (url === '/api/jobs/client-tool/capability') {
                    capabilityRequests++;
                    return Response.json({ available: true, ...(scenario === 'server-downgrade' && capabilityRequests > 1
                        ? {} : { delegationDefaultsCaptureVersion: 1 }),
                        ...(scenario === 'durable' || scenario === 'durable-downgrade' && capabilityRequests === 1 ? { durableDelegationVersion: 1 } : {}) });
                }
                external.bodies.push(JSON.parse(init?.body as string));
                return Response.json({ code: 'context_full', error: 'Scripted refusal before job', retryable: false }, { status: 400 });
            }));
            try {
                const first = await chat(thread.id).sendMessage('Research this task', { model: 'fixture/model' });
                expect(first).toMatchObject({ status: 'failed', reason: 'context_full' });
                const checkpoint = await db.chat_request_recoveries.get(thread.id);
                expect(checkpoint).toBeTruthy();
                scope?.stop();
                const second = await chat(thread.id).retryMessage(checkpoint!.assistant_message_id, 'fixture/model');
                expect(second).toMatchObject({ status: 'failed', reason: 'context_full' });
                expect(capabilityRequests).toBe(2);
                expect(external.bodies).toHaveLength(2);
                if (scenario === 'supported' || scenario === 'durable' || scenario === 'durable-downgrade') {
                    expect(external.bodies[0]?._delegationDefaults).toEqual({ version: 1, instructions: [
                        { role: 'system', content: [{ type: 'text', text: 'Selected instruction' }] },
                    ] });
                    expect(external.bodies[1]?._delegationDefaults).toEqual(external.bodies[0]?._delegationDefaults);
                    expect(JSON.stringify(external.bodies[1]?._delegationDefaults)).not.toContain('Private historical summary');
                } else expect(external.bodies[1]).not.toHaveProperty('_delegationDefaults');
                if (scenario === 'durable' || scenario === 'durable-downgrade') expect(external.bodies[0]?._durableDelegation).toBe(1);
                if (scenario === 'durable') expect(external.bodies[1]?._durableDelegation).toBe(1);
                else expect(external.bodies[1]).not.toHaveProperty('_durableDelegation');
                if (scenario === 'browser-hook') expect(external.bodies[0]).not.toHaveProperty('_delegationDefaults');
            } finally { registration.dispose(); }
        });
    it('recovers an initial background server context rejection after reload with the same durable IDs', async () => {
        external.background = true;
        const final = vi.fn((request) => request); useHooks().addFilter('ai.chat.messages:filter:before_send', final);
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            return Response.json({ code: 'context_full', error: 'Independent server capacity rejected this request', retryable: false }, { status: 400 });
        }));
        const owner = chat(); const rejected = await owner.sendMessage('Preserve background draft and attachments', { model: 'fixture/model' });
        expect(external.bodies[0]?._background).toBe(true);
        expect(rejected).toMatchObject({ status: 'failed', reason: 'context_full' });
        const threadId = owner.threadId.value!; const checkpoint = await getDb().chat_request_recoveries.get(threadId);
        expect(checkpoint).toBeTruthy(); expect(await getDb().messages.get(checkpoint!.assistant_message_id)).toMatchObject({ error: 'context_full' });
        const before = await getDb().messages.toArray(); scope?.stop(); external.background = false;
        await useModelStore().addFavoriteModel({ id: 'fixture/large-model', name: 'Larger scripted model', context_length: 2_000_000,
            top_provider: { max_completion_tokens: 4096 }, supported_parameters: ['tools'],
            architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } });
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            return new Response('data: {"choices":[{"delta":{"content":"Recovered background request"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        }));
        const recovered = await chat(threadId).retryMessage(checkpoint!.assistant_message_id, 'fixture/large-model');
        expect(recovered).toMatchObject({ status: 'complete', userMessageId: checkpoint!.user_message_id, assistantMessageId: checkpoint!.assistant_message_id });
        expect((await getDb().messages.toArray()).map((row) => row.id)).toEqual(before.map((row) => row.id));
        expect(final).toHaveBeenCalledOnce(); expect(external.bodies).toHaveLength(2);
        expect(external.bodies[1]?.model).toBe('fixture/large-model');
        expect(external.bodies[1]?.messages).toEqual(external.bodies[0]?.messages);
        expect(await getDb().chat_request_recoveries.count()).toBe(0);
    });
    // Existing recovery tests have no filtered project query. A real provider
    // rejection must recover its same IDs/body without rerunning outgoing hooks;
    // using the raw draft instead changes source selection and falsely refuses.
    it('recovers filtered project evidence with the admitted query and original durable IDs', async () => {
        const db = getDb();
        await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 0,
            created_at: 1, updated_at: 1, deleted: false });
        const thread = await createThreadInDb(db, { title: 'Recovery', project_id: 'project' });
        await db.posts.put({ id: 'recovery-evidence', title: 'Reference', postType: 'doc',
            content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nebulacode launches September 2032.' }] }] }),
            meta: '', file_hashes: '[]', clock: 0, created_at: 1, updated_at: 1, deleted: false });
        await addProjectDocument(captureProjectOperation(undefined, thread.id), 'project', 'recovery-evidence');
        const outgoing = vi.fn(() => 'Explain nebulacode');
        useHooks().addFilter('ui.chat.message:filter:outgoing', outgoing);
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            if (external.bodies.length === 1) return Response.json({ error: {
                code: 'context_length_exceeded', message: 'Scripted initial refusal',
            } }, { status: 400 });
            return new Response('data: {"choices":[{"delta":{"content":"Recovered"}}]}\n\ndata: [DONE]\n\n',
                { headers: { 'Content-Type': 'text/event-stream' } });
        }));
        const owner = chat(thread.id);
        expect(await owner.sendMessage('Unrelated original draft', { model: 'fixture/model' }))
            .toMatchObject({ status: 'failed', reason: 'context_full' });
        const checkpoint = (await db.chat_request_recoveries.get(thread.id))!;
        expect(checkpoint).toBeTruthy();
        const rows = await db.messages.toArray();
        scope?.stop();
        const recovered = await chat(thread.id).retryMessage(checkpoint.assistant_message_id, 'fixture/model');
        expect(recovered, JSON.stringify(recovered)).toMatchObject({ status: 'complete', userMessageId: checkpoint.user_message_id,
            assistantMessageId: checkpoint.assistant_message_id });
        expect((await db.messages.toArray()).map(row => row.id)).toEqual(rows.map(row => row.id));
        expect(external.bodies[1]?.messages).toEqual(external.bodies[0]?.messages);
        expect(JSON.stringify(external.bodies[1]?.messages)).toContain('September 2032');
        expect(outgoing).toHaveBeenCalledOnce();
        expect(await db.chat_request_recoveries.count()).toBe(0);
    });

    async function rejectedAttempt() {
        const owner = chat(); const filters = vi.fn((request) => request);
        useHooks().addFilter('ai.chat.messages:filter:before_send', filters);
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            return Response.json({ error: { code: 'context_length_exceeded', message: 'Scripted initial refusal' } }, { status: 400 });
        }));
        const result = await owner.sendMessage('Saved initial request', { model: 'fixture/model' });
        if (result.status !== 'failed') throw new Error('Initial refusal fixture failed');
        const checkpoint = await getDb().chat_request_recoveries.get(owner.threadId.value!);
        if (!checkpoint) throw new Error('Initial refusal did not retain its checkpoint');
        return { owner, checkpoint, filters };
    }
    it('does not repeat final filters or write rows when the saved recovery version is unsupported', async () => {
        const { owner, checkpoint, filters } = await rejectedAttempt();
        // A durable row may be written by a newer client. This deliberately
        // violates the current compile-time version while using real storage.
        await getDb().chat_request_recoveries.put({ ...checkpoint, version: 2 as 1 });
        const before = await getDb().messages.toArray(); const requests = external.bodies.length;
        expect(await owner.retryMessage(checkpoint.assistant_message_id, 'fixture/model'))
            .toMatchObject({ status: 'rejected', reason: 'unavailable' });
        expect(await getDb().messages.toArray()).toEqual(before);
        expect(external.bodies).toHaveLength(requests); expect(filters).toHaveBeenCalledOnce();
    });
    it('refuses a saved recovery after the source or tool selection changes', async () => {
        const { owner, checkpoint, filters } = await rejectedAttempt();
        const db = getDb(); const before = await db.messages.toArray();
        await db.messages.update(checkpoint.user_message_id, { clock: 2 });
        expect(await owner.retryMessage(checkpoint.assistant_message_id, 'fixture/model')).toMatchObject({ status: 'failed', reason: 'unavailable' });
        await db.messages.put(before.find((row) => row.id === checkpoint.user_message_id)!);
        useToolRegistry().registerTool({ type: 'function', function: { name: 'fixture_context_output', description: 'Changed tool selection',
            parameters: { type: 'object', properties: {}, required: [] } } }, () => 'Never execute', { enabled: true });
        expect(await owner.retryMessage(checkpoint.assistant_message_id, 'fixture/model')).toMatchObject({ status: 'failed', reason: 'unavailable' });
        expect(await db.messages.toArray()).toEqual(before); expect(external.bodies).toHaveLength(1); expect(filters).toHaveBeenCalledOnce();
    });
    it('settles a checkpoint storage failure before any provider request', async () => {
        const db = getDb(); const put = vi.spyOn(db.chat_request_recoveries, 'put')
            .mockRejectedValueOnce(new DOMException('Scripted storage exhaustion', 'QuotaExceededError'));
        try {
            expect(await chat().sendMessage('Keep this draft', { model: 'fixture/model' })).toMatchObject({ status: 'failed' });
            expect(external.bodies).toEqual([]); expect(await db.chat_request_recoveries.count()).toBe(0);
            const rows = await db.messages.toArray(); expect(rows.filter((row) => row.role === 'user')).toHaveLength(1);
            expect(rows.filter((row) => row.role === 'assistant' && row.pending)).toEqual([]);
        } finally { put.mockRestore(); }
    });
    it('reports provider context overflow as context_full while retaining the full durable turn and never replaying it', async () => {
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            if (_url === '/api/openrouter/models') return scriptedCloudCatalog();
            if (_url === '/api/openai/models') return Response.json([]);
            if (_url === '/api/openrouter/title') return Response.json({ title: 'Scripted Conversation Title' });
            external.bodies.push(JSON.parse(init?.body as string));
            return new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'private upstream' } }),
                { status: 400, headers: { 'Content-Type': 'application/json' } });
        });
        vi.stubGlobal('fetch', fetchMock);
        const text = 'Preserve the complete user request.';
        expect(await chat().sendMessage(text, { model: 'fixture/model' }))
            .toMatchObject({ status: 'failed', reason: 'context_full' });
        expect(fetchMock.mock.calls.filter(([url]) => url !== '/api/openrouter/title')).toHaveLength(1);
        const rows = await getDb().messages.toArray();
        expect(rows.filter((row) => row.role === 'user')).toHaveLength(1);
        expect(rows.find((row) => row.role === 'user')?.data).toMatchObject({ content: text });
        expect(external.bodies[0]?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user' })]));
    });
    it('rejects an over-budget new conversation before any thread/user/assistant write or inference', async () => {
        await useAiSettings().set({ maxContextTokens: 32 });
        const owner = chat();
        const before = { threads: await getDb().threads.toArray(), messages: await getDb().messages.toArray() };
        const text = 'Keep all selected context. '.repeat(40);
        const result = await owner.sendMessage(text, { model: 'fixture/model', files: [], file_hashes: [] });
        expect(result).toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await getDb().threads.toArray()).toEqual(before.threads);
        expect(await getDb().messages.toArray()).toEqual(before.messages);
        expect(owner.threadId.value).toBeUndefined(); expect(external.bodies).toEqual([]);
    });
    it('keeps unknown capacity recoverable rather than creating durable rows with an 8k fallback', async () => {
        external.capacity = 0;
        const owner = chat();
        expect(await owner.sendMessage('Keep this draft', { model: 'fixture/model', files: [], file_hashes: [] }))
            .toMatchObject({ status: 'rejected', reason: 'model_metadata_unavailable' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('counts the pure prepared payload before writes, and never sends trimmed input', async () => {
        await useAiSettings().set({ maxContextTokens: 200 });
        useHooks().addFilter('ai.chat.send:filter:prepare', (payload) => ({ ...payload,
            messages: [...payload.messages, { role: 'system', content: 'Selected context '.repeat(100) }] }));
        expect(await chat().sendMessage('Draft', { model: 'fixture/model' }))
            .toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('keeps the legacy final filter once-only after real assistant IDs exist', async () => {
        let assistantId: string | undefined;
        useHooks().addAction('ai.chat.send:action:before', (payload) => { assistantId = payload.assistant?.id; });
        const final = vi.fn(async (payload) => {
            expect(assistantId).toBeTruthy(); expect(await getDb().messages.get(assistantId!)).toBeTruthy();
            return { messages: [...payload.messages, { role: 'system', content: 'Legacy final context' }] };
        });
        useHooks().addFilter('ai.chat.messages:filter:before_send', final);
        expect(await chat().sendMessage('Ordinary request', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        expect(final).toHaveBeenCalledTimes(1);
        expect(external.bodies[0]?.messages).toContainEqual({ role: 'system', content: 'Legacy final context' });
    });
    it('rejects a requested reply allowance outside the actual remaining total window before writes', async () => {
        external.capacity = 300;
        expect(await chat().sendMessage('Full context '.repeat(80), { model: 'fixture/model', maxCompletionTokens: 150 }))
            .toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('cancels held pure preparation before any durable turn or native inference', async () => {
        let release!: () => void; let entered!: () => void;
        const holding = new Promise<void>((resolve) => { release = resolve; });
        const reached = new Promise<void>((resolve) => { entered = resolve; });
        useHooks().addFilter('ai.chat.send:filter:prepare', async (payload) => { entered(); await holding; return payload; });
        const owner = chat(); const sending = owner.sendMessage('Retain draft', { model: 'fixture/model' });
        await reached; await owner.abort(); release();
        expect(await sending).toMatchObject({ status: 'aborted' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('cancels an ordinary first send during thread preparation without leaving a conversation', async () => {
        const owner = chat();
        const entered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        useHooks().addAction('db.threads.create:action:before', async () => {
            entered.resolve();
            await gate.promise;
        });
        const sending = owner.sendMessage('Cancel during thread creation', { model: 'fixture/model' });
        await entered.promise;
        const aborting = owner.abort();
        gate.resolve();
        await aborting;
        expect(await sending).toMatchObject({ status: 'aborted' });
        expect(await getDb().threads.count()).toBe(0);
        expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });

    it('reports cancellation during model readiness as aborted and leaves the full draft uncommitted', async () => {
        let release!: () => void; let entered!: () => void;
        external.catalogGate = new Promise<void>((resolve) => { release = resolve; });
        const reached = new Promise<void>((resolve) => { entered = resolve; }); external.catalogEntered = entered;
        const owner = chat(); const sending = owner.sendMessage('Draft awaiting models', { model: 'fixture/model' });
        await reached; await owner.abort(); release();
        expect(await sending).toMatchObject({ status: 'aborted', reason: 'aborted' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('reports a database AbortError before user persistence as failed without dispatching inference', async () => {
        vi.spyOn(getDb().messages, 'put').mockRejectedValueOnce(
            new DOMException('Synthetic IndexedDB transaction aborted', 'AbortError')
        );
        const result = await chat().sendMessage('Retain failed save draft', { model: 'fixture/model' });
        expect(result).toMatchObject({ status: 'failed', reason: 'stream_error' });
        expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('acknowledges one delegated commit with real DB rows and never dispatches native inference', async () => {
        let preparationSignal: AbortSignal;
        useHooks().addFilter('ai.chat.send:filter:prepare', async (payload) => {
            expect(await getDb().messages.count()).toBe(0); expect(await getDb().threads.count()).toBe(0);
            preparationSignal = payload.signal;
            return { ...payload, delegation: { pluginId: 'fixture', generation: 1, intent: 'intent-identity' } };
        });
        const commit = vi.fn(async (payload) => {
            expect(payload.signal).toBe(preparationSignal);
            expect(await getDb().messages.get(payload.assistant.id)).toMatchObject({ thread_id: payload.assistant.threadId, role: 'assistant' });
            expect(payload.assistant.id).not.toBe('intent-identity');
            return { ...payload, status: 'handled' as const };
        });
        useHooks().addFilter('ai.chat.send:filter:commit', commit);
        expect(await chat().sendMessage('/Flow work', { model: 'fixture/model' })).toMatchObject({ status: 'detached' });
        expect(commit).toHaveBeenCalledTimes(1); expect(external.bodies).toEqual([]);
    });
    it('refuses an unacknowledged delegation without falling through to native inference', async () => {
        useHooks().addFilter('ai.chat.send:filter:prepare', (payload) => ({ ...payload,
            delegation: { pluginId: 'fixture', generation: 1, intent: 'intent' } }));
        expect(await chat().sendMessage('/Flow work', { model: 'fixture/model' })).toMatchObject({ status: 'failed' });
        expect(external.bodies).toEqual([]);
    });
    it.each(['request', 'assistant', 'intent'] as const)('refuses a handled acknowledgement for another %s identity', async (identity) => {
        useHooks().addFilter('ai.chat.send:filter:prepare', (payload) => ({ ...payload,
            delegation: { pluginId: 'fixture', generation: 1, intent: 'intent' } }));
        useHooks().addFilter('ai.chat.send:filter:commit', (payload) => ({ ...payload, status: 'handled' as const,
            ...(identity === 'request' ? { requestId: 'another-request' }
                : identity === 'assistant' ? { assistant: { ...payload.assistant, id: 'another-assistant' } }
                    : { delegation: { ...payload.delegation!, intent: 'another-intent' } }) }));
        expect(await chat().sendMessage('/Flow work', { model: 'fixture/model' })).toMatchObject({ status: 'failed' });
        expect(external.bodies).toEqual([]);
    });
    it('does not detach a cancelled request when a held commit returns a late acknowledgement', async () => {
        let release!: () => void; let entered!: () => void;
        const holding = new Promise<void>((resolve) => { release = resolve; });
        const reached = new Promise<void>((resolve) => { entered = resolve; });
        useHooks().addFilter('ai.chat.send:filter:prepare', (payload) => ({ ...payload,
            delegation: { pluginId: 'fixture', generation: 1, intent: 'intent' } }));
        useHooks().addFilter('ai.chat.send:filter:commit', async (payload) => {
            entered(); await holding; return { ...payload, status: 'handled' as const };
        });
        const owner = chat(); const sending = owner.sendMessage('/Flow work', { model: 'fixture/model' });
        await reached; await owner.abort(); release();
        expect(await sending).toMatchObject({ status: 'aborted' });
        expect(external.bodies).toEqual([]);
    });
    it('keeps a retry of an interrupted read in native chat despite a legacy workflow hook', async () => {
        const owner = chat();
        const first = await owner.sendMessage('/Flow lookup', { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        await getDb().messages.update(first.assistantMessageId, { data: {
            generation_state: 'error',
            tool_calls: [{ id: 'interrupted-read', name: 'fixture_lookup', args: '{}', status: 'loading',
                executionReceipt: { state: 'running', argumentFingerprint: 'lookup', startedAt: 1, readOnly: true } }],
        } });
        const claim = vi.fn(() => { markChatSendHandled(); });
        useHooks().addFilter('ai.chat.messages:filter:before_send', payload => {
            claim();
            return payload;
        });

        expect(await owner.retryMessage(first.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'complete' });
        expect(external.bodies).toHaveLength(2);
        expect(claim).not.toHaveBeenCalled();
    });
    it('leaves another pane’s workflow claim in place during a read-only retry', async () => {
        const owner = chat();
        const first = await owner.sendMessage('/Flow lookup', { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        await getDb().messages.update(first.assistantMessageId, { data: {
            generation_state: 'error',
            tool_calls: [{ id: 'interrupted-read', name: 'fixture_lookup', args: '{}', status: 'loading',
                executionReceipt: { state: 'running', argumentFingerprint: 'lookup', startedAt: 1, readOnly: true } }],
        } });
        // Another pane's ordinary send has claimed itself for a workflow and is paused before checking.
        markChatSendHandled();
        try {
            expect(await owner.retryMessage(first.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'complete' });
            expect(consumeChatSendHandled()).toBe(true);
        } finally { consumeChatSendHandled(); }
    });
    it('lets the next send complete after a read-only retry is refused for a claiming workflow', async () => {
        const owner = chat();
        const first = await owner.sendMessage('/Flow lookup', { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        await getDb().messages.update(first.assistantMessageId, { data: {
            generation_state: 'error',
            tool_calls: [{ id: 'interrupted-read', name: 'fixture_lookup', args: '{}', status: 'loading',
                executionReceipt: { state: 'running', argumentFingerprint: 'lookup', startedAt: 1, readOnly: true } }],
        } });
        let retrying = true;
        useHooks().addFilter('ai.chat.send:filter:prepare', preparation => {
            if (!retrying) return preparation;
            markChatSendHandled();
            return { ...preparation, delegation: { pluginId: 'fixture.workflow', generation: 1, intent: 'workflow' } };
        });
        try {
            expect(await owner.retryMessage(first.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'rejected' });
            retrying = false;
            expect(await owner.sendMessage('Plain follow-up', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        } finally { consumeChatSendHandled(); }
    });
    it.each(['ai.chat.send:filter:prepare', 'ai.chat.send:action:before'] as const)(
        'does not leave a claim made by %s during a read-only retry for the next send', async (hook) => {
            const owner = chat();
            const first = await owner.sendMessage('/Flow lookup', { model: 'fixture/model' });
            if (first.status !== 'complete') throw new Error('Fixture send failed');
            await getDb().messages.update(first.assistantMessageId, { data: {
                generation_state: 'error',
                tool_calls: [{ id: 'interrupted-read', name: 'fixture_lookup', args: '{}', status: 'loading',
                    executionReceipt: { state: 'running', argumentFingerprint: 'lookup', startedAt: 1, readOnly: true } }],
            } });
            let retrying = true;
            let claims = 0;
            const claim = <T,>(payload: T) => { if (retrying) { claims += 1; markChatSendHandled(); } return payload; };
            if (hook === 'ai.chat.send:filter:prepare') useHooks().addFilter(hook, claim);
            else useHooks().addAction(hook, () => { claim(undefined); });
            try {
                expect(await owner.retryMessage(first.assistantMessageId, 'fixture/model')).toMatchObject({ status: 'complete' });
                retrying = false;
                expect(claims).toBeGreaterThan(0);
                expect(consumeChatSendHandled()).toBe(false);
            } finally { consumeChatSendHandled(); }
        });
    it('rolls back the replacement and the entire old turn when a retry supersession write fails', async () => {
        const owner = chat();
        const first = await owner.sendMessage('Retry must replace one coherent turn', { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        const db = getDb(); const before = await db.messages.toArray(); const calls = external.bodies.length;
        const failSupersession = (changes: object, id: string) => {
            if (id === first.assistantMessageId && JSON.stringify(changes).includes('superseded'))
                throw new Error('Injected persistent failure on the second old-turn write');
        };
        db.messages.hook('updating', failSupersession);
        try {
            await owner.retryMessage(first.assistantMessageId, 'fixture/model');
            expect(await db.messages.toArray()).toEqual(before);
            expect(external.bodies).toHaveLength(calls);
        } finally { db.messages.hook('updating').unsubscribe(failSupersession); }
    });
    it('leaves a refused retry’s original assistant and turn history intact', async () => {
        const owner = chat();
        const first = await owner.sendMessage('Original full request '.repeat(60), { model: 'fixture/model' });
        expect(first.status).toBe('complete');
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        const before = await getDb().messages.toArray(); const calls = external.bodies.length;
        await useAiSettings().set({ maxContextTokens: 100 });
        await owner.retryMessage(first.assistantMessageId, 'fixture/model');
        expect(await getDb().messages.toArray()).toEqual(before); expect(external.bodies).toHaveLength(calls);
    });
    it('leaves a refused continuation’s target and all prior rows unchanged', async () => {
        const owner = chat();
        const first = await owner.sendMessage('Original full request '.repeat(60), { model: 'fixture/model' });
        if (first.status !== 'complete') throw new Error('Fixture send failed');
        const before = await getDb().messages.toArray(); const calls = external.bodies.length;
        await useAiSettings().set({ maxContextTokens: 100 });
        await owner.continueMessage(first.assistantMessageId, 'fixture/model');
        expect(await getDb().messages.toArray()).toEqual(before); expect(external.bodies).toHaveLength(calls);
        expect(owner.requestState.value).toMatchObject({ status: 'terminal', result: { reason: 'context_full' } });
    });
    it('keeps a confirmed omission set through a tool iteration and stops rather than omitting additional history', async () => {
        const db = getDb(); const thread = await createThreadInDb(db, { title: 'Lossy tool continuation' });
        await db.messages.bulkPut(['user', 'assistant', 'user', 'assistant'].map((role, index) => ({
            id: `lossy-old-${index}`, thread_id: thread.id, role, index, created_at: 1, updated_at: 1, clock: 1,
            pending: false, deleted: false, data: { content: `Saved old turn ${index} `.repeat(600) } })));
        await useAiSettings().set({ maxContextTokens: 1600 }); external.toolCall = true;
        const output = 'Accepted result that exceeds the fixed candidate. '.repeat(1200);
        const handler = vi.fn(() => output);
        useToolRegistry().registerTool({ type: 'function', function: { name: 'fixture_context_output',
            description: 'Read source.', parameters: { type: 'object', properties: {} } } }, handler, { enabled: true });
        const before = await db.messages.toArray(); const owner = chat(thread.id);
        const inspected = await owner.sendMessage('Read source after explicit omissions', { model: 'fixture/model', inspectLossyRequest: true });
        if (inspected.status !== 'rejected' || !inspected.lossyPreview) throw new Error('The overflowing fixture did not produce an inspection');
        expect(await db.messages.toArray()).toEqual(before); expect(external.bodies).toEqual([]);
        expect(await owner.sendMessage('Read source after explicit omissions', { model: 'fixture/model', lossyConfirmation: inspected.lossyPreview }))
            .toMatchObject({ status: 'failed', reason: 'context_full' });
        expect(handler).toHaveBeenCalledOnce(); expect(external.bodies).toHaveLength(1);
        expect(JSON.stringify(external.bodies[0]?.messages)).not.toContain('Saved old turn');
        const after = await db.messages.toArray();
        expect(after.filter((row) => row.id.startsWith('lossy-old-'))).toEqual(before);
        expect(after.find((row) => row.role === 'user' && !row.id.startsWith('lossy-old-'))?.data)
            .toMatchObject({ context_omission: { version: 1, omitted_positions: expect.any(Array) } });
        const retained = after.find(row => row.role === 'tool')!;
        expect(await readToolResultStorage((retained.data as Record<string, string>).content!, id => db.kv.get(id))).toBe(output);
        expect(await db.chat_request_recoveries.count()).toBe(0);
    });
    it('stops after an oversized accepted tool result using the captured maximum without repeating the tool', async () => {
        await useAiSettings().set({ maxContextTokens: 1200 });
        external.toolCall = true;
        const output = 'Accepted tool output. '.repeat(2000);
        const handler = vi.fn(async () => {
            // A settings change belongs to future generations.
            await useAiSettings().set({ maxContextTokens: 100_000 });
            return output;
        });
        useToolRegistry().registerTool({ type: 'function', function: {
            name: 'fixture_context_output', description: 'Return the requested source text.',
            parameters: { type: 'object', properties: {}, required: [] },
        } }, handler, { enabled: true, available: (context) => Boolean(context.threadId) });
        const result = await chat().sendMessage('Read the source', { model: 'fixture/model' });
        expect(result).toMatchObject({ status: 'failed', reason: 'context_full' });
        expect(handler).toHaveBeenCalledTimes(1); expect(external.bodies).toHaveLength(1);
        expect(await getDb().chat_request_recoveries.count()).toBe(0);
        const tools = (await getDb().messages.toArray()).filter((row) => row.role === 'tool');
        expect(tools).toHaveLength(1);
        expect(await readToolResultStorage((tools[0]!.data as Record<string, string>).content!, id => getDb().kv.get(id))).toBe(output);
    });
    it('includes thread-bound tool schema overhead before creating a new conversation', async () => {
        await useAiSettings().set({ maxContextTokens: 200 });
        const handler = vi.fn(() => 'Must not run');
        useToolRegistry().registerTool({ type: 'function', function: {
            name: 'fixture_context_output', description: 'Tool instructions '.repeat(1000),
            parameters: { type: 'object', properties: {}, required: [] },
        } }, handler, { enabled: true, available: (context) => Boolean(context.threadId) });
        expect(await chat().sendMessage('Retain draft', { model: 'fixture/model' }))
            .toMatchObject({ status: 'rejected', reason: 'context_full' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]); expect(handler).not.toHaveBeenCalled();
    });
    it('prepares every stored turn even before the pane has supplied full history', async () => {
        const db = getDb();
        const thread = await createThreadInDb(db, { title: 'Opening long chat' });
        const rows = Array.from({ length: 100 }, (_, index) => ({
            id: crypto.randomUUID(), thread_id: thread.id, index, role: index % 2 ? 'assistant' : 'user',
            created_at: 1, updated_at: 1, clock: 1, deleted: false, pending: false,
            data: { content: 'Stored turn ' + index },
        }));
        await db.messages.bulkPut(rows);
        scope = effectScope();
        const owner = scope.run(() => useChat([], thread.id, undefined, { historyAlreadyLoaded: true }))!;
        expect(owner.rawMessages.value).toEqual([]);
        expect(await owner.sendMessage('Keep all turns', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        const sent = external.bodies[0]?.messages as Array<{ content: Array<{ text?: string }> | string }>;
        const texts = sent.flatMap(message => typeof message.content === 'string' ? [message.content]
            : message.content.map(part => part.text));
        expect(texts.filter(text => text?.startsWith('Stored turn '))).toEqual(rows.map(row => row.data.content));
    });

    it.each([600_000, 3_800_000])('sends every byte of a %i-byte canonical history without a 128k ceiling', async (bytes) => {
        const db = getDb(); const thread = await createThreadInDb(db, { title: 'Large canonical fixture' });
        const chunk = 'x'.repeat(100_000); const total = Math.ceil(bytes / chunk.length);
        const rows = Array.from({ length: total }, (_, index) => {
            const id = crypto.randomUUID();
            return { id, thread_id: thread.id, role: 'user', index, created_at: index + 1, updated_at: index + 1, clock: 1,
                deleted: false, pending: false, data: { ...userTranscriptData(id), content: chunk } };
        });
        await db.messages.bulkAdd(rows);
        expect(await chat(thread.id).sendMessage('Keep all history', { model: 'fixture/model' })).toMatchObject({ status: 'complete' });
        const sent = external.bodies[0]?.messages as Array<{ content: Array<{ text?: string }> | string }>;
        // Adjacent user rows are sent as one turn; each row stays its own part.
        const texts = sent.flatMap((message) => typeof message.content === 'string' ? [message.content]
            : message.content.map((part) => part.text ?? ''));
        expect(texts.filter((text) => text === chunk)).toHaveLength(total);
        expect(texts.join('').split('x').length - 1).toBe(bytes);
        expect(external.bodies[0]?.max_tokens).toBe(4096);
    });
    it('rejects a preparation filter failure instead of dispatching the engine’s fallback value', async () => {
        useHooks().addFilter('ai.chat.send:filter:prepare', () => { throw new Error('Preparation failed'); });
        expect(await chat().sendMessage('Keep draft', { model: 'fixture/model' })).toMatchObject({ status: 'rejected', reason: 'unavailable' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
    it('invalidates a held preparation when its filter chain changes, even at the same callback count', async () => {
        let release!: () => void; let entered!: () => void;
        const holding = new Promise<void>((resolve) => { release = resolve; });
        const reached = new Promise<void>((resolve) => { entered = resolve; });
        const old = async (payload: import('~~/shared/hooks/hook-domain-types').ChatSendPreparation) => { entered(); await holding; return payload; };
        useHooks().addFilter('ai.chat.send:filter:prepare', old);
        const sending = chat().sendMessage('Draft', { model: 'fixture/model' }); await reached;
        useHooks().removeFilter('ai.chat.send:filter:prepare', old);
        useHooks().addFilter('ai.chat.send:filter:prepare', (payload) => ({ ...payload,
            messages: [...payload.messages, { role: 'system', content: 'New configuration' }] }));
        release(); expect(await sending).toMatchObject({ status: 'rejected', reason: 'unavailable' });
        expect(await getDb().threads.count()).toBe(0); expect(await getDb().messages.count()).toBe(0);
        expect(external.bodies).toEqual([]);
    });
});
