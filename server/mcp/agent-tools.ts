import { z } from 'zod';
import { permissions, grantList } from './tool-discovery';
import { randomUUID } from 'node:crypto';
import { validateToolArguments, validateToolDefinition } from '../../shared/chat/tool-schema';
import {
    TOOL_RUNNING_MS, sameSpec, toolOutcome, toolSpec, toolReview, type ToolAction, type ToolGrant, type ToolInput, type ToolReview, type ToolSpec,
} from '../../shared/mcp/agent-tools';
import { executeServerTool, getServerTool, listServerTools, type RegisteredServerTool } from '../utils/chat/tool-registry';
import type { Grant, InboxStore } from './store';

const callList = z.array(toolReview.extend({ remember: z.literal(true).optional(), claim: z.uuid().optional(), result: z.string().optional() }));
type Call = z.infer<typeof callList>[number];
type State = { grants: ToolGrant[]; calls: Call[] };
type Ref = Pick<ToolInput, 'requestId' | 'callId'>;
function fail(code = 'denied'): never { throw Error(code); }

// Only the server creates these two bounded arrays. Never expose claims or results in the owner's chat history.
function transaction<T>(store: InboxStore, grant: Grant, request: string | null,
    update: (state: State) => { value: T; changed?: boolean; remember?: boolean }) {
    if (!store.agentTools || grant.status !== 'active') fail();
    return store.agentTools(grant.id, request, (permissions, records) => {
        const state: State = { grants: grantList.parse(JSON.parse(permissions)), calls: callList.parse(JSON.parse(records)) };
        const { value, changed, remember } = update(state);
        if (!changed) return { value };
        const calls = request === null ? undefined : JSON.stringify(state.calls);
        if (request !== null && !remember) return { value, calls };
        const grants = JSON.stringify(state.grants);
        if (Buffer.byteLength(grants) > 512 * 1024) fail('too_long');
        return { value, grants, calls };
    });
}

function specFor(tool: RegisteredServerTool) {
    return toolSpec.parse({ ...tool.definition.function, runtime: 'server' });
}
function serverTool(spec: ToolSpec) {
    const tool = getServerTool(spec.name);
    if (!tool || tool.requiresJob || tool.runtime === 'client' || !sameSpec(specFor(tool), spec)) fail('conflict');
    return tool;
}
export async function catalog(store: InboxStore, grant: Grant) {
    return {
        grants: await permissions(store, grant),
        server: listServerTools().filter(tool => tool.runtime !== 'client' && !tool.requiresJob).map(specFor),
    };
}
function status(call: Call, grants: ToolGrant[]): ToolReview['state'] {
    if (!grants.some(g => g.version === call.version)) return 'denied';
    if (call.state === 'running' && Date.now() - call.started > TOOL_RUNNING_MS) return 'uncertain';
    return call.state;
}
export async function reviews(store: InboxStore, grant: Grant, request: string) {
    return transaction(store, grant, request, ({ grants, calls }) => ({
        value: calls.map(({ claim: _claim, remember: _remember, result: _result, ...call }) => ({ ...call, state: status(call, grants) })),
    }));
}
export async function result(store: InboxStore, grant: Grant, ref: Ref) {
    return transaction(store, grant, ref.requestId, ({ grants, calls }) => {
        const call = calls.find(c => c.callId === ref.callId) ?? fail();
        const state = status(call, grants);
        return { value: { state, ...(state === 'done' && { result: call.result }) } };
    });
}

