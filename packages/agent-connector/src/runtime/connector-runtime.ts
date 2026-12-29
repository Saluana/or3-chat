import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AgentAdapter, AdapterEvent, ConnectionStatus } from '../adapters/types.ts';
import type { SimulatedAdapterOptions } from '../adapters/simulated/simulated-adapter.ts';
import type { OpenClawChannelAdapter, OpenClawChannelPeer, ChannelNotice } from '../adapters/channel/index.ts';
import { listLocalChannelAgents } from '../adapters/channel/local-channel-peer.ts';
import {
    detectLocalAgents, openClawCards, parseOpenClawAgents, type DetectLocalAgentsOptions, type OpenClawAgent,
} from '../catalog/detector.ts';
import { PROFILE_ID_PATTERN, profileDisplayName } from '../catalog/reviewed-catalog.ts';
import {
    safeErrors,
    isSafeErrorCode,
    type AgentAnswers,
    type AgentBinding,
    type AgentThread,
    type ApprovalRequest,
    type DetectedAgentCard,
    type SafeErrorCode,
    type TurnRecord,
} from '../contracts/index.ts';
import type {
    AdapterRuntime,
    ConnectionRequest,
    TurnContext,
    DispatchResult,
    NotDispatchedResult,
} from '../server/runtime.ts';
import { SqliteChannelPersistencePort, type JournalStore } from '../storage/index.ts';
import { codexImage } from '../adapters/acp/media.ts';
import { buildAcpLaunch } from '../adapters/acp/hermes-codex-profiles.ts';
import { SYNTHETIC_DENY_ID } from '../adapters/acp/permissions.ts';
import {
    confirmPickedDirectory,
    createWorkingDirectoryPolicy,
    evaluateWorkingDirectory,
} from '../catalog/working-directory.ts';
import { LOCAL_OWNER_ID } from '../trust/index.ts';
import { showFolderDialog } from './folder-dialog.ts';

export interface ConnectorRuntimeOptions {
    store: JournalStore;
    ownerId?: string;
    detection?: DetectLocalAgentsOptions;
    simulated?: SimulatedAdapterOptions;
    /** Trusted plugin integration only. No address, program or credential from the browser. */
    channelPeer?: (
        profileId: string,
        callbackOrigin: string,
        options?: { homeDir?: string; agentId?: string },
    ) => Promise<OpenClawChannelPeer> | OpenClawChannelPeer;
    notifyChannel?: (notice: ChannelNotice) => Promise<void>;
    /** Replaces the native folder dialog. Its answer is still checked. */
    pickFolder?: typeof showFolderDialog;
}
function safeCode(error: unknown): SafeErrorCode {
    const code = error instanceof Error ? ('code' in error ? error.code : error.message) : undefined;
    if (isSafeErrorCode(code)) return code;
    switch (code) {
        case 'missing_executable':
        case 'not_connected':
        case 'ENOENT':
            return 'agent_offline';
        case 'busy':
        case 'unsupported_capability':
        case 'invalid_request':
            return 'not_sent';
        case 'unconfirmed_working_directory':
            return 'working_dir_unconfirmed';
        case 'session_unknown':
            return 'session_resume_failed';
        case 'privileged_command_blocked':
            return 'text_command_blocked';
        case 'stale_authorization':
        case 'binding_revoked':
            return 'stale_authority';
        default:
            return 'agent_error';
    }
}
/** A temporary peer outage can be retried. A revoked or mismatched binding cannot. */
function retryPoll(error: unknown) {
    if (error instanceof Error && 'code' in error &&
        ['stale_authorization', 'binding_revoked', 'unauthorized', 'scope_violation'].includes(String(error.code)))
        throw Error('stale_authority');
    return undefined;
}
/** The database could not be written, usually because the disk is full. Refusals by the store are not this. */
const notSaved = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR';
function notSent(code: SafeErrorCode): NotDispatchedResult {
    return { dispatched: false, code, message: safeErrors[code] };
}
const textLabel = (value: string) =>
    value
        .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
        .trim()
        .slice(0, 512);
/** Where a conversation works: its own folder, or the agent's default one. */
const folderOf = (binding: AgentBinding, thread: AgentThread) => thread.workingDirectory ?? binding.workingDirectory;
type Prompt = Extract<AdapterEvent, { type: 'approval.request' | 'question.prompt' }>;
function prompt(ctx: Pick<TurnContext, 'turn' | 'binding'>, event: Prompt): ApprovalRequest {
    const { binding, turn } = ctx;
    const options: ApprovalRequest['options'] = [];
    for (const option of event.options) {
        if (!option.selectable) continue;
        const kind =
            event.kind === 'question'
                ? 'answer'
                : option.kind === 'reject_once'
                  ? 'deny'
                  : option.kind === 'allow_once' && event.canAllowOnce
                    ? 'allow_once'
                    : undefined;
        if (kind) options.push({ id: option.optionId, label: textLabel(option.label), kind });
    }
    if (!options.some((o) => o.kind === 'deny'))
        options.push({ id: SYNTHETIC_DENY_ID, label: event.kind === 'question' ? 'Skip' : 'Deny', kind: 'deny' });
    const action = textLabel(event.kind === 'question' ? event.prompt : event.action);
    const target = event.kind === 'approval' ? event.target : '';
    return {
        approvalId: event.approvalId,
        requestId: turn.requestId,
        threadId: turn.threadId,
        bindingId: binding.id,
        hostGeneration: turn.hostGeneration,
        bindingGeneration: turn.bindingGeneration,
        kind: event.kind,
        hostName: binding.hostName,
        action,
        target,
        summary: target || (event.kind === 'question' && event.form ? event.prompt : action),
        options,
        ...(event.kind === 'question' && event.form ? { form: event.form } : {}),
        ...(event.kind === 'question' && event.detached ? { detached: true } : {}),
        createdAt: event.occurredAt,
        expiresAt: event.expiresAt,
        status: 'pending',
    };
}

