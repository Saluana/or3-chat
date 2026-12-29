/**
 * Everything the connector can be asked to do, whichever way the request arrives. The local browser, the
 * Mac app's window and linked devices all end up here, so they can't drift apart.
 */
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
    isLinkedDeviceChange, isLinkErrorCode, LinkError, linkErrorText, matchAction, MAX_BODY_BYTES, refusal,
    type AgentInstaller, type Caller, type DeviceAccess, type LinkedDevice, type LinkedDeviceChange, type LinkStatus,
    type MatchedAction, type Proven,
} from '../../../agent-link/src/contract/index.ts';
import { EventStreams, type EventSink } from './event-stream.ts';
import { HostPrompts } from './host-prompts.ts';
import { AgentInstalls } from './installs.ts';
import {
    birdAppearanceFromRecipe,
    isSafeErrorCode,
    safeErrors,
    isRecord,
    isIdentifier,
    type AgentBinding,
    type AgentThread,
    type ApprovalRequest,
} from '../contracts/index.ts';
import { birdImage, birdRecipe } from './bird-art.ts';
import { birdIds, birdPresetIds } from '../contracts/bird-ids.ts';
import { answerForDevice, eventForDevice, type Viewer } from '../remote/device-view.ts';
import { changesPermission, soundsLikeDecision } from '../remote/device-text.ts';
import { removeUpgradeCopies } from '../storage/upgrade-copies.ts';
import type { JournalStore, NewTurn, QueuedMessage } from '../storage/index.ts';
import {
    HostAuthority,
    LOCAL_OWNER_ID,
    LOCAL_WORKSPACE_ID,
    sanitizeUntrustedTextBoundary,
} from '../trust/index.ts';
import { guardOutboundChannelText } from '../adapters/channel/channel-text-guard.ts';
import { answerMessage, checkAnswers } from '../adapters/acp/elicitation.ts';
import type { MediaFile, SteerOutcome } from '../adapters/types.ts';
import type { AdapterRuntime, TurnContext } from './runtime.ts';

const folderDialogMs = 5 * 60_000;

export class ApiError extends Error {
    status: number;
    constructor(status: number, code: string) {
        super(code);
        this.status = status;
    }
}
export function requireApi(condition: unknown, status = 400, code = 'invalid_request'): asserts condition {
    if (!condition) throw new ApiError(status, code);
}

export { refusal, type Caller, type DeviceAccess, type Proven };
export interface ApiRequest {
    method: string;
    /** With its query. */
    path: string;
    body?: unknown;
    /** Ends dialogs and sign-ins when the asker gives up. */
    signal?: AbortSignal;
    proven?: Proven;
}
export interface ApiResult { status: number; body: unknown }

/** Linking and linked devices. Supplied by the code that owns the secure channel. */
export interface LinkControl {
    /** False while the OR3 server has no relay: then no other device can be linked. */
    readonly available: boolean;
    status(): LinkStatus;
    start(): Promise<LinkStatus>;
    cancel(): LinkStatus;
    devices(): LinkedDevice[];
    change(deviceId: string, change: LinkedDeviceChange): Promise<LinkedDevice>;
    allowAgain(deviceId: string): LinkedDevice;
    /** Switches may have changed, here or in another process. Called often. */
    refresh(): void;
    /** Returns a function that stops listening. */
    onChange(listener: (what: 'link' | 'devices') => void): () => void;
}
export interface AgentApiOptions {
    store: JournalStore;
    runtime?: AdapterRuntime;
    installers?: readonly AgentInstaller[];
    link?: (context: { store: JournalStore; authority: HostAuthority; prompts: HostPrompts; api: AgentApi }) => LinkControl;
    ownerId?: string;
    workspaceId?: string;
}

/** The largest body this request may have. Only messages can carry files. */
export function bodyLimit(method: string, path: string) {
    return method === 'POST' && /^\/api\/threads\/[^/]+\/(?:messages|queue|queue\/[^/]+\/(?:restore|edit))$/.test(path)
        ? MAX_BODY_BYTES : 256 * 1024;
}
export const isApiPath = (path: string) =>
    path.startsWith('/') && !path.startsWith('//') && !/[\\%]|\.\./.test(path.split('?')[0]!);

export function errorResult(error: unknown, hostName?: string): ApiResult {
    const name = error instanceof LinkError ? error.code : error instanceof Error ? error.message : '';
    const status = error instanceof ApiError ? error.status : 409;
    if (isLinkErrorCode(name)) return { status, body: { code: name, message: linkErrorText(name, hostName) } };
    const code = isSafeErrorCode(name) ? name : 'agent_error';
    return { status, body: { code, message: safeErrors[code] } };
}

const settled = new Set(['completed', 'failed', 'cancelled', 'acknowledged']);
/** Pauses before an agent that stopped by itself is started again. The last one repeats. */
const comeBack = [2_000, 10_000, 60_000, 5 * 60_000, 15 * 60_000];

const isPlainQuestion = ({ kind, options }: ApprovalRequest) =>
    kind === 'question' && options.every((option) => option.kind !== 'allow_once');

type Outgoing = Pick<QueuedMessage, 'id' | 'text' | 'files'>;
/** `held` is set when the owner presses Stop while the message is on its way. */
interface Delivery { threadId: string; text: string; files: MediaFile[]; held: boolean; done?: Promise<FollowUp> }
type FollowUp = { outcome: 'sent' | 'queued'; message?: ReturnType<JournalStore['getMessage']> };

// Only authenticated message posts can carry files. Keep bytes out of journal events.
function readAttachments(input: unknown, binding: AgentBinding): MediaFile[] {
    if (input === undefined) return [];
    requireApi(Array.isArray(input) && input.length <= 16, 422, 'unsupported_attachment');
    const rules = binding.capabilities.attachments;
    let remaining = Math.min(rules.maxBytes ?? 0, 5 * 1024 * 1024);
    return input.map(file => {
        requireApi(rules.supported && isRecord(file), 422, 'unsupported_attachment');
        const { name, mimeType, dataBase64 } = file;
        requireApi(typeof name === 'string' && name.trim() && name !== '.' && name !== '..' && name.length <= 255 &&
            !/[\/\\\p{Cc}\p{Bidi_Control}]/u.test(name) &&
            typeof mimeType === 'string' && rules.allowedMimeTypes?.includes(mimeType) &&
            typeof dataBase64 === 'string' && dataBase64.length > 0, 422, 'unsupported_attachment');
        const bytes = Buffer.from(dataBase64, 'base64');
        remaining -= bytes.length;
        requireApi(remaining >= 0, 413, 'too_large');
        requireApi(bytes.toString('base64') === dataBase64, 422, 'unsupported_attachment');
        return { name, mimeType, dataBase64, sizeBytes: bytes.length };
    });
}

/** One window, tab or connection. */
export class ApiClient {
    readonly caller: Caller;
    #api: AgentApi;
    constructor(api: AgentApi, caller: Caller) {
        this.#api = api;
        this.caller = caller;
    }
    /** Never rejects. */
    request(request: ApiRequest): Promise<ApiResult> {
        return this.#api.handle(this, request);
    }
    /** `after` is the last event the listener has. Without it, only new events arrive. */
    subscribe(sink: Omit<EventSink, 'accepts'>, after?: number) {
        return this.#api.listen(this, sink, after);
    }
}

