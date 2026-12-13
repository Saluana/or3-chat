import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine, useHooks } from '~/core/hooks/useHooks';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { recoverySourceFingerprint } from '~/utils/chat/native-recovery';
import { createNativeRecovery } from '../nativeRecovery';
import { createChatRequest, finalizeRequest, retryRequestFinalization } from '../requestController';
import { makeAssistantPersister } from '../persistence';
import type { StoredMessage } from '../types';

vi.mock('~/composables/chat/useAiSettings', () => ({
    useAiSettings: () => ({ settings: { value: { masterSystemPrompt: '' } }, captureContextPreference: async () => ({}) }),
}));
vi.mock('~/composables/chat/useModelStore', () => ({
    useModelStore: () => ({ catalog: { value: [] }, favoriteModels: { value: [] },
        resolveContextModel: async () => ({ ok: true, modelId: 'test/model', metadata: {} }) }),
}));
vi.mock('~/utils/chat/openrouterStream', () => ({ prepareOpenRouterRequest: async () => ({}) }));
vi.mock('~/utils/chat/tool-registry', () => ({ useToolRegistry: () => ({ getEnabledDefinitions: () => [] }) }));
vi.mock('~/utils/chat/history-placement', () => ({ placeHistoryTools: async () => [] }));

let workspace: string;
beforeEach(async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    workspace = 'native-recovery-' + crypto.randomUUID();
    const db = setActiveWorkspaceDb(workspace);
    await db.open();
    await db.threads.put({ id: 'thread', clock: 1, status: 'ready', forked: false, pinned: false, deleted: false, created_at: 1, updated_at: 1 });
    const common = { thread_id: 'thread', clock: 1, created_at: 1, updated_at: 1, pending: false, deleted: false };
    await db.messages.bulkPut([
        { ...common, id: 'user', index: 0, role: 'user', data: { content: 'hello' } },
        { ...common, id: 'assistant', index: 1, role: 'assistant', error: 'context_full',
            data: { content: '', request_id: 'old', turn_id: 'user', parent_turn_id: 'user' } },
    ]);
});
afterEach(async () => {
    const db = getDb();
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
    setHookEngine(null);
});
function scope() {
    const request = createChatRequest({ requestId: 'new', originDb: getDb(), workspaceId: workspace,
        accumulator: { reset: vi.fn(), append: vi.fn(), state: { finalized: false }, finalize: vi.fn() } });
    request.abortController = new AbortController();
    request.ownsView = () => true;
    return request;
}

it('recovers the saved attempt with asynchronous hooks outside the Dexie write transaction', async () => {
    const db = getDb();
    const hooks = useHooks();
    const events: unknown[] = [];
    async function delayed(name: string) {
        events.push([name, !!Dexie.currentTransaction, (await db.messages.get('assistant'))?.pending]);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    hooks._engine.addFilter('db.messages.upsert:filter:input', async value => { await delayed('filter'); return value; });
    hooks._engine.addAction('db.messages.upsert:action:before', () => delayed('before'));
    hooks._engine.addAction('db.messages.upsert:action:after', () => delayed('after'));
    const recover = createNativeRecovery({
        defaultModel: 'test/model', backgroundAllowed: () => false, taskPrompt: () => '', hooks,
        onAdmitted: vi.fn(), execute: async () => ({ status: 'accepted', requestId: 'new' }),
    });
    const result = await recover(scope(), {
        version: 1, thread_id: 'thread', user_message_id: 'user', assistant_message_id: 'assistant',
        request_id: 'old', input: { content: 'hello' }, input_fingerprint: 'input',
        source_fingerprint: await recoverySourceFingerprint(db, 'thread', 'assistant', '', ''),
        tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }, { model: 'test/model' });
    expect(result).toMatchObject({ status: 'accepted' });
    expect(events).toEqual([['filter', false, false], ['before', false, false], ['after', false, true]]);
    expect(await db.messages.get('assistant')).toMatchObject({ pending: true, error: null, data: { generation_state: 'streaming' } });
});

it('writes a single terminal revision and preserves a later edit after lost acknowledgement', async () => {
    const db = getDb();
    const request = scope();
    request.assistantMessageId = 'assistant';
    request.streamId = 'stream';
    request.backgroundAdmissionId = 'admission';
    await db.messages.update('assistant', { pending: true, data: { generation_id: 'stream', generation_lease_id: 'new' } });
    const row = (await db.messages.get('assistant'))! as StoredMessage;
    const persist = makeAssistantPersister(db, row, ['hash'], 'new');
    const writes = vi.fn(async (patch: Parameters<typeof persist>[0]) => {
        await persist(patch);
        throw new Error('lost acknowledgement');
    });
    request.persistAssistant = writes;
    const result = await finalizeRequest(request, { outcome: 'failed', content: 'partial', reasoning: 'reason',
        toolCalls: [], messageError: 'stream_interrupted', error: new Error('offline') });
    expect(result.persistenceError).toBeDefined();
    const saved = (await db.messages.get('assistant'))!;
    expect(saved).toMatchObject({ pending: false, clock: row.clock + 1, error: 'stream_interrupted',
        data: { content: 'partial', reasoning_text: 'reason', tool_calls: [], generation_state: 'failed',
            error: 'stream_interrupted', error_envelope: expect.any(String), background_job_status: 'error', background_job_error: 'offline' } });
    await db.messages.update('assistant', { data: { ...saved.data as object, content: 'user edit' } });
    expect(await retryRequestFinalization(request)).toMatchObject({ superseded: true });
    expect(writes).toHaveBeenCalledOnce();
    expect((await db.messages.get('assistant'))?.data).toMatchObject({ content: 'user edit' });
});
