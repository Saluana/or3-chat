import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { setHookEngine } from '~/core/hooks/useHooks';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evictWorkspaceDb, setActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { type CloudTurn } from '~~/shared/mcp/cloud-agents';
import { toolAction, type ToolReview } from '~~/shared/mcp/agent-tools';
import { createCloudAgents } from '../cloudAgents';
import { setCloudAgents } from '../useCloudAgents';
import { clientSpec, runAgentTool } from '../agentTools';
import { cloudAgentRow } from './fake-cloud';

const session = vi.hoisted(() => ({
    authenticated: true, user: { id: 'owner' }, workspace: { id: '' }, role: 'owner',
}));
vi.mock('~/composables/auth/useLocalWorkspaceSession', async original => ({
    ...await original<typeof import('~/composables/auth/useLocalWorkspaceSession')>(),
    getLocalWorkspaceSession: () => session,
}));
vi.mock('#imports', async original => ({
    ...await original<typeof import('#imports')>(),
    defineNuxtPlugin: (plugin: unknown) => plugin,
    useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }),
}));

let db: Or3DB;
let workspace: string;
let dispose: (() => void) | undefined;
beforeEach(async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    workspace = session.workspace.id = crypto.randomUUID();
    db = setActiveWorkspaceDb(workspace);
    await db.open();
});
afterEach(async () => {
    setHookEngine(null);
    dispose?.();
    dispose = undefined;
    setCloudAgents(null);
    setActiveWorkspaceDb(null);
    evictWorkspaceDb(workspace);
    await Dexie.delete(db.name);
});

function fixture() {
    const handler = vi.fn(async (input: Record<string, unknown>) => String(input.title));
    const tool = useToolRegistry().registerTool({
        type: 'function', function: { name: 'notes_append', description: 'Append a note',
            parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
    }, handler, { runtime: 'client', ownerPluginId: 'notes', enabled: false, requiresChatOptIn: true, widgetRevision: 'v1' });
    dispose = tool.dispose;
    const agent = cloudAgentRow({ tools: true });
    const review: ToolReview = {
        requestId: crypto.randomUUID(), callId: 'first', version: crypto.randomUUID(),
        name: 'notes_append', mode: 'ask', runtime: 'client', arguments: { title: 'sample' }, state: 'pending', started: 1,
    };
    const turn: CloudTurn = {
        requestId: review.requestId, clientId: 'client', text: 'Append note', state: 'fetched', order: 1,
        createdAt: 100, alert: 'accepted', tools: [review],
    };
    const permission = { spec: clientSpec(tool)!, mode: review.mode, version: review.version };
    const request = vi.fn(async (method: string, path: string, data?: unknown): Promise<unknown> => {
        expect(method).toBe('POST');
        expect(path).toBe('/grok-1/tools');
        const decision = toolAction.parse(data);
        if (decision.action === 'claim') return { claim: crypto.randomUUID(), permission, args: review.arguments };
        return {};
    });
    const cloud = createCloudAgents({ scope: () => workspace, newId: crypto.randomUUID.bind(crypto), request });
    cloud.state.agents.push(agent);
    cloud.chat(agent.id).turns.push(turn);
    return { cloud, request, handler, tool, permission, review, run: () => runAgentTool(cloud, agent.id, review) };
}

it('uses the registered handler with an independent agent grant and leaves chat disabled', async () => {
    const { run, handler, request, tool } = fixture();
    await run();
    expect(handler).toHaveBeenCalledExactlyOnceWith({ title: 'sample' }, expect.objectContaining({ origin: 'agent', workspaceId: workspace }));
    expect(request.mock.calls.map(c => c[2])).toMatchObject([
        { action: 'claim' }, { action: 'verify' }, { action: 'finish', output: { state: 'done', result: 'sample' } },
    ]);
    expect(tool.enabled.value).toBe(false);
});

it.each(['plugin', 'revision', 'schema', 'unavailable', 'stopped'])('blocks a changed %s before the handler', async change => {
    const { run, handler, request, permission, tool } = fixture();
    if (change === 'plugin') permission.spec.plugin = 'different';
    if (change === 'revision') permission.spec.revision = 'v2';
    if (change === 'schema') permission.spec.parameters = { type: 'object' };
    if (change === 'unavailable') tool.available = () => false;
    if (change === 'stopped') {
        const original = request.getMockImplementation()!;
        request.mockImplementation(async (method, path, data) => {
            if (toolAction.parse(data).action === 'verify') throw Error('stopped');
            return original(method, path, data);
        });
    }
    await run();
    expect(handler).not.toHaveBeenCalled();
    expect(request.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'finish', output: { state: 'failed' } });
});

it('does not execute a claim that arrives after an account change', async () => {
    const { cloud, run, request, handler } = fixture();
    request.mockImplementationOnce(async () => { cloud.reset(); return {}; });
    await expect(run()).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
});
