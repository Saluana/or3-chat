import { updateChatToolPreferences } from '../tool-preferences';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRef, nextTick } from 'vue';
import {
    getServerTool,
    listServerTools,
    registerServerTool,
    unregisterServerTool,
    validateServerToolRequest,
} from '../../../../server/utils/chat/tool-registry';
import type { ToolDefinition } from '../types';
import { defaultToolSelections, sanitizeToolOverrides } from '../tool-preferences';
import { useToolRegistry } from '../tool-registry';
import Dexie from 'dexie';
import { getDb, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { setHookEngine } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setKvByName } from '~/db/kv';
import { testRuntimeConfig } from '~~/tests/setup';

function definition(name: string, runtime?: ToolDefinition['runtime']): ToolDefinition {
    return {
        type: 'function',
        function: {
            name,
            description: `${name} description`,
            parameters: { type: 'object', properties: {} },
        },
        ...(runtime ? { runtime } : {}),
    };
}

describe('V1 client tool registry profile', () => {
    const registry = useToolRegistry();
    let originalSsrAuth: boolean;

    beforeEach(async () => {
        setHookEngine(createTypedHookEngine(createHookEngine()));
        originalSsrAuth = testRuntimeConfig.value.public.ssrAuthEnabled as boolean;
        testRuntimeConfig.value.public.ssrAuthEnabled = false;
        await setActiveWorkspaceDb('workspace-a').open();
        await getDb().threads.put({ id: 'thread-a', title: 'Attached conversation', project_id: null,
            created_at: 1, updated_at: 1, deleted: false, clock: 0, forked: false, status: 'active', pinned: false });
        for (const tool of registry.listTools.value) registry.unregisterTool(tool.definition.function.name);
        localStorage.clear();
    });

    afterEach(async () => {
        for (const tool of registry.listTools.value) registry.unregisterTool(tool.definition.function.name);
        vi.useRealTimers();
        vi.restoreAllMocks();
        const name = getDb().name;
        setActiveWorkspaceDb(null);
        evictWorkspaceDb('workspace-a');
        await Dexie.delete(name);
        testRuntimeConfig.value.public.ssrAuthEnabled = originalSsrAuth;
    });

    it.each(['chat toggle off', 'toggled off', 're-registered', 'control'])('preserves completed tool results when %s after a side effect', async mode => {
        let sideEffects = 0;
        const def = definition('create_ticket', 'client');
        const handler = async () => {
            sideEffects++;
            if (mode === 'chat toggle off') await updateChatToolPreferences(getDb(), { threadId: 'thread-a', isValid: () => true }, v => ({ ...v, tools: { ...v.tools, create_ticket: false } }));
            if (mode === 'toggled off') registry.setEnabled('create_ticket', false);
            if (mode === 're-registered') registry.registerTool(definition('create_ticket', 'client'), handler, { override: true });
            return JSON.stringify({ created: 'TICKET-1' });
        };
        registry.registerTool(def, handler, { override: true });
        await nextTick();
        const out = await registry.executeTool('create_ticket', '{}', {
            subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: 'm', callId: 'c', requestId: 'r',
            abortSignal: new AbortController().signal } as never);
        expect(sideEffects).toBe(1); if(mode==="chat toggle off" || mode==="re-registered") expect(out.error).toContain("withheld"); else expect(out.result).toContain("TICKET-1");
    });

    it('honors tool selections locally and preserves them during remote chat', async () => {
        registry.registerTool(definition('portable_file', 'client'), () => '', { ownerPluginId: 'third-party', requiresChatOptIn: true });
        registry.registerTool(definition('paint_picture', 'client'), () => '', { requiresChatOptIn: true, defaultForNewChats: true });
        const tools = defaultToolSelections([], {});
        const enabled = () => registry.getEnabledDefinitions(undefined, { enabled: true, tools }).map(tool => tool.function.name);
        expect(enabled()).toEqual(['paint_picture']);
        tools.portable_file = true;
        const remote = vi.spyOn(await import('~/utils/remote-access'), 'isRemoteAccess').mockReturnValue(true);
        try { expect(enabled()).toEqual([]); } finally { remote.mockRestore(); }
        expect(enabled()).toContain('portable_file');
    });

    it('bounds tool overrides by key length and entry count', () => {
        const overrides = sanitizeToolOverrides({ ['x'.repeat(129)]: true, ['y'.repeat(128)]: false,
            ...Object.fromEntries(Array.from({ length: 130 }, (_, i) => ['tool' + i, true])) });
        expect(Object.keys(overrides)).toHaveLength(128);
        expect(overrides['x'.repeat(129)]).toBeUndefined();
        expect(overrides['y'.repeat(128)]).toBe(false);
    });

    it('advertises and executes origin-scoped tools only in the attached conversation', async () => {
        const handler = vi.fn(() => '{"ok":true}');
        registry.registerTool(definition('origin_scoped', 'client'), handler, {
            enabled: true,
            available: context => context.workspaceId === 'workspace-a' && context.threadId === 'thread-a',
        });
        expect(registry.getEnabledDefinitions()).toEqual([]);
        expect(registry.getEnabledDefinitions({ workspaceId: 'workspace-b', threadId: 'thread-a' })).toEqual([]);
        expect(registry.getEnabledDefinitions({ workspaceId: 'workspace-a', threadId: 'thread-a' })).toHaveLength(1);
        const rejected = await registry.executeTool('origin_scoped', '{}');
        expect(rejected.error).toContain('unavailable'); expect(handler).not.toHaveBeenCalled();
        await setKvByName('chat-tools:thread-a', JSON.stringify({ enabled: true, tools: {} }));
        const result = await registry.executeTool('origin_scoped', '{}', {
            subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: 'message', callId: 'call', requestId: 'request', abortSignal: new AbortController().signal,
        });
        expect(result.result).toBe('{"ok":true}'); expect(handler).toHaveBeenCalledOnce();
        await setKvByName('chat-tools:thread-a', JSON.stringify({ enabled: false, tools: {} }));
        const disabled = await registry.executeTool('origin_scoped', '{}', {
            subject: null, workspaceId: 'workspace-a', threadId: 'thread-a', messageId: 'message', callId: 'disabled-call', requestId: 'request', abortSignal: new AbortController().signal,
        });
        expect(disabled.error).toContain('disabled');
        expect(handler).toHaveBeenCalledOnce();
    });

    it('rejects duplicates, overrides by identity, exposes refs, and normalizes runtime hints', () => {
        const def = definition('profile_client_tool', 'client');
        const first = registry.registerTool(def, () => 'first', {
            workflowPolicy: {
                sideEffect: 'reversible',
                approval: 'always',
                parallelSafe: false,
                permissions: ['workspace.write'],
            },
        });
        expect(registry.getTool(def.function.name)).toBe(first);
        expect(registry.listTools.value[0]).toBe(first);
        expect(isRef(first.enabled)).toBe(true);
        expect(isRef(first.lastError)).toBe(true);
        expect(first.runtime).toBe('client');
        expect(first.definition).not.toBe(def);
        expect(first.definition.runtime).toBe('client');
        expect(first.workflowPolicy).toEqual({
            sideEffect: 'reversible',
            approval: 'always',
            parallelSafe: false,
            permissions: ['workspace.write'],
        });
        expect(() => registry.registerTool(def, () => 'duplicate')).toThrow(
            'Tool "profile_client_tool" is already registered. Use override: true to replace it.'
        );

        const second = registry.registerTool(def, () => 'second', { override: true, runtime: 'server' });
        expect(second).not.toBe(first);
        expect(second.runtime).toBe('server');
        expect(second.definition.runtime).toBe('server');
        expect(first.dispose()).toBe(false);
        expect(second.dispose()).toBe(true);
    });

    it('stops the replaced registration watcher before publishing its replacement', () => {
        const def = definition('profile_watcher_tool');
        const first = registry.registerTool(def, () => 'first');
        const stop = vi.fn(first._stopWatcher);
        first._stopWatcher = stop;
        const second = registry.registerTool(def, () => 'second', { override: true });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(registry.getTool(def.function.name)).toBe(second);
        second.dispose();
    });

    it('round-trips enabled preference through or3.tools.enabled with frozen precedence', async () => {
        vi.useFakeTimers();
        const name = 'profile_preference_tool';
        localStorage.setItem('or3.tools.enabled', JSON.stringify({ [name]: false }));
        const registered = registry.registerTool(
            { ...definition(name), defaultEnabled: true },
            () => 'ok'
        );
        expect(registered.enabled.value).toBe(false);

        registry.setEnabled(name, true);
        await nextTick();
        await vi.advanceTimersByTimeAsync(300);
        expect(JSON.parse(localStorage.getItem('or3.tools.enabled') ?? '{}')).toMatchObject({ [name]: true });
        registered.dispose();
    });

    it.each([true, false])('retains an unloaded tool preference opposite to default %s, including before debounce', async (defaultEnabled) => {
        vi.useFakeTimers();
        const name = `unloaded_${defaultEnabled}`;
        const def = { ...definition(name), defaultEnabled };
        const first = registry.registerTool(def, () => 'ok');
        registry.setEnabled(name, !defaultEnabled);
        first.dispose();
        const replacement = registry.registerTool(def, () => 'ok');
        expect(replacement.enabled.value).toBe(!defaultEnabled);
        registry.unregisterTool(name);
        await nextTick();
        await vi.advanceTimersByTimeAsync(300);
        expect(JSON.parse(localStorage.getItem('or3.tools.enabled') ?? '{}')[name]).toBe(!defaultEnabled);
        expect(registry.registerTool(def, () => 'ok').enabled.value).toBe(!defaultEnabled);
    });

    it('lets explicit enabled state override storage and definition defaults', () => {
        const name = 'profile_enabled_precedence';
        localStorage.setItem('or3.tools.enabled', JSON.stringify({ [name]: false }));
        const registered = registry.registerTool(
            { ...definition(name), defaultEnabled: false },
            () => 'ok',
            { enabled: true }
        );
        expect(registered.enabled.value).toBe(true);
    });

    it('honors the documented nested ui.defaultEnabled value', () => {
        const name = 'profile_nested_default_enabled';
        const registered = registry.registerTool(
            {
                ...definition(name),
                ui: { defaultEnabled: false },
            },
            () => 'ok'
        );

        expect(registered.enabled.value).toBe(false);
    });
});

