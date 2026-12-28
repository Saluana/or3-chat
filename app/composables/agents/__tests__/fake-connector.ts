/** An in-memory stand-in for the loopback connector's routes. */
import { AgentRequestError, type AgentEventHandlers, type AgentTransport } from '../agentTransport';
import type { ConnectorState, ConnectorThreadDetail } from '../useAgentSession';
import type { AgentBinding, AgentThread, ApprovalRequest } from '~~/shared/agents/types';

export const THREAD = 'or3-agent-thread-1';

export function agentBinding(patch: Partial<AgentBinding> = {}): AgentBinding {
    return {
        id: 'binding-1',
        schemaVersion: 1,
        ownerId: 'owner',
        workspaceId: 'local',
        hostName: 'Office Mac',
        agentKey: 'hermes',
        displayName: 'Hermes',
        profileId: 'default',
        protocol: 'acp',
        status: 'connected',
        capabilities: {
            streaming: true,
            files: false,
            attachments: { supported: false },
            cancellation: true,
            approvals: true,
            questions: true,
            sessionResume: true,
            modelSelection: false,
            editableSettings: false,
            scheduling: false,
            proactiveMessages: false,
        },
        workingDirectory: {
            path: '/Users/x/.or3/agent-workspace',
            isDefaultSafeDir: true,
            hostConfirmed: false,
            accessScopeLabel: 'Separate OR3 folder',
        },
        effectiveAccessSummary: 'Reads and writes its own folder',
        billingAccountSummary: 'Your Hermes provider',
        dataDestinationSummary: 'Your model provider',
        hostGeneration: 1,
        bindingGeneration: 1,
        createdAt: 1,
        ...patch,
    };
}

export function agentThread(patch: Partial<AgentThread> = {}): AgentThread {
    return {
        id: THREAD,
        bindingId: 'binding-1',
        ownerId: 'owner',
        workspaceId: 'local',
        title: 'New chat',
        unreadCount: 0,
        muted: false,
        resumeSupported: true,
        createdAt: 1,
        updatedAt: 1,
        archived: false,
        ...patch,
    };
}

export function approvalRequest(patch: Partial<ApprovalRequest> = {}): ApprovalRequest {
    return {
        approvalId: 'approval-1',
        requestId: 'request-1',
        threadId: THREAD,
        bindingId: 'binding-1',
        hostGeneration: 1,
        bindingGeneration: 1,
        kind: 'approval',
        action: 'Delete a file',
        target: '/tmp/scratch',
        hostName: 'Office Mac',
        summary: 'Remove a scratch file',
        options: [
            { id: 'yes', label: 'Yes please', kind: 'allow_once' },
            { id: 'no', label: 'Nope', kind: 'deny' },
        ],
        expiresAt: Date.now() + 60_000,
        status: 'pending',
        createdAt: Date.now(),
        ...patch,
    };
}

interface QueuePost { phase?: string; idempotencyKey: string; text: string; attachments?: { name: string }[] }
type Reply = (body: unknown, signal?: AbortSignal) => unknown;

export function fakeConnector(options: { binding?: AgentBinding; threads?: AgentThread[] } = {}) {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const snapshot: ConnectorState = {
        host: {
            hostName: 'Office Mac',
            paused: false,
            userEnabled: true,
            instanceEnabled: false,
            hostRemoteEnabled: false,
            hostGeneration: 1,
        },
        bindings: [options.binding ?? agentBinding()],
        threads: options.threads ?? [agentThread()],
        needsYou: [],
        catalog: [],
    };
    const detail: ConnectorThreadDetail = { messages: [], turns: [], approvals: [] };
    const replies = new Map<string, Reply>();
    /** Keeps what it is given, like the connector does while the agent is busy. */
    const files = new Map<string, unknown[]>();
    function queue(method: string, id: string | undefined, body: QueuePost) {
        const items = detail.queue ?? [];
        const item = items.find(entry => entry.id === id);
        if (id && !item) throw new AgentRequestError(404);
        let reply = {};
        if (method === 'GET') return structuredClone({ message: { text: item!.text, attachments: files.get(id!) } });
        if (method === 'DELETE') {
            detail.queue = items.filter(entry => entry !== item);
            reply = { message: { text: item!.text, attachments: files.get(id!) } };
        } else if (item && body.phase === 'begin') item.editId = 'edit-' + item.id;
        else if (item && item.editId) {
            if (body.phase === 'save') item.text = body.text;
            delete item.editId;
        } else if (item) item.state = 'waiting';
        else {
            files.set(body.idempotencyKey, body.attachments ?? []);
            detail.queue = [...items, {
                id: body.idempotencyKey, text: body.text, state: 'waiting',
                fileNames: (body.attachments ?? []).map(file => file.name),
            }];
            reply = { outcome: 'queued' };
        }
        detail.queueRevision = (detail.queueRevision ?? 0) + 1;
        return structuredClone({ ...reply, queue: detail.queue, queueRevision: detail.queueRevision });
    }
    let handlers: AgentEventHandlers | undefined;

    const transport: AgentTransport = {
        async exchange() {},
        subscribe(next) {
            handlers = next;
            return () => (handlers = undefined);
        },
        async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal) {
            calls.push({ method, path, body: body as Record<string, unknown> | undefined });
            const reply = replies.get(`${method} ${path}`);
            if (reply) return (await reply(body, signal)) as T;
            if (path === '/api/state') return structuredClone(snapshot) as T;
            if (path === '/api/catalog/detect') return structuredClone({ catalog: snapshot.catalog }) as T;
            if (method === 'GET' && path.endsWith('/messages')) return structuredClone(detail) as T;
            if (method === 'POST' && path.endsWith('/messages')) {
                return { turn: { requestId: 'server-1', state: 'agent_accepted' } } as T;
            }
            const queued = /^\/api\/threads\/[^/]+\/queue(?:\/([^/]+))?(\/(?:send|edit))?$/.exec(path);
            if (queued) return queue(method, queued[1], body as QueuePost) as T;
            if (method === 'POST' && path === '/api/threads') {
                const { bindingId } = body as { bindingId: string };
                return { thread: agentThread({ id: 'thread-new', bindingId }) } as T;
            }
            return {} as T;
        },
    };

    return {
        transport,
        calls,
        snapshot,
        detail,
        on: (route: string, reply: Reply) => replies.set(route, reply),
        emit: (event: unknown) => handlers?.event(event),
        deleted: (threadId: string) => handlers?.deleted(threadId),
        sends: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages')),
    };
}