export class ConnectorRuntime implements AdapterRuntime {
    readonly store: JournalStore;
    readonly ownerId: string;
    readonly channelPersistence: SqliteChannelPersistencePort;
    #options: ConnectorRuntimeOptions;
    #adapters = new Map<string, AgentAdapter>();
    #connected = new Set<string>();
    #busy = new Set<string>();
    #opening = new Set<string>();
    #prompts = new Map<string, AgentAdapter>();
    #channelPrompts = new Map<string, {
        bindingId: string; requestId: string; remoteId: string; kind: ApprovalRequest['kind'];
    }>();
    #watches = new Map<string, { bindingId: string; controller: AbortController }>();
    #unsubscribe: () => void;
    #channel?: OpenClawChannelAdapter;
    #listener?: Server;
    #starting?: Promise<OpenClawChannelAdapter>;
    #closed = false;
    #notifying = false;
    #lastAsked = 0;
    #retry?: NodeJS.Timeout;
    /** Lost connections that could not be saved yet, such as while the disk is full. */
    #unsaved = new Map<string, NodeJS.Timeout>();
    #peerFactory?: ConnectorRuntimeOptions['channelPeer'];
    #agentLists = new Map<string, { expires: number; result: Promise<OpenClawAgent[]>; last: OpenClawAgent[] }>();
    constructor(options: ConnectorRuntimeOptions) {
        this.#options = options;
        this.#peerFactory = options.channelPeer;
        this.store = options.store;
        this.ownerId = options.ownerId ?? LOCAL_OWNER_ID;
        this.channelPersistence = new SqliteChannelPersistencePort(this.store);
        this.#unsubscribe = this.store.subscribe(event => {
            if (event.type === 'turn.state' && !['dispatched', 'agent_accepted', 'uncertain'].includes(event.state))
                this.#watches.get(event.requestId)?.controller.abort();
            if (event.type === 'connection.status' && event.status !== 'connected')
                this.abortPolls(event.bindingId);
        });
    }
    async start() {
        // An installed integration may supply the same trusted factory as an embedder.
        const channelModule: typeof import('../adapters/channel/index.ts') & {
            createLocalChannelPeer?: ConnectorRuntimeOptions['channelPeer'];
        } = await import('../adapters/channel/index.ts');
        this.#peerFactory ??= channelModule.createLocalChannelPeer;
        const bindings = await this.channelPersistence.listBindings();
        if (bindings.some((b) => b.ownerId === this.ownerId && b.revokedAt === undefined)) await this.channel();
    }
    private get peerHome() {
        const detection = this.#options.detection;
        return detection?.homeDir ?? detection?.env?.HOME;
    }
    private agents(profileId: string, mode?: 'state' | 'rescan') {
        const now = Date.now();
        let entry = this.#agentLists.get(profileId);
        if (mode === 'rescan' || !entry || entry.expires <= now) {
            // An OpenClaw that is restarting still has the agents it had.
            const last = entry?.last ?? [];
            const result = listLocalChannelAgents(profileId, this.peerHome).then(parseOpenClawAgents).catch(() => last);
            const next = { expires: now + 5000, result, last };
            void result.then(agents => { next.last = agents; });
            this.#agentLists.set(profileId, entry = next);
        }
        // Don't hold up the rest of the app: show what was there last time until the answer comes.
        return mode === 'state' ? Promise.race([entry.result, delay(50, entry.last, { ref: false })]) : entry.result;
    }
    private async catalog(mode?: 'state' | 'rescan', product?: string) {
        const cards = detectLocalAgents({ ...this.#options.detection, hostName: this.store.getHostState().hostName });
        const groups = await Promise.all(cards.filter(c => product === undefined || c.agentKey === product).map(async card => {
            if (card.protocol !== 'channel' || card.status !== 'ready') return [{ card }];
            if (!this.#peerFactory) {
                card.status = 'missing_prerequisite';
                card.prerequisiteHint = 'Connect the local OpenClaw channel peer first.';
                return [{ card }];
            }
            const agents = await this.agents(card.profileId, mode);
            const connected = this.store.listBindings(this.ownerId).filter(b => b.agentKey === card.agentKey && b.status !== 'disconnected');
            const entries = openClawCards(card, agents, connected.some(b => b.profileId === card.profileId));
            // One that is connected keeps its card while OpenClaw can't say which agents it has.
            for (const { profileId, displayName, avatar } of connected) {
                if (!profileId.startsWith(card.profileId + '/') || entries.some(entry => entry.card.profileId === profileId)) continue;
                const id = profileId.slice(card.profileId.length + 1);
                entries.push({ expectedAgentId: id, card: { ...card, profileId, profileLabel: id, agentName: displayName, ...(avatar && { avatar }) } });
            }
            return entries;
        }));
        return groups.flat();
    }
    async detectCatalog(mode?: 'state' | 'rescan'): Promise<DetectedAgentCard[]> {
        return (await this.catalog(mode)).map(({ card }) => card);
    }
    get channelOrigin() {
        const address = this.#listener?.address();
        return address && typeof address !== 'string' ? 'http://127.0.0.1:' + address.port : undefined;
    }
    private async startChannel() {
        const { OpenClawChannelAdapter, createChannelHttpHandler } = await import('../adapters/channel/index.ts');
        if (this.#closed) throw Error('agent_offline');
        // OpenClawChannelAdapter owns ChannelHostBridge and independently probes isolation.
        const channel = new OpenClawChannelAdapter({
            persistence: this.channelPersistence,
            now: this.store.now,
            notifications: {
                listTargets: async () => [{ deviceId: 'local', muted: false }],
                notify: async () => this.drainNotifications(),
            },
        });
        const handler = createChannelHttpHandler(channel.bridge);
        const listener = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, handler);
        await new Promise<void>((resolve, reject) => {
            listener.once('error', reject);
            listener.listen(0, '127.0.0.1', () => {
                listener.off('error', reject);
                resolve();
            });
        });
        if (this.#options.notifyChannel) {
            this.#retry = setInterval(() => {
                void this.drainNotifications().catch(() => {});
            }, 5000);
            this.#retry.unref();
        }
        this.#listener = listener;
        this.#channel = channel;
        return channel;
    }
    private channel() {
        return (
            this.#channel ??
            (this.#starting ??= this.startChannel().finally(() => {
                this.#starting = undefined;
            }))
        );
    }
    async drainNotifications() {
        const notify = this.#options.notifyChannel;
        if (!notify || this.#notifying) return;
        this.#notifying = true;
        try {
            for (const notice of await this.channelPersistence.listPendingNotifications()) {
                const b = this.store.getBinding(this.ownerId, notice.bindingId);
                if (b.status !== 'connected') continue;
                const thread = this.store
                    .listThreads(this.ownerId)
                    .find((t) => t.bindingId === b.id && t.channelConversationId === notice.conversationId);
                if (thread && !thread.muted && thread.unreadCount) {
                    try {
                        await notify(notice);
                    } catch {
                        continue;
                    }
                }
                if (this.#closed) return;
                await this.channelPersistence.markNotified(b.id, notice.eventId);
            }
        } finally {
            this.#notifying = false;
        }
    }
    private async peer(selection: string) {
        if (!this.#peerFactory || !this.channelOrigin) throw Error('agent_offline');
        const [profileId, agentId, extra] = selection.split('/');
        if (!profileId || !PROFILE_ID_PATTERN.test(profileId) || extra !== undefined ||
            (agentId !== undefined && !PROFILE_ID_PATTERN.test(agentId))) throw Error('agent_offline');
        const peer = await this.#peerFactory(profileId, this.channelOrigin, { homeDir: this.peerHome, agentId });
        return { peer, agentId };
    }
    private async adapter(input: ConnectionRequest) {
        const existing = this.#adapters.get(input.id);
        if (existing) return existing;
        let adapter: AgentAdapter;
        if (input.agentKey === 'simulated') {
            const { SimulatedAdapter: SimulatedAgentAdapter } =
                await import('../adapters/simulated/simulated-adapter.ts');
            adapter = new SimulatedAgentAdapter({ delayMs: 30, now: this.store.now, ...this.#options.simulated });
        } else {
            const { AcpAdapter: AcpClientAdapter } = await import('../adapters/acp/index.ts');
            const { env, homeDir, pathOverride } = this.#options.detection ?? {};
            adapter = new AcpClientAdapter({
                agentKey: input.agentKey,
                env,
                homeDir,
                pathOverride,
                onSessionInfo: (threadId, remoteId, info) => {
                    if (this.#closed || this.#adapters.get(input.id) !== adapter || !this.#connected.has(input.id)) return;
                    this.store.updateSessionInfo(this.ownerId, input.id, threadId, remoteId, info);
                },
                onConnectionStatus: (status) => {
                    if (this.#adapters.get(input.id) === adapter) this.status(input.id, status);
                },
            });
        }
        this.#adapters.set(input.id, adapter);
        return adapter;
    }
    private status(id: string, status: ConnectionStatus) {
        if (this.#closed || status === 'connected' || !this.#connected.has(id)) return;
        try {
            if (this.store.getBinding(this.ownerId, id).status !== 'connected') return;
        } catch {
            // It could not be read. saveLost reads it again.
        }
        this.#connected.delete(id);
        this.saveLost(id, status === 'disconnected' ? 'offline' : status);
    }
    /** Runs while an agent process ends, where an error would end the connector too. */
    private saveLost(id: string, status: AgentBinding['status']) {
        this.forgetLost(id);
        // The agent is back, or the owner paused or removed it in the meantime.
        if (this.#closed || this.#connected.has(id) || !this.#adapters.has(id)) return;
        try {
            if (this.store.getBinding(this.ownerId, id).status !== 'connected') return;
            this.store.setBindingStatus(this.ownerId, id, status);
        } catch {
            this.#unsaved.set(id, setTimeout(() => this.saveLost(id, status), 1000).unref());
            return;
        }
        this.onLost?.(id);
    }
    private forgetLost(id: string) {
        clearTimeout(this.#unsaved.get(id));
        this.#unsaved.delete(id);
    }
    onLost?: (bindingId: string) => void;
    async connect(input: ConnectionRequest): Promise<AgentBinding> {
        // Several are added at once and finish in any order. They keep the one they were asked for in.
        const createdAt = this.#lastAsked = Math.max(this.store.now(), this.#lastAsked + 1);
        const product = await this.catalog(undefined, input.agentKey);
        const selected = product.find(({ card }) => card.profileId === input.profileId);
        const card = selected?.card;
        if (!card || card.status !== 'ready')
            throw Error(card?.recoveryAction?.kind === 'sign_in' ? 'needs_auth' : 'agent_offline');
        const {
            workingDirectory,
            effectiveAccessSummary,
            dataDestinationSummary,
            billingAccountSummary,
            protocol,
        } = card;
        let displayName = card.displayName;
        if (product.length > 1) {
            if (card.agentName) displayName = card.agentName;
            else if (card.agentKey === 'openclaw') displayName = card.profileId.split('/')[1] ?? displayName;
            else displayName = profileDisplayName(card);
        }
        let id = input.id,
            capabilities = card.capabilities;
        try {
            if (protocol === 'channel') {
                const channel = await this.channel();
                const { peer, agentId } = await this.peer(input.profileId);
                this.assertConnect(input);
                const credential = await channel.connect({
                    ownerId: input.ownerId,
                    workspaceId: input.workspaceId,
                    peer,
                    expectedAgentId: agentId ?? selected.expectedAgentId,
                    previousBindingId: input.id,
                });
                id = credential.bindingId;
                const negotiated = (await this.channelPersistence.getBinding(id))!.capabilities;
                capabilities = {
                    ...capabilities,
                    proactiveMessages: negotiated.proactiveMessages,
                    scheduling: negotiated.scheduling,
                    ...channel.capabilities(id),
                };
            } else {
                const adapter = await this.adapter(input);
                this.assertConnect(input);
                capabilities = await adapter.connect({
                    hostName: input.hostName,
                    profileId: input.profileId,
                    workingDirectory,
                });
            }
            this.assertConnect(input);
            this.#connected.add(id);
            return {
                ...input,
                id,
                displayName,
                ...(card.avatar && { avatar: card.avatar }),
                protocol,
                workingDirectory,
                effectiveAccessSummary,
                billingAccountSummary,
                dataDestinationSummary,
                schemaVersion: 1,
                status: 'connected',
                capabilities,
                createdAt,
                lastContactAt: this.store.now(),
            };
        } catch (error) {
            await this.disconnectBinding(id);
            throw Error(safeCode(error));
        }
    }
    private assertConnect(input: ConnectionRequest) {
        if (
            this.#closed ||
            this.ownerId !== input.ownerId ||
            this.store.requireEnabled().hostGeneration !== input.hostGeneration
        )
            throw Error('stale_authority');
    }
    async pauseBinding(id: string) {
        this.#connected.delete(id);
        this.stopWatching(id);
        this.#channel?.detach(id);
        const adapter = this.#adapters.get(id);
        if (adapter) {
            for (const [key, value] of this.#prompts) if (value === adapter) this.#prompts.delete(key);
            await adapter.disconnect();
        }
    }
    resumeBinding(id: string) {
        return this.reconnectBinding(id);
    }
    async reconnectBinding(id: string) {
        const b = this.store.getBinding(this.ownerId, id);
        if (b.status === 'disconnected') throw Error('agent_offline');
        let capabilities = b.capabilities;
        try {
            if (b.protocol === 'channel') {
                const channel = await this.channel();
                const binding = await this.channelPersistence.getBinding(id);
                if (!binding) throw Error('agent_offline');
                const { peer, agentId } = await this.peer(b.profileId);
                this.assertConnect(b);
                this.stopWatching(id);
                const { proactiveMessages, scheduling } = await channel.reconnect(binding, peer, agentId);
                capabilities = { ...capabilities, proactiveMessages, scheduling, ...channel.capabilities(id) };
            } else {
                if (b.status === 'needs_auth' || b.status === 'error') await this.pauseBinding(id);
                const adapter = await this.adapter(b);
                this.assertConnect(b);
                capabilities = await adapter.connect({
                    profileId: b.profileId,
                    hostName: b.hostName,
                    workingDirectory: b.workingDirectory,
                });
            }
            this.assertConnect(b);
            if (this.store.getBinding(this.ownerId, id).bindingGeneration !== b.bindingGeneration)
                throw Error('stale_authority');
            this.#connected.add(id);
            // Embedders may refresh a peer whose binding is already committed.
            if (b.status === 'connected' && b.protocol === 'channel')
                this.bindingConnected(this.store.setBindingStatus(this.ownerId, id, 'connected', capabilities));
            return capabilities;
        } catch (error) {
            await this.pauseBinding(id);
            throw Error(safeCode(error));
        }
    }
    bindingConnected(binding: AgentBinding) {
        if (binding.protocol !== 'channel' || this.#closed) return;
        // Callbacks need a committed, active binding. Delivery failures remain queued at the peer.
        void this.#channel?.flushPeerQueue(binding.id);
        for (const turn of this.store.openChannelTurns(this.ownerId, binding)) {
            const reply = this.store.channelRecord<{ consumed: boolean }>('reply', binding.id, turn.requestId);
            if (reply?.consumed) this.watchChannel(binding, turn);
        }
        void this.drainNotifications().catch(() => {});
    }
    async disconnectBinding(id: string) {
        await this.pauseBinding(id);
        this.#adapters.delete(id);
        if (this.#channel && (await this.channelPersistence.getBinding(id))) await this.#channel.revoke(id);
    }
    generatedImage(binding: AgentBinding, thread: AgentThread, callId: string) {
        if (binding.agentKey !== 'codex' || !thread.remoteSessionId || thread.bindingId !== binding.id) return;
        const { env, homeDir } = this.#options.detection ?? {};
        try {
            const plan = buildAcpLaunch('codex', {
                profileId: (binding.profileId as string | undefined) ?? 'default', env: env ?? process.env, homeDir, pathValue: '',
            });
            if (plan.env.CODEX_HOME) return codexImage(plan.env.CODEX_HOME, thread.remoteSessionId, callId);
        } catch {
            // A removed profile should not prevent reading the transcript.
            return undefined;
        }
    }
    async forkThread(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void) {
        const adapter = this.#adapters.get(binding.id);
        if (!adapter?.forkSession || !this.#connected.has(binding.id)) throw Error('agent_offline');
        const sourceId = thread.remoteSessionId;
        if (!sourceId || thread.bindingId !== binding.id || this.#busy.has(thread.id)) throw Error('not_sent');
        this.#busy.add(thread.id);
        try {
            requireCurrent();
            const source = await adapter.openSession({
                threadId: thread.id, workingDirectory: folderOf(binding, thread), resumeSessionId: sourceId,
                summaryContext: thread.summaryText,
            });
            requireCurrent();
            if (!source.resumed || source.remoteSessionId !== sourceId) throw Error('session_resume_failed');
            const id = 'or3-agent-' + randomUUID();
            const destination = await adapter.forkSession(sourceId, id);
            requireCurrent();
            return this.store.forkThread(this.ownerId, thread.id, id, destination);
        } catch (error) {
            throw Error(safeCode(error));
        } finally {
            this.#busy.delete(thread.id);
        }
    }
    async sessionModels(binding: AgentBinding, thread: AgentThread, requireCurrent: () => void,
        modelId?: string, effortId?: string, permissionId?: string) {
        const adapter = this.#adapters.get(binding.id);
        if (!this.#connected.has(binding.id) || binding.id !== thread.bindingId) throw Error('agent_offline');
        const reading = binding.protocol === 'channel' && modelId === undefined && effortId === undefined;
        if (!reading) {
            if (this.#busy.has(thread.id)) throw Error('agent_error');
            this.#busy.add(thread.id);
        }
        try {
            requireCurrent();
            if (binding.protocol === 'channel') {
                if (!binding.capabilities.modelSelection || !this.#channel || permissionId !== undefined ||
                    (modelId !== undefined && effortId !== undefined)) throw Error('not_sent');
                return await this.#channel.settings(binding.id, {
                    conversationId: thread.channelConversationId ?? 'or3-' + thread.id,
                    modelId, effortId,
                }, requireCurrent);
            }
            if (!adapter?.sessionModels) throw Error('agent_offline');
            const session = await adapter.openSession({
                threadId: thread.id,
                workingDirectory: folderOf(binding, thread),
                resumeSessionId: thread.remoteSessionId,
                summaryContext: thread.summaryText,
            });
            requireCurrent();
            if (thread.remoteSessionId && (!session.resumed || thread.remoteSessionId !== session.remoteSessionId))
                throw Error('session_resume_failed');
            const catalog = await adapter.sessionModels(session.remoteSessionId, modelId, effortId, permissionId);
            requireCurrent();
            return catalog;
        } catch (error) {
            throw Error(safeCode(error));
        } finally {
            if (!reading) this.#busy.delete(thread.id);
        }
    }
    async chooseFolder(startIn: string, signal: AbortSignal) {
        try {
            const picked = await (this.#options.pickFolder ?? showFolderDialog)(startIn, signal);
            return picked === undefined
                ? undefined
                : confirmPickedDirectory(picked, { homeDir: this.#options.detection?.homeDir });
        } catch (error) {
            throw Error(safeCode(error));
        }
    }
    /** The live adapter of a connected ACP agent. */
    private live(binding: AgentBinding) {
        return this.#connected.has(binding.id) ? this.#adapters.get(binding.id) : undefined;
    }
    async renameSession(binding: AgentBinding, thread: AgentThread) {
        if (thread.remoteSessionId)
            await this.live(binding)?.renameSession?.(thread.remoteSessionId, thread.title);
    }
    async removeThread(binding: AgentBinding, thread: AgentThread, deleteAgentCopy: boolean) {
        const adapter = this.live(binding);
        const sessionId = thread.remoteSessionId ?? adapter?.getOpenSessionId?.(thread.id);
        try {
            if (!sessionId) return;
            if (thread.remoteSessionId) await adapter?.closeSession?.(sessionId);
            if (deleteAgentCopy) {
                if (!adapter?.deleteSession) throw Error('agent_offline');
                await adapter.deleteSession(sessionId);
            }
            // Before the first prompt only the adapter knows the ID. Keep it if deletion failed.
            if (!thread.remoteSessionId) await adapter?.closeSession?.(sessionId);
        } catch (error) {
            throw Error(safeCode(error));
        }
    }
    async steer(ctx: TurnContext, message: { text: string }) {
        const adapter = this.live(ctx.binding);
        if (!adapter?.steerTurn) throw Error('agent_offline');
        ctx.requireCurrent();
        // The first message is still opening its session, so there is no turn to join yet.
        if (!ctx.thread.remoteSessionId) return 'not_running' as const;
        try {
            return await adapter.steerTurn({
                ...message,
                remoteSessionId: ctx.thread.remoteSessionId,
                requestId: ctx.turn.requestId,
                attachments: ctx.attachments,
            });
        } catch (error) {
            throw Error(safeCode(error));
        }
    }
    /** A separate, short-lived agent process. It ends with the sign-in, however that goes. */
    async signIn(agentKey: string, profileId: string, signal: AbortSignal) {
        const { env, homeDir, pathOverride } = this.#options.detection ?? {};
        try {
            const { AcpAdapter } = await import('../adapters/acp/index.ts');
            const adapter = new AcpAdapter({ agentKey, env, homeDir, pathOverride });
            try {
                await adapter.signIn({
                    hostName: this.store.getHostState().hostName,
                    profileId,
                    workingDirectory: createWorkingDirectoryPolicy(
                        evaluateWorkingDirectory(undefined, undefined, { homeDir }),
                    ),
                }, signal);
            } finally {
                await adapter.disconnect();
            }
        } catch (error) {
            throw Error(safeCode(error));
        }
    }
    async sendTurn(ctx: TurnContext): Promise<DispatchResult> {
        const { thread, turn, binding, store } = ctx;
        if (this.#busy.has(thread.id)) return notSent('not_sent');
        if (!this.#connected.has(binding.id)) return notSent('agent_offline');
        this.#busy.add(thread.id);
        let crossed = false;
        try {
            ctx.requireCurrent();
            if (binding.protocol === 'channel') {
                const attachments = ctx.attachments?.map(({ name, mimeType, dataBase64 }) => {
                    if (!binding.capabilities.attachments.supported || !dataBase64) throw Error('unsupported_attachment');
                    return { name, mimeType, dataBase64 };
                });
                const credential = await this.channelPersistence.getBinding(binding.id);
                if (!credential || !this.#channel) return notSent('agent_offline');
                ctx.requireCurrent();
                const conversationId = thread.channelConversationId ?? 'or3-' + thread.id;
                if (!thread.channelConversationId) store.setDestination(this.ownerId, thread.id, conversationId);
                const { remoteSessionKey } = await this.#channel.openConversation({
                    bindingId: binding.id,
                    conversationId,
                });
                ctx.requireCurrent();
                const target = store.listMessages(this.ownerId, thread.id).findLast(m =>
                    m.role === 'assistant' && !!store.channelRecord('inbound', binding.id, m.eventId));
                crossed = true;
                const result = await this.#channel.sendReply({
                    bindingId: binding.id,
                    requestId: turn.requestId,
                    conversationId,
                    remoteSessionKey,
                    replyTargetEventId: target?.eventId,
                    text: turn.userText,
                    ...(attachments?.length && { attachments }),
                    authorizationGeneration: credential.authorizationGeneration,
                });
                if (result.dispatched === false) {
                    const code = result.code ?? 'not_sent';
                    return { dispatched: false, code, message: result.message ?? safeErrors[code] };
                }
                if (result.state === 'not_sent') return notSent('agent_offline');
                if (result.state === 'accepted') this.watchChannel(binding, turn);
                return {
                    dispatched: true,
                    accepted: result.state === 'accepted',
                    uncertain: result.state === 'uncertain' || result.state === 'sending',
                    code: result.state === 'rejected' ? 'agent_error' : undefined,
                };
            }
            const adapter = this.#adapters.get(binding.id);
            if (!adapter) return notSent('agent_offline');
            this.#opening.add(turn.requestId);
            const session = await adapter.openSession({
                threadId: thread.id,
                workingDirectory: folderOf(binding, thread),
                resumeSessionId: thread.remoteSessionId,
                summaryContext: thread.summaryText,
            });
            if (!this.#opening.delete(turn.requestId)) {
                await adapter.closeSession?.(session.remoteSessionId);
                return notSent('not_sent');
            }
            ctx.requireCurrent();
            if (thread.remoteSessionId && (!session.resumed || session.remoteSessionId !== thread.remoteSessionId))
                return notSent('session_resume_failed');
            if (!thread.remoteSessionId) store.setDestination(this.ownerId, thread.id, session.remoteSessionId);
            const seen = new Set<string>();
            let failureCode: SafeErrorCode | undefined;
            ctx.requireCurrent();
            crossed = true;
            const result = await adapter.sendTurn({
                threadId: thread.id,
                requestId: turn.requestId,
                remoteSessionId: session.remoteSessionId,
                text: turn.userText,
                attachments: ctx.attachments,
                onEvent: (event) => {
                    if (
                        this.#closed ||
                        event.threadId !== thread.id ||
                        event.requestId !== turn.requestId ||
                        seen.has(event.eventId)
                    )
                        return;
                    seen.add(event.eventId);
                    if (event.type === 'error') failureCode = isSafeErrorCode(event.code) ? event.code : 'agent_error';
                    if (event.type === 'connection.status' && event.status === 'needs_auth') failureCode = 'needs_auth';
                    // Some agents stream a short sign-in notice before refusing
                    // the turn. The journal checks that acceptance never occurred.
                    if (event.type === 'turn.state' && event.state === 'failed' &&
                        failureCode === 'needs_auth' && !thread.remoteSessionId)
                        store.releaseRejectedSession(this.ownerId, turn.requestId, session.remoteSessionId);
                    this.event(ctx, adapter, event, failureCode);
                },
            });

            if ('dispatched' in result && result.dispatched === false) {
                // Codex may discard empty sessions when sign-in restarts its process.
                // Keep the pre-dispatch journal fence until we know nothing ran.
                if (!thread.remoteSessionId && result.code === 'needs_auth')
                    store.releaseRejectedSession(this.ownerId, turn.requestId, session.remoteSessionId);
                return notSent(isSafeErrorCode(result.code) ? result.code : 'agent_error');
            }
            // A failed first prompt can leave a session ID before the agent can store a title.
            if (result.completed && (!thread.remoteSessionId ||
                (thread.titleLocked && !store.hasOtherCompletedTurn(this.ownerId, thread.id, turn.requestId)))) {
                const named = store.getThread(this.ownerId, thread.id);
                if (named.titleLocked) void this.renameSession(binding, named).catch(() => {});
            }
            return {
                dispatched: true,
                accepted: result.accepted,
                completed: result.completed,
                uncertain: result.uncertain,
                code: isSafeErrorCode(result.code) ? result.code : failureCode,
            };
        } catch (error) {
            const code = safeCode(error);
            if (!crossed || code !== 'agent_error') return notSent(code);
            throw Error('agent_error');
        } finally {
            this.#opening.delete(turn.requestId);
            this.#busy.delete(thread.id);
        }
    }
    private event(ctx: TurnContext, adapter: AgentAdapter, e: AdapterEvent, failureCode?: SafeErrorCode) {
        const { store, binding, turn } = ctx;
        const owner = this.ownerId,
            id = turn.requestId;
        ctx.requireCurrent();
        const base = {
            eventId: e.eventId,
            bindingId: binding.id,
            threadId: e.threadId,
            requestId: id,
            timestamp: e.occurredAt,
        };
        switch (e.type) {
            case 'message.delta':
                return store.appendEvent(owner, { ...base, type: e.type, role: 'assistant', delta: e.delta });
            case 'reasoning.delta':
                return store.appendEvent(owner, { ...base, type: e.type, delta: e.delta });
            case 'message.complete':
                return store.appendEvent(owner, {
                    ...base,
                    type: e.type,
                    messageId: e.messageId,
                    content: e.text,
                    role: e.role ?? 'assistant',
                    finalOnly: e.finalOnly,
                }, e.media);
            case 'plan.update':
                return store.appendEvent(owner, { ...base, type: e.type, entries: e.entries });
            case 'progress.update':
                return store.appendEvent(owner, { ...base, type: e.type, statusText: e.label, active: e.active });
            case 'tool.activity':
                return store.appendEvent(owner, {
                    ...base,
                    type: e.type,
                    summary: e.title,
                    toolName: e.toolKind || 'tool',
                    toolCallId: e.toolCallId,
                    subagent: e.subagent,
                    parentToolCallId: e.parentToolCallId,
                    status: e.status === 'pending' ? 'running' : e.status,
                });
            case 'approval.request':
            case 'question.prompt': {
                const a = prompt(ctx, e);
                try {
                    store.appendEvent(
                        owner,
                        e.kind === 'approval'
                            ? { ...base, type: 'approval.request', approval: a }
                            : { ...base, type: 'question.prompt', question: { ...a, kind: 'question' } },
                    );
                    if (!a.detached) this.#prompts.set(a.approvalId, adapter);
                } catch (error) {
                    // Detached questions have no live request to decline. Let the adapter record its fallback.
                    if (a.detached) throw error;
                    void adapter.resolvePermission({ approvalId: a.approvalId, decision: 'deny' }).catch(() => {});
                }
                return;
            }
            case 'approval.resolved':
                if (e.outcome === 'expired') store.expireApprovals();
                if (e.outcome === 'cancelled') store.withdrawApproval(owner, e.approvalId);
                this.#prompts.delete(e.approvalId);
                return;
            case 'connection.status':
                return this.status(binding.id, e.status);
            case 'turn.state':
                switch (e.state) {
                    case 'accepted':
                        return store.markAgentAccepted(owner, id);
                    case 'completed':
                        return store.markCompleted(owner, id);
                    case 'failed':
                        return store.markFailed(owner, id, failureCode);
                    case 'cancelled':
                        return store.markCancelled(owner, id);
                    case 'uncertain':
                        return store.markUncertain(owner, id);
                    default:
                        return;
                }
            case 'error': {
                const code = failureCode ?? 'agent_error';
                return store.appendEvent(owner, { ...base, type: 'error', code, message: safeErrors[code] });
            }
        }
    }
    private abortPolls(bindingId: string) {
        for (const [id, watch] of this.#watches) {
            if (watch.bindingId !== bindingId) continue;
            watch.controller.abort();
            this.#watches.delete(id);
        }
    }
    private stopWatching(bindingId: string) {
        this.abortPolls(bindingId);
        for (const [id, route] of this.#channelPrompts) {
            if (route.bindingId !== bindingId) continue;
            this.#channelPrompts.delete(id);
            this.store.withdrawApproval(this.ownerId, id);
        }
    }
    private watchChannel(binding: AgentBinding, turn: TurnRecord) {
        const { requestId } = turn;
        const channel = this.#channel;
        const { streaming, questions, approvals } = binding.capabilities;
        if (!channel || this.#closed || (!streaming && !questions && !approvals) ||
            this.#watches.get(requestId)?.controller.signal.aborted === false) return;
        const controller = new AbortController();
        const { signal } = controller;
        const current = () => {
            if (signal.aborted || this.#closed || !this.#connected.has(binding.id)) return false;
            const active = this.store.requireActiveBinding(this.ownerId, binding.id);
            const { state } = this.store.getTurn(this.ownerId, requestId);
            return active.hostGeneration === turn.hostGeneration && active.bindingGeneration === turn.bindingGeneration &&
                ['dispatched', 'agent_accepted', 'uncertain'].includes(state);
        };
        this.#watches.set(requestId, { bindingId: binding.id, controller });
        const jobs = [];
        if (streaming) jobs.push(this.watchEvents(channel, binding.id, requestId, current, signal));
        if (questions || approvals) jobs.push(this.watchPrompts(channel, binding, turn, current, signal));
        void Promise.allSettled(jobs).then(() => {
            if (this.#watches.get(requestId)?.controller === controller) this.#watches.delete(requestId);
        });
    }
    private async watchEvents(channel: OpenClawChannelAdapter, bindingId: string, requestId: string,
        current: () => boolean, signal: AbortSignal) {
        let after = this.store.channelRecord<{ seq: number }>('live', bindingId, requestId)?.seq ?? 0;
        let backoff = 250;
        while (current()) {
            const batch = await channel.events(bindingId, requestId, after, signal).catch(retryPoll);
            if (!current()) return;
            if (!batch) {
                await delay(backoff, undefined, { signal, ref: false });
                backoff = Math.min(backoff * 2, 5000);
                continue;
            }
            if (!batch.known) return;
            try {
                if (batch.seq > after) this.store.appendChannelEvents(this.ownerId, requestId, batch);
            } catch (error) {
                if (!notSaved(error)) throw error;
                // Asked for again from the same place, so nothing is skipped or saved twice.
                await delay(backoff, undefined, { signal, ref: false });
                backoff = Math.min(backoff * 2, 5000);
                continue;
            }
            if (batch.done) return;
            if (batch.seq === after) await delay(100, undefined, { signal, ref: false });
            after = batch.seq;
            backoff = 250;
        }
    }
    private async watchPrompts(channel: OpenClawChannelAdapter, binding: AgentBinding, turn: TurnRecord,
        current: () => boolean, signal: AbortSignal) {
        const { store, ownerId } = this;
        const { requestId, threadId, bindingId } = turn;
        const shown = new Map<string, string>();
        // Cards from an interrupted process have no live route. Only a fresh peer response can reopen one.
        const clearOld = () => {
            for (const card of store.listApprovals(ownerId, threadId)) {
                if (card.requestId === requestId && card.status === 'pending' && !this.#channelPrompts.has(card.approvalId))
                    store.withdrawApproval(ownerId, card.approvalId);
            }
        };
        const show = (waiting: Awaited<ReturnType<typeof channel.pendingPrompts>> | undefined) => {
            store.expireApprovals();
            if (!waiting) return;
            const prompts = [
                ...waiting.approvals.map(item => ({ ...item, kind: 'approval' as const })),
                ...waiting.questions.map(item => ({ ...item, kind: 'question' as const })),
            ];
            for (const [key, id] of shown) {
                if (prompts.some(item => item.kind + ':' + item.id === key)) continue;
                // The route goes first: a card with a route is refused at the peer when it closes.
                this.#channelPrompts.delete(id);
                store.withdrawApproval(ownerId, id);
                shown.delete(key);
            }
            for (const item of prompts) {
                const key = item.kind + ':' + item.id;
                if (shown.has(key) || item.expiresAt <= store.now()) continue;
                const approvalId = randomUUID();
                const base = { approvalId, eventId: randomUUID(), threadId, requestId,
                    occurredAt: item.createdAt, hostName: binding.hostName };
                const event: Prompt = item.kind === 'question'
                    ? { ...item, ...base, type: 'question.prompt',
                        options: [{ optionId: 'submit', label: 'Submit', kind: 'answer', selectable: true }] }
                    : { ...item, ...base, type: 'approval.request', canDeny: true };
                const card = prompt({ binding, turn }, event);
                store.createApproval(ownerId, card);
                shown.set(key, approvalId);
                this.#channelPrompts.set(approvalId, { bindingId, requestId, remoteId: item.id, kind: item.kind });
            }
        };
        /** False when it has to be done again, because the database could not be written. */
        const saved = (work: () => void) => {
            try {
                work();
                return true;
            } catch (error) {
                if (!notSaved(error)) throw error;
                return false;
            }
        };
        let cleared = saved(clearOld);
        while (current()) {
            await delay(500, undefined, { signal, ref: false });
            if (!current()) return;
            const waiting = await channel.pendingPrompts(bindingId, requestId, signal).catch(retryPoll);
            if (!current()) return;
            if (cleared ||= saved(clearOld)) saved(() => show(waiting));
        }
    }
    async resolve(ctx: TurnContext, a: ApprovalRequest, answers?: AgentAnswers) {
        const adapter = this.#prompts.get(a.approvalId);
        const option = a.options.find((o) => o.id === a.selectedOptionId);
        const route = this.#channelPrompts.get(a.approvalId);
        if (route) {
            const { bindingId, requestId, remoteId, kind } = route;
            if (!option || !this.#channel || !this.#connected.has(bindingId) || a.kind !== kind ||
                bindingId !== ctx.binding.id || requestId !== ctx.turn.requestId) return false;
            ctx.requireCurrent();
            if (kind === 'question' && option.kind === 'answer' && (!a.form || !answers)) return false;
            const decided = kind === 'question'
                ? await this.#channel.answer(bindingId, requestId, remoteId, a.form,
                    option.kind === 'answer' ? answers : undefined, ctx.requireCurrent)
                : await this.#channel.decideApproval({ bindingId, requestId, approvalId: remoteId,
                    decision: option.kind === 'allow_once' ? 'allow-once' : 'deny' }, ctx.requireCurrent);
            this.#channelPrompts.delete(a.approvalId);
            return decided;
        }
        if (!option || !adapter || this.#adapters.get(ctx.binding.id) !== adapter) return false;
        ctx.requireCurrent();
        return adapter.resolvePermission({
            approvalId: a.approvalId,
            decision: option.kind,
            selectedOptionId: option.id === SYNTHETIC_DENY_ID ? undefined : option.id,
            answers,
        });
    }
    async cancelApproval(approvalId: string, _reason: 'expired' | 'cancelled') {
        const route = this.#channelPrompts.get(approvalId);
        if (route) {
            this.#channelPrompts.delete(approvalId);
            const { bindingId, requestId, remoteId, kind } = route;
            if (this.#closed || !this.#connected.has(bindingId)) return;
            // Pausing explicitly refuses pending permissions. It never submits an answer or grant.
            if (kind === 'approval' && this.store.getBinding(this.ownerId, bindingId).status === 'paused') {
                await this.#channel?.decideApproval({ bindingId, requestId, approvalId: remoteId, decision: 'deny' });
                return;
            }
            const active = this.store.requireActiveBinding(this.ownerId, bindingId);
            const turn = this.store.getTurn(this.ownerId, requestId);
            if (active.bindingGeneration !== turn.bindingGeneration || active.hostGeneration !== turn.hostGeneration) return;
            if (kind === 'question') await this.#channel?.answer(bindingId, requestId, remoteId);
            else await this.#channel?.decideApproval({ bindingId, requestId, approvalId: remoteId, decision: 'deny' });
            return;
        }
        const adapter = this.#prompts.get(approvalId);
        if (adapter) {
            await adapter.resolvePermission({ approvalId, decision: 'deny' });
            this.#prompts.delete(approvalId);
        }
    }
    async cancel(ctx: TurnContext) {
        // Removing this request fences the continuation of openSession, even on resume.
        ctx.requireCurrent();
        if (ctx.binding.protocol === 'channel') {
            if (!ctx.binding.capabilities.cancellation || !this.#channel || !this.#connected.has(ctx.binding.id)) return false;
            return this.#channel.stop(ctx.binding.id, ctx.turn.requestId, ctx.requireCurrent).catch(() => false);
        }
        if (this.#opening.delete(ctx.turn.requestId)) return true;
        const adapter = this.#adapters.get(ctx.binding.id);
        if (!adapter || !ctx.thread.remoteSessionId) return false;
        return (
            await adapter.cancelTurn({
                remoteSessionId: ctx.thread.remoteSessionId,
                requestId: ctx.turn.requestId,
            })
        ).confirmed;
    }
    async check(ctx: TurnContext) {
        const { thread, turn, binding } = ctx;
        if (
            binding.status !== 'connected' ||
            turn.bindingGeneration !== binding.bindingGeneration ||
            turn.hostGeneration !== binding.hostGeneration
        )
            return;
        if (binding.protocol === 'channel') {
            ctx.requireCurrent();
            const reply = await this.#channel?.reconcileReply(binding.id, turn.requestId);
            if (reply && this.store.getTurn(this.ownerId, turn.requestId).state === 'uncertain') {
                ctx.requireCurrent();
                if (reply.dispatched === false)
                    this.store.markFailed(this.ownerId, turn.requestId, reply.code ?? 'not_sent', true);
                else if (reply.state === 'rejected') this.store.markFailed(this.ownerId, turn.requestId);
                else if (reply.state === 'accepted') this.watchChannel(binding, turn);
                // Acceptance alone does not prove completion. Wait for the correlated callback.
            }
            return;
        }
        if (!thread.remoteSessionId) return;
        const result = await this.#adapters
            .get(binding.id)
            ?.reconcileTurn?.({ remoteSessionId: thread.remoteSessionId, requestId: turn.requestId });
        if (result === 'completed' && this.store.getTurn(this.ownerId, turn.requestId).state === 'uncertain')
            this.store.markCompleted(this.ownerId, turn.requestId);
    }
    async close() {
        this.#closed = true;
        for (const id of this.#unsaved.keys()) this.forgetLost(id);
        this.#unsubscribe();
        for (const watch of this.#watches.values()) watch.controller.abort();
        this.#watches.clear();
        await this.#starting?.catch(() => {});
        clearInterval(this.#retry);
        if (this.#listener) {
            const listener = this.#listener;
            await new Promise<void>((resolve) => {
                listener.close(() => resolve());
                listener.closeAllConnections();
            });
        }
        await Promise.allSettled([...this.#adapters.values()].map((adapter) => adapter.disconnect()));
        await this.#channel?.close();
        this.#connected.clear();
        this.#adapters.clear();
        this.#prompts.clear();
        this.#channelPrompts.clear();
    }
}
