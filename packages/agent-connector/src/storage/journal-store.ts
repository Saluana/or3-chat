import { randomUUID } from 'node:crypto';
import type { parseChannelEvents } from '../adapters/channel/channel-updates.ts';
import type { MediaFile } from '../adapters/types.ts';
import {
    isAgentBinding,
    isAgentEvent,
    isAgentThread,
    isApprovalRequest,
    isIdentifier,
    isTurnRecord,
    type AgentBinding,
    type BirdChoice,
    type AgentReasoning,
    type AgentSessionInfo,
    type AgentThread,
    type ChannelInboundEvent,
    type ApprovalRequest,
    type TurnRecord,
    type AgentEvent,
    type NeedsYouItem,
    type TurnState,
    type SafeErrorCode,
    type WorkingDirectoryPolicy,
    safeErrors,
    isSafeErrorCode,
} from '../contracts/index.ts';
import { decisionPreview } from '../contracts/decision-preview.ts';
import { profileDisplayName } from '../catalog/reviewed-catalog.ts';
import { ChannelRecords } from './channel-records.ts';
import { requireCondition as check, type StoreOptions } from './host-store.ts';
export type { StoreOptions, HostState } from './host-store.ts';

type Message = Extract<AgentEvent, { type: 'message.complete' }>;
type EventInput = AgentEvent extends infer E
    ? E extends AgentEvent
        ? Omit<E, 'seq'> & { seq?: number }
        : never
    : never;
export interface NewTurn {
    threadId: string;
    userText: string;
    attachmentNames?: string[];
    media?: MediaFile[];
    idempotencyKey: string;
    requestId?: string;
    /** Names the owner's message, for one that was already shown in the queue. */
    messageId?: string;
    hostGeneration: number;
    bindingGeneration: number;
}
/**
 * A message written while the agent was busy. `waiting` is sent when the reply ends,
 * `held` waits for the owner, and `unsure` may already have reached the agent.
 */
export interface QueuedMessage {
    /** While present the message keeps its place but will not be sent. */
    editId?: string;
    /** Chosen by the sender. The same key marks the message once it is sent, so it can't be sent twice. */
    id: string;
    text: string;
    files: MediaFile[];
    state: 'waiting' | 'held' | 'unsure';
}
const QUEUE_LIMIT = 50;
export interface Resolution {
    approvalId: string;
    optionId: string;
    action: string;
    target: string;
    hostGeneration: number;
    bindingGeneration: number;
}
const transitions: Record<TurnState, TurnState[]> = {
    stored: ['dispatched', 'cancelled', 'failed'],
    dispatched: ['agent_accepted', 'completed', 'failed', 'uncertain', 'cancelled'],
    agent_accepted: ['completed', 'failed', 'uncertain', 'cancelled'],
    uncertain: ['completed', 'failed', 'cancelled', 'acknowledged'],
    acknowledged: [],
    completed: [],
    failed: [],
    cancelled: [],
};

function scoped<T extends { hostGeneration: number; bindingGeneration: number }>(
    value: T & { authorizationGeneration?: number },
) {
    // Records from the first versions have one number, or none.
    const old: { hostGeneration?: number; bindingGeneration?: number } = value;
    old.hostGeneration ??= value.authorizationGeneration ?? 0;
    old.bindingGeneration ??= 1;
    delete value.authorizationGeneration;
    return value;
}
type Delta = Extract<EventInput, { type: 'message.delta' | 'reasoning.delta' }>;
/** Titles come from people, so they are refused rather than silently changed. */
const readableName = (value: string, max: number) =>
    value.length > 0 && value.length <= max && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
