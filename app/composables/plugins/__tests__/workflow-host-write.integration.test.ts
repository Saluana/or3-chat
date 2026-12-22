import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { testRuntimeConfig } from '~~/tests/setup';
import type { Message } from '~/db/schema';
import type { SessionContext } from '~/core/hooks/hook-types';

const session = vi.hoisted(() => ({ current: null as SessionContext | null }));
const inference = vi.hoisted(() => ({ send: vi.fn(async () => ({ choices: [{ message: { content: 'caption' } }] })) }));
vi.mock('~~/shared/openrouter/client', async load => ({
    ...(await load<Record<string, unknown>>()),
    createOpenRouterClient: (config: { httpClient?: { request(request: Request): Promise<Response> } }) => ({ chat: { send: async () => {
        // Exercise the actual SDK HTTP client, including its last fetch fence.
        if (config.httpClient) await config.httpClient.request(new Request('https://provider.example.test/chat', { method: 'POST' }));
        return inference.send();
    } } }),
}));

vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Input.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Textarea.vue', () => ({ default: {} }));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({ default: {} }));
vi.mock('~/components/chat/MessageAttachmentsGallery.vue', () => ({ default: {} }));
vi.mock('streamdown-vue', () => ({ StreamMarkdown: {}, useShikiHighlighter: () => ({}) }));
vi.mock('#imports', async load => ({
    ...(await load<Record<string, unknown>>()),
    useAppConfig: () => ({}),
    useRuntimeConfig: () => testRuntimeConfig.value,
    useHooks: (await import('~/core/hooks/useHooks')).useHooks,
}));
vi.mock('~/composables/chat/useModelStore', () => ({ useModelStore: () => ({ catalog: ref([]), favoriteModels: ref([]), ensureCompleteCatalog: async () => {} }) }));
vi.mock('~/core/auth/useUserApiKey', () => ({ useUserApiKey: () => ({ apiKey: ref('fixture'), connected: ref(false) }) }));
vi.mock('~/composables/auth/useSessionContext', () => ({
    useSessionContext: () => ({ data: ref(null) }),
    getCachedSessionContext: () => session.current,
    getCachedSessionPayload: () => null,
}));
vi.mock('~/utils/chat/tool-registry', () => ({ useToolRegistry: () => ({}) }));
vi.mock('~/composables/useIcon', () => ({ useIcon: (name: string) => ref(name) }));

import { createTrustedWorkspaceStorage } from '../trusted-workspace-storage';
import { createTrustedRecords } from '../trusted-records';
vi.mock('~/composables/plugins/trusted-ui-kit', () => ({ createTrustedUiKit: () => ({}) }));
import { createTrustedRuntimeServices } from '../trusted-runtime-services';
import { createOrRefFile } from '~/db/files';
import { dataUrlToBlob } from '~/utils/chat/files';
import { getDb } from '~/db/client';
import type { PluginResult, PluginAiOrigin } from '@or3/plugin-sdk';

