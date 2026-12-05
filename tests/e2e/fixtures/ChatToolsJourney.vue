<script setup lang="ts">
import { nextTick, onMounted, onBeforeUnmount, ref } from 'vue';
import { liveQuery, type Subscription } from 'dexie';
import { useRoute } from '#imports';
import { useResponsiveState } from '~/composables/core/useResponsiveState';
import ChatContainer from '~/components/chat/ChatContainer.vue';
import ChatSettingsPopover from '~/components/chat/ChatSettingsPopover.vue';
import ModelVariantSelect from '~/components/chat/ModelVariantSelect.vue';
import AiPage from '~/components/dashboard/AiPage.vue';
import { getKvRecordByName, setKvByName } from '~/db/kv';
import { getDb, setActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { createThread } from '~/db/threads';
import { ensureThreadHistoryLoaded } from '~/utils/chat/history';
import { persistUserApiKey } from '~/core/auth/useUserApiKey';
import { useModelStore } from '~/composables/chat/useModelStore';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { useHooks } from '~/core/hooks/useHooks';
import type { ChatMessage } from '~/utils/chat/types';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import { parseToolResultArtifact, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';

// The standalone fixture does not mount PageShell, which normally initializes breakpoints.
useResponsiveState();
const scenario = String(useRoute().query.scenario ?? 'normal');
const showAiDefaults = ref(false);
const ready = ref(false), threadId = ref(''), history = ref<ChatMessage[]>([]);
const navigationPending = ref(false);
const snapshot = ref(''), inspector = ref('{}'), selectedId = ref('');
const adapterConformance = ref('{}');
const fixtureRouterOption = ref('fixture:standard');
const fixtureRouterOptions = [
    { value: 'fixture:standard', label: 'Fixture standard', description: 'Default fixture routing', kind: 'default' },
    { value: 'fixture:fast', label: 'Fixture fast', description: 'Fixture fast routing', kind: 'routing' },
] as const;
const hookTrace = ref<string[]>([]);
const calls = ref<ToolCallInfo[]>([]);
const handles: { dispose(): unknown }[] = [];
let subscription: Subscription | undefined;
let originDb: Or3DB, foreignDb: Or3DB | undefined;
let originThread = '', otherThread = '';
let releaseSlow = () => {};
let failNextToolSave = false;
const timings = new Map<string, { startedAt: number; endedAt?: number }>();
const generationStates = new Map<string, string>();
const ledgerKey = 'chat-tool-fixture-executions';

async function navigate(change: () => Promise<void>) {
    if (navigationPending.value) return;
    navigationPending.value = true;
    try {
        await change();
        await nextTick();
    } finally {
        navigationPending.value = false;
    }
}
function switchConversation() {
    return navigate(async () => {
        threadId.value = otherThread;
        await ensureThreadHistoryLoaded(threadId, ref(null), history);
    });
}
function switchWorkspace() {
    return navigate(async () => {
        foreignDb = setActiveWorkspaceDb('chat-tools-foreign');
        await foreignDb.open();
        threadId.value = (await createThread({ title: 'Foreign workspace' })).id;
        history.value = [];
    });
}
function returnToOrigin() {
    return navigate(async () => {
        setActiveWorkspaceDb(null);
        threadId.value = originThread;
        await ensureThreadHistoryLoaded(threadId, ref(null), history);
    });
}

async function readSnapshot() {
    const rows = await originDb.messages.where('thread_id').equals(originThread).toArray();
    const executions = (await originDb.kv.get(ledgerKey))?.value ?? [];
    const foreignResults = (await originDb.messages.where('thread_id').equals(otherThread).toArray()).filter(row => row.role === 'tool').length
        + (foreignDb ? (await foreignDb.messages.toArray()).filter(row => row.role === 'tool').length : 0);
    // Large results are stored as artifact references; report the full length they resolve to.
    const resolvedLengths: Record<string, number> = {};
    for (const row of rows) {
        const content = row.role === 'tool' ? row.data?.content : undefined;
        if (typeof content === 'string' && parseToolResultArtifact(content))
            resolvedLengths[row.id] = (await readToolResultStorage(content, id => originDb.kv.get(id)).catch(() => '')).length;
    }
    return { rows, executions, foreignResults, resolvedLengths };
}
onMounted(async () => {
    setActiveWorkspaceDb(null);
    originDb = getDb();
    await originDb.open();
    // The reliability fixture sends raw tool names on behalf of a user who opted out of routing.
    if (!(await getKvRecordByName('ai_settings', originDb)).row?.value) {
        await setKvByName('ai_settings', JSON.stringify({ defaultToolsEnabled: false, experimentalToolRouting: false }), originDb);
    }
    if (scenario === 'preferences') {
        const failToolSave = (changes: unknown, _key: unknown, row: { name?: string }) => {
            if (failNextToolSave && row.name?.startsWith('chat-tools:')) {
                failNextToolSave = false;
                throw new Error('Disposable tool preference write failure');
            }
        };
        originDb.kv.hook('updating', failToolSave);
        handles.push({ dispose: () => originDb.kv.hook('updating').unsubscribe(failToolSave) });
    }
    const registry = useToolRegistry();
    for (const tool of registry.listTools.value) registry.setEnabled(tool.definition.function.name, false);
    for (const name of ['test_echo', 'test_fail', 'test_slow', 'test_large_result', 'test_write_once']) {
        handles.push(registry.registerTool({ type: 'function', function: {
            name, description: 'Deterministic development fixture',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        } }, async (args, context) => {
            await context.assertToolAuthorized?.();
            // This durable counter is deliberately not idempotent. Any handler
            // reexecution is observable, including across reloads.
            const row = await originDb.kv.get(ledgerKey);
            const entries = (row?.value ?? []) as { callId: string; tool: string; startedAt: number; endedAt?: number }[];
            const startedAt = Date.now();
            await originDb.kv.put({ id: ledgerKey, value: [...entries, { callId: context.callId, tool: name, startedAt }] });
            timings.set(context.callId, { startedAt });
            try {
                if (name === 'test_fail') {
                    if (args.value === 'empty-error') throw new Error('');
                    if (args.value === 'large-error') throw new Error('token=private-fixture-secret ' + 'detail '.repeat(50_000));
                    throw new Error('deliberate fixture failure');
                }
                if (name === 'test_slow') await new Promise<void>((resolve, reject) => {
                    const stop = () => reject(context.abortSignal.reason ?? new DOMException('Canceled', 'AbortError'));
                    context.abortSignal.addEventListener('abort', stop, { once: true });
                    releaseSlow = () => { context.abortSignal.removeEventListener('abort', stop); resolve(); };
                    if (context.abortSignal.aborted) stop();
                });
                await context.assertToolAuthorized?.();
                if (name === 'test_large_result') return 'x'.repeat(String(args.value).startsWith('ordinary-') ? 12 * 1024 : 160 * 1024);
                if (name === 'test_write_once') return JSON.stringify({ count: entries.filter(entry => entry.tool === name).length + 1, value: args.value });
                return JSON.stringify(args);
            } finally {
                const endedAt = Date.now();
                timings.get(context.callId)!.endedAt = endedAt;
                const stored = (await originDb.kv.get(ledgerKey))?.value as typeof entries;
                await originDb.kv.put({ id: ledgerKey, value: stored.map(entry =>
                    entry.callId === context.callId && entry.startedAt === startedAt ? { ...entry, endedAt } : entry) });
            }
        }, { runtime: 'client', enabled: scenario !== 'disabled' || name !== 'test_echo',
            ...(name === 'test_echo' ? { workflowPolicy: { sideEffect: 'none' } } : {}) }));
    }
    localStorage.setItem('or3:server-route-available', JSON.stringify({ available: false, timestamp: Date.now() }));
    await persistUserApiKey('sk-or-v1-chat-tools-disposable-fixture');
    await useModelStore().addFavoriteModel({
        id: '~openai/gpt-luna-latest', name: 'Deterministic tool model', context_length: 1000000,
        top_provider: { max_completion_tokens: 65536 }, supported_parameters: ['tools'],
        architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' },
    });
    if (scenario === 'thinking-collision') {
        const metadata = { context_length: 1000000, top_provider: { max_completion_tokens: 65536 },
            supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' } };
        await useModelStore().addFavoriteModel({ ...metadata, id: 'fixture/collision', name: 'Collision base',
            reasoning: { supported_efforts: ['high'] } });
        await useModelStore().addFavoriteModel({ ...metadata, id: 'fixture/collision:thinking', name: 'Collision catalog model',
            reasoning: { supported_efforts: ['low'] } });
        localStorage.setItem('last_selected_model', 'fixture/collision:thinking');
    }
    if (scenario === 'free-identity') {
        const metadata = { context_length: 1000000, top_provider: { max_completion_tokens: 65536 },
            supported_parameters: ['tools'], architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            pricing: { prompt: '0', completion: '0' } };
        await useModelStore().addFavoriteModel({ ...metadata, id: 'fixture/identity', name: 'Paid identity' });
        await useModelStore().addFavoriteModel({ ...metadata, id: 'fixture/identity:free', name: 'Free identity' });
        localStorage.setItem('last_selected_model', 'fixture/identity:free');
    }
    const key = 'or3:e2e:chat-tools-thread';
    originThread = localStorage.getItem(key) ?? '';
    if (!originThread) {
        originThread = (await createThread({ title: 'Tool reliability fixture' })).id;
        localStorage.setItem(key, originThread);
    }
    if (scenario !== 'preferences' && !(await getKvRecordByName('chat-tools:' + originThread, originDb)).row?.value) {
        await setKvByName('chat-tools:' + originThread, JSON.stringify({ enabled: true,
            tools: Object.fromEntries(registry.listTools.value.map(tool => [tool.definition.function.name, tool.enabled.value])),
        }), originDb);
    }
    otherThread = (await createThread({ title: 'Other conversation' })).id;
    threadId.value = originThread;
    if (scenario === 'lookup-persistence-failure') {
        // Model a saved failed reply whose tool still has the older loading presentation.
        await originDb.messages.where('thread_id').equals(originThread).filter(row => row.role === 'assistant').modify(row => {
            const call = (row.data?.tool_calls as ToolCallInfo[] | undefined)?.find(item => item.id === 'unsaved-read');
            if (call?.outcome === 'unresolved') call.status = 'loading';
        });
    }
    await ensureThreadHistoryLoaded(threadId, ref(null), history);
    if (scenario === 'hook-order') {
        const hooks = useHooks();
        const narrow = (eligible: string[]) => eligible.filter(name => name === 'test_echo');
        hooks.addFilter('ai.tool.catalog:filter:turn', narrow);
        handles.push({ dispose: () => hooks.removeFilter('ai.tool.catalog:filter:turn', narrow) });
        for (const name of ['ui.chat.message:filter:outgoing', 'ai.chat.model:filter:select',
            'ai.chat.messages:filter:input', 'ai.chat.send:filter:prepare', 'ai.chat.messages:filter:before_send'] as const) {
            const callback = (value: any) => { hookTrace.value.push(name); return value; };
            hooks.addFilter(name, callback);
            handles.push({ dispose: () => hooks.removeFilter(name, callback) });
        }
        const before = async () => { hookTrace.value.push(`before:${await originDb.messages.where('thread_id').equals(originThread).count()}`); };
        const complete = () => { hookTrace.value.push('complete'); };
        const after = () => { hookTrace.value.push('after'); };
        hooks.addAction('ai.chat.send:action:before', before);
        hooks.addAction('ai.chat.stream:action:complete', complete);
        hooks.addAction('ai.chat.send:action:after', after);
        handles.push({ dispose: () => hooks.removeAction('ai.chat.send:action:before', before) },
            { dispose: () => hooks.removeAction('ai.chat.stream:action:complete', complete) },
            { dispose: () => hooks.removeAction('ai.chat.send:action:after', after) });
    }
    if (scenario === 'persistence-failure' || scenario === 'lookup-persistence-failure') {
        const failWrite = (_key: unknown, row: { role: string; data?: { tool_call_id?: string } }) => {
            if (row.role === 'tool' && (scenario === 'persistence-failure' || row.data?.tool_call_id === 'unsaved-read'))
                throw new Error('Fixture tool-result database write failed');
        };
        originDb.messages.hook('creating', failWrite);
        handles.push({ dispose: () => originDb.messages.hook('creating').unsubscribe(failWrite) });
    }
    subscription = liveQuery(readSnapshot).subscribe(({ rows, executions, foreignResults, resolvedLengths }) => {
        for (const entry of executions as { callId: string; startedAt: number; endedAt?: number }[])
            timings.set(entry.callId, { startedAt: entry.startedAt, endedAt: entry.endedAt });
        for (const row of rows) for (const call of (row.data?.tool_calls ?? []) as ToolCallInfo[])
            if (call.id) generationStates.set(call.id, String(row.data?.generation_state ?? 'streaming'));
        calls.value = rows.flatMap(row => (row.data?.tool_calls ?? []) as ToolCallInfo[]);
        const results = rows.filter(row => row.role === 'tool').map(row => ({
            callId: row.data?.tool_call_id, status: row.data?.tool_status, content: row.data?.content,
            resolvedLength: resolvedLengths[row.id], threadId: row.thread_id, generationId: rows.find(parent => parent.id === row.data?.parent_assistant_id)?.data?.generation_id,
        }));
        snapshot.value = JSON.stringify({ threadId: originThread, executions, results, calls: calls.value, foreignResults });
        updateInspector();
    });
    if (scenario === 'adapter-conformance') {
        const { exerciseAdapterConformance } = await import('./ai-adapter-conformance');
        adapterConformance.value = JSON.stringify(await exerciseAdapterConformance(originDb, originThread));
    }
    ready.value = true;
});
function updateInspector() {
    const call = calls.value.find(call => call.id === selectedId.value);
    if (!call) { inspector.value = '{}'; return; }
    const saved = JSON.parse(snapshot.value).results.some((result: { callId: string }) => result.callId === call.id);
    inspector.value = JSON.stringify({ callId: call.id, name: call.name, runtime: 'client', status: call.status,
        validation: call.id && timings.has(call.id) ? 'accepted' : 'not executed',
        ...(call.id ? timings.get(call.id) : {}), completedAt: call.completedAt,
        persistence: saved ? 'saved' : 'unsaved', modelContinuation: call.id ? generationStates.get(call.id) : 'unknown',
        outcome: call.outcome ?? null, errorCode: call.status === 'error' && call.outcome ? call.outcome.toUpperCase() : null,
        arguments: '[redacted]', result: '[redacted]',
    }, null, 2);
}
onBeforeUnmount(() => { subscription?.unsubscribe(); handles.forEach(handle => handle.dispose()); });
</script>
<template>
    <main class="h-dvh flex flex-col min-w-0">
        <nav class="flex flex-wrap gap-2 p-2" :data-navigation-state="navigationPending ? 'pending' : 'ready'" :data-active-thread="threadId">
            <template v-if="scenario === 'preferences'">
                <UButton @click="showAiDefaults = !showAiDefaults">AI defaults</UButton>
                <UButton @click="failNextToolSave = true">Fail next tool save</UButton>
                <UButton @click="threadId = ''; history = []">New draft</UButton>
            </template>
            <UButton @click="releaseSlow">Release slow tool</UButton>
            <UButton :disabled="!ready || navigationPending" @click="switchConversation">Switch conversation</UButton>
            <UButton :disabled="!ready || navigationPending" @click="switchWorkspace">Switch workspace</UButton>
            <UButton :disabled="!ready || navigationPending" @click="returnToOrigin">Return to origin</UButton>
            <details>
                <summary>Tool Call Inspector</summary>
                <select v-model="selectedId" aria-label="Inspect tool call" @change="updateInspector">
                    <option value="">Select a call</option>
                    <option v-for="call in calls" :key="call.id" :value="call.id">{{ call.id }}</option>
                </select>
                <pre data-tool-inspector>{{ inspector }}</pre>
            </details>
        </nav>
        <AiPage v-if="ready && showAiDefaults" class="overflow-auto" />
        <ChatContainer v-else-if="ready" :thread-id="threadId || undefined" :message-history="history" pane-id="chat-tools-journey" class="flex-1 min-h-0" />
        <div v-if="ready && scenario === 'adapter-conformance'" hidden>
            <div data-empty-router-selector><ModelVariantSelect :options="[]" aria-label="Unavailable router options" /></div>
            <div data-empty-router-settings><ChatSettingsPopover :variant-options="[]" /></div>
        </div>
        <div v-if="ready && scenario === 'custom-router-options'" data-custom-router-options>
            <div data-custom-router-selector><ModelVariantSelect v-model="fixtureRouterOption" :options="fixtureRouterOptions" aria-label="Fixture router options" /></div>
            <div data-custom-router-settings><ChatSettingsPopover v-model:model-variant="fixtureRouterOption" :variant-options="fixtureRouterOptions" /></div>
            <output data-custom-router-selection>{{ fixtureRouterOption }}</output>
        </div>
        <output v-if="snapshot" data-fixture-snapshot hidden>{{ snapshot }}</output>
        <output data-adapter-conformance hidden>{{ adapterConformance }}</output>
        <output data-hook-trace hidden>{{ JSON.stringify(hookTrace) }}</output>
    </main>
</template>
