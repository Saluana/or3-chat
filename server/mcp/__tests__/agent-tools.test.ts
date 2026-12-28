import { expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { recordCipher } from '../adapter';
import { catalog, configure, decide, invoke, result, reviews } from '../agent-tools';
import { discover, permissions } from '../tool-discovery';
import { registerInbox } from '../tools';
import { registerServerTool } from '../../utils/chat/tool-registry';
import { asyncStore, openInboxSqlite, type SyncInboxStore } from './sqlite';
import { toolAction, type ToolSpec } from '../../../shared/mcp/agent-tools';

const spec: ToolSpec = {
    name: 'notes_append', runtime: 'client', plugin: 'notes', revision: 'v1', description: 'Append to a note.',
    parameters: { type: 'object', required: ['title'], properties: { title: { type: 'string' } }, additionalProperties: false },
};

function activate(store: SyncInboxStore, key: string) {
    const who = { owner: 'test', workspace: 'work' };
    const { id } = store.invite(who, key, key, 1);
    store.pair(who, key, key, 'test', 1);
    store.confirm(id, 'test');
    store.routine(id);
    store.reply(id, store.read(id)!.requestId, 'test');
    return store.get(id)!;
}

it('pages compact summaries and sends just one requested schema', () => {
    const grants = Array.from({ length: 22 }, (_, i) => ({
        spec: { ...spec, name: 'notes_' + i }, version: crypto.randomUUID(), mode: 'ask' as const,
    }));
    const first = discover(grants, { query: 'NOTES' });
    expect(first.tools).toHaveLength(8);
    expect(JSON.stringify(first)).not.toContain('inputSchema');
    expect(discover(grants, { offset: first.nextOffset }).tools[0]).not.toEqual(first.tools[0]);
    expect(discover(grants, { name: 'notes_2' }).tools).toMatchObject([{ inputSchema: spec.parameters }]);
    expect(discover(grants, { query: 'notes_21' }).tools).toMatchObject([{ inputSchema: spec.parameters }]);
    expect(discover(grants, { query: 'another' }).tools).toEqual([]);
});

it('requires an active fetched message, validates input and grants a single device claim', async () => {
    const db = await openInboxSqlite();
    try {
        const { store } = db;
        const g = activate(store, 'a');
        const other = activate(store, 'b');
        const { requestId } = store.send(g.id, 'first', 'message');
        const input = { requestId, callId: 'one', name: spec.name, arguments: { title: 'abc' } };
        await configure(store, g, { action: 'set', spec, mode: 'ask', previous: null });
        const { version } = (await permissions(store, g))[0]!;
        expect(await permissions(store, other)).toEqual([]);
        await expect(invoke(store, g, input)).rejects.toThrow();
        store.read(g.id);
        await expect(invoke(store, other, input)).rejects.toThrow();
        await expect(invoke(store, g, { ...input, name: 'other' })).rejects.toThrow();
        await expect(invoke(store, g, { ...input, arguments: {} })).rejects.toThrow();
        expect(await invoke(store, g, input)).toEqual({ state: 'pending' });
        await expect(invoke(store, g, { ...input, arguments: { title: 'change' } })).rejects.toThrow();
        const ref = { requestId, callId: 'one', version };
        await expect(decide(store, g, { ...ref, action: 'claim', mode: 'allow' })).rejects.toThrow();
        const claim = () => decide(store, g, { ...ref, action: 'claim', mode: 'ask' });
        const attempts = await Promise.allSettled([claim(), claim()]);
        const wins = attempts.filter(a => a.status === 'fulfilled');
        expect(wins).toHaveLength(1);
        const key = wins[0]!.value.claim!;
        const finish = (token: string) => decide(store, g, { ...ref, action: 'finish', claim: token,
            output: { state: 'done', result: 'private' } });
        await expect(finish(crypto.randomUUID())).rejects.toThrow();
        expect(JSON.stringify(await reviews(store, g, requestId))).not.toContain(key);
        await finish(key);
        await expect(finish(key)).rejects.toThrow();
        expect(await invoke(store, g, input)).toEqual({ state: 'done', result: 'private' });
        expect(JSON.stringify(await reviews(store, g, requestId))).not.toContain('private');
        await configure(store, g, { action: 'set', spec, mode: 'off', previous: version });
        expect(await result(store, g, ref)).toEqual({ state: 'denied' });
        await expect(configure(store, g, { action: 'set', spec, mode: 'allow', previous: version })).rejects.toThrow();
        await configure(store, g, { action: 'set', spec, mode: 'allow', previous: null });
        expect(await invoke(store, g, input)).toEqual({ state: 'denied' });
        store.stop(g.id, requestId);
        await expect(result(store, g, ref)).rejects.toThrow();
    } finally { await db.destroySqliteDb(); }
});

it.each(['sync', 'async'])('invokes an approved server tool only once with a %s store', async mode => {
    const db = await openInboxSqlite();
    const grant = activate(db.store, 'active');
    const store = mode === 'async' ? asyncStore(db.store) : db.store;
    let runs = 0;
    const remove = registerServerTool({ type: 'function', function: {
        name: 'test_tool', description: 'Example', parameters: spec.parameters,
    } }, async () => String(++runs), { runtime: 'server' });
    let mayUseTools = true;
    const server = new McpServer({ name: 'or3', version: '1' });
    registerInbox(server, async () => ({ grant, store, mayUseTools }), () => undefined,
        { store, origin: 'https://test.invalid', cipher: recordCipher(Buffer.alloc(32), 'test') });
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    try {
        await Promise.all([server.connect(far), client.connect(near)]);
        const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
        expect((await call('or3_list_tools')).structuredContent).toEqual({ tools: [] });
        const tool = (await catalog(store, grant)).server.find(s => s.name === 'test_tool')!;
        await configure(store, grant, { action: 'set', spec: tool, mode: 'allow', previous: null });
        const { requestId } = await store.send(grant.id, 'msg', 'Example');
        expect((await call('inbox_read')).structuredContent).toMatchObject({ items: [{ toolsAvailable: true }] });
        const args = { name: tool.name, arguments: { title: 'first' }, requestId, callId: 'single' };
        for (let i = 0; i < 2; i++) {
            expect((await call('or3_call_tool', args)).structuredContent).toEqual({ state: 'done', result: '1' });
        }
        expect(runs).toBe(1);
        mayUseTools = false;
        expect((await call('or3_tool_result', { requestId, callId: 'single' })).isError).toBe(true);
        expect((await call('or3_list_tools')).isError).toBe(true);
    } finally { remove(); await client.close(); await db.destroySqliteDb(); }
});

it('remembers only an explicit, completed approval for the same tool and connection', async () => {
    const db = await openInboxSqlite();
    try {
        const { store } = db;
        const grant = activate(store, 'one');
        const other = activate(store, 'two');
        for (const g of [grant, other]) await configure(store, g, { action: 'set', spec, mode: 'ask', previous: null });
        const { version } = (await permissions(store, grant))[0]!;
        const { requestId } = store.send(grant.id, 'one', 'message');
        store.read(grant.id);
        const input = { requestId, callId: 'declined', name: spec.name, arguments: { title: 'x' } };
        await invoke(store, grant, input);
        await decide(store, grant, { action: 'deny', requestId, callId: input.callId, version });
        expect(await result(store, grant, input)).toEqual({ state: 'denied' });
        for (const state of ['failed', 'uncertain', 'done'] as const) {
            const ref = { requestId, callId: state, version };
            await invoke(store, grant, { ...input, callId: state });
            const action = toolAction.parse({ action: 'claim', ...ref, mode: 'ask', remember: true });
            if (action.action !== 'claim') throw Error('Expected a claim');
            const { claim } = await decide(store, grant, action);
            expect((await permissions(store, grant))[0]?.mode).toBe('ask');
            await decide(store, grant, { action: 'finish', ...ref, claim: claim!, output: { state, result: 'ok' } });
            expect((await result(store, grant, ref)).state).toBe(state);
            expect((await permissions(store, grant))[0]?.mode).toBe(state === 'done' ? 'allow' : 'ask');
        }
        expect((await permissions(store, other))[0]?.mode).toBe('ask');
        expect((await permissions(store, grant))[0]?.version).not.toBe(version);
        await expect(configure(store, grant, { action: 'set', spec, mode: 'off', previous: version })).rejects.toThrow();
        store.stop(grant.id, requestId);
        const next = store.send(grant.id, 'two', 'another message');
        store.read(grant.id);
        await invoke(store, grant, { ...input, requestId: next.requestId });
        expect((await reviews(store, grant, next.requestId))[0]?.mode).toBe('allow');
    } finally { await db.destroySqliteDb(); }
});