function value<T>(result: PluginResult<T>): T {
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
}
// Bind the same public SDK clients used by the installed Workflows adapter.
// This only unwraps results; all ownership, authorization and writes are real.
function createSdkPorts() {
    const records = createTrustedRecords({ db, allow() {}, current: () => getDb() === db,
        inBeforeSend: () => false, cleanup() {}, postTypes: new Set(['workflow-entry']),
        messageTypes: new Set(['workflow-execution']) });
    const services = createTrustedRuntimeServices({ db, pluginId: 'or3-workflows',
        messageTypes: new Set(['workflow-execution']), allow() {}, current: () => getDb() === db, cleanup() {} });
    const provider = async (_key: string, origin?: PluginAiOrigin) => value(await services.ai.provider(origin)) as {
        client: { chat: { send(input: unknown): Promise<unknown> } };
    };
    return {
        sendPorts: {
            upsertWorkflowMessage: async (input: Parameters<typeof records.messages.upsert>[0]) => value(await records.messages.upsert(input)),
            completeCaption: async (input: { modelId: string; apiKey: string; imageUrls: string[]; origin?: PluginAiOrigin }) => (await provider('fixture', input.origin)).client.chat.send({}),
        },
        records: { messages: { updateData: async (input: Parameters<typeof records.messages.updateData>[0]) => value(await records.messages.updateData(input)) } },
        executionPorts: {
            createOpenRouterClient: provider,
            async persistGeneratedImage(messageId: string, url: string) {
                const row = value(await records.messages.get(messageId));
                if (!row) throw new Error('Message not found');
                await provider('fixture', { threadId: row.threadId, messageId, streamId: row.streamId });
                const blob = dataUrlToBlob(url);
                if (!blob) throw new Error('Invalid generated image');
                const file = await createOrRefFile(blob, 'workflow-generated-image');
                records.retainFile(file.hash);
                value(await records.messages.attachFile(messageId, { id: file.hash, name: 'workflow-generated-image',
                    mimeType: blob.type, size: blob.size, origin: 'generated' }));
                return file.hash;
            },
        },
    };
}

// Real host ports and Dexie writes own this boundary. Failure inventory: a
// supplied message ID from another thread/stream, deleted/non-workflow rows,
// owner changes after preparation, and generated images targeting a project.
// Existing send tests substitute their own upsert port and cannot catch these.
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM3sAAAAASUVORK5CYII=';
let db: ReturnType<typeof setActiveWorkspaceDb>;
let bridge: ReturnType<typeof createSdkPorts>;
let workspaceId: string;
let ssr: boolean;
const originalBlob = globalThis.Blob;
const data = { type: 'workflow-execution', executionState: 'running' };
const message = (overrides: Partial<Message> = {}): Message => ({
    id: 'execution', thread_id: 'ordinary', stream_id: 'run', role: 'assistant',
    data, pending: true, index: 1000, file_hashes: null, error: null,
    clock: 1, created_at: 1, updated_at: 1, deleted: false, ...overrides,
});
const input = () => ({ id: 'execution', threadId: 'ordinary', streamId: 'run',
    data: { ...data, executionState: 'completed' }, pending: false });

beforeEach(async () => {
    inference.send.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    ssr = testRuntimeConfig.value.public.ssrAuthEnabled;
    testRuntimeConfig.value.public.ssrAuthEnabled = false;
    session.current = null;
    globalThis.Blob = NodeBlob as unknown as typeof Blob;
    setHookEngine(createTypedHookEngine(createHookEngine()));
    workspaceId = `workflow-write-${crypto.randomUUID()}`;
    db = setActiveWorkspaceDb(workspaceId);
    await db.open();
    await db.projects.put({ id: 'project', name: 'Project', data: [], clock: 1, created_at: 1, updated_at: 1, deleted: false });
    const base = { status: 'ready' as const, pinned: false, forked: false, clock: 1, created_at: 1, updated_at: 1, deleted: false };
    await db.threads.bulkPut([{ ...base, id: 'ordinary', title: 'Ordinary' }, { ...base, id: 'foreign', title: 'Project', project_id: 'project' }]);
    bridge = createSdkPorts();
});
afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspaceId);
    await Dexie.delete(db.name);
    setHookEngine(null);
    globalThis.Blob = originalBlob;
    testRuntimeConfig.value.public.ssrAuthEnabled = ssr;
});