export async function invoke(store: InboxStore, grant: Grant, input: ToolInput) {
    const permission = await transaction<ToolGrant | null>(store, grant, input.requestId, ({ grants, calls }) => {
        const old = calls.find(c => c.callId === input.callId);
        if (old) {
            if (old.name !== input.name || JSON.stringify(old.arguments) !== JSON.stringify(input.arguments)) fail('conflict');
            return { value: null };
        }
        const authorized = grants.find(g => g.spec.name === input.name) ?? fail();
        const { mode, version, spec } = authorized;
        if (calls.length >= 16) fail('limited');
        if (calls.some(c => ['running', 'pending'].includes(status(c, grants)))) fail('waiting');
        const args = JSON.stringify(input.arguments);
        if (Buffer.byteLength(args) > 32768 || !validateToolArguments(args, spec.parameters).valid) fail('invalid');
        calls.push({ ...input, mode, version, runtime: spec.runtime, state: 'pending', started: Date.now() });
        return { value: authorized, changed: true };
    });
    if (permission?.spec.runtime === 'server' && permission.mode === 'allow') {
        await decide(store, grant, { action: 'claim', mode: 'allow', version: permission.version,
            requestId: input.requestId, callId: input.callId });
    }
    return result(store, grant, input);
}

export async function decide(store: InboxStore, grant: Grant, action: Exclude<ToolAction, { action: 'set' }>): Promise<{ claim?: string; permission?: ToolGrant; args?: ToolInput['arguments'] }> {
    const { requestId, callId, version } = action;
    const claimed = await transaction<{ call: Call; permission: ToolGrant; claim: string } | null>(
        store, grant, requestId, ({ grants, calls }) => {
            const call = calls.find(c => c.callId === callId && c.version === version) ?? fail();
            const permission = grants.find(g => g.version === version) ?? fail();
            if (action.action === 'verify') {
                if (status(call, grants) !== 'running' || call.claim !== action.claim) fail();
                return { value: null };
            }
            if (action.action === 'finish') {
                if (call.state !== 'running' || action.claim !== call.claim) fail('conflict');
                if (action.output.state === 'done' && action.output.result === undefined) fail('invalid');
                const timely = status(call, grants) === 'running';
                Object.assign(call, action.output);
                delete call.claim;
                // Only the signed-in user's approval can opt in. A failed or interrupted execution
                // must not silently promote the permission, and stale settings must not overwrite it.
                if (call.remember && timely && action.output.state === 'done') {
                    permission.version = call.version = randomUUID();
                    permission.mode = 'allow';
                    return { changed: true, remember: true, value: null };
                }
            } else {
                if (call.state !== 'pending') fail('conflict');
                if (action.action === 'deny') call.state = 'denied';
                else {
                    if (action.mode !== permission.mode || (action.remember && action.mode !== 'ask')) fail();
                    if (action.remember) call.remember = true;
                    call.started = Date.now();
                    call.state = 'running';
                    call.claim = randomUUID();
                    return { changed: true, value: { call, permission, claim: call.claim } };
                }
            }
            return { changed: true, value: null };
        });
    if (!claimed) return {};
    const { permission, claim, call } = claimed;
    if (permission.spec.runtime !== 'server') return { permission, claim, args: call.arguments };

    let output: ReturnType<typeof toolOutcome> = { state: 'failed' };
    try {
        const tool = serverTool(permission.spec);
        output = toolOutcome(await executeServerTool(call.name, JSON.stringify(call.arguments), {
            subject: grant.owner, workspaceId: grant.workspace, threadId: null, messageId: requestId,
            requestId, callId: claim, abortSignal: new AbortController().signal,
        }, { definition: tool.definition }));
    } catch { /* Never return host exception details. */ }
    await decide(store, grant, { action: 'finish', requestId, callId, version, claim, output });
    return {};
}

export async function configure(store: InboxStore, grant: Grant, action: Extract<ToolAction, { action: 'set' }>) {
    const { spec, mode, previous } = action;
    if (mode !== 'off') {
        if (!validateToolDefinition({ type: 'function', function: spec }).valid) fail('invalid');
        if (spec.runtime === 'server') serverTool(spec);
    }
    return transaction(store, grant, null, ({ grants }) => {
        const index = grants.findIndex(g => g.spec.name === spec.name);
        if ((grants[index]?.version ?? null) !== previous) fail('conflict');
        if (index !== -1) grants.splice(index, 1);
        if (mode !== 'off') grants.push({ spec, mode, version: randomUUID() });
        return { value: {}, changed: true };
    });
}