export class AgentApi {
    readonly store: JournalStore;
    readonly authority: HostAuthority;
    readonly ownerId: string;
    readonly workspaceId: string;
    readonly runtime?: AdapterRuntime;
    readonly prompts: HostPrompts;
    readonly link?: LinkControl;
    #installs: AgentInstalls;
    #streams: EventStreams;
    #cursor = 0;
    #hostGeneration = 0;
    #hostPaused = false;
    #revision = 0;
    #stopped = new Map<string, number>();
    #controls = new Map<string, Promise<void>>();
    #connecting = new Set<string>();
    #modelRequests = new Set<string>();
    /** Conversations currently being deleted; reject new writes so nothing accepted is lost. */
    #deleting = new Set<string>();
    /** Conversations whose adapter hasn't let go of its last turn yet. */
    #dispatching = new Set<string>();
    /** Only an automatic queue handoff may transfer a pending Stop to the next turn. */
    #queueHandoffs = new Map<string, { from: string; to: string }>();
    /** Messages on their way to the agent, so a repeated request waits instead of sending twice. */
    #followUps = new Map<string, Delivery>();
    /** Lets a browser ignore a slow read that is older than what it already shows. */
    #queueRevision = Date.now();
    #folderDialog?: AbortController;
    #signingIn = false;
    readonly #nextAppOpen = new Map<string, number>();
    #reconnecting = new Map<string, Promise<{ binding: AgentBinding }>>();
    /** Turns that ended while nothing could be saved, with their conversation. */
    #unsettled = new Map<string, string>();
    #lost = new Map<string, { tries: number; at: number; timer?: NodeJS.Timeout }>();
    #timer?: NodeJS.Timeout;
    #unsubscribe?: () => void;
    #unlink?: () => void;
    #closing = false;
    #ended = new AbortController();
    constructor(opts: AgentApiOptions) {
        this.store = opts.store;
        this.ownerId = opts.ownerId ?? LOCAL_OWNER_ID;
        this.workspaceId = opts.workspaceId ?? LOCAL_WORKSPACE_ID;
        this.authority = new HostAuthority(this.store, this.ownerId);
        this.runtime = opts.runtime;
        this.#streams = new EventStreams(this.store, this.ownerId, this.workspaceId);
        this.prompts = new HostPrompts(() => this.#streams.broadcast({ type: 'changed', what: 'prompts' }));
        this.#installs = new AgentInstalls(opts.installers ?? [], this.prompts,
            () => this.#streams.broadcast({ type: 'changed', what: 'installs' }));
        this.link = opts.link?.({ store: this.store, authority: this.authority, prompts: this.prompts, api: this });
    }
    async start({ recoverBindings = false, backgroundRecovery = false } = {}) {
        const interrupted = recoverBindings ? this.store.reconcileOnRestart() : [];
        await this.runtime?.start?.();
        // The Mac shell has a startup deadline. Its normal offline retry loop
        // can restore these same bindings after the connector starts serving.
        if (!backgroundRecovery) await this.restoreBindings(interrupted);
        if (this.runtime) this.runtime.onLost = (id) => this.bringBack(id);
        if (recoverBindings) this.bringAllBack();
        this.#revision = this.store.externalRevision();
        this.#cursor = this.store.latestSeq();
        this.#hostGeneration = this.store.getHostState().hostGeneration;
        this.#hostPaused = this.store.getHostState().paused;
        this.#unsubscribe = this.store.subscribe(() => this.drain());
        this.#unlink = this.link?.onChange((what) => this.#streams.broadcast({ type: 'changed', what }));
        this.#timer = setInterval(() => this.poll(), 500);
        this.#timer.unref();
    }
    connect(caller: Caller) {
        return new ApiClient(this, caller);
    }
    listen(client: ApiClient, sink: Omit<EventSink, 'accepts'>, after = this.store.latestSeq()) {
        requireApi(!this.#closing, 503, 'shutting_down');
        const { caller } = client;
        const viewer = caller.kind === 'device' ? this.viewer(caller) : undefined;
        const isShell = caller.kind === 'owner' && caller.from === 'shell';
        const detach = isShell ? this.prompts.attach() : undefined;
        const close = this.#streams.open({
            send: (item) => sink.send(viewer ? eventForDevice(item, viewer) : item),
            end: () => {
                detach?.();
                sink.end();
            },
            accepts: (item, bindingId) => {
                if (caller.kind !== 'device') return item.type !== 'changed' || item.what !== 'prompts' || isShell;
                const access = caller.access();
                if (!access || item.type === 'changed') return false;
                if (item.type === 'ready' || item.type === 'reset') return true;
                return !!bindingId && access.agentIds.includes(bindingId) && (access.unlocked || !access.lockReading);
            },
        }, after);
        return () => {
            detach?.();
            close();
        };
    }
    /** Refuse new work and end every stream. Call `close` once the ways in are shut. */
    beginClose() {
        this.#closing = true;
        this.#ended.abort();
        this.#unsubscribe?.();
        this.#unlink?.();
        clearInterval(this.#timer);
        for (const { timer } of this.#lost.values()) clearTimeout(timer);
        // The next start settles whatever is left.
        this.#unsettled.clear();
        this.prompts.close();
        this.#streams.close();
    }
    async close() {
        this.beginClose();
        await this.#installs.close();
        await Promise.allSettled(this.#controls.values());
        await this.runtime?.close?.();
        await Promise.allSettled(this.#reconnecting.values());
    }
    private poll() {
        try {
            this.syncBindings();
            this.store.expireApprovals();
            this.drain();
            this.refreshRemote();
        } catch {
            this.#streams.close();
        }
        this.settleTurns();
    }
    /** Nobody knows how these ended, so they are never called completed here. Checking the result still can. */
    private settleTurns() {
        const { store, ownerId } = this;
        for (const [id, threadId] of this.#unsettled) {
            try {
                if (['dispatched', 'agent_accepted'].includes(store.getTurn(ownerId, id).state)) store.markUncertain(ownerId, id);
            } catch (error) {
                // Still can't be saved, so the next poll tries again. A deleted turn needs nothing more.
                if (!(error instanceof Error && error.message === 'turn_unavailable')) continue;
            }
            this.#unsettled.delete(id);
            this.advanceQueue(threadId, id);
        }
    }
    private refreshRemote() {
        this.authority.refreshSessions();
        this.link?.refresh();
    }
    async handle(client: ApiClient, request: ApiRequest): Promise<ApiResult> {
        try {
            requireApi(!this.#closing, 503, 'shutting_down');
            const { method, path, body = {} } = request;
            const signal = request.signal ? AbortSignal.any([request.signal, this.#ended.signal]) : this.#ended.signal;
            requireApi(isApiPath(path) && isRecord(body));
            const { caller } = client;
            const action = matchAction(method, path, body);
            requireApi(action, 404, caller.kind === 'device' ? 'unknown_action' : 'not_found');
            const url = new URL(path, 'http://connector');
            this.authorize(caller, action, request.proven, body);
            const answer = (value: unknown): ApiResult =>
                ({ status: 200, body: caller.kind === 'device' ? answerForDevice(value, this.snapshotViewer(caller)) : value });
            if (method === 'GET') return answer(this.readHost(url.pathname) ?? await this.read(url, caller));
            if (action.name === 'openApp') {
                requireApi(Object.keys(body).length === 2 && !url.search);
                const id = action.params.binding!;
                const requireCurrent = () => {
                    signal.throwIfAborted();
                    this.authorize(caller, action, request.proven, body);
                    this.requireGeneration(this.binding(id), body);
                    return this.store.requireActiveBinding(this.ownerId, id);
                };
                const binding = requireCurrent();
                const { runtime } = this;
                requireApi(runtime?.openApp && runtime.canOpenApp?.(binding, caller.kind === 'device'), 409, 'open_app_unavailable');
                requireApi(Date.now() >= (this.#nextAppOpen.get(binding.agentKey) ?? 0), 429, 'rate_limited');
                this.#nextAppOpen.set(binding.agentKey, Infinity);
                try {
                    await runtime.openApp(binding, signal, requireCurrent, caller.kind === 'device');
                    return answer({ opened: true });
                } catch (error) {
                    if (error instanceof ApiError) throw error;
                    requireCurrent();
                    throw new ApiError(502, 'open_app_failed');
                } finally {
                    this.#nextAppOpen.set(binding.agentKey, Date.now() + 3000);
                }
            }
            const result = await this.mutate(method, url.pathname, body, client, signal);
            if (url.pathname.startsWith('/api/bindings') || (isRecord(result) && 'thread' in result && !('unchanged' in result)))
                this.#streams.refreshHost();
            return answer(result);
        } catch (error) {
            return errorResult(error, client.caller.kind === 'device' ? this.store.getHostState().hostName : undefined);
        }
    }
    private authorize(caller: Caller, action: MatchedAction, proven: Proven | undefined, body: Record<string, unknown>) {
        const check = (matched: MatchedAction) => {
            const refused = refusal(caller, matched, proven);
            requireApi(!refused, 403, refused);
        };
        if (caller.kind !== 'device') return check(action);
        // Refused before anything is looked up, so asking teaches a device nothing.
        if (action.class === 'host' || !caller.access()) return check(action);
        if (action.name === 'state' || action.name === 'search') return check(action);
        let { class: needed } = action;
        let bindingId: unknown;
        if (action.name === 'birdImage') {
            check(action);
            const id = action.params.binding!;
            requireApi(caller.access()?.agentIds.includes(id), 403, 'agent_not_shared');
            const binding = this.binding(id);
            requireApi(binding.status !== 'disconnected' && binding.bird?.mode === 'hatched' &&
                binding.bird.lastHatch === action.params.bird, 404, 'not_found');
            return;
        }
        if (action.name === 'openApp') bindingId = action.params.binding;
        else if (action.name === 'createThread') bindingId = body.bindingId;
        else if (action.name === 'resolveApproval') {
            const asked = this.store.getApproval(this.ownerId, action.params.approval!);
            bindingId = asked.bindingId;
            // Answering a question is sending. Only real approvals need more.
            if (isPlainQuestion(asked)) needed = 'send';
        } else bindingId = this.thread(action.params.thread!).bindingId;
        check({ ...action, class: needed });
        requireApi(caller.access()!.agentIds.includes(String(bindingId)), 403, 'agent_not_shared');
        this.checkDeviceText(caller, action, body);
    }
    /** Every way a device's words can reach an agent passes here. */
    private checkDeviceText(caller: Extract<Caller, { kind: 'device' }>, { name, params }: MatchedAction, body: Record<string, unknown>) {
        const { thread = '', message = '' } = params;
        // An answer may go out as a message, when the agent carried on without it.
        if (name === 'resolveApproval') {
            const typed = Object.values(body.answers ?? {}).flat().filter((value) => typeof value === 'string');
            return requireApi(!typed.some(changesPermission), 422, 'text_command_blocked');
        }
        const text = name === 'sendQueued' || (name === 'editQueued' && body.phase === 'cancel')
            ? this.store.getQueued(this.ownerId, thread, message)?.text
            : name === 'sendMessage' || name === 'queueMessage' || name === 'restoreQueued' || name === 'editQueued' ? body.text ?? body.userText
            : name === 'freshSession' ? body.summaryText : undefined;
        if (typeof text !== 'string') return;
        requireApi(!changesPermission(text), 422, 'text_command_blocked');
        const waiting = soundsLikeDecision(text) && this.store.listApprovals(this.ownerId, thread)
            .some((asked) => asked.status === 'pending' && !isPlainQuestion(asked));
        requireApi(!waiting, 403, caller.access()?.approvals ? 'passkey_required' : 'approvals_off');
    }
    private viewer(caller: Extract<Caller, { kind: 'device' }>): Viewer {
        return { deviceId: caller.deviceId, shared: (id) => caller.access()?.agentIds.includes(id) === true };
    }
    /** Resolves a device's allowed bindings once per response projection instead of re-reading storage per row. */
    private snapshotViewer(caller: Extract<Caller, { kind: 'device' }>): Viewer {
        const allowed = new Set(caller.access()?.agentIds ?? []);
        return { deviceId: caller.deviceId, shared: (id) => allowed.has(id) };
    }
    private readHost(path: string) {
        if (path === '/api/installs') return { installs: this.#installs.list() };
        if (path === '/api/prompts') return { prompts: this.prompts.list() };
        if (path === '/api/link') return { link: this.link?.status() ?? { phase: 'off' }, available: this.link?.available ?? false };
        if (path === '/api/devices') return { devices: this.link?.devices() ?? [] };
    }
    private control(key: string, work: () => Promise<void> | void) {
        const running = this.#controls.get(key);
        if (running) return running;
        const operation = Promise.resolve()
            .then(work)
            .finally(() => this.#controls.delete(key));
        this.#controls.set(key, operation);
        void operation.catch(() => {
            /* Durable authority has already been fenced. */
        });
        return operation;
    }
    private drain() {
        if (this.#closing) return;
        for (;;) {
            const batch = this.store.eventsSince(this.ownerId, this.#cursor);
            for (const event of batch) {
                this.#cursor = event.seq;
                if (this.store.getThread(this.ownerId, event.threadId).workspaceId !== this.workspaceId) continue;
                this.#streams.publish(event);
                if (event.type === 'turn.state') {
                    if ((event.state === 'failed' || event.state === 'uncertain') &&
                        this.store.listQueued(this.ownerId, event.threadId).some(item => item.state === 'held')) {
                        this.queueChanged();
                    }
                    queueMicrotask(() => this.advanceQueue(event.threadId, event.state === 'completed' ? event.requestId : undefined));
                }
                if (
                    event.type === 'approval.resolved' &&
                    (event.status === 'expired' || event.status === 'cancelled')
                ) {
                    const reason = event.status;
                    void this.control('approval:' + event.approvalId, () =>
                        this.runtime?.cancelApproval(event.approvalId, reason),
                    );
                }
            }
            if (batch.length < 512) break;
        }
    }
    private stopBinding(id: string, disconnect = false) {
        return this.control((disconnect ? 'disconnect:' : 'pause:') + id, () =>
            disconnect ? this.runtime?.disconnectBinding(id) : this.runtime?.pauseBinding(id),
        );
    }
    // A CLI may change a binding before it has a thread (and therefore before
    // it has any journal events). data_version observes commits by other handles.
    private syncBindings() {
        const revision = this.store.externalRevision();
        const { hostGeneration: generation, paused } = this.store.getHostState();
        const hostChanged = generation !== this.#hostGeneration;
        if (!hostChanged && revision === this.#revision && paused === this.#hostPaused) return;
        for (const id of this.store.bindingIds(this.ownerId)) {
            try {
                const b = this.store.getBinding(this.ownerId, id);
                if (b.workspaceId !== this.workspaceId) continue;
                if (b.status === 'disconnected' || b.status === 'paused') {
                    if (this.#stopped.get(id) === b.bindingGeneration) continue;
                    this.#stopped.set(id, b.bindingGeneration);
                    void this.stopBinding(id, b.status === 'disconnected');
                    this.store.flushDeltas(undefined, id);
                } else if (hostChanged) {
                    void this.stopBinding(id);
                    if (b.status === 'connected') this.store.setBindingStatus(this.ownerId, id, 'offline');
                }
            } catch {
                // Fencing an unreadable record must not skip any other active children.
                void this.stopBinding(id);
            }
        }
        this.#revision = revision;
        this.#hostGeneration = generation;
        const switched = this.#hostPaused !== paused;
        if (switched) {
            this.#hostPaused = paused;
            this.#streams.refreshHost();
        }
        if ((hostChanged || switched) && !paused) this.bringAllBack();
    }
    private binding(id: string) {
        const b = this.store.getBinding(this.ownerId, id);
        requireApi(b.workspaceId === this.workspaceId, 404, 'not_found');
        return b;
    }
    private thread(id: string) {
        const t = this.store.getThread(this.ownerId, id);
        requireApi(t.workspaceId === this.workspaceId, 404, 'not_found');
        return t;
    }
    private async read(url: URL, caller: Caller) {
        const { store, ownerId, workspaceId } = this;
        if (url.pathname === '/api/state') {
            const catalog = (await this.runtime?.detectCatalog('state')) ?? [];
            this.syncBindings();
            const host = store.getHostState();
            const all = store.listBindings(ownerId).filter((b) => b.workspaceId === workspaceId);
            const bindings = all.filter((b) => b.status !== 'disconnected');
            const pastBindings = all.filter((b) => b.status === 'disconnected');
            const threads = store.listThreads(ownerId).filter((t) => t.workspaceId === workspaceId);
            const ids = new Set(bindings.map((b) => b.id));
            const { instanceEnabled, userEnabled, hostRemoteEnabled, hostGeneration } = host;
            return {
                host,
                toggles: { instanceEnabled, userEnabled, hostRemoteEnabled, hostGeneration },
                bindings: bindings.map(b => b.status === 'connected' && userEnabled && !host.paused &&
                    this.runtime?.openApp && this.runtime.canOpenApp?.(b, caller.kind === 'device') ? { ...b, canOpenApp: true } : b),
                birdIds,
                birdPresetIds,
                canHatch: true,
                pastBindings,
                threads: threads.filter((t) => ids.has(t.bindingId) && !t.archived),
                pastThreads: threads.filter((t) => !ids.has(t.bindingId) || t.archived),
                lastEventId: store.latestSeq(),
                needsYou: store.getNeedsYouItems(ownerId, { bindings: all, threads }).filter((i) => ids.has(i.bindingId)),
                catalog,
            };
        }
        if (url.pathname === '/api/search') {
            const allowed = caller.kind === 'device' ? new Set(caller.access()?.agentIds ?? []) : undefined;
            return store.search(ownerId, url.searchParams.get('q') ?? '', 50, workspaceId, allowed);
        }
        const send = /^\/api\/threads\/([^/]+)\/sends\/([^/]+)$/.exec(url.pathname);
        if (send) return this.sendOutcome(this.thread(send[1]).id, send[2]);
        const queued = /^\/api\/threads\/([^/]+)\/queue\/([^/]+)$/.exec(url.pathname);
        if (queued) {
            const item = store.getQueued(ownerId, this.thread(queued[1]).id, queued[2]!);
            requireApi(item, 404, 'not_found');
            return { message: { text: item.text, attachments: item.files } };
        }
        const pending = /^\/api\/bindings\/([^/]+)\/pending-hatch\/(custom-[a-f0-9-]+)$/.exec(url.pathname);
        if (pending) {
            const binding = this.binding(pending[1]);
            requireApi(binding.status !== 'disconnected' && binding.bird?.lastHatch === pending[2], 404, 'not_found');
            if (binding.bird.animated) return { animated: true };
            const recipe = store.readBird(ownerId, binding.id, pending[2], 'recipe');
            requireApi(recipe, 404, 'not_found');
            return { recipe };
        }
        const bird = /^\/api\/bindings\/([^/]+)\/birds\/(custom-[a-f0-9-]+)\/(portrait|poses)$/.exec(url.pathname);
        if (bird) {
            const binding = this.binding(bird[1]);
            requireApi(binding.status !== 'disconnected' && binding.bird?.lastHatch === bird[2], 404, 'not_found');
            const birdImage = store.readBird(ownerId, binding.id, bird[2], bird[3] === 'poses' ? 'poses' : 'portrait');
            requireApi(birdImage, 404, 'not_found');
            if (bird[3] === 'portrait' && binding.bird.mode === 'hatched') {
                // The portrait and recipe are independently encrypted. A bad recipe mustn't hide the portrait.
                try {
                    const birdAppearance = birdAppearanceFromRecipe(store.readBird(ownerId, binding.id, bird[2], 'recipe'));
                    if (birdAppearance) return { birdImage, birdAppearance };
                } catch { /* Use the saved artwork alone. */ }
            }
            return { birdImage };
        }
        const media = /^\/api\/threads\/([^/]+)\/media\/([a-f0-9-]+)$/.exec(url.pathname);
        if (media) {
            const thread = this.thread(media[1]);
            const dataBase64 = store.readMedia(ownerId, thread.id, media[2]);
            requireApi(dataBase64, 404, 'not_found');
            return { dataBase64 };
        }
        const match = /^\/api\/threads\/([^/]+)\/messages$/.exec(url.pathname);
        if (match) {
            const thread = this.thread(match[1]);
            if (url.searchParams.get('preview') === '1') {
                return { preview: store.latestMessagePreview(ownerId, thread.id) };
            }
            // A client that has the rest asks for what came after it. A long chat is several megabytes.
            const after = Number(url.searchParams.get('after') ?? 0);
            requireApi(Number.isSafeInteger(after) && after >= 0);
            const messages = store.listMessages(ownerId, thread.id, after);
            const { activity, reasoning, partials } = store.listActivity(ownerId, thread.id, after);
            // Pre-media Codex messages have no inline bytes. Recover only a
            // completed generation recorded for this exact reply and session.
            const generations = activity.filter(call => call.requestId && call.status === 'completed' &&
                call.summary === 'Image generation');
            if (generations.length && this.runtime?.generatedImage) {
                const binding = this.binding(thread.bindingId);
                for (const message of messages) {
                    if (message.role !== 'assistant' || message.media?.length || !message.requestId) continue;
                    const images = [];
                    let remaining = 10 * 1024 * 1024;
                    for (const call of generations) {
                        if (call.requestId !== message.requestId || images.length >= 16) continue;
                        const file = this.runtime.generatedImage(binding, thread, call.toolCallId);
                        if (file && file.sizeBytes <= remaining) {
                            images.push(file);
                            remaining -= file.sizeBytes;
                        }
                    }
                    if (images.length) message.media = store.restoreGeneratedMedia(ownerId, message, images);
                }
            }
            return {
                thread,
                messages,
                lastEventId: store.latestSeq(),
                turns: store.listTurns(ownerId, thread.id).filter((t) => t.lastConfirmedSeq > after || !settled.has(t.state)),
                ...(after && { after }),
                // Every step names this chat already. Hundreds of them make up most of a long one.
                activity: activity.map(({ requestId, threadId, toolCallId, toolName, status, summary, seq, subagent, parentToolCallId }) =>
                    ({ requestId, threadId, toolCallId, toolName, status, summary, seq, subagent, parentToolCallId })),
                reasoning,
                partials,
                approvals: store.listApprovals(ownerId, thread.id),
                ...this.queueState(thread.id),
            };
        }
        throw new ApiError(404, 'not_found');
    }
    /** The answer to a send was lost. Says what became of it, and never sends anything. */
    private sendOutcome(threadId: string, key: string) {
        const { store, ownerId } = this;
        const turn = store.turnFor(ownerId, key);
        if (turn?.threadId === threadId) return { outcome: 'sent', turn };
        if (store.getQueued(ownerId, threadId, key)) return { outcome: 'queued', ...this.queueState(threadId) };
        const message = store.getMessage(ownerId, threadId, key);
        return message ? { outcome: 'sent', message } : { outcome: 'none' };
    }
    /** The browser acted on this binding as it is now, not as it was before a pause or relink. */
    private requireGeneration(b: AgentBinding, body: Record<string, unknown>) {
        requireApi(
            body.hostGeneration === b.hostGeneration && body.bindingGeneration === b.bindingGeneration,
            409,
            'stale_authority',
        );
    }
    private async chooseFolder(thread: AgentThread, body: Record<string, unknown>, signal: AbortSignal) {
        const { store, ownerId, runtime } = this;
        requireApi(body.choice === 'choose' || body.choice === 'once' || body.choice === 'default' ||
            body.choice === 'remember' || body.choice === 'forget');
        const requireOpen = () => {
            this.requireGeneration(this.binding(thread.bindingId), body);
            requireApi(!this.#closing && !this.#modelRequests.has(thread.id) && !this.#deleting.has(thread.id) &&
                store.canChooseFolder(ownerId, thread.id), 409, 'not_sent');
        };
        requireOpen();
        const current = thread.workingDirectory;
        const inherited = !!current && current.path === this.binding(thread.bindingId).lastFolder?.path;
        if (body.choice === 'default') return store.setFolder(ownerId, thread.id, undefined, inherited ? 'forget' : 'unchanged');
        if (body.choice === 'remember' || body.choice === 'forget') {
            // Only the host-confirmed folder displayed in this still-empty chat can be saved.
            requireApi(current?.hostConfirmed && !current.isDefaultSafeDir &&
                body.infoSeq === (thread.infoSeq ?? 0) && (body.choice !== 'forget' || inherited), 409, 'not_sent');
            return store.setFolder(ownerId, thread.id, current, body.choice);
        }
        requireApi(runtime?.chooseFolder, 409, 'folder_dialog_unavailable');
        // Asking again replaces a dialog that may be lost behind other windows.
        this.#folderDialog?.abort();
        const dialog = (this.#folderDialog = new AbortController());
        const folder = thread.workingDirectory ?? this.binding(thread.bindingId).workingDirectory;
        try {
            const picked = await runtime.chooseFolder(
                folder.path,
                AbortSignal.any([signal, dialog.signal, AbortSignal.timeout(folderDialogMs)]),
            );
            if (!picked || signal.aborted || dialog.signal.aborted) return { thread: this.thread(thread.id) };
            requireOpen();
            // Older clients use 'choose' and explicitly describe reuse in their picker.
            return store.setFolder(ownerId, thread.id, picked.isDefaultSafeDir ? undefined : picked,
                body.choice === 'once' ? 'unchanged' : picked.isDefaultSafeDir ? 'forget' : 'remember');
        } finally {
            if (this.#folderDialog === dialog) this.#folderDialog = undefined;
        }
    }
    private async deleteThread(thread: AgentThread, body: Record<string, unknown>) {
        const { store, ownerId, runtime } = this;
        const { id } = thread;
        const binding = this.binding(thread.bindingId);
        this.requireGeneration(binding, body);
        requireApi(body.deleteAgentCopy === undefined || typeof body.deleteAgentCopy === 'boolean');
        requireApi(!body.deleteAgentCopy || binding.capabilities.sessionDelete, 409, 'unsupported');
        requireApi(!this.#modelRequests.has(id) && !this.#deleting.has(id), 409, 'agent_still_running');
        // Nothing new may start in a conversation that is going away.
        this.#deleting.add(id);
        try {
            this.holdQueue(id);
            for (const { requestId, state } of store.listTurns(ownerId, id)) {
                if (state === 'stored') store.markCancelled(ownerId, requestId);
                if (state !== 'dispatched' && state !== 'agent_accepted') continue;
                const stopped = binding.capabilities.cancellation && (await runtime?.cancel?.(this.context(id, requestId)));
                const current = store.getTurn(ownerId, requestId).state;
                if (stopped && (current === 'dispatched' || current === 'agent_accepted')) store.markCancelled(ownerId, requestId);
            }
            requireApi(!store.hasRunningTurn(id), 409, 'agent_still_running');
            await runtime?.removeThread?.(binding, this.thread(id), body.deleteAgentCopy === true);
            store.deleteThread(ownerId, id);
            this.#queueHandoffs.delete(id);
            // Deleted for good includes the copies from before an upgrade.
            removeUpgradeCopies(dirname(store.databasePath));
        } finally {
            this.#deleting.delete(id);
        }
        this.#streams.threadDeleted(id, thread.bindingId);
        return { ok: true };
    }
    private readMessage(thread: AgentThread, body: Record<string, unknown>): Outgoing {
        const id = body.idempotencyKey;
        requireApi(isIdentifier(id), 409, 'stale_authority');
        const binding = this.binding(thread.bindingId);
        const files = readAttachments(body.attachments, binding);
        const raw = body.text ?? body.userText;
        const text = files.length && raw === '' ? '' : sanitizeUntrustedTextBoundary(raw).text;
        // Refused here, it never becomes part of the conversation. The channel checks again before sending.
        requireApi(binding.protocol !== 'channel' || guardOutboundChannelText(text).allowed, 422, 'text_command_blocked');
        return { id, files, text };
    }
    /** `queued` moves a message out of the queue in the same transaction that sends it. */
    private startTurn(threadId: string, message: Outgoing, generation: Pick<NewTurn, 'hostGeneration' | 'bindingGeneration'>, queued = false) {
        const { store, ownerId } = this;
        const { id, text, files } = message;
        store.requireEnabled();
        requireApi(this.runtime, 503, 'agent_offline');
        const result = store.transaction(() => {
            const saved = store.storeTurn(ownerId, {
                threadId,
                userText: text,
                media: files,
                attachmentNames: files.length ? files.map(file => file.name) : undefined,
                idempotencyKey: id,
                messageId: queued ? id : undefined,
                hostGeneration: generation.hostGeneration,
                bindingGeneration: generation.bindingGeneration,
            });
            if (saved.created) requireApi(!store.hasUncertainTurn(threadId), 409, 'result_unconfirmed');
            if (queued) store.removeQueued(ownerId, id);
            return saved;
        });
        if (result.created) {
            store.markDispatched(ownerId, result.turn.requestId);
            const ctx = this.context(threadId, result.turn.requestId);
            ctx.attachments = files;
            void this.dispatch(ctx, queued ? message : undefined).catch(() => {
                /* Startup reconciliation preserves uncertainty. */
            });
        }
        return result;
    }
    /** Something has to finish before this conversation can take another turn. */
    private isBusy(threadId: string) {
        return this.#dispatching.has(threadId) || this.#modelRequests.has(threadId) || this.store.hasRunningTurn(threadId);
    }
    private queueState(threadId: string) {
        const queue = this.store.listQueued(this.ownerId, threadId)
            .map(item => item.state === 'unsure' && this.#followUps.has(item.id) ? { ...item, state: 'sending' } : item);
        return { queue, queueRevision: this.#queueRevision };
    }
    private queueChanged() {
        this.#queueRevision = Math.max(this.#queueRevision + 1, Date.now());
        this.#streams.refreshHost();
    }
    /** The owner said stop: nothing written before this goes out by itself, not even a message being handed over. */
    private holdQueue(threadId: string) {
        for (const delivery of this.#followUps.values()) if (delivery.threadId === threadId) delivery.held = true;
        if (this.store.holdQueued(this.ownerId, threadId)) this.queueChanged();
    }
    /** Sends the next waiting message. It runs here, so no browser tab has to stay open for it. */
    private advanceQueue(threadId: string, after?: string) {
        if (this.#closing || this.#deleting.has(threadId)) return;
        const { store, ownerId } = this;
        try {
            if (this.isBusy(threadId)) return;
            this.#queueHandoffs.delete(threadId);
            const next = store.nextQueued(ownerId, threadId);
            if (!next || next.editId) return;
            try {
                const result = this.startTurn(threadId, next, this.binding(this.thread(threadId).bindingId), true);
                if (after && result.created) this.#queueHandoffs.set(threadId, { from: after, to: result.turn.requestId });
            } catch {
                store.holdQueued(ownerId, threadId);
            }
            this.queueChanged();
        } catch {
            // The message is still stored. The next event, or the owner, tries again.
        }
    }
    private knownFollowUp(threadId: string, { id, text, files }: Outgoing) {
        const queued = this.store.getQueued(this.ownerId, threadId, id);
        if (queued) {
            requireApi(queued.text === text && isDeepStrictEqual(queued.files, files), 409);
            return true;
        }
        const sent = this.store.getMessage(this.ownerId, threadId, id);
        if (!sent) return false;
        // Being in the conversation does not mean it reached the agent.
        const turn = sent.requestId ? this.store.getTurn(this.ownerId, sent.requestId) : undefined;
        requireApi(turn?.state !== 'failed' || turn.errorCode !== 'not_sent', 409, 'not_sent');
        requireApi(!turn || !['stored', 'uncertain', 'acknowledged', 'cancelled'].includes(turn.state), 409, 'result_unconfirmed');
        requireApi(sent.role === 'user' && sent.content === text && this.store.matchesMedia(this.ownerId, sent, files), 409);
        return true;
    }
    /** An answer known not to have left gets the next key. Any other keeps its own, so it can't go out twice. */
    private detachedAnswerKey(threadId: string, approvalId: string) {
        for (let attempt = 0; ; attempt++) {
            const id = attempt ? `${approvalId}:${attempt}` : approvalId;
            if (this.#followUps.has(id) || this.store.getQueued(this.ownerId, threadId, id)) return id;
            const turn = this.store.turnFor(this.ownerId, id);
            if (turn?.state !== 'failed' || turn.errorCode !== 'not_sent') return id;
        }
    }
    /** Queue by default. Steering must be explicitly requested. */
    private followUp(thread: AgentThread, message: Outgoing, steer = false): Promise<FollowUp> {
        const known = this.#followUps.get(message.id);
        if (known) {
            requireApi(known.threadId === thread.id && known.text === message.text && isDeepStrictEqual(known.files, message.files), 409, 'stale_authority');
            return known.done!;
        }
        const delivery: Delivery = { threadId: thread.id, text: message.text, files: message.files, held: false };
        this.#followUps.set(message.id, delivery);
        delivery.done = this.deliver(thread, message, delivery, steer).finally(() => this.#followUps.delete(message.id));
        return delivery.done;
    }
    private async deliver(thread: AgentThread, message: Outgoing, delivery: Delivery, steer: boolean): Promise<FollowUp> {
        const { store, ownerId, runtime } = this;
        const { id, text, files } = message;
        const outcome = (): FollowUp => {
            const sent = store.getMessage(ownerId, thread.id, id);
            return sent ? { outcome: 'sent', message: sent } : { outcome: 'queued' };
        };
        // Asked again after the first answer was lost.
        if (this.knownFollowUp(thread.id, message)) return outcome();
        const binding = store.requireActiveBinding(ownerId, thread.bindingId);
        requireApi(!this.#deleting.has(thread.id), 409, 'agent_error');
        requireApi(!thread.archived, 409, 'agent_offline');
        const turn = store.runningTurn(ownerId, thread.id);
        const joins = steer && !!turn && turn.state !== 'stored' && !!runtime?.steer && binding.capabilities.steering === true &&
            !/^\s*\//.test(text) && !store.nextQueuedId(ownerId, thread.id);
        // Saved before it leaves. If the connector stops now, the owner still finds it.
        store.enqueue(ownerId, thread.id, { id, text, files, state: joins ? 'unsure' : 'waiting' });
        if (joins) {
            // A refusal means the agent did not take it, so it can still go out after the reply.
            let result: SteerOutcome = 'not_running';
            try {
                const ctx = this.context(thread.id, turn.requestId);
                ctx.attachments = files;
                result = await runtime!.steer!(ctx, { text });
            } catch { /* Not taken. */ }
            if (result === 'sent') {
                store.transaction(() => {
                    store.recordSteer(ownerId, thread.id, id, text, files);
                    store.removeQueued(ownerId, id);
                });
                return outcome();
            }
            if (result === 'not_running') {
                const failed = ['failed', 'uncertain'].includes(store.getTurn(ownerId, turn.requestId).state);
                store.setQueued(ownerId, id, delivery.held || failed ? 'held' : 'waiting');
            }
        } else if (!this.isBusy(thread.id) && store.nextQueuedId(ownerId, thread.id) === id) {
            try {
                this.startTurn(thread.id, message, binding, true);
            } catch (error) {
                store.removeQueued(ownerId, id);
                throw error;
            }
        }
        this.advanceQueue(thread.id);
        this.queueChanged();
        return outcome();
    }
    /** The agent carried on without this answer, so it goes out as a message like any other. */
    private async answerDetached(a: ApprovalRequest, body: Record<string, unknown>) {
        const { store, ownerId } = this;
        const option = a.options.find(({ id }) => id === body.optionId);
        requireApi(option);
        if (option.kind === 'answer' && a.status === 'pending') {
            requireApi(!this.#deleting.has(a.threadId), 409, 'agent_error');
            const thread = this.thread(a.threadId);
            this.requireGeneration(this.binding(thread.bindingId), body);
            const answers = checkAnswers(a.form!, body.answers);
            const text = answers && answerMessage(a.form!, answers);
            requireApi(text && text.length <= 64_000, 422, 'invalid_answer');
            await this.followUp(thread, { id: this.detachedAnswerKey(thread.id, a.approvalId), text, files: [] });
        }
        const latest = store.getApproval(ownerId, a.approvalId);
        return {
            approval: latest.status === 'pending' ? store.closeDetachedQuestion(ownerId, a.approvalId, option.id) : latest,
            ...this.queueState(a.threadId),
        };
    }
    private context(threadId: string, id: string): TurnContext {
        const { store, ownerId } = this;
        const thread = this.thread(threadId);
        const binding = this.binding(thread.bindingId);
        const turn = store.getTurn(ownerId, id);
        requireApi(turn.threadId === thread.id && turn.bindingId === binding.id);
        const requireCurrent = () => {
            const current = store.requireActiveBinding(ownerId, binding.id);
            requireApi(
                !this.#closing &&
                    current.hostGeneration === turn.hostGeneration &&
                    current.bindingGeneration === turn.bindingGeneration,
                409,
                'stale_authority',
            );
            requireApi(
                (turn.state === 'uncertain' ? ['uncertain'] : ['dispatched', 'agent_accepted']).includes(
                    store.getTurn(ownerId, id).state,
                ),
                409,
                'turn_closed',
            );
        };
        return { store, thread, binding, turn, requireCurrent };
    }
    private async dispatch(ctx: TurnContext, queued?: Outgoing) {
        const threadId = ctx.thread.id;
        this.#dispatching.add(threadId);
        try {
            ctx.requireCurrent();
            const result = await this.runtime!.sendTurn(ctx);
            if (this.#closing) return;
            const { store, ownerId } = this;
            const turn = store.getTurn(ownerId, ctx.turn.requestId);
            if (!['dispatched', 'agent_accepted'].includes(turn.state)) return;
            const id = turn.requestId;
            if (!result.dispatched) {
                store.transaction(() => {
                    store.markFailed(ownerId, id, result.code, true);
                    // Nobody may have been watching, so it stays ready to send. Its old key belongs to the failed turn.
                    if (queued) store.enqueue(ownerId, threadId, {
                        id: randomUUID(), text: queued.text, files: queued.files, state: 'held',
                    }, true);
                });
                if (queued) this.queueChanged();
                return;
            }
            if (result.accepted && turn.state === 'dispatched') store.markAgentAccepted(ownerId, id);
            if (result.uncertain) store.markUncertain(ownerId, id);
            else if (result.completed) store.markCompleted(ownerId, id);
            else if (!result.accepted) {
                if (result.code) store.markFailed(ownerId, id, result.code);
                else store.markUncertain(ownerId, id);
            }
        } catch {
            if (this.#closing) return;
            this.#unsettled.set(ctx.turn.requestId, threadId);
            this.settleTurns();
        } finally {
            this.#dispatching.delete(threadId);
            this.advanceQueue(threadId, ctx.turn.requestId);
        }
    }
    private async restoreBindings(interrupted: AgentBinding[]) {
        // Only bindings interrupted by this restart qualify. Never replay a turn.
        const host = this.store.getHostState();
        if (host.paused || !host.userEnabled) return;
        await Promise.allSettled(interrupted.map(async previous => {
            if (previous.ownerId !== this.ownerId || previous.workspaceId !== this.workspaceId) return;
            const binding = this.binding(previous.id);
            if (binding.status !== 'offline' || binding.bindingGeneration !== previous.bindingGeneration ||
                binding.hostGeneration !== previous.hostGeneration) return;
            await this.reconnect(binding, 'reconnect');
        }));
    }
    /** Offline is never anybody's choice, unlike paused or disconnected: the agent crashed, or OR3 was paused. */
    private bringAllBack() {
        for (const { id, status, workspaceId } of this.store.listBindings(this.ownerId))
            if (status === 'offline' && workspaceId === this.workspaceId) {
                clearTimeout(this.#lost.get(id)?.timer);
                this.#lost.delete(id);
                this.bringBack(id, 0);
            }
    }
    private bringBack(id: string, soon?: number) {
        const lost = this.#lost.get(id) ?? { tries: 0, at: 0 };
        if (lost.timer || this.#closing) return;
        // It had been working again for a while.
        if (this.store.now() - lost.at > 30 * 60_000) lost.tries = 0;
        const pause = soon ?? comeBack[Math.min(lost.tries++, comeBack.length - 1)];
        this.#lost.set(id, lost);
        lost.at = this.store.now();
        lost.timer = setTimeout(async () => {
            lost.timer = undefined;
            try {
                const { paused, userEnabled } = this.store.getHostState();
                const binding = this.binding(id);
                if (!this.#closing && !paused && userEnabled && binding.status === 'offline') await this.reconnect(binding, 'reconnect');
            } catch {
                if (!this.#closing && this.binding(id).status === 'offline') this.bringBack(id);
            }
        }, pause);
        lost.timer.unref();
    }
    private async reconnect(b: AgentBinding, action: 'resume' | 'reconnect') {
        const { ownerId, store, runtime } = this;
        const { id } = b;
        const host = store.requireEnabled();
        requireApi(runtime && (action === 'resume' ? b.status === 'paused' :
            ['offline', 'needs_auth', 'error'].includes(b.status)), 409, 'agent_offline');
        // Manual Reconnect can arrive while the automatic retry is starting the same process.
        const key = [id, host.hostGeneration, b.bindingGeneration, action].join(':');
        const existing = this.#reconnecting.get(key);
        if (existing) return existing;
        const attempt = (async () => {
            await this.#controls.get('pause:' + id);
            this.#ended.signal.throwIfAborted();
            if (store.requireEnabled().hostGeneration !== host.hostGeneration ||
                this.binding(id).bindingGeneration !== b.bindingGeneration) throw Error('stale_authority');
            const capabilities = await (action === 'resume'
                ? runtime.resumeBinding(id)
                : runtime.reconnectBinding(id));
            if (
                this.#closing ||
                store.getHostState().hostGeneration !== host.hostGeneration ||
                this.binding(id).bindingGeneration !== b.bindingGeneration
            ) {
                await runtime.pauseBinding(id);
                throw Error('stale_authority');
            }
            const binding = store.setBindingStatus(ownerId, id, 'connected', capabilities || undefined);
            runtime.bindingConnected?.(binding);
            return { binding };
        })();
        this.#reconnecting.set(key, attempt);
        try {
            return await attempt;
        } finally {
            this.#reconnecting.delete(key);
        }
    }
    private requireLink() {
        requireApi(this.link, 503, 'remote_access_disabled');
        return this.link;
    }
    private async mutate(method: string, path: string, body: Record<string, unknown>, client: ApiClient, signal: AbortSignal) {
        const { ownerId, workspaceId, store, authority, runtime } = this;
        const [, api, resource, id, action, requestId, verb, ...extra] = path.split('/');
        requireApi(
            api === 'api' && !extra.length && !path.includes('//') && !path.endsWith('/'),
            404,
            'not_found',
        );
        const post = method === 'POST';
        this.syncBindings();
        if (post && path === '/api/catalog/detect') return { catalog: (await runtime?.detectCatalog('rescan')) ?? [] };
        if (post && path === '/api/sign-in') {
            store.requireEnabled();
            const profileId = body.profileId ?? 'default';
            requireApi(isIdentifier(body.agentKey) && isIdentifier(profileId));
            const installer = this.#installs.signsIn(body.agentKey);
            requireApi(installer || runtime?.signIn, 409, 'sign_in_unavailable');
            requireApi(!this.#signingIn, 409, 'sign_in_failed');
            this.#signingIn = true;
            try {
                if (installer) await this.#installs.signIn(body.agentKey, profileId, signal);
                else await runtime!.signIn!(body.agentKey, profileId, signal);
            } finally {
                this.#signingIn = false;
            }
            return { ok: true };
        }
        if (post && path === '/api/bindings') {
            const host = store.requireEnabled();
            requireApi(runtime, 503, 'agent_offline');
            const profileId = body.profileId ?? 'default';
            requireApi(isIdentifier(body.agentKey) && isIdentifier(profileId));
            const key = JSON.stringify([ownerId, body.agentKey, profileId]);
            store.requireUniqueBinding(ownerId, body.agentKey, profileId);
            requireApi(!this.#connecting.has(key), 409, 'duplicate_binding');
            const previous = store.disconnectedBinding(ownerId, workspaceId, body.agentKey, profileId);
            const input = {
                agentKey: body.agentKey,
                profileId,
                ownerId,
                workspaceId,
                id: previous?.id ?? randomUUID(),
                hostName: host.hostName,
                hostGeneration: host.hostGeneration,
                bindingGeneration: (previous?.bindingGeneration ?? 0) + 1,
            };
            this.#connecting.add(key);
            try {
                // It may still be stopping, when somebody changes their mind at once.
                await this.#controls.get('disconnect:' + input.id);
                let binding = await runtime.connect(input);
                try {
                    requireApi(
                        !this.#closing &&
                            Object.entries(input).every(
                                ([k, v]) =>
                                    (k === 'id' &&
                                        binding.protocol === 'channel' &&
                                        /^chb_[a-f0-9-]+$/i.test(binding.id)) ||
                                    binding[k as keyof AgentBinding] === v,
                            ),
                    );
                    requireApi(
                        binding.workingDirectory.isDefaultSafeDir || binding.workingDirectory.hostConfirmed,
                        409,
                        'working_dir_unconfirmed',
                    );
                    binding = store.createBinding(binding);
                } catch (error) {
                    await runtime.disconnectBinding(binding.id);
                    throw error;
                }
                runtime.bindingConnected?.(binding);
                return { binding };
            } finally {
                this.#connecting.delete(key);
            }
        }
        if (resource === 'bindings' && id && !requestId) {
            const b = this.binding(id);
            if (method === 'PATCH' && !action) {
                requireApi(Object.keys(body).length === 1);
                if ('birdAnimation' in body) {
                    const animation = body.birdAnimation;
                    requireApi(isRecord(animation) && Object.keys(animation).length === 2 &&
                        typeof animation.id === 'string' && animation.id.startsWith('custom-') && birdImage(animation.poses, 41));
                    return { binding: store.saveBirdPoses(ownerId, id, animation.id, animation.poses) };
                }
                if ('bird' in body) {
                    const choice = body.bird;
                    requireApi(isRecord(choice));
                    const { kind, id: birdId } = choice;
                    if (kind === 'hatched' && typeof birdId === 'string' && /^custom-[a-f0-9-]{36}$/.test(birdId)) {
                        const art = choice.art;
                        if (art === undefined) {
                            requireApi(Object.keys(choice).length === 2 && b.bird?.lastHatch === birdId);
                            return { binding: store.chooseBird(ownerId, id, { kind, id: birdId }) };
                        }
                        requireApi(Object.keys(choice).length === 3 && isRecord(art) && Object.keys(art).length === 2 &&
                            birdRecipe(art.recipe) && birdImage(art.portrait, 2));
                        return { binding: store.chooseBird(ownerId, id, { kind, id: birdId,
                            art: { recipe: art.recipe, portrait: art.portrait } }) };
                    }
                    if (kind === 'hatched' || kind === 'preset') {
                        const allowed = kind === 'preset' ? birdPresetIds : birdIds;
                        requireApi(Object.keys(choice).length === 2 && typeof birdId === 'string' &&
                            allowed.some(candidate => candidate === birdId));
                        return { binding: store.chooseBird(ownerId, id, { kind, id: birdId }) };
                    }
                    requireApi(Object.keys(choice).length === 1 && (kind === 'base' || kind === 'auto'));
                    return { binding: store.chooseBird(ownerId, id, { kind }) };
                }
                requireApi(typeof body.displayName === 'string');
                return { binding: store.renameBinding(ownerId, id, body.displayName) };
            }
            if ((method === 'DELETE' && !action) || (post && action === 'pause')) {
                const binding = store.setBindingStatus(ownerId, id, action ? 'paused' : 'disconnected');
                this.#stopped.set(id, binding.bindingGeneration);
                await this.stopBinding(id, !action);
                return { binding };
            }
            if (post && (action === 'resume' || action === 'reconnect')) {
                return this.reconnect(b, action);
            }
        }
        if (post && path === '/api/threads') {
            requireApi(isIdentifier(body.bindingId));
            this.binding(body.bindingId);
            return {
                thread: store.createThread(ownerId, {
                    bindingId: body.bindingId,
                    title: typeof body.title === 'string' ? body.title : 'New chat',
                }),
            };
        }
        if (resource === 'threads' && id) {
            const thread = this.thread(id);
            if (method === 'DELETE' && !action) return this.deleteThread(thread, body);
            requireApi(!this.#deleting.has(id), 409, 'not_sent');
            if (post && action === 'folder' && !requestId) return this.chooseFolder(thread, body, signal);
            if (method === 'PATCH' && !action && body.title !== undefined) {
                requireApi(typeof body.title === 'string' && Object.keys(body).length === 1);
                const renamed = store.renameThread(ownerId, id, body.title);
                // The agent's own list is a convenience. OR3 keeps the name either way.
                void runtime?.renameSession?.(this.binding(thread.bindingId), renamed).catch(() => {});
                return { thread: renamed };
            }
            if (method === 'PATCH' && !action) {
                requireApi(
                    !thread.archived && this.binding(thread.bindingId).status !== 'disconnected',
                    409,
                    'agent_offline',
                );
                const muted = typeof body.muted === 'boolean' ? body.muted : undefined;
                return {
                    // Every answer in an open chat is marked as read. Only news is worth telling the other devices.
                    ...((muted === undefined || muted === thread.muted) && !thread.unreadCount && { unchanged: true }),
                    thread: store.updateThread(ownerId, id, { muted, markRead: body.markRead === true || body.read === true }),
                };
            }
            if (post && action === 'fresh-session' && !requestId) {
                requireApi(!this.#modelRequests.has(id), 409, 'agent_error');
                requireApi(body.summaryText === undefined || typeof body.summaryText === 'string');
                return { thread: store.freshSession(ownerId, id, body.summaryText) };
            }
            if (post && ['models', 'permission', 'fork'].includes(action!) && !requestId) {
                requireApi(action !== 'permission' || body.permissionId !== undefined);
                const binding = this.binding(thread.bindingId);
                requireApi(runtime?.sessionModels && !thread.archived && (binding.protocol === 'acp' ||
                    (action !== 'fork' && binding.capabilities.modelSelection)), 409, 'agent_offline');
                requireApi(binding.protocol === 'acp' || body.permissionId === undefined);
                requireApi(body.modelId === undefined || isIdentifier(body.modelId));
                requireApi(body.effortId === undefined || (isIdentifier(body.effortId) && body.modelId === undefined));
                requireApi(body.permissionId === undefined || (isIdentifier(body.permissionId) &&
                    body.confirmed === true && body.modelId === undefined && body.effortId === undefined));
                // Looking at a channel's settings opens nothing, so messages need not wait for it.
                const reading = binding.protocol === 'channel' && body.modelId === undefined && body.effortId === undefined;
                requireApi(reading || (!this.#modelRequests.has(id) && !store.hasOpenTurn(id)), 409, 'agent_error');
                const requireCurrent = () => {
                    const current = store.requireActiveBinding(ownerId, binding.id);
                    requireApi(!this.#closing && !this.thread(id).archived &&
                        current.hostGeneration === body.hostGeneration &&
                        current.bindingGeneration === body.bindingGeneration, 409, 'stale_authority');
                };
                requireCurrent();
                if (reading) return await runtime.sessionModels(binding, thread, requireCurrent);
                this.#modelRequests.add(id);
                try {
                    if (action === 'fork') {
                        requireApi(runtime.forkThread && thread.remoteSessionId && !thread.errorCode &&
                            body.permissionId === undefined && body.modelId === undefined && body.effortId === undefined,
                            409, 'not_sent');
                        return { thread: await runtime.forkThread(binding, thread, requireCurrent) };
                    }
                    return await runtime.sessionModels(binding, thread, requireCurrent, body.modelId, body.effortId, body.permissionId);
                } finally {
                    this.#modelRequests.delete(id);
                    this.advanceQueue(id);
                }
            }
            if (post && action === 'messages' && !requestId) {
                const { hostGeneration, bindingGeneration } = body;
                requireApi(
                    typeof hostGeneration === 'number' && typeof bindingGeneration === 'number', 409, 'stale_authority',
                );
                const message = this.readMessage(thread, body);
                // The sender may not know yet that a reply is running, or that this message already arrived.
                if (!store.hasTurn(ownerId, message.id) &&
                    (this.isBusy(id) || store.nextQueuedId(ownerId, id) ||
                        store.getQueued(ownerId, id, message.id) || store.getMessage(ownerId, id, message.id))) {
                    this.requireGeneration(this.binding(thread.bindingId), body);
                    return { ...(await this.followUp(thread, message)), ...this.queueState(id) };
                }
                const result = this.startTurn(id, message, { hostGeneration, bindingGeneration });
                return { turn: store.getTurn(ownerId, result.turn.requestId), duplicate: !result.created };
            }
            if (post && action === 'queue' && !requestId) {
                const message = this.readMessage(thread, body);
                this.requireGeneration(this.binding(thread.bindingId), body);
                return { ...(await this.followUp(thread, message, body.steer === true)), ...this.queueState(id) };
            }
            if (post && action === 'queue' && requestId && verb === 'edit') {
                this.requireGeneration(this.binding(thread.bindingId), body);
                const item = store.getQueued(ownerId, id, requestId);
                requireApi(item && !this.#followUps.has(requestId) && !thread.archived, 404, 'not_found');
                if (body.phase === 'begin') {
                    requireApi(!item.editId && item.text === body.original, 409);
                    item.editId = randomUUID();
                } else {
                    requireApi(item.editId && item.editId === body.editId, 409);
                    requireApi(body.phase === 'cancel' || body.phase === 'save');
                    if (body.phase === 'save') {
                        const { text } = this.readMessage(thread, {
                            text: body.text, idempotencyKey: item.id, attachments: item.files,
                        });
                        // Commands go through the main composer's confirmation flow.
                        requireApi(text === item.text || !/^\s*\//.test(text), 422, 'text_command_blocked');
                        item.text = text;
                    }
                    delete item.editId;
                }
                store.editQueued(ownerId, id, item);
                this.queueChanged();
                if (!item.editId) this.advanceQueue(id);
                return this.queueState(id);
            }
            if (post && action === 'queue' && requestId && verb === 'restore') {
                this.requireGeneration(this.binding(thread.bindingId), body);
                const message = this.readMessage(thread, body);
                requireApi(!thread.archived && message.id === requestId && !this.#followUps.has(requestId), 409, 'stale_authority');
                if (!this.knownFollowUp(id, message)) {
                    store.restoreQueued(ownerId, id, {
                        ...message, state: body.unsure === true ? 'unsure' : 'held',
                    }, typeof body.before === 'string' ? body.before : undefined);
                    this.queueChanged();
                }
                return this.queueState(id);
            }
            if (action === 'queue' && requestId && (post ? verb === 'send' : method === 'DELETE' && !verb)) {
                const item = store.getQueued(ownerId, id, requestId);
                requireApi(item && !this.#followUps.has(item.id), 404, 'not_found');
                requireApi(!item.editId, 409);
                if (!post) {
                    store.removeQueued(ownerId, item.id);
                    this.queueChanged();
                    const { text, files } = item;
                    return { message: { text, attachments: files }, ...this.queueState(id) };
                }
                const binding = this.binding(thread.bindingId);
                this.requireGeneration(binding, body);
                if (this.isBusy(id) || store.nextQueuedId(ownerId, id)) {
                    store.setQueued(ownerId, item.id, 'waiting');
                    this.advanceQueue(id);
                } else this.startTurn(id, item, binding, true);
                this.queueChanged();
                return this.queueState(id);
            }
            if (post && action === 'turns' && requestId) {
                const turnId = verb === 'cancel' ? store.requestForStop(ownerId, id, requestId) : requestId;
                if (!turnId) {
                    // Send may have been queued before this device got the response. Leave other work alone.
                    const item = store.getQueued(ownerId, id, requestId);
                    requireApi(item, 409, 'turn_unavailable');
                    const delivery = this.#followUps.get(requestId);
                    if (delivery?.threadId === id) delivery.held = true;
                    if (item.state === 'waiting') {
                        store.setQueued(ownerId, requestId, 'held');
                        this.queueChanged();
                    }
                    return { outcome: 'queued', ...this.queueState(id) };
                }
                const ctx = this.context(id, turnId);
                if (verb === 'check') {
                    if (
                        ctx.turn.state === 'uncertain' &&
                        runtime?.check &&
                        ctx.binding.status === 'connected' &&
                        ctx.binding.hostGeneration === ctx.turn.hostGeneration &&
                        ctx.binding.bindingGeneration === ctx.turn.bindingGeneration
                    ) {
                        await runtime.check(ctx);
                    }
                } else if (verb === 'acknowledge') {
                    requireApi(!thread.archived && ctx.binding.status !== 'disconnected', 409, 'agent_offline');
                    store.acknowledge(ownerId, requestId);
                } else if (verb === 'cancel') {
                    let target = ctx;
                    if (ctx.turn.state === 'completed') {
                        const next = store.runningTurn(ownerId, id);
                        if (next) {
                            const handoff = this.#queueHandoffs.get(id);
                            if (handoff?.from !== turnId || handoff.to !== next.requestId) return { turn: ctx.turn };
                            target = this.context(id, next.requestId);
                        }
                    } else if (settled.has(ctx.turn.state)) return { turn: ctx.turn };
                    this.holdQueue(id);
                    const stopping = target.turn.requestId;
                    if (target.turn.state === 'stored') store.markCancelled(ownerId, stopping);
                    else if (target.turn.state !== 'completed') {
                        requireApi(ctx.binding.capabilities.cancellation && runtime?.cancel, 409, 'unsupported');
                        target.requireCurrent();
                        const confirmed = await runtime.cancel(target);
                        const current = store.getTurn(ownerId, stopping).state;
                        if (current !== 'completed' && current !== 'cancelled') {
                            requireApi(confirmed, 409, 'agent_still_running');
                            store.markCancelled(ownerId, stopping);
                        }
                    }
                } else throw new ApiError(404, 'not_found');
                return { turn: store.getTurn(ownerId, turnId) };
            }
        }
        if (resource === 'approvals' && id && post && action === 'resolve' && !requestId) {
            requireApi(runtime?.resolve, 409, 'unsupported');
            store.expireApprovals();
            const a = store.getApproval(ownerId, id);
            requireApi(a.status !== 'expired', 409, 'approval_expired');
            requireApi(!this.#deleting.has(a.threadId), 409, 'not_sent');
            if (a.detached) return this.answerDetached(a, body);
            const ctx = this.context(a.threadId, a.requestId);
            ctx.requireCurrent();
            requireApi(
                isIdentifier(body.optionId) &&
                    typeof body.action === 'string' &&
                    typeof body.target === 'string' &&
                    typeof body.hostGeneration === 'number' &&
                    typeof body.bindingGeneration === 'number',
            );
            requireApi(
                body.hostGeneration === a.hostGeneration && body.bindingGeneration === a.bindingGeneration,
                409,
                'stale_authority',
            );
            const answering = !!a.form && a.options.find((o) => o.id === body.optionId)?.kind === 'answer';
            // Checked before the claim, so a mistake leaves the card open.
            const answers = answering ? checkAnswers(a.form!, body.answers) : undefined;
            requireApi(answering ? answers : body.answers === undefined, 422, 'invalid_answer');
            const decision = store.claimLocalDecision(ownerId, {
                approvalId: id,
                optionId: body.optionId,
                action: body.action,
                target: body.target,
                hostGeneration: body.hostGeneration,
                bindingGeneration: body.bindingGeneration,
            }, client.caller.kind === 'device' ? client.caller.deviceId : undefined);
            let accepted = false;
            try {
                ctx.requireCurrent();
                accepted = await runtime.resolve(ctx, decision, answers);
            } catch {
                const turn = store.getTurn(ownerId, a.requestId);
                if (['agent_accepted', 'dispatched'].includes(turn.state))
                    store.markUncertain(ownerId, a.requestId);
                throw Error('agent_error');
            }
            const approval = store.settleLocalDecision(ownerId, id, accepted);
            requireApi(accepted && approval.status !== 'expired', 409, 'approval_expired');
            return { approval };
        }
        if (path === '/api/installs' && post) {
            requireApi(isIdentifier(body.agentKey));
            return { install: this.#installs.start(body.agentKey) };
        }
        if (resource === 'installs' && id && method === 'DELETE') {
            await this.#installs.cancel(id);
            return { installs: this.#installs.list() };
        }
        if (resource === 'prompts' && id && action === 'answer') {
            requireApi(typeof body.allow === 'boolean');
            requireApi(this.prompts.answer(id, body.allow), 404, 'not_found');
            return { ok: true };
        }
        if (path === '/api/link') {
            const link = this.requireLink();
            return { link: post ? await link.start() : link.cancel() };
        }
        if (resource === 'devices' && id && method === 'PATCH') {
            requireApi(isLinkedDeviceChange(body));
            for (const agentId of body.agentIds ?? []) requireApi(this.binding(agentId).status !== 'disconnected', 404, 'not_found');
            return { device: await this.requireLink().change(id, body) };
        }
        if (resource === 'devices' && id && action === 'allow-again') return { device: this.requireLink().allowAgain(id) };
        if (method === 'DELETE' && resource === 'devices' && id && !action) {
            requireApi(store.linkedDevice(id), 404, 'not_found');
            authority.removeDevice(id);
            this.#streams.broadcast({ type: 'changed', what: 'devices' });
            return { ok: true };
        }
        if (post && path === '/api/remote/stop-all') {
            const host = authority.stopAllRemoteAccess();
            this.link?.refresh();
            this.#streams.broadcast({ type: 'changed', what: 'devices' });
            return { host };
        }
        if (method === 'PATCH' && path === '/api/host/toggles') {
            requireApi(
                Object.keys(body).every(
                    (key) =>
                        ['hostRemoteEnabled', 'instanceEnabled', 'userEnabled'].includes(key) &&
                        typeof body[key] === 'boolean',
                ),
            );
            requireApi(this.link || body.hostRemoteEnabled !== true, 503, 'remote_access_disabled');
            const host = store.setToggles(body);
            this.poll();
            await Promise.allSettled(this.#controls.values());
            this.refreshRemote();
            return { host, toggles: host };
        }
        throw new ApiError(404, 'not_found');
    }
}
