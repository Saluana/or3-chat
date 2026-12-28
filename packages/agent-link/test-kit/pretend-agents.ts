/**
 * Made-up agents, chats and replies, answering the connector's own requests. Nothing here is real.
 * "approve" in a message asks for an approval, "ask" asks a question, and "slow" takes ten seconds.
 */
import type {
    AgentBinding, AgentEvent, AgentModelCatalog, AgentThread, ApprovalRequest, TurnRecord,
} from '../../agent-connector/src/contracts/index.ts';
import {
    linkErrorText, matchAction, refusal,
    type ApiEvent, type Caller, type LinkErrorCode, type MatchedAction, type Proven, type RequestMethod,
} from '../src/contract/index.ts';

type MessageEvent = Extract<AgentEvent, { type: 'message.complete' }>;
type EventBody = AgentEvent extends infer E ? E extends AgentEvent ? Omit<E, 'eventId' | 'seq' | 'timestamp' | 'bindingId'> : never : never;
interface Listener { caller: Caller; send(item: ApiEvent): void }
export interface PretendRequest { method: RequestMethod; path: string; body?: unknown; proven?: Proven }
export interface PretendAnswer { status: number; body: unknown }
interface Body extends Record<string, unknown> {
    text?: string;
    attachments?: { name: string }[];
    modelId?: string;
    effortId?: string;
    permissionId?: string;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const id = () => crypto.randomUUID();
class Refused extends Error {
    readonly status: number;
    readonly code: string;
    constructor(status: number, code: string, message?: string) {
        super(message ?? code);
        this.status = status;
        this.code = code;
    }
}

const folder = { path: '/Users/sample/OR3', isDefaultSafeDir: true, hostConfirmed: true, accessScopeLabel: 'Separate OR3 folder' };
function binding(agentKey: string, displayName: string, hostName: string): AgentBinding {
    return {
        id: 'binding-' + agentKey, schemaVersion: 1, ownerId: 'local-owner', workspaceId: 'local-workspace', hostName, agentKey,
        displayName, profileId: 'default', protocol: 'acp', status: 'connected',
        capabilities: {
            streaming: true, files: false, attachments: { supported: true, maxBytes: 5 * 1024 * 1024, allowedMimeTypes: ['image/png', 'image/jpeg', 'text/plain', 'application/pdf'] },
            cancellation: true, approvals: true, questions: true, sessionResume: true, modelSelection: true, editableSettings: false,
            scheduling: false, proactiveMessages: false, sessionDelete: false,
        },
        workingDirectory: folder, effectiveAccessSummary: 'Reads and writes its own folder', billingAccountSummary: 'Pretend account',
        dataDestinationSummary: 'Nowhere. This is a stand-in.', hostGeneration: 1, bindingGeneration: 1, createdAt: Date.now(),
    };
}

export interface PretendAgentsOptions {
    hostName?: string;
    /** Agents that are already connected. The rest can be installed and connected. */
    connected?: string[];
    /** Milliseconds between words of a reply. */
    pace?: number;
    /** Answers the paths about linking, devices, installs and prompts. */
    host?: (action: MatchedAction, body: Record<string, unknown>, caller: Caller) => Promise<unknown> | unknown;
}

const known: Partial<Record<string, string>> = { codex: 'Codex', hermes: 'Hermes', openclaw: 'OpenClaw' };

export class PretendAgents {
    readonly hostName: string;
    readonly bindings: AgentBinding[] = [];
    readonly threads: AgentThread[] = [];
    readonly installed = new Set<string>();
    #messages = new Map<string, MessageEvent[]>();
    #turns = new Map<string, TurnRecord[]>();
    #queue = new Map<string, { id: string; editId?: string; text: string; files: { name: string }[]; state: 'waiting' | 'held' }[]>();
    #approvals: ApprovalRequest[] = [];
    #models = new Map<string, AgentModelCatalog>();
    #events: AgentEvent[] = [];
    #listeners = new Set<Listener>();
    #pace: number;
    #stopped = false;
    #host: PretendAgentsOptions['host'];
    /** How many times a message really reached an agent. Tests use it to prove nothing was sent twice. */
    received: string[] = [];
    constructor(options: PretendAgentsOptions = {}) {
        this.hostName = options.hostName ?? 'Office Mac';
        this.#pace = options.pace ?? 60;
        this.#host = options.host;
        for (const key of options.connected ?? ['codex', 'hermes']) this.connect(key);
        const first = this.bindings[0];
        if (!first) return;
        const thread = this.#createThread(first.id, 'Plan the garden');
        this.#record({ type: 'message.complete', threadId: thread.id, messageId: id(), role: 'user', content: 'What can I plant in April?' });
        this.#record({
            type: 'message.complete', threadId: thread.id, messageId: id(), role: 'assistant',
            content: 'Peas, spinach, carrots and radishes all like cool soil. Wait until May for tomatoes.',
        });
    }
    /** Ends replies that are still being written. */
    stop() {
        this.#stopped = true;
    }
    connect(agentKey: string) {
        const existing = this.bindings.find((item) => item.agentKey === agentKey);
        if (existing) return existing;
        const made = binding(agentKey, known[agentKey] ?? agentKey, this.hostName);
        this.installed.add(agentKey);
        this.bindings.push(made);
        this.#emit({ type: 'reset' });
        return made;
    }
    #createThread(bindingId: string, title = 'New chat'): AgentThread {
        const now = Date.now();
        const thread: AgentThread = {
            id: 'or3-agent-' + id(), bindingId, ownerId: 'local-owner', workspaceId: 'local-workspace', title, unreadCount: 0, muted: false,
            resumeSupported: true, createdAt: now, updatedAt: now, archived: false,
        };
        this.threads.unshift(thread);
        return thread;
    }
    #record(body: EventBody) {
        const { bindingId } = this.#thread(body.threadId);
        const event = { ...body, bindingId, eventId: id(), seq: this.#events.length + 1, timestamp: Date.now() } as AgentEvent;
        this.#events.push(event);
        if (event.type === 'message.complete') {
            this.#messages.set(event.threadId, [...this.#messages.get(event.threadId) ?? [], event]);
            this.#thread(event.threadId).updatedAt = event.timestamp;
        }
        this.#emit({ type: 'event', seq: event.seq, event }, bindingId);
    }
    #emit(item: ApiEvent, bindingId?: string) {
        for (const { caller, send } of this.#listeners) {
            if (caller.kind === 'device') {
                const access = caller.access();
                if (!access || item.type === 'changed' || (access.lockReading && !access.unlocked && item.type !== 'reset')) continue;
                if (bindingId && !access.agentIds.includes(bindingId)) continue;
            } else if (item.type === 'changed' && item.what === 'prompts' && !(caller.kind === 'owner' && caller.from === 'shell')) continue;
            send(structuredClone(item));
        }
    }
    changed(what: 'installs' | 'link' | 'devices' | 'prompts') {
        this.#emit({ type: 'changed', what } as ApiEvent);
    }
    reset() {
        this.#emit({ type: 'reset' });
    }
    subscribe(caller: Caller, after: number | undefined, send: (item: ApiEvent) => void) {
        const listener: Listener = { caller, send };
        this.#listeners.add(listener);
        send({ type: 'ready' });
        const access = caller.kind === 'device' ? caller.access() : undefined;
        if (after !== undefined) for (const event of this.#events) {
            if (event.seq <= after || (access && !access.agentIds.includes(event.bindingId))) continue;
            send(structuredClone({ type: 'event', seq: event.seq, event }));
        }
        return () => void this.#listeners.delete(listener);
    }
    #thread(threadId: string | undefined) {
        const thread = this.threads.find((item) => item.id === threadId);
        if (!thread) throw new Refused(404, 'not_found');
        return thread;
    }
    /** Never rejects. */
    async request(caller: Caller, { method, path, body, proven }: PretendRequest): Promise<PretendAnswer> {
        await pause(Math.min(this.#pace, 30));
        try {
            const action = matchAction(method, path, body);
            if (!action) throw new Refused(404, 'unknown_action');
            const approval = action.params.approval ? this.#approvals.find((item) => item.approvalId === action.params.approval) : undefined;
            const refused = refusal(caller, approval?.kind === 'question' ? { ...action, class: 'send' } : action, proven);
            if (refused) throw new Refused(403, refused);
            const agentIds = caller.kind === 'device' ? caller.access()!.agentIds : undefined;
            const bindingId = approval?.bindingId ??
                (action.params.thread ? this.#thread(action.params.thread).bindingId : action.name === 'createThread' ? String((body as Body).bindingId) : undefined);
            if (agentIds && bindingId && !agentIds.includes(bindingId)) throw new Refused(403, 'agent_not_shared');
            return { status: 200, body: structuredClone(await this.#answer(action, path, (body ?? {}) as Body, caller, agentIds) ?? { ok: true }) };
        } catch (error) {
            const { status, code } = error instanceof Refused ? error : { status: 409, code: 'agent_error' };
            let message = 'The agent could not complete this request.';
            try {
                message = linkErrorText(code as LinkErrorCode, this.hostName);
            } catch { /* One of the agent's own errors. */ }
            return { status, body: { code, message } };
        }
    }
    #state(agentIds?: readonly string[]) {
        const mine = <T>(items: T[], of: (item: T) => string) => agentIds ? items.filter((item) => agentIds.includes(of(item))) : items;
        return {
            host: { hostName: this.hostName, paused: false, userEnabled: true, instanceEnabled: true, hostRemoteEnabled: true, hostGeneration: 1 },
            bindings: mine(this.bindings, (item) => item.id), pastBindings: [],
            threads: mine(this.threads, (item) => item.bindingId), pastThreads: [],
            needsYou: this.#approvals.filter((item) => item.status === 'pending').map((item) => ({ threadId: item.threadId, bindingId: item.bindingId })),
            devices: [], lastEventId: this.#events.length,
            catalog: agentIds ? [] : Object.entries(known).map(([agentKey, displayName]) => ({
                agentKey, displayName, hostName: this.hostName, profileId: 'default', profileLabel: 'Default', workingDirectory: folder,
                status: this.installed.has(agentKey) ? 'ready' : 'missing_prerequisite',
                ...(this.installed.has(agentKey) ? {} : {
                    recoveryAction: { kind: 'install', label: 'Install', instructions: `Install ${displayName}.`, requiresConfirmation: true },
                }),
                effectiveAccessSummary: 'Reads and writes its own folder', billingAccountSummary: 'Pretend account',
                dataDestinationSummary: 'Nowhere. This is a stand-in.',
                connectedBindingId: this.bindings.find((item) => item.agentKey === agentKey)?.id,
            })),
        };
    }
    #queueState(threadId: string) {
        return {
            queue: (this.#queue.get(threadId) ?? []).map(({ id: messageId, text, files, state, editId }) =>
                ({ id: messageId, text, state, editId, fileNames: files.map((file) => file.name) })),
            queueRevision: Date.now(),
        };
    }
    async #answer(action: MatchedAction, path: string, body: Body, caller: Caller, agentIds?: readonly string[]): Promise<unknown> {
        const { thread: threadId = '', turn: turnId, message: messageId, binding: bindingId } = action.params;
        switch (action.name) {
            case 'state':
                return this.#state(agentIds);
            case 'search': {
                const query = (new URL(path, 'http://pretend').searchParams.get('q') ?? '').toLowerCase();
                return {
                    results: this.threads.filter((thread) => (!agentIds || agentIds.includes(thread.bindingId))).flatMap((thread) => {
                        const message = this.#messages.get(thread.id)?.find((item) => item.content.toLowerCase().includes(query));
                        return message || thread.title.toLowerCase().includes(query) ? [{ thread, message }] : [];
                    }),
                };
            }
            case 'messages':
                if (path.endsWith('?preview=1')) return { preview: this.#messages.get(threadId)?.at(-1)?.content };
                return {
                    thread: this.#thread(threadId), messages: this.#messages.get(threadId) ?? [], lastEventId: this.#events.length,
                    turns: this.#turns.get(threadId) ?? [], activity: [], reasoning: [], partials: [],
                    approvals: this.#approvals.filter((item) => item.threadId === threadId), ...this.#queueState(threadId),
                };
            case 'sendOutcome': {
                const key = action.params.send;
                const turn = this.#turns.get(threadId)?.find((item) => item.idempotencyKey === key);
                if (turn) return { outcome: 'sent', turn };
                return this.#queue.get(threadId)?.some((item) => item.id === key)
                    ? { outcome: 'queued', ...this.#queueState(threadId) } : { outcome: 'none' };
            }
            case 'viewThread': {
                const thread = this.#thread(threadId);
                if (body.markRead) thread.unreadCount = 0;
                if (typeof body.muted === 'boolean') thread.muted = body.muted;
                this.reset();
                return { thread };
            }
            case 'renameThread': {
                const thread = Object.assign(this.#thread(threadId), { title: String(body.title), titleLocked: true });
                this.reset();
                return { thread };
            }
            case 'createThread':
                return { thread: this.#createThread(String(body.bindingId)) };
            case 'freshSession':
            case 'fork':
                return { thread: this.#createThread(this.#thread(threadId).bindingId, this.#thread(threadId).title) };
            case 'folder':
                return { thread: this.#thread(threadId) };
            case 'deleteThread':
                this.threads.splice(this.threads.indexOf(this.#thread(threadId)), 1);
                this.#emit({ type: 'deleted', threadId });
                return;
            case 'models':
            case 'permission':
            case 'permissionByModels': {
                const catalog = this.#models.get(threadId) ?? {
                    models: [{ id: 'quick', label: 'Quick' }, { id: 'careful', label: 'Careful' }], currentModelId: 'quick',
                    effort: { current: 'medium', options: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }] },
                    permission: { current: 'ask', options: [{ id: 'ask', label: 'Ask first' }, { id: 'full', label: 'Full access' }] },
                };
                if (body.modelId) catalog.currentModelId = body.modelId;
                if (body.effortId) catalog.effort!.current = body.effortId;
                if (body.permissionId) catalog.permission!.current = body.permissionId;
                this.#models.set(threadId, catalog);
                return catalog;
            }
            case 'sendMessage':
            case 'queueMessage':
                return this.#send(threadId, body);
            case 'queuedContent': {
                const item = this.#queue.get(threadId)?.find((entry) => entry.id === messageId);
                if (!item) throw new Refused(404, 'not_found');
                return { message: { text: item.text, attachments: item.files } };
            }
            case 'editQueued': {
                const item = this.#queue.get(threadId)?.find((entry) => entry.id === messageId);
                if (!item) throw new Refused(404, 'not_found');
                if (body.phase === 'begin' && !item.editId && item.text === body.original) item.editId = id();
                else if (item.editId && body.editId === item.editId) {
                    if (body.phase === 'save') item.text = String(body.text);
                    delete item.editId;
                    this.#next(threadId);
                } else throw new Refused(409, 'stale_authority');
                return this.#queueState(threadId);
            }
            case 'takeQueued':
            case 'sendQueued': {
                const queue = this.#queue.get(threadId) ?? [];
                const item = queue.find((entry) => entry.id === messageId);
                if (!item) throw new Refused(404, 'not_found');
                if (item.editId) throw new Refused(409, 'stale_authority');
                if (action.name === 'takeQueued') {
                    this.#queue.set(threadId, queue.filter((entry) => entry !== item));
                    return { message: { text: item.text, attachments: item.files }, ...this.#queueState(threadId) };
                }
                item.state = 'waiting';
                this.#next(threadId);
                return this.#queueState(threadId);
            }
            case 'restoreQueued':
                this.#queue.set(threadId, [...this.#queue.get(threadId) ?? [], {
                    id: messageId!, text: String(body.text), files: body.attachments ?? [], state: 'held',
                }]);
                return this.#queueState(threadId);
            case 'checkTurn':
            case 'acknowledgeTurn':
                return { turn: this.#turn(threadId, turnId!) };
            case 'cancelTurn': {
                const turn = this.#turn(threadId, turnId!);
                if (turn.state === 'agent_accepted') this.#setTurn(turn, 'cancelled');
                return { turn };
            }
            case 'resolveApproval': {
                const approval = this.#approvals.find((item) => item.approvalId === action.params.approval);
                const option = approval?.options.find((item) => item.id === body.optionId);
                if (!approval || !option || approval.status !== 'pending') throw new Refused(409, 'approval_expired');
                approval.status = option.kind === 'allow_once' ? 'allowed_once' : option.kind === 'answer' ? 'answered' : 'denied';
                approval.selectedOptionId = option.id;
                approval.resolvedAt = Date.now();
                this.#record({ type: 'approval.resolved', threadId: approval.threadId, approvalId: approval.approvalId, status: approval.status, resolvedAt: approval.resolvedAt });
                return { approval };
            }
            case 'connect':
                await pause(this.#pace * 10);
                return { binding: this.connect(String(body.agentKey)) };
            case 'detect':
                return { catalog: this.#state().catalog };
            case 'signIn':
                await pause(this.#pace * 20);
                return;
            case 'renameBinding':
            case 'pause':
            case 'resume':
            case 'reconnect': {
                const found = this.bindings.find((item) => item.id === bindingId);
                if (!found) throw new Refused(404, 'not_found');
                if (action.name === 'renameBinding') found.displayName = String(body.displayName);
                else found.status = action.name === 'pause' ? 'paused' : 'connected';
                this.reset();
                return { binding: found };
            }
            case 'disconnect':
                this.bindings.splice(this.bindings.findIndex((item) => item.id === bindingId), 1);
                this.reset();
                return;
            case 'toggles':
                return { host: this.#state().host };
            default:
                if (!this.#host) throw new Refused(503, 'remote_access_disabled');
                return this.#host(action, body, caller);
        }
    }
    #turn(threadId: string, requestId: string) {
        const turn = this.#turns.get(threadId)?.find((item) => item.requestId === requestId);
        if (!turn) throw new Refused(404, 'not_found');
        return turn;
    }
    #setTurn(turn: TurnRecord, state: TurnRecord['state']) {
        turn.state = state;
        turn.updatedAt = Date.now();
        this.#record({ type: 'turn.state', threadId: turn.threadId, requestId: turn.requestId, state });
        turn.lastConfirmedSeq = this.#events.length;
        if (state !== 'agent_accepted') setTimeout(() => this.#next(turn.threadId), 0);
    }
    #send(threadId: string, body: Body) {
        const key = String(body.idempotencyKey);
        const turns = this.#turns.get(threadId) ?? [];
        const known = turns.find((item) => item.idempotencyKey === key);
        if (known) return { turn: known, duplicate: true };
        const waiting = this.#queue.get(threadId) ?? [];
        if (waiting.some((item) => item.id === key)) return { outcome: 'queued', ...this.#queueState(threadId) };
        if (turns.some((item) => item.state === 'agent_accepted') || waiting.some(item => item.state === 'waiting')) {
            this.#queue.set(threadId, [...waiting, { id: key, text: String(body.text), files: body.attachments ?? [], state: 'waiting' }]);
            return { outcome: 'queued', ...this.#queueState(threadId) };
        }
        return { turn: this.#start(threadId, key, String(body.text), body.attachments ?? []), duplicate: false };
    }
    #next(threadId: string) {
        const queue = this.#queue.get(threadId) ?? [];
        const item = queue.find((entry) => entry.state === 'waiting');
        if (!item || item.editId || !this.threads.some((thread) => thread.id === threadId) || this.#turns.get(threadId)?.some((turn) => turn.state === 'agent_accepted')) return;
        this.#queue.set(threadId, queue.filter((entry) => entry !== item));
        this.#start(threadId, item.id, item.text, item.files);
        this.reset();
    }
    #start(threadId: string, key: string, text: string, files: { name: string }[]) {
        this.received.push(key);
        const now = Date.now();
        const turn: TurnRecord = {
            requestId: id(), threadId, bindingId: this.#thread(threadId).bindingId, ownerId: 'local-owner', idempotencyKey: key,
            hostGeneration: 1, bindingGeneration: 1, userText: text, state: 'agent_accepted', lastConfirmedSeq: this.#events.length,
            createdAt: now, updatedAt: now,
        };
        this.#turns.set(threadId, [...this.#turns.get(threadId) ?? [], turn]);
        if (this.#thread(threadId).title === 'New chat') this.#thread(threadId).title = text.slice(0, 40) || 'New chat';
        this.#record({
            type: 'message.complete', threadId, requestId: turn.requestId, messageId: key, role: 'user', content: text,
            ...(files.length ? { attachmentNames: files.map((file) => file.name) } : {}),
        });
        this.#setTurn(turn, 'agent_accepted');
        void this.#reply(turn, text);
        return turn;
    }
    async #reply(turn: TurnRecord, text: string) {
        const { threadId, requestId } = turn;
        const running = () => !this.#stopped && turn.state === 'agent_accepted' && this.threads.some((thread) => thread.id === threadId);
        if (/\b(approve|ask)\b/i.test(text)) {
            const question = /\bask\b/i.test(text);
            const approval = this.#ask(turn, question);
            this.#record(question
                ? { type: 'question.prompt', threadId, requestId, question: approval as ApprovalRequest & { kind: 'question' } }
                : { type: 'approval.request', threadId, requestId, approval });
            while (running() && approval.status === 'pending') await pause(this.#pace);
        }
        const words = `This is a pretend reply to “${text.slice(0, 80)}”. No agent was asked and nothing left this page.`.split(/(?<= )/);
        const wait = /\bslow\b/i.test(text) ? 10_000 / words.length : this.#pace;
        let content = '';
        for (const delta of words) {
            await pause(wait);
            if (!running()) return;
            content += delta;
            this.#record({ type: 'message.delta', threadId, requestId, role: 'assistant', delta });
        }
        this.#record({ type: 'message.complete', threadId, requestId, messageId: id(), role: 'assistant', content });
        this.#setTurn(turn, 'completed');
    }
    #ask(turn: TurnRecord, question: boolean): ApprovalRequest {
        const approval: ApprovalRequest = {
            approvalId: id(), requestId: turn.requestId, threadId: turn.threadId, bindingId: turn.bindingId, hostGeneration: 1,
            bindingGeneration: 1, hostName: this.hostName, status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 10 * 60_000,
            kind: question ? 'question' : 'approval',
            action: question ? 'Choose a bed' : 'Delete a file',
            target: question ? '' : '/Users/sample/OR3/old-notes.txt',
            summary: question ? 'Which bed should I plan for?' : 'The agent wants to delete old-notes.txt.',
            options: question
                ? [{ id: 'reply', label: 'Answer', kind: 'answer' }, { id: 'skip', label: 'Skip', kind: 'deny' }]
                : [{ id: 'yes', label: 'Allow once', kind: 'allow_once' }, { id: 'no', label: 'Don’t allow', kind: 'deny' }],
            ...(question ? {
                form: [{
                    id: 'bed', label: 'Which bed?', type: 'select' as const, required: true,
                    options: [{ value: 'north', label: 'North bed' }, { value: 'south', label: 'South bed' }],
                }],
            } : {}),
        };
        this.#approvals.push(approval);
        return approval;
    }
}