export class JournalStore extends ChannelRecords {
    /** Where each unfinished answer's pieces are stored. The whole answer replaces them. */
    #pieces = new Map<string, number[]>();
    #deltas = new Map<string, { owner: string; event: Delta; timer: NodeJS.Timeout }>();
    override close() {
        try {
            this.flushDeltas();
        } finally {
            super.close();
        }
    }
    constructor(options: StoreOptions | string) {
        super(options);
        try {
            this.reconcileFence();
        } catch (e) {
            this.close();
            throw e;
        }
    }
    externalRevision() {
        return Number(this.get('PRAGMA data_version')!.data_version);
    }
    bindingIds(ownerId: string) {
        return this.all('SELECT id FROM agent_bindings WHERE owner_id=?', ownerId).map((r) => String(r.id));
    }
    /** In the order they were asked for, so a new one goes last wherever they are listed. */
    listBindings(ownerId: string) {
        return this.bindingIds(ownerId).map((id) => this.getBinding(ownerId, id)).sort((a, b) => a.createdAt - b.createdAt);
    }
    getBinding(ownerId: string, id: string) {
        const row = this.get('SELECT payload FROM agent_bindings WHERE owner_id=? AND id=?', ownerId, id);
        check(row, 'binding_unavailable');
        const b = scoped(this.envelope.decrypt<AgentBinding>(row.payload, 'binding', ownerId, id));
        b.hostGeneration = this.getHostState().hostGeneration;
        return b;
    }
    requireEnabled() {
        const host = this.getHostState();
        this.assertFreshAuthority(host.hostGeneration);
        check(host.userEnabled, 'user_opt_in_required');
        check(!host.paused, 'host_paused');
        return host;
    }
    requireUniqueBinding(ownerId: string, agentKey: string, profileId: string) {
        check(
            !this.listBindings(ownerId).some(
                (b) => b.status !== 'disconnected' && b.agentKey === agentKey && b.profileId === profileId,
            ),
            'duplicate_binding',
        );
    }
    /** What connecting this agent again brings back, with its chats. */
    disconnectedBinding(ownerId: string, workspaceId: string, agentKey: string, profileId: string) {
        return this.listBindings(ownerId).findLast((b) => b.status === 'disconnected' && b.workspaceId === workspaceId &&
            b.agentKey === agentKey && b.profileId === profileId);
    }
    createBinding(binding: AgentBinding) {
        return this.transaction(() => {
            const host = this.requireEnabled();
            this.requireUniqueBinding(binding.ownerId, binding.agentKey, binding.profileId);
            check(
                isAgentBinding(binding) &&
                    binding.hostGeneration === host.hostGeneration &&
                    binding.hostName === host.hostName &&
                    !host.paused,
                'invalid_binding',
            );
            const old = this.get('SELECT id FROM agent_bindings WHERE owner_id=? AND id=?', binding.ownerId, binding.id) &&
                this.getBinding(binding.ownerId, binding.id);
            if (old) {
                check(
                    old.status === 'disconnected' &&
                        binding.bindingGeneration > old.bindingGeneration &&
                        (['workspaceId', 'agentKey', 'profileId', 'protocol'] as const).every((key) => old[key] === binding[key]),
                    'invalid_binding',
                );
                // The owner's own choices come back with it.
                const kept = { ...binding, displayName: old.displayName, lastFolder: old.lastFolder, bird: old.bird };
                this.saveBinding(kept);
                return kept;
            }
            this.run(
                'INSERT INTO agent_bindings VALUES(?,?,?)',
                binding.id,
                binding.ownerId,
                this.envelope.encrypt(binding, 'binding', binding.ownerId, binding.id),
            );
            return binding;
        });
    }
    private saveBinding(binding: AgentBinding) {
        this.run(
            'UPDATE agent_bindings SET payload=? WHERE owner_id=? AND id=?',
            this.envelope.encrypt(binding, 'binding', binding.ownerId, binding.id),
            binding.ownerId,
            binding.id,
        );
    }
    chooseBird(ownerId: string, id: string, choice: BirdChoice) {
        return this.transaction(() => {
            const binding = this.getBinding(ownerId, id);
            check(binding.status !== 'disconnected', 'invalid_request');
            const lastHatch = binding.bird?.lastHatch;
            const animated = binding.bird?.animated;
            if (choice.kind === 'hatched') {
                if (choice.art) {
                    check(choice.id !== lastHatch, 'invalid_request');
                    const context = [ownerId, id, choice.id];
                    this.run(`INSERT INTO agent_birds(owner_id,binding_id,bird_id,recipe,portrait) VALUES(?,?,?,?,?)
                        ON CONFLICT(binding_id) DO UPDATE SET bird_id=excluded.bird_id, recipe=excluded.recipe,
                        portrait=excluded.portrait, poses=NULL`, ...context,
                        this.envelope.encrypt(choice.art.recipe, 'bird-recipe', ...context),
                        this.envelope.encrypt(choice.art.portrait, 'bird-portrait', ...context));
                } else if (choice.id !== lastHatch) {
                    check(!choice.id.startsWith('custom-'), 'invalid_request');
                    this.run('DELETE FROM agent_birds WHERE owner_id=? AND binding_id=?', ownerId, id);
                }
                binding.bird = { mode: 'hatched', lastHatch: choice.id, animated: choice.id === lastHatch ? animated : undefined };
            } else if (choice.kind === 'preset') binding.bird = { mode: 'preset', id: choice.id, lastHatch, animated };
            else binding.bird = { mode: choice.kind, lastHatch, animated };
            this.saveBinding(binding);
            return binding;
        });
    }
    saveBirdPoses(ownerId: string, id: string, birdId: string, poses: string) {
        return this.transaction(() => {
            const binding = this.getBinding(ownerId, id);
            // A slow render may finish after switching portraits or keeping another hatch.
            check(binding.status !== 'disconnected' && binding.bird?.lastHatch === birdId, 'invalid_request');
            const context = [ownerId, id, birdId];
            check(this.get('SELECT 1 FROM agent_birds WHERE owner_id=? AND binding_id=? AND bird_id=?', ...context), 'invalid_request');
            if (!binding.bird.animated) {
                this.run('UPDATE agent_birds SET poses=? WHERE owner_id=? AND binding_id=? AND bird_id=?',
                    this.envelope.encrypt(poses, 'bird-poses', ...context), ...context);
                binding.bird.animated = true;
                this.saveBinding(binding);
            }
            return binding;
        });
    }
    readBird(ownerId: string, id: string, birdId: string, part: 'portrait' | 'poses' | 'recipe') {
        const context = [ownerId, id, birdId];
        const column = { portrait: 'portrait', poses: 'poses', recipe: 'recipe' }[part];
        const row = this.get(`SELECT ${column} FROM agent_birds WHERE owner_id=? AND binding_id=? AND bird_id=?`, ...context);
        return row?.[part] ? this.envelope.decrypt<string>(row[part], 'bird-' + part, ...context) : undefined;
    }
    renameBinding(ownerId: string, id: string, name: string) {
        return this.transaction(() => {
            const binding = this.getBinding(ownerId, id);
            const displayName = name.trim();
            check(binding.status !== 'disconnected' && readableName(displayName, 60), 'invalid_request');
            binding.displayName = displayName;
            this.saveBinding(binding);
            return binding;
        });
    }
    /** The folder new conversations start in. Undefined goes back to the agent's own default. */
    setLastFolder(ownerId: string, id: string, folder?: WorkingDirectoryPolicy) {
        return this.transaction(() => {
            const binding = this.getBinding(ownerId, id);
            check(binding.protocol === 'acp' && binding.status !== 'disconnected', 'agent_offline');
            binding.lastFolder = folder;
            check(isAgentBinding(binding), 'invalid_binding');
            this.saveBinding(binding);
            return binding;
        });
    }
    requireActiveBinding(ownerId: string, id: string) {
        const b = this.getBinding(ownerId, id);
        this.requireEnabled();
        check(b.status !== 'paused', 'agent_paused');
        check(b.status !== 'needs_auth', 'needs_auth');
        check(b.status === 'connected', 'agent_offline');
        return b;
    }
    setBindingStatus(
        ownerId: string,
        id: string,
        status: AgentBinding['status'],
        capabilities?: AgentBinding['capabilities'],
    ) {
        return this.transaction(() => {
            const b = this.getBinding(ownerId, id);
            check(
                b.status !== 'disconnected' &&
                    (b.status !== 'paused' ||
                        status === 'connected' ||
                        status === 'disconnected' ||
                        status === 'offline'),
            );
            if (status === 'connected') this.requireEnabled();
            if (status === b.status && (status !== 'connected' || !capabilities)) return b;
            if (status === 'paused' || status === 'disconnected' || status === 'offline') {
                this.flushDeltas(undefined, id);
                this.interruptTurns(id);
                b.bindingGeneration++;
                delete b.restartedFrom;
            }
            if (capabilities) b.capabilities = capabilities;
            b.status = status;
            b.pausedAt = status === 'paused' ? this.now() : undefined;
            if (status === 'connected') b.lastContactAt = this.now();
            check(isAgentBinding(b));
            this.saveBinding(b);

            for (const row of this.all(
                'SELECT id FROM agent_threads WHERE owner_id=? AND binding_id=?',
                ownerId,
                id,
            )) {
                const t = this.getThread(ownerId, String(row.id));
                this.record(ownerId, {
                    ...this.base(t),
                    type: 'connection.status',
                    status,
                    lastContactAt: b.lastContactAt,
                });
            }
            return this.getBinding(ownerId, id);
        });
    }
    private readThread(ownerId: string, id: string, row: { [key: string]: unknown }) {
        const thread = this.envelope.decrypt<AgentThread>(row.payload, 'thread', ownerId, id);
        if (row.pending_summary_text != null)
            thread.summaryText = this.envelope.decrypt<string>(
                row.pending_summary_text,
                'pending-summary',
                ownerId,
                id,
            );
        // Legacy payloads kept the summary even after the first prompt was sent.
        else if (thread.remoteSessionId) delete thread.summaryText;
        return thread;
    }
    private threadPayloads({ summaryText, ...thread }: AgentThread) {
        return [
            this.envelope.encrypt(thread, 'thread', thread.ownerId, thread.id),
            summaryText ? this.envelope.encrypt(summaryText, 'pending-summary', thread.ownerId, thread.id) : null,
        ] as const;
    }
    listThreads(ownerId: string) {
        return this.all('SELECT id,payload,pending_summary_text FROM agent_threads WHERE owner_id=?', ownerId)
            .map((r) => this.readThread(ownerId, String(r.id), r))
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }
    getThread(ownerId: string, id: string) {
        const row = this.get(
            'SELECT payload,pending_summary_text FROM agent_threads WHERE owner_id=? AND id=?',
            ownerId,
            id,
        );
        check(row, 'thread_unavailable');
        return this.readThread(ownerId, id, row);
    }
    createThread(
        ownerId: string,
        input: Pick<AgentThread, 'bindingId' | 'title'> &
            Partial<
                Pick<
                    AgentThread,
                    | 'id'
                    | 'remoteSessionId'
                    | 'channelConversationId'
                    | 'summaryText'
                    | 'previousThreadId'
                    | 'titleLocked'
                    | 'workingDirectory'
                >
            >,
    ) {
        return this.transaction(() => {
            const b = this.requireActiveBinding(ownerId, input.bindingId);
            const now = this.now();
            const t: AgentThread = {
                id: input.id ?? 'or3-agent-' + randomUUID(),
                previousThreadId: input.previousThreadId,
                summaryText: input.summaryText,
                ownerId,
                bindingId: b.id,
                workspaceId: b.workspaceId,
                title: input.title,
                unreadCount: 0,
                muted: false,
                resumeSupported: b.capabilities.sessionResume,
                createdAt: now,
                updatedAt: now,
                archived: false,
                remoteSessionId: input.remoteSessionId,
                channelConversationId: input.channelConversationId,
                titleLocked: input.titleLocked,
                // Forks and fresh sessions name their folder, even when it is the default one.
                workingDirectory: 'workingDirectory' in input ? input.workingDirectory : b.lastFolder,
            };
            check(
                isAgentThread(t) && (b.protocol === 'acp' ? !t.channelConversationId : !t.remoteSessionId),
                'invalid_thread',
            );
            const dest = t.remoteSessionId ?? t.channelConversationId;
            this.run(
                'INSERT INTO agent_threads(id,owner_id,binding_id,destination,payload,pending_summary_text) VALUES (?,?,?,?,?,?)',
                t.id,
                ownerId,
                b.id,
                dest ? this.envelope.index('destination', b.id, dest) : null,
                ...this.threadPayloads(t),
            );
            return t;
        });
    }
    private saveThread(t: AgentThread) {
        this.run(
            'UPDATE agent_threads SET payload=?,pending_summary_text=? WHERE owner_id=? AND id=?',
            ...this.threadPayloads(t),
            t.ownerId,
            t.id,
        );
    }
    /** Metadata may arrive after the final message or while restoring a session. */
    updateSessionInfo(ownerId: string, bindingId: string, id: string, remoteId: string,
        info: AgentSessionInfo) {
        this.transaction(() => {
            // A freshly forked session can announce its options before the local branch commits.
            if (!this.get('SELECT 1 FROM agent_threads WHERE owner_id=? AND binding_id=? AND id=?', ownerId, bindingId, id)) return;
            const thread = this.getThread(ownerId, id);
            if (thread.archived || thread.bindingId !== bindingId) return;
            if (thread.titleLocked && info.title) {
                const { title: _agentTitle, ...rest } = info;
                info = rest;
            }
            // Empty conversations have an in-memory composer session, but no durable destination yet.
            const destination = thread.remoteSessionId ?? thread.channelConversationId;
            if (destination !== remoteId &&
                (destination || info.title || info.usage || !(info.commands || info.permissionId))) return;
            this.requireActiveBinding(ownerId, bindingId);
            if (!info.commands && !info.permissionId && (!info.title || thread.title === info.title) && (!info.usage ||
                (thread.usage?.used === info.usage.used && thread.usage.size === info.usage.size))) return;
            this.record(ownerId, { ...this.base(thread), type: 'session.info', ...info });
        });
    }
    /** An owner's title is final: nothing the agent sends later replaces it. */
    renameThread(ownerId: string, id: string, name: string) {
        return this.transaction(() => {
            const thread = this.getThread(ownerId, id);
            const title = name.trim();
            check(readableName(title, 120), 'invalid_request');
            thread.titleLocked = true;
            this.saveThread(thread);
            this.record(ownerId, { ...this.base(thread), type: 'session.info', title });
            return this.getThread(ownerId, id);
        });
    }
    canChooseFolder(ownerId: string, id: string) {
        const thread = this.getThread(ownerId, id);
        return !thread.archived && !thread.remoteSessionId && !this.hasOpenTurn(id) &&
            this.requireActiveBinding(ownerId, thread.bindingId).protocol === 'acp';
    }
    /** Changing a chat's folder and changing where future chats start are separate choices. */
    setFolder(ownerId: string, id: string, folder: WorkingDirectoryPolicy | undefined,
        folderPreference: NonNullable<AgentSessionInfo['folderPreference']>) {
        return this.transaction(() => {
            check(this.canChooseFolder(ownerId, id), 'not_sent');
            const thread = this.getThread(ownerId, id);
            const binding = folderPreference === 'unchanged' ? this.getBinding(ownerId, thread.bindingId)
                : this.setLastFolder(ownerId, thread.bindingId, folderPreference === 'forget' ? undefined : folder);
            thread.workingDirectory = folder;
            check(isAgentThread(thread), 'invalid_thread');
            this.saveThread(thread);
            this.record(ownerId, {
                ...this.base(thread), type: 'session.info', workingDirectory: folder ?? binding.workingDirectory, folderPreference,
            });
            return { thread: this.getThread(ownerId, id), binding };
        });
    }
    /** Removes every trace of a conversation here. The agent's own copy is separate. */
    deleteThread(ownerId: string, id: string) {
        this.transaction(() => {
            const thread = this.getThread(ownerId, id);
            check(!this.hasRunningTurn(id), 'agent_still_running');
            for (const [requestId, { event, timer }] of this.#deltas) {
                if (event.threadId !== id) continue;
                clearTimeout(timer);
                this.#deltas.delete(requestId);
            }
            this.run('DELETE FROM approval_claims WHERE id IN (SELECT id FROM approvals WHERE thread_id=?)', id);
            for (const table of ['queued_messages', 'approvals', 'agent_messages', 'agent_media', 'journal_events', 'delivery_journal'])
                this.run(`DELETE FROM ${table} WHERE owner_id=? AND thread_id=?`, ownerId, id);
            this.run('DELETE FROM agent_threads WHERE owner_id=? AND id=?', ownerId, id);
            if (thread.channelConversationId)
                this.deleteChannelConversation(thread.bindingId, thread.channelConversationId);
            for (const other of this.listThreads(ownerId)) {
                if (other.previousThreadId !== id) continue;
                delete other.previousThreadId;
                this.saveThread(other);
            }
        });
    }
    setDestination(ownerId: string, id: string, destination: string) {
        return this.transaction(() => {
            const t = this.getThread(ownerId, id);
            const b = this.requireActiveBinding(ownerId, t.bindingId);
            check(isIdentifier(destination) && !t.remoteSessionId && !t.channelConversationId);
            if (b.protocol === 'acp') t.remoteSessionId = destination;
            else t.channelConversationId = destination;
            this.run(
                'UPDATE agent_threads SET destination=? WHERE owner_id=? AND id=?',
                this.envelope.index('destination', b.id, destination),
                ownerId,
                id,
            );
            this.saveThread(t);
            return t;
        });
    }
    /** Only a new destination with a confirmed pre-dispatch refusal can be released. */
    releaseRejectedSession(ownerId: string, requestId: string, destination: string) {
        this.transaction(() => {
            const turn = this.getTurn(ownerId, requestId);
            const thread = this.getThread(ownerId, turn.threadId);
            if (turn.state !== 'dispatched' || thread.remoteSessionId !== destination) return;
            delete thread.remoteSessionId;
            this.run('UPDATE agent_threads SET destination=NULL WHERE owner_id=? AND id=?', ownerId, thread.id);
            this.saveThread(thread);
        });
    }
    hasOpenTurn(threadId: string) {
        return !!this.get(
            "SELECT 1 FROM delivery_journal WHERE thread_id=? AND state IN ('stored','dispatched','agent_accepted','uncertain')",
            threadId,
        );
    }
    hasOtherCompletedTurn(ownerId: string, threadId: string, requestId: string) {
        return !!this.get(
            "SELECT 1 FROM delivery_journal WHERE owner_id=? AND thread_id=? AND state='completed' AND id<>?",
            ownerId, threadId, requestId,
        );
    }
    /** Unlike an open turn, an uncertain one has nothing left to stop. */
    hasRunningTurn(threadId: string) {
        return !!this.get(
            "SELECT 1 FROM delivery_journal WHERE thread_id=? AND state IN ('stored','dispatched','agent_accepted')",
            threadId,
        );
    }
    /** Snapshot the transcript only. A branch never inherits the parent's delivery or approval authority. */
    forkThread(ownerId: string, sourceId: string, id: string, remoteSessionId: string) {
        return this.transaction(() => {
            const source = this.getThread(ownerId, sourceId);
            check(!source.archived && source.remoteSessionId && source.remoteSessionId !== remoteSessionId &&
                !this.hasOpenTurn(sourceId) && this.requireActiveBinding(ownerId, source.bindingId).protocol === 'acp');
            const child = this.createThread(ownerId, {
                bindingId: source.bindingId, id, remoteSessionId, previousThreadId: source.id,
                title: ('Fork of ' + source.title).slice(0, 120),
                workingDirectory: source.workingDirectory,
            });
            for (const message of this.listMessages(ownerId, sourceId)) {
                // Media authentication binds each file to its thread, so issue new IDs and re-encrypt.
                const media = message.media?.map(file => {
                    const dataBase64 = this.readMedia(ownerId, sourceId, file.id);
                    check(dataBase64, 'media_unavailable');
                    return this.saveMedia(ownerId, child.id, [{ ...file, dataBase64 }])[0]!;
                });
                this.record(ownerId, {
                    ...this.base(child), timestamp: message.timestamp, type: 'message.complete',
                    role: message.role, messageId: randomUUID(), content: message.content, media,
                    attachmentNames: message.attachmentNames, incomplete: message.incomplete, finalOnly: message.finalOnly,
                }, true);
            }
            return child;
        });
    }
    freshSession(ownerId: string, id: string, summaryText?: string) {
        return this.transaction(() => {
            const old = this.getThread(ownerId, id);
            check(!old.archived && this.requireActiveBinding(ownerId, old.bindingId).protocol === 'acp');
            check(!this.hasOpenTurn(id));
            check(summaryText === undefined || (typeof summaryText === 'string' && summaryText.length <= 64000));
            // The old transcript stays listed, so starting over never hides it.
            const thread = this.createThread(ownerId, {
                bindingId: old.bindingId,
                title: old.title,
                titleLocked: old.titleLocked,
                workingDirectory: old.workingDirectory,
                previousThreadId: old.id,
                summaryText: summaryText?.trim() || undefined,
            });
            // Messages that never went out belong where the conversation continues.
            this.run('UPDATE queued_messages SET thread_id=? WHERE owner_id=? AND thread_id=?', thread.id, ownerId, id);
            // Nothing can be sent in a conversation that can't resume, so its questions can't be answered either.
            if (old.errorCode) for (const { requestId } of this.listTurns(ownerId, id)) this.cancelPending(requestId, false);
            return thread;
        });
    }
    updateThread(ownerId: string, id: string, patch: { muted?: boolean; read?: boolean; markRead?: boolean }) {
        return this.transaction(() => {
            const t = this.getThread(ownerId, id);
            if (typeof patch.muted === 'boolean') t.muted = patch.muted;
            if (patch.read === true || patch.markRead === true) t.unreadCount = 0;
            this.saveThread(t);
            return t;
        });
    }
    latestMessagePreview(ownerId: string, threadId: string) {
        const row = this.get(
            'SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? ORDER BY seq DESC LIMIT 1',
            ownerId,
            threadId,
        );
        if (!row) return '';
        const message = this.envelope.decrypt<Message>(row.payload, 'message', ownerId, String(row.seq));
        if (message.role === 'assistant' && message.requestId) {
            const requests = this.all(
                'SELECT id FROM approvals WHERE owner_id=? AND thread_id=? AND request_id=?',
                ownerId, threadId, message.requestId,
            ).map(r => this.getApproval(ownerId, String(r.id)));
            const decision = decisionPreview(requests, message.requestId, message.timestamp, this.now());
            if (decision) return decision;
        }
        return (message.content || message.attachmentNames?.join(', ') || message.media?.map(file => file.name).join(', ') || '').slice(0, 160);
    }
    private saveMedia(ownerId: string, threadId: string, files: MediaFile[]) {
        return files.map(({ name, mimeType, sizeBytes, dataBase64 }) => {
            const id = randomUUID();
            this.run('INSERT INTO agent_media(id,owner_id,thread_id,payload) VALUES(?,?,?,?)',
                id, ownerId, threadId, this.envelope.encrypt(dataBase64, 'media', ownerId, threadId, id));
            return { id, name, mimeType, sizeBytes };
        });
    }
    readMedia(ownerId: string, threadId: string, id: string) {
        const row = this.get('SELECT payload FROM agent_media WHERE owner_id=? AND thread_id=? AND id=?',
            ownerId, threadId, id);
        return row && this.envelope.decrypt<string>(row.payload, 'media', ownerId, threadId, id);
    }
    /** Fill only the transcript projection. Original delivery events stay immutable. */
    restoreGeneratedMedia(ownerId: string, message: Message, files: MediaFile[]) {
        return this.transaction(() => {
            const row = this.get('SELECT payload FROM agent_messages WHERE owner_id=? AND thread_id=? AND seq=?',
                ownerId, message.threadId, message.seq);
            check(row, 'message_unavailable');
            const saved = this.envelope.decrypt<Message>(row.payload, 'message', ownerId, String(message.seq));
            check(saved.role === 'assistant' && saved.messageId === message.messageId, 'wrong_destination');
            if (saved.media?.length) return saved.media;
            saved.media = this.saveMedia(ownerId, message.threadId, files);
            this.run('UPDATE agent_messages SET payload=? WHERE seq=?',
                this.envelope.encrypt(saved, 'message', ownerId, String(message.seq)), message.seq);
            return saved.media;
        });
    }
    /** `after` leaves out what a client already has. */
    listMessages(ownerId: string, threadId: string, after = 0) {
        return this.all(
            'SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? AND seq>? ORDER BY seq',
            ownerId,
            threadId,
            after,
        ).map((r) => this.envelope.decrypt<Message>(r.payload, 'message', ownerId, String(r.seq)));
    }
    listEvents(ownerId: string, threadId: string, afterSeq = 0) {
        return this.all(
            'SELECT seq,payload FROM journal_events WHERE owner_id=? AND thread_id=? AND seq>? ORDER BY seq',
            ownerId,
            threadId,
            afterSeq,
        ).map((r) => this.envelope.decrypt<AgentEvent>(r.payload, 'event', ownerId, String(r.seq)));
    }
    /** With `after`, only turns that something happened in since then, each of them whole. */
    listActivity(ownerId: string, threadId: string, after = 0) {
        // Collapse partial updates in first-call order. Never send the raw event
        // stream (which also contains text deltas and permission requests).
        const calls = new Map<string, Extract<AgentEvent, { type: 'tool.activity' }>>();
        const reasoning = new Map<string, AgentReasoning>();
        const partials = new Map<string, AgentReasoning & { timestamp: number }>();
        const rows = this.db.prepare(
            'SELECT seq,payload FROM journal_events WHERE owner_id=? AND thread_id=? AND request_id IS NOT NULL' +
            (after ? ' AND request_id IN (SELECT request_id FROM journal_events WHERE thread_id=? AND seq>?)' : '') + ' ORDER BY seq',
        );
        for (const row of rows.iterate(ownerId, threadId, ...(after ? [threadId, after] : []))) {
            const event = this.envelope.decrypt<AgentEvent>(row.payload, 'event', ownerId, String(row.seq));
            if (event.type === 'tool.activity' && event.requestId) {
                calls.set(JSON.stringify([event.requestId, event.toolCallId]), event);
            } else if (event.type === 'message.delta' && event.requestId) {
                const entry = partials.get(event.requestId);
                if (entry) entry.text += event.delta;
                else partials.set(event.requestId, { requestId: event.requestId, text: event.delta, timestamp: event.timestamp });
            } else if (event.type === 'message.complete' && event.role === 'assistant' && event.requestId) {
                partials.delete(event.requestId);
            } else if (event.type === 'reasoning.delta' && event.requestId) {
                const entry = reasoning.get(event.requestId);
                if (entry) entry.text += event.delta;
                else reasoning.set(event.requestId, { requestId: event.requestId, text: event.delta });
            }
        }
        return { activity: [...calls.values()], reasoning: [...reasoning.values()], partials: [...partials.values()] };
    }
    openChannelTurns(ownerId: string, binding: AgentBinding) {
        return this.all(
            "SELECT id FROM delivery_journal WHERE owner_id=? AND binding_id=? AND state IN ('dispatched','agent_accepted','uncertain')",
            ownerId, binding.id,
        ).map(row => this.getTurn(ownerId, String(row.id))).filter(turn =>
            turn.hostGeneration === binding.hostGeneration && turn.bindingGeneration === binding.bindingGeneration);
    }
    /** A poll and its cursor commit together. Never coalesce independently replayable deltas. */
    appendChannelEvents(ownerId: string, requestId: string, batch: ReturnType<typeof parseChannelEvents>) {
        this.transaction(() => {
            const turn = this.getTurn(ownerId, requestId);
            const { bindingId, threadId } = turn;
            const b = this.requireActiveBinding(ownerId, bindingId);
            const { channelConversationId: conversationId } = this.getThread(ownerId, threadId);
            check(b.protocol === 'channel' && b.capabilities.streaming && conversationId &&
                b.hostGeneration === turn.hostGeneration && b.bindingGeneration === turn.bindingGeneration &&
                ['dispatched', 'agent_accepted', 'uncertain'].includes(turn.state), 'stale_authority');
            const cursor = this.channelRecord<{ seq: number }>('live', bindingId, requestId)?.seq ?? 0;
            if (batch.seq <= cursor || !batch.known) return;
            for (const { seq, ...event } of batch.events) {
                if (seq <= cursor) continue;
                this.record(ownerId, { ...event, bindingId, threadId, requestId, eventId: 'live:' + requestId + ':' + seq });
            }
            this.putChannelRecord('live', bindingId, requestId, { conversationId, seq: batch.seq });
        });
    }
    listTurns(ownerId: string, threadId: string) {
        return this.all(
            'SELECT id,payload FROM delivery_journal WHERE owner_id=? AND thread_id=? ORDER BY rowid',
            ownerId,
            threadId,
        ).map((r) => scoped(this.envelope.decrypt<TurnRecord>(r.payload, 'turn', ownerId, String(r.id))));
    }
    getTurn(ownerId: string, id: string) {
        const row = this.get('SELECT payload FROM delivery_journal WHERE owner_id=? AND id=?', ownerId, id);
        check(row, 'turn_unavailable');
        return scoped(this.envelope.decrypt<TurnRecord>(row.payload, 'turn', ownerId, id));
    }
    private saveTurn(t: TurnRecord) {
        this.run(
            'UPDATE delivery_journal SET payload=?,state=? WHERE owner_id=? AND id=?',
            this.envelope.encrypt(t, 'turn', t.ownerId, t.requestId),
            t.state,
            t.ownerId,
            t.requestId,
        );
    }
    /** The original prompt and the stored receipt commit in the same transaction. */
    storeTurn(ownerId: string, input: NewTurn) {
        return this.transaction(() => {
            const thread = this.getThread(ownerId, input.threadId);
            const b = this.requireActiveBinding(ownerId, thread.bindingId);
            check(
                input.hostGeneration === b.hostGeneration &&
                    input.bindingGeneration === b.bindingGeneration &&
                    !thread.archived,
                'stale_authority',
            );
            check(!thread.errorCode, 'session_resume_failed');
            const now = this.now();
            const turn: TurnRecord = {
                ownerId,
                threadId: thread.id,
                bindingId: b.id,
                requestId: input.requestId ?? randomUUID(),
                userText: input.userText,
                idempotencyKey: input.idempotencyKey,
                hostGeneration: b.hostGeneration,
                bindingGeneration: b.bindingGeneration,
                state: 'stored',
                lastConfirmedSeq: 0,
                createdAt: now,
                updatedAt: now,
            };
            check(isTurnRecord(turn) && (turn.userText.trim().length > 0 || !!input.attachmentNames?.length), 'invalid_turn');
            const key = this.envelope.index('idempotency', ownerId, input.idempotencyKey);
            const previous = this.get(
                'SELECT id FROM delivery_journal WHERE owner_id=? AND idempotency_key=?',
                ownerId,
                key,
            );
            if (previous) {
                const existing = this.getTurn(ownerId, String(previous.id));
                check(
                    existing.threadId === thread.id && existing.userText === turn.userText,
                    'idempotency_conflict',
                );
                // A retry must match the original files, including a retry that omits all of them.
                const row = this.get(
                    'SELECT m.seq,m.payload FROM journal_events e JOIN agent_messages m ON m.seq=e.seq ' +
                    'WHERE e.owner_id=? AND e.request_id=? ORDER BY e.seq LIMIT 1', ownerId, existing.requestId,
                );
                check(row, 'idempotency_conflict');
                const original = this.envelope.decrypt<Message>(row.payload, 'message', ownerId, String(row.seq));
                check(original.role === 'user' && this.matchesMedia(ownerId, original, input.media ?? []), 'idempotency_conflict');
                return { turn: existing, created: false };
            }
            this.run(
                'INSERT INTO delivery_journal VALUES(?,?,?,?,?,?,?,?)',
                turn.requestId,
                ownerId,
                thread.id,
                b.id,
                key,
                b.hostGeneration,
                'stored',
                this.envelope.encrypt(turn, 'turn', ownerId, turn.requestId),
            );
            if (b.protocol === 'acp' && !thread.titleLocked && thread.title === 'New chat') {
                const title = (turn.userText.trim().split('\n')[0] || input.attachmentNames?.[0] || '')
                    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').replace(/\s+/g, ' ').trim();
                if (title) this.record(ownerId, { ...this.base(thread), type: 'session.info',
                    title: title.length > 72 ? title.slice(0, 71).trimEnd() + '…' : title });
            }
            this.record(ownerId, {
                ...this.base(thread, turn.requestId),
                type: 'message.complete',
                role: 'user',
                messageId: input.messageId ?? randomUUID(),
                content: turn.userText,
                attachmentNames: input.attachmentNames,
                media: input.media?.length ? this.saveMedia(ownerId, thread.id, input.media) : undefined,
            });
            this.record(ownerId, {
                ...this.base(thread, turn.requestId),
                type: 'turn.state',
                requestId: turn.requestId,
                state: 'stored',
            });
            return { turn: this.getTurn(ownerId, turn.requestId), created: true };
        });
    }
    matchesMedia(ownerId: string, message: Message, files: MediaFile[]) {
        return (message.media?.length ?? 0) === files.length && files.every((file, index) => {
            const original = message.media![index];
            return file.name === original.name && file.mimeType === original.mimeType &&
                file.dataBase64 === this.readMedia(ownerId, message.threadId, original.id);
        });
    }
    getMessage(ownerId: string, threadId: string, messageId: string) {
        const row = this.get('SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? AND message_id=?',
            ownerId, threadId, this.envelope.index('message', threadId, messageId));
        return row && this.envelope.decrypt<Message>(row.payload, 'message', ownerId, String(row.seq));
    }
    /**
     * A message the agent took into its running turn. It carries no request of its own:
     * the turn it joined already has one. The key makes a repeated request a no-op.
     */
    recordSteer(ownerId: string, threadId: string, idempotencyKey: string, content: string, media: MediaFile[]) {
        return this.transaction(() => {
            const thread = this.getThread(ownerId, threadId);
            const known = this.getMessage(ownerId, threadId, idempotencyKey);
            if (known) return known;
            return this.record(ownerId, {
                ...this.base(thread), type: 'message.complete', role: 'user', messageId: idempotencyKey, content,
                ...(media.length ? {
                    attachmentNames: media.map(file => file.name), media: this.saveMedia(ownerId, threadId, media),
                } : {}),
            }) as Message;
        });
    }
    runningTurn(ownerId: string, threadId: string) {
        const row = this.get(`SELECT id FROM delivery_journal WHERE owner_id=? AND thread_id=?
            AND state IN ('stored','dispatched','agent_accepted') ORDER BY rowid DESC LIMIT 1`, ownerId, threadId);
        return row && this.getTurn(ownerId, String(row.id));
    }
    /** Stop can arrive before the sender learns the request ID. The request ID wins any ambiguity. */
    requestForStop(ownerId: string, threadId: string, key: string) {
        const row = this.get(`SELECT id FROM delivery_journal WHERE owner_id=? AND thread_id=?
            AND (id=? OR idempotency_key=?) ORDER BY (id=?) DESC LIMIT 1`,
            ownerId, threadId, key, this.envelope.index('idempotency', ownerId, key), key);
        return row && String(row.id);
    }
    hasTurn(ownerId: string, idempotencyKey: string) {
        return !!this.get('SELECT 1 FROM delivery_journal WHERE owner_id=? AND idempotency_key=?',
            ownerId, this.envelope.index('idempotency', ownerId, idempotencyKey));
    }
    turnFor(ownerId: string, idempotencyKey: string) {
        const row = this.get('SELECT id FROM delivery_journal WHERE owner_id=? AND idempotency_key=?',
            ownerId, this.envelope.index('idempotency', ownerId, idempotencyKey));
        return row && this.getTurn(ownerId, String(row.id));
    }
    /** Names of the files only. Reading the files themselves is left to `getQueued`. */
    listQueued(ownerId: string, threadId: string) {
        return this.all('SELECT id,state,payload FROM queued_messages WHERE owner_id=? AND thread_id=? ORDER BY rowid',
            ownerId, threadId).map((row) => ({
            ...this.envelope.decrypt<{ id: string; text: string; fileNames: string[]; editId?: string }>(row.payload, 'queued', ownerId, String(row.id)),
            state: row.state as QueuedMessage['state'],
        }));
    }
    getQueued(ownerId: string, threadId: string, id: string): QueuedMessage | undefined {
        const row = this.get('SELECT state,payload,files FROM queued_messages WHERE owner_id=? AND thread_id=? AND id=?', ownerId, threadId, id);
        if (!row) return;
        const { text, editId } = this.envelope.decrypt<{ text: string; editId?: string }>(row.payload, 'queued', ownerId, id);
        return {
            id, text, ...(editId ? { editId } : {}),
            files: row.files ? this.envelope.decrypt<MediaFile[]>(row.files, 'queued-files', ownerId, id) : [],
            state: row.state as QueuedMessage['state'],
        };
    }
    /** Keep the position, any concurrent Stop, and the separately stored files intact. */
    editQueued(ownerId: string, threadId: string, { id, text, editId, files }: QueuedMessage) {
        const payload = this.envelope.encrypt({ id, text, editId, fileNames: files.map(file => file.name) }, 'queued', ownerId, id);
        this.run('UPDATE queued_messages SET payload=? WHERE owner_id=? AND thread_id=? AND id=?', payload, ownerId, threadId, id);
    }
    /** Checking queue order never needs to load attachment bytes. */
    nextQueuedId(ownerId: string, threadId: string) {
        const row = this.get("SELECT id FROM queued_messages WHERE owner_id=? AND thread_id=? AND state='waiting' ORDER BY rowid LIMIT 1",
            ownerId, threadId);
        return row && String(row.id);
    }
    nextQueued(ownerId: string, threadId: string) {
        const id = this.nextQueuedId(ownerId, threadId);
        return id ? this.getQueued(ownerId, threadId, id) : undefined;
    }
    /** `returned` puts a message that was not sent after all back in front. */
    enqueue(ownerId: string, threadId: string, message: QueuedMessage, returned = false) {
        this.transaction(() => {
            this.getThread(ownerId, threadId);
            check(isIdentifier(message.id), 'invalid_message');
            const count = this.get('SELECT COUNT(*) AS n FROM queued_messages WHERE owner_id=? AND thread_id=?', ownerId, threadId);
            check(returned || Number(count?.n) < QUEUE_LIMIT, 'queue_full');
            const { state, id, text, files } = message;
            this.run(`INSERT INTO queued_messages(rowid,id,owner_id,thread_id,state,payload,files)
                VALUES(${returned ? '(SELECT coalesce(min(rowid),1)-1 FROM queued_messages)' : 'NULL'},?,?,?,?,?,?)`,
                id, ownerId, threadId, state,
                this.envelope.encrypt({ id, text, fileNames: files.map(file => file.name) }, 'queued', ownerId, id),
                files.length ? this.envelope.encrypt(files, 'queued-files', ownerId, id) : null);
        });
    }
    /** Undo never dispatches a message. Move the suffix past the restored row without re-encrypting files. */
    restoreQueued(ownerId: string, threadId: string, message: QueuedMessage, before?: string) {
        this.transaction(() => {
            const rows = this.listQueued(ownerId, threadId);
            const index = rows.findIndex(row => row.id === before);
            this.enqueue(ownerId, threadId, message);
            if (index < 0) return;
            for (const row of rows.slice(index)) {
                this.run('UPDATE queued_messages SET rowid=(SELECT max(rowid)+1 FROM queued_messages) WHERE owner_id=? AND thread_id=? AND id=?',
                    ownerId, threadId, row.id);
            }
        });
    }
    setQueued(ownerId: string, id: string, state: QueuedMessage['state']) {
        this.run('UPDATE queued_messages SET state=? WHERE owner_id=? AND id=?', state, ownerId, id);
    }
    /** After a stop, a failure or an unknown result the owner decides what still goes out. */
    holdQueued(ownerId: string, threadId: string) {
        return this.run("UPDATE queued_messages SET state='held' WHERE owner_id=? AND thread_id=? AND state='waiting'",
            ownerId, threadId).changes > 0;
    }
    removeQueued(ownerId: string, id: string) {
        this.run('DELETE FROM queued_messages WHERE owner_id=? AND id=?', ownerId, id);
    }
    private transition(ownerId: string, id: string, state: TurnState, reason?: SafeErrorCode, message?: string) {
        return this.transaction(() => {
            const t = this.getTurn(ownerId, id);
            check(transitions[t.state].includes(state), 'invalid_transition');
            this.flushDeltas(id);
            if (['dispatched', 'agent_accepted', 'completed'].includes(state)) {
                const binding = this.requireActiveBinding(ownerId, t.bindingId);
                check(
                    binding.hostGeneration === t.hostGeneration &&
                        binding.bindingGeneration === t.bindingGeneration,
                    'stale_authority',
                );
            }
            if (state === 'agent_accepted')
                this.run(
                    'UPDATE agent_threads SET pending_summary_text=NULL WHERE owner_id=? AND id=?',
                    ownerId,
                    t.threadId,
                );
            t.state = state;
            t.errorCode = reason;
            t.errorMessage = message ?? (reason && safeErrors[reason]);
            if (state === 'acknowledged') t.acknowledgedAt = this.now();
            if (reason === 'session_resume_failed') {
                const thread = this.getThread(ownerId, t.threadId);
                thread.errorCode = reason;
                this.saveThread(thread);
            }
            t.updatedAt = this.now();
            this.saveTurn(t);
            if (!['dispatched', 'agent_accepted'].includes(state)) {
                this.cancelPending(id, state !== 'cancelled');
                // Channel previews can still be replaced by an answer after a lost receipt or restart.
                if (state === 'failed' || state === 'cancelled' ||
                    (state === 'uncertain' && this.getBinding(ownerId, t.bindingId).protocol !== 'channel'))
                    this.preservePartial(ownerId, t);
                if (state === 'failed' || state === 'uncertain') this.holdQueued(ownerId, t.threadId);
            }
            this.record(ownerId, {
                ...this.base(this.getThread(ownerId, t.threadId), id),
                type: 'turn.state',
                requestId: id,
                state,
                reason,
                errorMessage: t.errorMessage,
            });
            return this.getTurn(ownerId, id);
        });
    }
    markDispatched(ownerId: string, id: string) {
        return this.transition(ownerId, id, 'dispatched');
    }
    markAgentAccepted(ownerId: string, id: string) {
        return this.transition(ownerId, id, 'agent_accepted');
    }
    markCompleted(ownerId: string, id: string) {
        return this.transition(ownerId, id, 'completed');
    }
    markUncertain(ownerId: string, id: string) {
        return this.transition(
            ownerId,
            id,
            'uncertain',
            undefined,
            'Connection lost after send — check result before repeating',
        );
    }
    markCancelled(ownerId: string, id: string) {
        return this.transition(ownerId, id, 'cancelled');
    }
    markFailed(ownerId: string, id: string, code: SafeErrorCode = 'agent_error', notSent = false) {
        check(isSafeErrorCode(code));
        const message = notSent
            ? code === 'not_sent'
                ? 'Nothing was sent. Review your draft and try again.'
                : safeErrors[code] + ' Nothing was sent. Review your draft and try again.'
            : undefined;
        return this.transition(ownerId, id, 'failed', code, message);
    }
    acknowledge(ownerId: string, id: string) {
        return this.transition(ownerId, id, 'acknowledged');
    }
    hasUncertainTurn(threadId: string) {
        return !!this.get("SELECT 1 FROM delivery_journal WHERE thread_id=? AND state='uncertain'", threadId);
    }
    reconcileOnRestart() {
        return this.transaction(() => {
            const interrupted: AgentBinding[] = [];
            this.expireApprovals();
            this.interruptTurns(undefined, true);
            this.run("UPDATE queued_messages SET state='held' WHERE state='waiting'");
            for (const row of this.all('SELECT owner_id,id FROM agent_bindings')) {
                const owner = String(row.owner_id),
                    id = String(row.id);
                const binding = this.getBinding(owner, id);
                if (!['connected', 'connecting'].includes(binding.status)) continue;
                if (binding.protocol === 'channel' && binding.status === 'connected') {
                    // A connector restart does not revoke the independent gateway. Keep the generation
                    // for correlated callbacks only. No delivery is accepted before re-verification.
                    binding.status = 'offline';
                    this.saveBinding(binding);
                    interrupted.push(binding);
                } else {
                    const offline = this.setBindingStatus(owner, id, 'offline');
                    // Keep the normal turn/approval fence. An unlocked device can recognize
                    // its unsent offline draft after this one restart of the very same agent.
                    if (binding.status === 'connected') {
                        offline.restartedFrom = binding.bindingGeneration;
                        this.saveBinding(offline);
                    }
                    interrupted.push(offline);
                }
            }
            return interrupted;
        });
    }
    private interruptTurns(bindingId?: string, restart = false, tolerateUnreadable = false) {
        for (const row of this.all(
            "SELECT id,owner_id,state FROM delivery_journal WHERE state IN ('stored','dispatched','agent_accepted') AND (? IS NULL OR binding_id=?)",
            bindingId ?? null,
            bindingId ?? null,
        )) {
            const owner = String(row.owner_id),
                id = String(row.id);
            try {
                if (row.state !== 'stored') this.markUncertain(owner, id);
                else if (restart) this.markFailed(owner, id, 'not_sent');
                else this.markCancelled(owner, id);
            } catch (error) {
                if (
                    !tolerateUnreadable ||
                    !(error instanceof Error && error.message === 'private_record_unavailable')
                )
                    throw error;
                // The encrypted data remains untouched. Fence even unreadable rows by index.
                this.run(
                    'UPDATE delivery_journal SET state=? WHERE id=?',
                    row.state === 'stored' ? 'cancelled' : 'uncertain',
                    id,
                );
                this.run("UPDATE approvals SET status='cancelled' WHERE request_id=? AND status='pending'", id);
            }
        }
    }
    protected fenceWork() {
        this.interruptTurns(undefined, false, true);
        // A detached question grants nothing, and its answer is checked against the access of that moment.
        for (const row of this.all("SELECT owner_id,id FROM approvals WHERE status='pending'")) {
            const owner = String(row.owner_id), id = String(row.id);
            try {
                const approval = this.getApproval(owner, id);
                if (!approval.detached) this.finish(owner, approval, 'cancelled', this.now());
            } catch {
                this.run("UPDATE approvals SET status='cancelled' WHERE id=?", id);
            }
        }
        // Nothing starts by itself after access was withdrawn and given back.
        this.run("UPDATE queued_messages SET state='held' WHERE state='waiting'");
        this.run('DELETE FROM approval_claims');
    }
    latestSeq() {
        // Not MAX(seq): deleting the newest conversation must not move every open cursor backwards.
        return Number(this.get("SELECT seq FROM sqlite_sequence WHERE name='journal_events'")?.seq ?? 0);
    }
    eventsSince(ownerId: string, after: number, limit = 512) {
        return this.all(
            'SELECT seq,payload FROM journal_events WHERE owner_id=? AND seq>? ORDER BY seq LIMIT ?',
            ownerId,
            after,
            limit,
        ).map((row) => this.envelope.decrypt<AgentEvent>(row.payload, 'event', ownerId, String(row.seq)));
    }
    private preservePartial(ownerId: string, t: TurnRecord) {
        const events = this.all(
            'SELECT seq,payload FROM journal_events WHERE owner_id=? AND request_id=? ORDER BY seq',
            ownerId,
            t.requestId,
        );
        let content = '';
        for (const row of events) {
            const event = this.envelope.decrypt<AgentEvent>(row.payload, 'event', ownerId, String(row.seq));
            if (event.type === 'message.delta') content += event.delta;
            if (event.type === 'message.complete' && event.role === 'assistant') content = '';
        }
        if (content)
            this.record(ownerId, {
                ...this.base(this.getThread(ownerId, t.threadId), t.requestId),
                type: 'message.complete',
                messageId: randomUUID(),
                role: 'assistant',
                content,
                incomplete: true,
            });
    }
    flushDeltas(requestId?: string, bindingId?: string) {
        for (const [id, item] of this.#deltas) {
            if ((requestId && id !== requestId) || (bindingId && item.event.bindingId !== bindingId)) continue;
            clearTimeout(item.timer);
            this.#deltas.delete(id);
            this.transaction(() => {
                const turn = this.getTurn(item.owner, id);
                this.record(item.owner, item.event);
                // A second CLI process can fence an in-memory batch before this poll.
                if (['uncertain', 'cancelled', 'failed'].includes(turn.state))
                    this.preservePartial(item.owner, turn);
            });
        }
    }
    private bufferDelta(owner: string, event: Delta) {
        const id = event.requestId!;
        // Thinking and answer text keep their order.
        if (this.#deltas.has(id) && this.#deltas.get(id)!.event.type !== event.type) this.flushDeltas(id);
        const pending = this.#deltas.get(id);
        if (pending) {
            check(
                pending.owner === owner &&
                    pending.event.threadId === event.threadId &&
                    pending.event.bindingId === event.bindingId,
            );
            pending.event.delta += event.delta;
            if (pending.event.delta.length >= 32768) this.flushDeltas(id);
            return;
        }
        const turn = this.getTurn(owner, id);
        const binding = this.requireActiveBinding(owner, event.bindingId);
        check(
            turn.threadId === event.threadId &&
                turn.bindingId === binding.id &&
                turn.hostGeneration === binding.hostGeneration &&
                turn.bindingGeneration === binding.bindingGeneration &&
                ['agent_accepted', 'dispatched'].includes(turn.state),
            'stale_authority',
        );
        const timer = setTimeout(() => {
            try {
                this.flushDeltas(id);
            } catch {
                /* The next durable receipt or restart will reconcile the turn. */
            }
        }, 75);
        timer.unref();
        this.#deltas.set(id, { owner, event: { ...event }, timer });
    }
    private base(t: AgentThread, requestId?: string) {
        return { eventId: randomUUID(), requestId, threadId: t.id, bindingId: t.bindingId, timestamp: this.now() };
    }
    private record(ownerId: string, input: EventInput, historical = false) {
        const thread = this.getThread(ownerId, input.threadId);
        check(thread.bindingId === input.bindingId, 'wrong_destination');
        const row = this.run(
            "INSERT INTO journal_events(owner_id,binding_id,thread_id,event_id,request_id,payload) VALUES (?,?,?,?,?,'')",
            ownerId,
            input.bindingId,
            input.threadId,
            this.envelope.index('event', input.bindingId, input.eventId),
            input.requestId ?? null,
        );
        const event = { ...input, seq: Number(row.lastInsertRowid) };
        check(isAgentEvent(event), 'invalid_event');
        this.run(
            'UPDATE journal_events SET payload=? WHERE seq=?',
            this.envelope.encrypt(event, 'event', ownerId, String(event.seq)),
            event.seq,
        );
        if (event.requestId) {
            const turn = this.getTurn(ownerId, event.requestId);
            if (event.type === 'plan.update') turn.plan = event.entries;
            turn.lastConfirmedSeq = event.seq;
            turn.updatedAt = this.now();
            this.saveTurn(turn);
        }
        if (event.type === 'message.delta' && event.requestId) {
            const pieces = this.#pieces.get(event.requestId);
            if (pieces) pieces.push(event.seq);
            else this.#pieces.set(event.requestId, [event.seq]);
        }
        if (event.type === 'session.info') {
            if (event.title) thread.title = event.title;
            if (event.usage) thread.usage = event.usage;
            thread.infoSeq = event.seq;
            this.saveThread(thread);
        }
        if (event.type === 'message.complete') {
            this.run(
                'INSERT INTO agent_messages VALUES(?,?,?,?,?)',
                event.seq,
                ownerId,
                thread.id,
                this.envelope.index('message', thread.id, event.messageId),
                this.envelope.encrypt(event, 'message', ownerId, String(event.seq)),
            );
            if (historical) return event;
            if (event.role === 'assistant' && event.requestId) {
                for (const seq of this.#pieces.get(event.requestId) ?? []) {
                    // A write that was undone gives its number to the next event, which may be anything.
                    const row = this.get('SELECT payload FROM journal_events WHERE seq=? AND owner_id=? AND request_id=?', seq, ownerId, event.requestId);
                    if (row && this.envelope.decrypt<AgentEvent>(row.payload, 'event', ownerId, String(seq)).type === 'message.delta')
                        this.run('DELETE FROM journal_events WHERE seq=?', seq);
                }
                this.#pieces.delete(event.requestId);
            }
            if (event.role === 'assistant' && !event.incomplete && !thread.muted) thread.unreadCount++;
            thread.updatedAt = this.now();
            this.saveThread(thread);
        }
        this.queueEvent(event);
        return event;
    }
    appendEvent(ownerId: string, event: EventInput, files?: MediaFile[]) {
        if (event.type === 'message.delta' || event.type === 'reasoning.delta') {
            check(event.requestId && isAgentEvent({ ...event, seq: 0 }), 'invalid_event');
            return this.bufferDelta(ownerId, event);
        }
        if (event.type === 'approval.request' || event.type === 'question.prompt') {
            const a = event.type === 'approval.request' ? event.approval : event.question;
            const action = a.action
                .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
                .trim()
                .slice(0, 512);
            event =
                event.type === 'approval.request'
                    ? { ...event, approval: { ...event.approval, action } }
                    : { ...event, question: { ...event.question, action } };
        }
        const pendingId =
            event.type === 'approval.request'
                ? event.approval.requestId
                : event.type === 'question.prompt'
                  ? event.question.requestId
                  : event.requestId;
        if (pendingId) this.flushDeltas(pendingId);
        return this.transaction(() => {
            const b = this.requireActiveBinding(ownerId, event.bindingId);
            check(isAgentEvent({ ...event, seq: 0 }), 'invalid_event');
            if (event.type === 'approval.request' || event.type === 'question.prompt') {
                const a = event.type === 'approval.request' ? event.approval : event.question;
                this.insertApproval(ownerId, a);
                return this.record(ownerId, { ...event, requestId: a.requestId });
            }
            check(
                event.type !== 'approval.resolved' &&
                    event.type !== 'turn.state' &&
                    event.type !== 'connection.status',
                'reserved_event',
            );
            check(
                event.requestId && !(event.type === 'message.complete' && event.role === 'user'),
                'invalid_event',
            );
            const turn = this.getTurn(ownerId, event.requestId);
            check(
                turn.threadId === event.threadId &&
                    turn.bindingId === b.id &&
                    turn.hostGeneration === b.hostGeneration &&
                    turn.bindingGeneration === b.bindingGeneration &&
                    ['dispatched', 'agent_accepted', 'uncertain'].includes(turn.state),
            );
            if (files?.length && event.type === 'message.complete' && event.role === 'assistant') {
                event = { ...event, media: this.saveMedia(ownerId, event.threadId, files) };
            }
            return this.record(ownerId, event);
        });
    }
    /** Caller authenticates the plugin and supplies its bound owner and binding. */
    persistChannelMessage(
        ownerId: string,
        input: {
            bindingId: string;
            eventId: string;
            conversationId: string;
            replyToRequestId?: string;
            media?: MediaFile[];
            turnOutcome?: ChannelInboundEvent['turnOutcome'];
            content: string;
            timestamp: number;
            title: string;
        },
    ) {
        return this.transaction(() => {
            const b = this.requireActiveBinding(ownerId, input.bindingId);
            check(b.protocol === 'channel' && isIdentifier(input.eventId) && isIdentifier(input.conversationId));
            const inserted = this.run(
                'INSERT OR IGNORE INTO channel_dedup VALUES(?,?)',
                b.id,
                this.envelope.index('event', b.id, input.eventId),
            );
            if (!inserted.changes) return { duplicate: true as const };
            const row = this.get(
                'SELECT id FROM agent_threads WHERE owner_id=? AND binding_id=? AND destination=?',
                ownerId,
                b.id,
                this.envelope.index('destination', b.id, input.conversationId),
            );
            const thread = row
                ? this.getThread(ownerId, String(row.id))
                : this.createThread(ownerId, {
                      bindingId: b.id,
                      channelConversationId: input.conversationId,
                      title: input.title,
                  });
            const { replyToRequestId: requestId, turnOutcome } = input;
            check(
                turnOutcome === undefined ||
                    (requestId && ['completed_no_reply', 'outcome_unknown'].includes(turnOutcome)),
                'invalid_event',
            );
            const turn = requestId === undefined ? undefined : this.getTurn(ownerId, requestId);
            if (turn) {
                check(turn.state !== 'cancelled', 'turn_unavailable');
                this.flushDeltas(turn.requestId);
                check(
                    turn.bindingId === b.id &&
                        turn.threadId === thread.id &&
                        turn.hostGeneration === b.hostGeneration &&
                        turn.bindingGeneration === b.bindingGeneration,
                    'stale_authority',
                );
            }
            if (turn && turnOutcome === 'completed_no_reply') this.preservePartial(ownerId, turn);
            const event = this.record(ownerId, {
                ...this.base(thread, requestId),
                replyToRequestId: requestId,
                eventId: input.eventId,
                timestamp: input.timestamp,
                type: 'message.complete',
                messageId: input.eventId,
                role: turnOutcome ? 'system' : 'assistant',
                media: input.media?.length ? this.saveMedia(ownerId, thread.id, input.media) : undefined,
                content:
                    turnOutcome === 'completed_no_reply'
                        ? 'The agent finished without a reply.'
                        : turnOutcome === 'outcome_unknown'
                          ? 'The agent could not confirm the outcome. Check the result before repeating this request.'
                          : input.content,
                finalOnly: true,
            });
            if (turn && ['dispatched', 'agent_accepted', 'uncertain'].includes(turn.state)) {
                if (turnOutcome === 'outcome_unknown') {
                    if (turn.state !== 'uncertain') this.markUncertain(ownerId, turn.requestId);
                } else this.markCompleted(ownerId, turn.requestId);
            }
            return { duplicate: false as const, thread: this.getThread(ownerId, thread.id), event };
        });
    }
    private canPrompt(binding: AgentBinding, turn: TurnRecord) {
        return ['dispatched', 'agent_accepted'].includes(turn.state) ||
            (binding.protocol === 'channel' && turn.state === 'uncertain' &&
                this.channelRecord<{ consumed: boolean }>('reply', binding.id, turn.requestId)?.consumed === true);
    }
    private insertApproval(ownerId: string, a: ApprovalRequest) {
        const turn = this.getTurn(ownerId, a.requestId);
        const b = this.requireActiveBinding(ownerId, a.bindingId);
        check(
            isApprovalRequest(a) &&
                a.status === 'pending' &&
                a.expiresAt > this.now() &&
                a.resolvedAt === undefined &&
                a.selectedOptionId === undefined &&
                a.resolvedByDeviceId === undefined,
        );
        check(
            a.hostName === b.hostName &&
                a.threadId === turn.threadId &&
                turn.bindingId === b.id &&
                turn.hostGeneration === b.hostGeneration &&
                turn.bindingGeneration === b.bindingGeneration &&
                a.hostGeneration === b.hostGeneration &&
                a.bindingGeneration === b.bindingGeneration &&
                this.canPrompt(b, turn),
        );
        check(a.kind === 'question' ? b.capabilities.questions : b.capabilities.approvals && !!a.target.trim());
        this.run(
            'INSERT INTO approvals VALUES(?,?,?,?,?,?,?,?,?,?)',
            a.approvalId,
            ownerId,
            b.id,
            a.threadId,
            a.requestId,
            a.status,
            a.expiresAt,
            a.hostGeneration,
            this.envelope.index('operation', a.action, a.target),
            this.envelope.encrypt(a, 'approval', ownerId, a.approvalId),
        );
    }
    createApproval(ownerId: string, a: ApprovalRequest) {
        const base = this.base(this.getThread(ownerId, a.threadId), a.requestId);
        return this.appendEvent(
            ownerId,
            a.kind === 'question'
                ? { ...base, type: 'question.prompt', question: { ...a, kind: 'question' } }
                : { ...base, type: 'approval.request', approval: a },
        );
    }
    getApproval(ownerId: string, id: string) {
        const row = this.get('SELECT status,payload FROM approvals WHERE owner_id=? AND id=?', ownerId, id);
        check(row, 'approval_unavailable');
        const approval = scoped(this.envelope.decrypt<ApprovalRequest>(row.payload, 'approval', ownerId, id));
        // The column is what every other check goes by.
        return { ...approval, status: row.status as ApprovalRequest['status'] };
    }
    listApprovals(ownerId: string, threadId?: string) {
        this.expireApprovals();
        return this.all(
            'SELECT id FROM approvals WHERE owner_id=? AND (? IS NULL OR thread_id=?)',
            ownerId,
            threadId ?? null,
            threadId ?? null,
        ).map((r) => this.getApproval(ownerId, String(r.id)));
    }
    private finish(ownerId: string, a: ApprovalRequest, status: ApprovalRequest['status'], now: number) {
        a.status = status;
        a.resolvedAt = now;
        const saved = this.run(
            "UPDATE approvals SET status=?,payload=? WHERE id=? AND owner_id=? AND status='pending'",
            status,
            this.envelope.encrypt(a, 'approval', ownerId, a.approvalId),
            a.approvalId,
            ownerId,
        );
        check(saved.changes === 1, 'approval_closed');
        this.run('DELETE FROM approval_claims WHERE id=?', a.approvalId);
        this.record(ownerId, {
            ...this.base(this.getThread(ownerId, a.threadId), a.requestId),
            type: 'approval.resolved',
            approvalId: a.approvalId,
            status,
            resolvedAt: now,
            resolvedByDeviceId: a.resolvedByDeviceId,
        });
        return a;
    }
    /** The agent took its own request back. A decision already on its way settles itself. */
    withdrawApproval(ownerId: string, id: string) {
        this.transaction(() => {
            if (this.get(
                "SELECT 1 FROM approvals WHERE owner_id=? AND id=? AND status='pending' AND id NOT IN (SELECT id FROM approval_claims)",
                ownerId, id,
            )) this.finish(ownerId, this.getApproval(ownerId, id), 'cancelled', this.now());
        });
    }
    expireApprovals() {
        const now = this.now();
        return this.transaction(() => {
            const rows = this.all(
                "SELECT owner_id,id FROM approvals WHERE status='pending' AND expires_at<=?",
                now,
            );
            for (const r of rows)
                this.finish(
                    String(r.owner_id),
                    this.getApproval(String(r.owner_id), String(r.id)),
                    'expired',
                    now,
                );
            return rows.length;
        });
    }
    /** A question the agent isn't waiting on outlives the reply it came with. Stopping that reply withdraws it. */
    private cancelPending(requestId: string, keepDetached: boolean) {
        for (const r of this.all(
            "SELECT owner_id,id FROM approvals WHERE status='pending' AND request_id=?",
            requestId,
        )) {
            const owner = String(r.owner_id);
            const approval = this.getApproval(owner, String(r.id));
            if (!(keepDetached && approval.detached)) this.finish(owner, approval, 'cancelled', this.now());
        }
    }
    /** The answer to a detached question travels as a message, so this grants nothing and needs no running turn. */
    closeDetachedQuestion(ownerId: string, id: string, optionId: string) {
        return this.transaction(() => {
            const a = this.getApproval(ownerId, id);
            const option = a.options.find((o) => o.id === optionId);
            check(a.detached && option && a.status === 'pending', 'approval_closed');
            a.selectedOptionId = option.id;
            a.resolvedByDeviceId = this.getHostState().hostId;
            return this.finish(ownerId, a, option.kind === 'deny' ? 'denied' : 'answered', this.now());
        });
    }
    /** Device identity comes from a verified request, never from the decision body. */
    resolveLocalApprovalOnce(ownerId: string, input: Resolution) {
        return this.resolve(ownerId, input);
    }
    /** `deviceId` is the linked device that decided. Whether it may was checked before this. */
    claimLocalDecision(ownerId: string, input: Resolution, deviceId?: string) {
        return this.resolve(ownerId, input, true, deviceId);
    }
    settleLocalDecision(ownerId: string, id: string, accepted: boolean) {
        return this.transaction(() => {
            const a = this.getApproval(ownerId, id);
            check(
                this.run('DELETE FROM approval_claims WHERE id=?', id).changes === 1 && a.status === 'pending',
                'approval_closed',
            );
            const option = a.options.find((o) => o.id === a.selectedOptionId);
            check(option);
            if (!accepted || a.expiresAt <= this.now())
                return this.finish(ownerId, a, a.expiresAt <= this.now() ? 'expired' : 'cancelled', this.now());
            return this.finish(
                ownerId,
                a,
                option.kind === 'answer' ? 'answered' : option.kind === 'deny' ? 'denied' : 'allowed_once',
                this.now(),
            );
        });
    }
    private resolve(ownerId: string, input: Resolution, claim = false, deviceId = this.getHostState().hostId) {
        this.expireApprovals();
        return this.transaction(() => {
            const a = this.getApproval(ownerId, input.approvalId);
            check(a.status !== 'expired', 'approval_expired');
            check(!this.get('SELECT 1 FROM approval_claims WHERE id=?', a.approvalId), 'approval_closed');
            const b = this.requireActiveBinding(ownerId, a.bindingId);
            const turn = this.getTurn(ownerId, a.requestId);
            const option = a.options.find((o) => o.id === input.optionId);
            const now = this.now();
            check(
                option &&
                    a.status === 'pending' &&
                    a.expiresAt > now &&
                    this.canPrompt(b, turn) &&
                    (a.kind === 'question' ? b.capabilities.questions : b.capabilities.approvals) &&
                    a.hostGeneration === b.hostGeneration &&
                    a.bindingGeneration === b.bindingGeneration &&
                    input.hostGeneration === a.hostGeneration &&
                    input.bindingGeneration === a.bindingGeneration,
                'approval_closed',
            );
            check(
                this.get(
                    "SELECT 1 FROM approvals WHERE id=? AND owner_id=? AND status='pending' AND expires_at>? AND authorization_generation=? AND operation_hash=?",
                    a.approvalId,
                    ownerId,
                    now,
                    input.hostGeneration,
                    this.envelope.index('operation', input.action, input.target),
                ),
                'operation_changed',
            );
            a.resolvedByDeviceId = deviceId;
            a.selectedOptionId = option.id;
            if (claim) {
                this.run('INSERT INTO approval_claims VALUES(?)', a.approvalId);
                this.run(
                    'UPDATE approvals SET payload=? WHERE id=?',
                    this.envelope.encrypt(a, 'approval', ownerId, a.approvalId),
                    a.approvalId,
                );
                return a;
            }
            return this.finish(
                ownerId,
                a,
                option.kind === 'answer' ? 'answered' : option.kind === 'deny' ? 'denied' : 'allowed_once',
                now,
            );
        });
    }
    /** `partial` when older messages were left out. */
    search(ownerId: string, query: string, limit = 50, workspaceId?: string, bindingIds?: ReadonlySet<string>) {
        const q = query.trim().toLowerCase();
        const results: Array<{ thread: AgentThread; message?: Message }> = [];
        check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100, 'invalid_limit');
        let partial = false;
        if (!q || q.length > 256) return { results, partial };
        // The loopback server shares its event loop with active agents. Bound
        // synchronous decryption and leave room for more than one chat.
        let remaining = 2000;
        for (const thread of this.listThreads(ownerId)) {
            if (bindingIds && !bindingIds.has(thread.bindingId)) continue;
            if (workspaceId !== undefined && (thread.workspaceId !== workspaceId || thread.archived)) continue;
            if (thread.title.toLowerCase().includes(q)) results.push({ thread });
            if (results.length >= limit) return { results, partial: true };
            const statement = this.db.prepare(
                'SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? ORDER BY seq DESC',
            );
            let scanned = 0;
            for (const r of statement.iterate(ownerId, thread.id)) {
                if (++scanned > 250) {
                    partial = true;
                    break;
                }
                if (--remaining < 0) return { results, partial: true };
                const message = this.envelope.decrypt<Message>(r.payload, 'message', ownerId, String(r.seq));
                if (!message.content.toLowerCase().includes(q)) continue;
                results.push({ thread, message });
                if (results.length >= limit) return { results, partial: true };
                if (workspaceId !== undefined) break;
            }
        }
        return { results, partial };
    }
    getNeedsYouItems(ownerId: string, preloaded?: { bindings?: AgentBinding[]; threads?: AgentThread[] }) {
        const items: NeedsYouItem[] = [];
        const bindings = preloaded?.bindings ?? this.listBindings(ownerId);
        for (const binding of bindings) {
            binding.displayName = profileDisplayName(binding);
            const base = { bindingId: binding.id, agentName: binding.displayName, hostName: binding.hostName };
            if (binding.status === 'needs_auth')
                items.push({
                    ...base,
                    id: binding.id,
                    kind: 'needs_auth',
                    title: 'Sign in again',
                    subtitle: binding.displayName,
                    createdAt: binding.lastContactAt ?? binding.createdAt,
                });
        }
        const byBinding = new Map(bindings.map((b) => [b.id, b]));
        const uncertainByThread = new Map<string, string[]>();
        for (const r of this.all(
            "SELECT id,thread_id FROM delivery_journal WHERE owner_id=? AND state='uncertain'",
            ownerId,
        )) {
            const tid = String(r.thread_id);
            const list = uncertainByThread.get(tid);
            if (list) list.push(String(r.id));
            else uncertainByThread.set(tid, [String(r.id)]);
        }
        for (const t of preloaded?.threads ?? this.listThreads(ownerId)) {
            const b = byBinding.get(t.bindingId);
            if (!b || b.status === 'disconnected' || t.archived) continue;
            const base = { bindingId: b.id, agentName: b.displayName, hostName: b.hostName, threadId: t.id };
            if (t.unreadCount && !t.muted)
                items.push({
                    ...base,
                    id: t.id,
                    kind: 'unread_briefing',
                    title: t.title,
                    subtitle: String(t.unreadCount) + ' unread',
                    createdAt: t.updatedAt,
                });
            for (const requestId of uncertainByThread.get(t.id) ?? []) {
                const turn = this.getTurn(ownerId, requestId);
                items.push({
                    ...base,
                    id: turn.requestId,
                    requestId: turn.requestId,
                    kind: 'uncertain_turn',
                    title: 'Check result',
                    subtitle: t.title,
                    createdAt: turn.updatedAt,
                });
            }
        }
        this.expireApprovals();
        for (const r of this.all("SELECT id FROM approvals WHERE owner_id=? AND status='pending'", ownerId)) {
            const a = this.getApproval(ownerId, String(r.id));
            const b = byBinding.get(a.bindingId)!;
            if (b.status === 'disconnected') continue;
            items.push({
                id: a.approvalId,
                approvalId: a.approvalId,
                requestId: a.requestId,
                threadId: a.threadId,
                bindingId: a.bindingId,
                agentName: b.displayName,
                hostName: b.hostName,
                kind: a.kind,
                title: a.action,
                subtitle: a.summary,
                createdAt: a.createdAt,
            });
        }
        return items.sort((a, b) => b.createdAt - a.createdAt);
    }
}