function beforeMessageTransaction(effect: () => Promise<void> | void) {
    const transaction = db.transaction;
    let moved = false;
    vi.spyOn(db, 'transaction').mockImplementation((...args: unknown[]) => {
        if (!moved && args.slice(1, -1).flat().includes('messages')) {
            moved = true;
            return Dexie.Promise.resolve(effect()).then(() => Reflect.apply(transaction, db, args));
        }
        return Reflect.apply(transaction, db, args);
    });
}
function moveBeforeMessageTransaction() {
    beforeMessageTransaction(async () => { await db.threads.update('ordinary', { project_id: 'project' }); });
}
function authenticate(role: SessionContext['role']) {
    testRuntimeConfig.value.public.ssrAuthEnabled = true;
    session.current = { authenticated: true, user: { id: 'user' }, workspace: { id: workspaceId, name: 'Workspace' }, role, authorizationRevision: 1 };
}
const write = (kind: 'message' | 'image') => kind === 'message'
    ? bridge.sendPorts.upsertWorkflowMessage(input())
    : bridge.executionPorts.persistGeneratedImage('execution', png);

describe('workflow host write authorization', () => {
    it('isolates dotted plugin namespaces for direct reads, writes, listing and quota', async () => {
        const store = (pluginId: string) => createTrustedWorkspaceStorage({ db, pluginId, ended: () => false,
            grants: new Set(['storage.write', 'storage.read', 'settings.write']) });
        const parent = store('acme');
        const child = store('acme.storage.x');
        const adjacent = store('acme.storage');
        value(await adjacent.storage.set('private', 1));
        value(await adjacent.settings.set('private', 2));
        expect(await parent.storage.get('storage.private')).toMatchObject({ ok: false });
        expect(await parent.storage.delete('settings')).toMatchObject({ ok: false });
        value(await child.storage.set('item', 'child'));
        value(await child.settings.set('value', 'private'));
        value(await parent.storage.set('legacy.storage.item', 'parent'));
        expect(value(await parent.storage.list()).map(row => row.key)).toEqual(['legacy.storage.item']);
        expect(await parent.storage.get('x.storage.item')).toMatchObject({ ok: false });
        expect(await parent.storage.set('x.settings', 'bad')).toMatchObject({ ok: false });
        expect(await parent.storage.delete('x.storage.item')).toMatchObject({ ok: false });
        expect(value(await child.storage.get('item'))).toBe('child');
        await db.kv.bulkPut(Array.from({ length: 1000 }, (_, i) => {
            const name = 'or3.plugin.acme.storage.x.storage.k' + i;
            return { id: 'kv:' + name, name, value: '1', deleted: false, clock: 1, created_at: 1, updated_at: 1 };
        }));
        expect(await parent.storage.set('another', 1)).toMatchObject({ ok: true });
    });

    it('omits unknown limits and preserves trusted AI errors with safe details', async () => {
        authenticate('editor');
        const services = createTrustedRuntimeServices({ db, pluginId: 'fixture', activationId: 'act',
            allow() {}, current: () => true, cleanup() {} });
        expect(value(await services.ai.models()).limits).toEqual({});
        vi.stubGlobal('fetch', async () => Response.json({ data: { rpcCode: 'backpressure', details: { limit: 8 } } }, { status: 429 }));
        expect(await services.ai.complete({ model: 'fixture/model', prompt: 'hello' })).toMatchObject({
            ok: false, error: { code: 'host-unavailable', retryable: true, details: { limit: 8 } },
        });
        vi.stubGlobal('fetch', async () => Response.json({ data: { code: 'activation-expired' } }, { status: 409 }));
        expect(await services.ai.complete({ model: 'fixture/model', prompt: 'hello' })).toMatchObject({
            ok: false, error: { code: 'stale-context' },
        });
    });

    it('watches post edits without fetching the table, including updates at constant counts', async () => {
        const records = createTrustedRecords({ db, allow() {}, current: () => true, cleanup() {},
            postTypes: new Set(), messageTypes: new Set(), inBeforeSend: () => false });
        const all = vi.spyOn(db.posts, 'toArray');
        const listener = vi.fn();
        const subscription = records.posts.onChange(listener);
        try {
            await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
            const post = { id: 'test', title: 'Test', content: 'first', postType: 'note', deleted: false, clock: 1, created_at: 1, updated_at: 1 };
            await db.posts.put(post as Parameters<typeof db.posts.put>[0]);
            await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
            await db.posts.update('test', { content: 'second' });
            await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3));
            expect(all).not.toHaveBeenCalled();
        } finally { subscription.dispose(); }
    });

    it('refuses Cloud raw SDK disclosure and sends completion through authenticated host admission', async () => {
        authenticate('editor');
        const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ ok: true, result: { text: 'hello', model: 'fixture/model' } })));
        vi.stubGlobal('fetch', fetcher);
        const services = createTrustedRuntimeServices({ db, pluginId: 'fixture', activationId: 'activation-fixture',
            allow() {}, current: () => true, cleanup() {} });
        expect(await services.ai.provider()).toMatchObject({ ok: false, error: { code: 'unsupported' } });
        expect(fetcher).not.toHaveBeenCalled();
        expect(await services.ai.complete({ model: 'fixture/model', prompt: 'hello' })).toMatchObject({ ok: true, value: { text: 'hello' } });
        expect(fetcher).toHaveBeenCalledWith('/api/plugins/isolation/capability', expect.objectContaining({ redirect: 'error', credentials: 'same-origin' }));
        const request = JSON.parse(fetcher.mock.calls[0]![1]!.body as string);
        expect(request).toMatchObject({ activationId: 'activation-fixture', method: 'ai.complete', params: { model: 'fixture/model', prompt: 'hello' } });
        expect(request.apiKey).toBeUndefined();
    });

    it('releases completed AI calls during activation and still cancels requests on disposal', async () => {
        let active = true;
        const cleanups: Array<() => void> = [];
        const services = createTrustedRuntimeServices({
            db, pluginId: 'fixture', activationId: 'activation-fixture',
            allow() {}, current: () => active, cleanup: callback => cleanups.push(callback),
        });
        const startupCleanups = cleanups.length;
        for (let i = 0; i < 3; i++) expect((await services.ai.provider()).ok).toBe(true);
        authenticate('editor');
        const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
            Response.json({ ok: true, result: { text: 'hello', model: 'fixture/model' } }));
        vi.stubGlobal('fetch', fetcher);
        for (let i = 0; i < 3; i++) expect((await services.ai.complete({ model: 'fixture/model', prompt: 'hello' })).ok).toBe(true);
        expect(cleanups).toHaveLength(startupCleanups);

        let requestSignal: AbortSignal | null | undefined;
        const pendingFetch = new Promise<void>(started => {
            fetcher.mockImplementationOnce((_url, init) => {
                requestSignal = init.signal;
                return new Promise<Response>((_resolve, reject) => {
                    requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), { once: true });
                    started();
                });
            });
        });
        const pendingCall = services.ai.complete({ model: 'fixture/model', prompt: 'pending' });
        await pendingFetch;
        expect(requestSignal).toBeInstanceOf(AbortSignal);
        active = false;
        for (const dispose of cleanups) dispose();
        expect(requestSignal?.aborted).toBe(true);
        expect((await pendingCall).ok).toBe(false);
    });

    it.each(['missing', 'project', 'deleted', 'ordinary', 'moved', 'revoked'] as const)('fences model and caption dispatch against their originating message (%s)', async kind => {
        const origin = { threadId: kind === 'project' ? 'foreign' : 'ordinary', messageId: 'execution', streamId: 'run' };
        await db.messages.put(message({ thread_id: origin.threadId, deleted: kind === 'deleted' }));
        if (kind === 'revoked') authenticate('editor');
        // Passing a second argument exercises the package/host contract without
        // replacing the real authorization, ownership or message readers.
        const configuration = Reflect.apply(bridge.executionPorts.createOpenRouterClient, null, ['fixture', kind === 'missing' ? undefined : origin]);
        if (kind === 'revoked') {
            await expect(configuration).rejects.toThrow(/Cloud credentials/);
            expect(inference.send).not.toHaveBeenCalled();
            return;
        }
        if (kind === 'project' || kind === 'deleted') {
            await expect(configuration).rejects.toThrow();
            expect(inference.send).not.toHaveBeenCalled();
            return;
        }
        const config = await configuration;
        if (kind === 'moved') await db.threads.update('ordinary', { project_id: 'project' });
        const model = () => config.client.chat.send({ chatRequest: { model: 'model', messages: [], stream: false } });
        const caption = () => {
            return bridge.sendPorts.completeCaption({ modelId: 'model', apiKey: 'fixture', imageUrls: [png], ...(kind === 'missing' ? {} : { origin }) });
        };
        if (kind === 'ordinary') {
            await model(); await caption();
            expect(inference.send).toHaveBeenCalledTimes(2);
        } else {
            await expect(model()).rejects.toThrow();
            await expect(caption()).rejects.toThrow();
            expect(inference.send).not.toHaveBeenCalled();
        }
    });

    it('captures model origin once and rechecks every dispatch without following caller mutations', async () => {
        await db.messages.put(message());
        const origin = { threadId: 'ordinary', messageId: 'execution', streamId: 'run' };
        const config = await Reflect.apply(bridge.executionPorts.createOpenRouterClient, null, ['fixture', origin]);
        origin.threadId = 'foreign';
        await config.client.chat.send({ chatRequest: { model: 'model', messages: [], stream: false } });
        await db.threads.update('ordinary', { project_id: 'project' });
        await expect(config.client.chat.send({ chatRequest: { model: 'model', messages: [], stream: false } })).rejects.toThrow(/project/i);
        expect(inference.send).toHaveBeenCalledOnce();
    });

    it.each([false, true])('refuses invalid workflow data instead of changing the message type (existing: %s)', async existing => {
        const original = message();
        if (existing) await db.messages.put(original);
        const submission = { ...input(), data: { type: 'ordinary-message', content: 'Wrong record type' } };
        await expect(bridge.sendPorts.upsertWorkflowMessage(submission)).rejects.toThrow(/registered/i);
        expect(await db.messages.get(original.id)).toEqual(existing ? original : undefined);
    });

    it.each(['project', 'viewer', 'move', 'editor'] as const)('authorizes the scoped record update port (%s)', async kind => {
        const original = message({ thread_id: kind === 'project' ? 'foreign' : 'ordinary' });
        await db.messages.put(original);
        if (kind === 'viewer' || kind === 'editor') authenticate(kind);
        if (kind === 'move') moveBeforeMessageTransaction();
        const result = bridge.records.messages.updateData([{ id: original.id, ifClock: original.clock,
            ifData: original.data, data: input().data, pending: false }]);
        if (kind === 'editor') {
            await result;
            expect((await db.messages.get(original.id))?.pending).toBe(false);
        } else {
            await expect(result).rejects.toThrow(kind === 'viewer' ? /read-only/i : /project/i);
            expect(await db.messages.get(original.id)).toEqual(original);
        }
    });

    it('keeps the submitted message and data when the caller changes its input before commit', async () => {
        const original = message();
        await db.messages.bulkPut([original, { ...original, id: 'other-execution' }]);
        const submission = input();
        beforeMessageTransaction(() => {
            submission.id = 'other-execution';
            submission.data.executionState = 'different-output';
        });
        await bridge.sendPorts.upsertWorkflowMessage(submission);
        expect(await db.messages.get('execution')).toMatchObject({ pending: false, data: { executionState: 'completed' } });
        expect(await db.messages.get('other-execution')).toEqual({ ...original, id: 'other-execution' });
    });

    it.each(['message', 'image'] as const)('refuses a viewer %s write', async kind => {
        const original = message();
        await db.messages.put(original);
        authenticate('viewer');
        await expect(write(kind)).rejects.toThrow(kind === 'image' ? /Cloud credentials/ : /read-only/i);
        expect(await db.messages.get(original.id)).toEqual(original);
        expect(await db.file_meta.count()).toBe(0);
    });

    it.each(['message', 'image'] as const)('refuses a %s write after permission revocation during preparation', async kind => {
        const original = message();
        await db.messages.put(original);
        authenticate('editor');
        beforeMessageTransaction(() => { session.current = { ...session.current!, role: 'viewer', authorizationRevision: 2 }; });
        await expect(write(kind)).rejects.toThrow(kind === 'image' ? /Cloud credentials/ : /access changed/i);
        expect(await db.messages.get(original.id)).toEqual(original);
        expect((await db.file_meta.toArray()).every(meta => meta.ref_count === 0)).toBe(true);
    });

    it.each(['message', 'image'] as const)('applies the Cloud compatibility boundary to an editor %s write', async kind => {
        await db.messages.put(message());
        authenticate('editor');
        if (kind === 'image') {
            // The legacy caption adapter requires a raw SDK client. Cloud now
            // refuses it explicitly before generating or persisting an image.
            await expect(write(kind)).rejects.toThrow(/Cloud credentials/);
            expect(await db.file_meta.count()).toBe(0);
            return;
        }
        await write(kind);
        const result = await db.messages.get('execution');
        if (kind === 'message') expect(result?.pending).toBe(false);
        else expect(JSON.parse(result!.file_hashes!)).toHaveLength(1);
    });

    it.each([
        ['foreign thread', { thread_id: 'foreign' }],
        ['foreign stream', { stream_id: 'other-run' }],
        ['deleted message', { deleted: true }],
        ['ordinary chat message', { data: { content: 'Private message' } }],
    ] as const)('refuses an upsert targeting a %s', async (_name, overrides) => {
        const original = message(overrides);
        await db.messages.put(original);
        await expect(bridge.sendPorts.upsertWorkflowMessage(input())).rejects.toThrow();
        expect(await db.messages.get(original.id)).toEqual(original);
    });

    it('refuses an upsert after the owner changes at the write boundary', async () => {
        const original = message();
        await db.messages.put(original);
        moveBeforeMessageTransaction();
        await expect(bridge.sendPorts.upsertWorkflowMessage(input())).rejects.toThrow(/project/i);
        expect(await db.messages.get(original.id)).toEqual(original);
    });

    it('creates and updates an ordinary workflow message without losing its identity', async () => {
        await bridge.sendPorts.upsertWorkflowMessage({ ...input(), pending: true, data });
        await bridge.sendPorts.upsertWorkflowMessage(input());
        expect(await db.messages.get('execution')).toMatchObject({ thread_id: 'ordinary', stream_id: 'run', data: input().data, pending: false });
    });

    it('refuses generated images for a project workflow message', async () => {
        const original = message({ thread_id: 'foreign' });
        await db.messages.put(original);
        await expect(bridge.executionPorts.persistGeneratedImage(original.id, png)).rejects.toThrow(/project/i);
        expect(await db.messages.get(original.id)).toEqual(original);
        expect(await db.file_meta.count()).toBe(0);
    });

    it('refuses generated image attachment after the owner changes during preparation', async () => {
        const original = message();
        await db.messages.put(original);
        moveBeforeMessageTransaction();
        await expect(bridge.executionPorts.persistGeneratedImage(original.id, png)).rejects.toThrow(/project/i);
        expect(await db.messages.get(original.id)).toEqual(original);
        expect((await db.file_meta.toArray()).every(meta => meta.ref_count === 0)).toBe(true);
    });

    it('attaches an ordinary generated image once and retains one file reference', async () => {
        await db.messages.put(message());
        const hash = await bridge.executionPorts.persistGeneratedImage('execution', png);
        expect(await bridge.executionPorts.persistGeneratedImage('execution', png)).toBe(hash);
        expect((await db.messages.get('execution'))?.file_hashes).toBe(JSON.stringify([hash]));
        expect((await db.file_meta.get(hash))?.ref_count).toBe(1);
    });
});