describe('V1 server tool registry profile', () => {
    beforeEach(() => {
        for (const tool of listServerTools()) unregisterServerTool(tool.definition.function.name);
    });

    afterEach(() => {
        for (const tool of listServerTools()) unregisterServerTool(tool.definition.function.name);
    });

    it('rejects duplicates, applies runtime precedence, and returns an exact-owner disposer', () => {
        const def = definition('profile_server_tool', 'server');
        const stale = registerServerTool(def, () => 'first');
        expect(() => registerServerTool(def, () => 'duplicate')).toThrow(
            'Tool "profile_server_tool" is already registered.'
        );
        const current = registerServerTool(def, () => 'second', {
            override: true,
            runtime: 'hybrid',
            timeoutMs: 1234,
            workflowPolicy: {
                sideEffect: 'destructive',
                approval: 'always',
                parallelSafe: false,
            },
        });
        expect(getServerTool(def.function.name)).toMatchObject({
            runtime: 'hybrid',
            timeoutMs: 1234,
            workflowPolicy: {
                sideEffect: 'destructive',
                approval: 'always',
                parallelSafe: false,
            },
        });
        expect(stale()).toBe(false);
        expect(current()).toBe(true);
        expect(current()).toBe(false);
    });

    it('uses client runtime hints to skip server binding but otherwise requires definition parity', () => {
        const def = definition('profile_runtime_hint', 'hybrid');
        expect(validateServerToolRequest([def], { [def.function.name]: 'client' }, true)).toEqual({ valid: true });
        expect(validateServerToolRequest([def], {}, true)).toMatchObject({
            valid: false,
            error: 'Server tool "profile_runtime_hint" is not registered.',
        });
        registerServerTool(def, () => 'ok');
        expect(validateServerToolRequest([def], {}, true)).toEqual({ valid: true });
        const changed = structuredClone(def);
        changed.function.description = 'changed';
        expect(validateServerToolRequest([changed], {}, true)).toMatchObject({
            valid: false,
            error: expect.stringContaining('does not match') as unknown,
        });
    });
});
