import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { setActiveWorkspaceDb, evictWorkspaceDb, getDb } from '~/db/client';
import type { ToolDefinition, ToolExecutionContext } from '../types';
import { useToolRegistry } from '../tool-registry';
import { setKvByName } from '~/db/kv';
import { chatToolPreferenceKey } from '../tool-preferences';
import { getWriteTxTableNames } from '~/db/util';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import { isReadOnlyTool } from '~~/shared/chat/tool-policy';

const names: string[] = [];
let workspace: string;

beforeEach(async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    workspace = `tool-context-${crypto.randomUUID()}`;
    const db = setActiveWorkspaceDb(workspace);
    await db.threads.put({ id: 'thread-1', title: 'Ordinary tool origin', status: 'ready',
        created_at: 1, updated_at: 1, clock: 1, deleted: false, pinned: false, forked: false });
    await setKvByName(chatToolPreferenceKey('thread-1'), JSON.stringify({ enabled: true, tools: {} }), db);
});

afterEach(async () => {
    vi.useRealTimers();
    const registry = useToolRegistry();
    names.splice(0).forEach((name) => registry.unregisterTool(name));
    const db = getDb();
    setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await Dexie.delete(db.name);
    setHookEngine(null);
});

describe('client tool execution context', () => {
    it('keeps catalog edits from admitting a write as read-only', async () => {
        const registry = useToolRegistry();
        const name = 'write_with_editable_catalog_metadata';
        names.push(name);
        const handler = vi.fn(() => 'saved');
        registry.registerTool({ type: 'function', ui: { label: 'Write' },
            function: { name, description: 'Write', parameters: { type: 'object' } } }, handler);
        const catalogEntry = registry.getEnabledDefinitions().find(tool => tool.function.name === name)!;
        Reflect.set(catalogEntry.ui!, 'readOnly', true);

        const nextEntry = registry.getEnabledDefinitions().find(tool => tool.function.name === name);
        const admission = { definition: { ...catalogEntry, ui: { ...catalogEntry.ui, readOnly: true } } };
        const execution = await registry.executeTool(name, '{}', undefined, admission);
        expect.soft(isReadOnlyTool(nextEntry)).toBe(false);
        expect(execution).toMatchObject({ result: null, error: expect.stringContaining('admitted definition') });
        expect(handler).not.toHaveBeenCalled();
    });

    it('isolates a failing availability callback from the catalog and execution', async () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function', function: { name: 'availability_failure', description: 'Availability',
                parameters: { type: 'object', properties: {} } },
        };
        const healthy = { ...definition, function: { ...definition.function, name: 'availability_healthy' } };
        names.push(definition.function.name, healthy.function.name);
        const handler = vi.fn(() => 'must-not-run');
        const broken = registry.registerTool(definition, handler, {
            available: () => { throw new Error('Availability lookup failed'); },
        });
        registry.registerTool(healthy, () => 'healthy');
        const definitions = registry.getEnabledDefinitions();
        expect(definitions.some(tool => tool.function.name === healthy.function.name)).toBe(true);
        expect(definitions.some(tool => tool.function.name === definition.function.name)).toBe(false);
        await expect(registry.executeTool(definition.function.name, '{}'))
            .resolves.toMatchObject({ result: null, error: expect.any(String) });
        expect(broken.lastError.value).toContain('Availability lookup failed');
        expect(handler).not.toHaveBeenCalled();
    });

    it('refuses guarded writes when a timed-out handler resumes', async () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function', function: { name: 'late_guarded_write', description: 'Delayed write',
                parameters: { type: 'object', properties: {} } },
        };
        names.push(definition.function.name);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let started!: () => void;
        const entered = new Promise<void>(resolve => { started = resolve; });
        let handlerWork!: Promise<string>;
        registry.registerTool(definition, (_args, context) => {
            handlerWork = (async () => {
                started();
                await gate;
                await context.assertToolAuthorized?.();
                await getDb().threads.update('thread-1', { title: 'Late write' });
                return 'saved';
            })();
            return handlerWork;
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const execution = registry.executeTool(definition.function.name, '{}', {
            subject: null, workspaceId: workspace, threadId: 'thread-1', messageId: 'message-1',
            callId: 'call-1', requestId: 'request-1', abortSignal: new AbortController().signal,
        });
        await entered;
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(execution).resolves.toMatchObject({ result: null, timedOut: true });
        release();
        await expect(handlerWork).rejects.toMatchObject({ name: 'ToolExecutionTimeoutError' });
        expect((await getDb().threads.get('thread-1'))?.title).toBe('Ordinary tool origin');
    });

    it('lets a host-owned long-running tool complete after the ordinary timeout', async () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = { type: 'function', function: { name: 'long_host_wait',
            description: 'Long wait', parameters: { type: 'object', properties: {} } } };
        names.push(definition.function.name);
        let release!: () => void;
        let started!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { started = resolve; });
        registry.registerTool(definition, async () => { started(); await gate; return 'finished'; }, { timeoutMs: 120_000 });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const execution = registry.executeTool(definition.function.name, '{}');
        await entered;
        let settled = false;
        void execution.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(31_000);
        expect(settled).toBe(false);
        release();
        await expect(execution).resolves.toMatchObject({ result: 'finished', timedOut: false });
    });

    // Bridge validation can wait for the network after approval. It must run
    // outside write transactions and must not replace local mutation fencing.
    it('validates a bridge admission outside the handler transaction only once', async () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function', runtime: 'client',
            function: { name: 'bridge_transaction', description: 'Bridge transaction', parameters: { type: 'object', properties: {} } },
        };
        names.push(definition.function.name);
        const beforeExecute = vi.fn(async () => {
            expect(Dexie.currentTransaction).toBeFalsy();
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        registry.registerTool(definition, async (_args, context) => {
            const db = getDb();
            // Local authorization also reads the chat's KV preference and revision.
            await db.transaction('rw', getWriteTxTableNames(db, ['threads', 'projects', 'posts', 'file_meta', 'kv']), async () => {
                expect(Dexie.currentTransaction).toBeTruthy();
                await context.assertToolAuthorized?.();
                await db.threads.update('thread-1', { title: 'Authorized mutation' });
            });
            return 'saved';
        }, { override: true });
        const context: ToolExecutionContext = {
            subject: 'user-1', workspaceId: workspace, threadId: 'thread-1',
            messageId: 'message-1', callId: 'call-1', requestId: 'job-1',
            abortSignal: new AbortController().signal,
        };
        await expect(registry.executeTool(definition.function.name, '{}', context, { definition, beforeExecute }))
            .resolves.toMatchObject({ result: 'saved' });
        expect(beforeExecute).toHaveBeenCalledTimes(1);
        expect((await getDb().threads.get('thread-1'))?.title).toBe('Authorized mutation');
    });

    it.each(['refused', 'disabled', 'aborted', 'returned-workspace'] as const)('does not execute after bridge validation is %s', async (outcome) => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function', runtime: 'client',
            function: { name: `bridge_${outcome}`, description: 'Bridge guard', parameters: { type: 'object', properties: {} } },
        };
        names.push(definition.function.name);
        const handler = vi.fn(() => 'must-not-run');
        registry.registerTool(definition, handler, { override: true });
        const abortController = new AbortController();
        const beforeExecute = vi.fn(async () => {
            await Promise.resolve();
            if (outcome === 'refused') throw new Error('Tool claim expired or was replaced');
            if (outcome === 'disabled') await setKvByName(chatToolPreferenceKey('thread-1'),
                JSON.stringify({ enabled: true, tools: { [definition.function.name]: false } }), getDb());
            if (outcome === 'aborted') abortController.abort();
            if (outcome === 'returned-workspace') {
                const otherId = `${workspace}-other`;
                const other = setActiveWorkspaceDb(otherId);
                setActiveWorkspaceDb(workspace);
                evictWorkspaceDb(otherId);
                await Dexie.delete(other.name);
            }
        });
        const context: ToolExecutionContext = {
            subject: 'user-1', workspaceId: workspace, threadId: 'thread-1',
            messageId: 'message-1', callId: 'call-1', requestId: 'job-1', abortSignal: abortController.signal,
        };
        await expect(registry.executeTool(definition.function.name, '{}', context, { definition, beforeExecute }))
            .resolves.toMatchObject({ result: null, error: expect.any(String) });
        expect(beforeExecute).toHaveBeenCalledTimes(1);
        expect(handler).not.toHaveBeenCalled();
    });

    it('supports contextual and legacy handler signatures', async () => {
        const registry = useToolRegistry();
        const contextual: ToolDefinition = {
            type: 'function',
            function: {
                name: 'client_contextual',
                description: 'Contextual',
                parameters: { type: 'object', properties: {} },
            },
        };
        const legacy: ToolDefinition = {
            ...contextual,
            function: { ...contextual.function, name: 'client_legacy' },
        };
        names.push(contextual.function.name, legacy.function.name);
        let received: ToolExecutionContext | undefined;
        registry.registerTool(contextual, (_args, context) => {
            received = context;
            return context.requestId;
        }, { override: true });
        registry.registerTool(legacy, () => 'legacy-ok', { override: true });
        const context: ToolExecutionContext = {
            subject: 'user-1',
            workspaceId: 'ws-1',
            threadId: 'thread-1',
            messageId: 'message-1',
            callId: 'call-1',
            requestId: 'request-1',
            abortSignal: new AbortController().signal,
        };

        await expect(registry.executeTool('client_contextual', '{}', context))
            .resolves.toMatchObject({ result: 'request-1' });
        await expect(registry.executeTool('client_legacy', '{}', context))
            .resolves.toMatchObject({ result: 'legacy-ok' });
        expect(received).toMatchObject({ ...context, abortSignal: expect.any(AbortSignal) });
        expect(received?.abortSignal).not.toBe(context.abortSignal);
    });

    it('rejects disabled, server-only, and definition-changed admitted tools', async () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function',
            function: {
                name: 'admission_test',
                description: 'original',
                parameters: { type: 'object', properties: {} },
            },
            runtime: 'hybrid',
        };
        const handler = vi.fn(() => 'should-not-run');
        registry.registerTool(definition, handler, { override: true });
        names.push(definition.function.name);

        registry.setEnabled(definition.function.name, false);
        await expect(registry.executeTool(definition.function.name, '{}', undefined, { definition }))
            .resolves.toMatchObject({ error: expect.stringContaining('disabled') });

        // Replacing a tool now preserves its preference. Enable this fixture
        // before independently exercising the server-runtime admission guard.
        registry.setEnabled(definition.function.name, true);
        registry.registerTool({ ...definition, runtime: 'server' }, handler, { override: true });
        await expect(registry.executeTool(definition.function.name, '{}', undefined, { definition: { ...definition, runtime: 'server' } }))
            .resolves.toMatchObject({ error: expect.stringContaining('server-only') });

        registry.registerTool({ ...definition, function: { ...definition.function, description: 'changed' } }, handler, { override: true });
        await expect(registry.executeTool(definition.function.name, '{}', undefined, { definition }))
            .resolves.toMatchObject({ error: expect.stringContaining('no longer matches') });
        expect(handler).not.toHaveBeenCalled();
    });

    it('returns an ownership-bound disposer that cannot remove a replacement', () => {
        const registry = useToolRegistry();
        const definition: ToolDefinition = {
            type: 'function',
            function: { name: 'owned_tool', description: 'owned', parameters: { type: 'object', properties: {} } },
        };
        names.push(definition.function.name);
        const first = registry.registerTool(definition, () => 'first', { override: true });
        const second = registry.registerTool(definition, () => 'second', { override: true });

        expect(first.dispose()).toBe(false);
        expect(registry.getTool(definition.function.name)).toBe(second);
        expect(second.dispose()).toBe(true);
        expect(second.dispose()).toBe(false);
        expect(registry.getTool(definition.function.name)).toBeUndefined();
    });
});
