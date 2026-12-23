import { randomUUID } from 'node:crypto';
import type { MediaFile } from '../adapters/types.ts';
import {
    isAgentBinding,
    isAgentEvent,
    isAgentThread,
    isApprovalRequest,
    isIdentifier,
    isTurnRecord,
    type AgentBinding,
    type AgentSessionInfo,
    type AgentThread,
    type ChannelInboundEvent,
    type ApprovalRequest,
    type TurnRecord,
    type AgentEvent,
    type NeedsYouItem,
    type TurnState,
    type SafeErrorCode,
    safeErrors,
    isSafeErrorCode,
} from '../contracts/index.ts';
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
    hostGeneration: number;
    bindingGeneration: number;
}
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
    value.hostGeneration ??= value.authorizationGeneration ?? 0;
    value.bindingGeneration ??= 1;
    delete value.authorizationGeneration;
    return value;
}
type Delta = Extract<EventInput, { type: 'message.delta' }>;
export class JournalStore extends ChannelRecords {
    #deltas = new Map<string, { owner: string; event: Delta; timer: NodeJS.Timeout }>();
    #viewers = new Set<(threadId: string) => boolean>();
    trackViews(isViewed: (threadId: string) => boolean) {
        this.#viewers.add(isViewed);
        return () => this.#viewers.delete(isViewed);
    }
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
    listBindings(ownerId: string) {
        return this.bindingIds(ownerId).map((id) => this.getBinding(ownerId, id));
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
    renameBinding(ownerId: string, id: string, name: string) {
        return this.transaction(() => {
            const binding = this.getBinding(ownerId, id);
            const displayName = name.trim();
            check(binding.status !== 'disconnected' && displayName.length > 0 && displayName.length <= 60 &&
                !/[\p{Cc}\p{Bidi_Control}]/u.test(displayName), 'invalid_request');
            binding.displayName = displayName;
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
            if (status === b.status) return b;
            if (status === 'paused' || status === 'disconnected' || status === 'offline') {
                this.flushDeltas(undefined, id);
                this.interruptTurns(id);
                b.bindingGeneration++;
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
                    'id' | 'remoteSessionId' | 'channelConversationId' | 'summaryText' | 'previousThreadId'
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
            // Empty conversations have an in-memory composer session, but no durable destination yet.
            if (thread.remoteSessionId !== remoteId &&
                (thread.remoteSessionId || info.title || info.usage || !(info.commands || info.permissionId))) return;
            this.requireActiveBinding(ownerId, bindingId);
            if (!info.commands && !info.permissionId && (!info.title || thread.title === info.title) && (!info.usage ||
                (thread.usage?.used === info.usage.used && thread.usage.size === info.usage.size))) return;
            this.record(ownerId, { ...this.base(thread), type: 'session.info', ...info });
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
    /** Snapshot the transcript only. A branch never inherits the parent's delivery or approval authority. */
    forkThread(ownerId: string, sourceId: string, id: string, remoteSessionId: string) {
        return this.transaction(() => {
            const source = this.getThread(ownerId, sourceId);
            check(!source.archived && source.remoteSessionId && source.remoteSessionId !== remoteSessionId &&
                !this.hasOpenTurn(sourceId) && this.requireActiveBinding(ownerId, source.bindingId).protocol === 'acp');
            const child = this.createThread(ownerId, {
                bindingId: source.bindingId, id, remoteSessionId, previousThreadId: source.id,
                title: ('Fork of ' + source.title).slice(0, 120),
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
            old.archived = true;
            this.saveThread(old);
            return this.createThread(ownerId, {
                bindingId: old.bindingId,
                title: old.title,
                previousThreadId: old.id,
                summaryText: summaryText?.trim() || undefined,
            });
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
    listMessages(ownerId: string, threadId: string) {
        return this.all(
            'SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? ORDER BY seq',
            ownerId,
            threadId,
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
    listToolActivity(ownerId: string, threadId: string) {
        // Collapse partial updates in first-call order. Never send the raw event
        // stream (which also contains text deltas and permission requests).
        const calls = new Map<string, Extract<AgentEvent, { type: 'tool.activity' }>>();
        const rows = this.db.prepare(
            'SELECT seq,payload FROM journal_events WHERE owner_id=? AND thread_id=? AND request_id IS NOT NULL ORDER BY seq',
        );
        for (const row of rows.iterate(ownerId, threadId)) {
            const event = this.envelope.decrypt<AgentEvent>(row.payload, 'event', ownerId, String(row.seq));
            if (event.type === 'tool.activity' && event.requestId) {
                calls.set(JSON.stringify([event.requestId, event.toolCallId]), event);
            }
        }
        return [...calls.values()];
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
            if (b.protocol === 'acp' && thread.title === 'New chat') {
                const title = (turn.userText.trim().split('\n')[0] || input.attachmentNames?.[0] || '')
                    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').replace(/\s+/g, ' ').trim();
                if (title) this.record(ownerId, { ...this.base(thread), type: 'session.info',
                    title: title.length > 72 ? title.slice(0, 71).trimEnd() + '…' : title });
            }
            this.record(ownerId, {
                ...this.base(thread, turn.requestId),
                type: 'message.complete',
                role: 'user',
                messageId: randomUUID(),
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
                this.cancelPending(id);
                if (['failed', 'cancelled', 'uncertain'].includes(state)) this.preservePartial(ownerId, t);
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
            for (const row of this.all('SELECT owner_id,id FROM agent_bindings')) {
                const owner = String(row.owner_id),
                    id = String(row.id);
                const binding = this.getBinding(owner, id);
                if (['connected', 'connecting'].includes(binding.status))
                    interrupted.push(this.setBindingStatus(owner, id, 'offline'));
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
        this.run("UPDATE approvals SET status='cancelled' WHERE status='pending'");
        this.run('DELETE FROM approval_claims');
    }
    latestSeq() {
        return Number(this.get('SELECT COALESCE(MAX(seq),0) AS seq FROM journal_events')!.seq);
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
            if (event.type === 'message.complete') content = '';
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
            if (
                event.role === 'assistant' &&
                !event.incomplete &&
                !thread.muted &&
                ![...this.#viewers].some((view) => view(thread.id))
            )
                thread.unreadCount++;
            thread.updatedAt = this.now();
            this.saveThread(thread);
        }
        this.queueEvent(event);
        return event;
    }
    appendEvent(ownerId: string, event: EventInput, files?: MediaFile[]) {
        if (event.type === 'message.delta') {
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
                    (requestId && (turnOutcome === 'completed_no_reply' || turnOutcome === 'outcome_unknown')),
                'invalid_event',
            );
            const turn = requestId === undefined ? undefined : this.getTurn(ownerId, requestId);
            if (turn) {
                check(
                    turn.bindingId === b.id &&
                        turn.threadId === thread.id &&
                        turn.hostGeneration === b.hostGeneration &&
                        turn.bindingGeneration === b.bindingGeneration,
                    'stale_authority',
                );
            }
            const event = this.record(ownerId, {
                ...this.base(thread, requestId),
                replyToRequestId: requestId,
                eventId: input.eventId,
                timestamp: input.timestamp,
                type: 'message.complete',
                messageId: input.eventId,
                role: turnOutcome ? 'system' : 'assistant',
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
                ['dispatched', 'agent_accepted'].includes(turn.state),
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
        const row = this.get('SELECT payload FROM approvals WHERE owner_id=? AND id=?', ownerId, id);
        check(row, 'approval_unavailable');
        return scoped(this.envelope.decrypt<ApprovalRequest>(row.payload, 'approval', ownerId, id));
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
    private cancelPending(requestId?: string) {
        for (const r of this.all(
            "SELECT owner_id,id FROM approvals WHERE status='pending' AND (? IS NULL OR request_id=?)",
            requestId ?? null,
            requestId ?? null,
        )) {
            const owner = String(r.owner_id);
            this.finish(owner, this.getApproval(owner, String(r.id)), 'cancelled', this.now());
        }
    }
    /** Device identity comes from a verified request, never from the decision body. */
    resolveApprovalOnce(ownerId: string, input: Resolution, authenticatedDeviceId: string) {
        check(isIdentifier(authenticatedDeviceId));
        return this.resolve(ownerId, input, authenticatedDeviceId);
    }
    resolveLocalApprovalOnce(ownerId: string, input: Resolution) {
        return this.resolve(ownerId, input, null);
    }
    claimLocalDecision(ownerId: string, input: Resolution) {
        return this.resolve(ownerId, input, null, true);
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
    private resolve(ownerId: string, input: Resolution, deviceId: string | null, claim = false) {
        this.expireApprovals();
        return this.transaction(() => {
            const a = this.getApproval(ownerId, input.approvalId);
            check(a.status !== 'expired', 'approval_expired');
            check(!this.get('SELECT 1 FROM approval_claims WHERE id=?', a.approvalId), 'approval_closed');
            const b = this.requireActiveBinding(ownerId, a.bindingId);
            if (deviceId !== null) this.requireDevice(deviceId, b.id, a.kind === 'approval' ? 'approve' : 'chat');
            const turn = this.getTurn(ownerId, a.requestId);
            const option = a.options.find((o) => o.id === input.optionId);
            const now = this.now();
            check(
                option &&
                    a.status === 'pending' &&
                    a.expiresAt > now &&
                    ['agent_accepted', 'dispatched'].includes(turn.state) &&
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
            a.resolvedByDeviceId = deviceId ?? this.getHostState().hostId;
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
    search(ownerId: string, query: string, limit = 50) {
        const q = query.trim().toLowerCase();
        const results: Array<{ thread: AgentThread; message?: Message }> = [];
        check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100, 'invalid_limit');
        if (!q) return results;
        for (const thread of this.listThreads(ownerId)) {
            if (thread.title.toLowerCase().includes(q)) results.push({ thread });
            if (results.length >= limit) break;
            const statement = this.db.prepare(
                'SELECT seq,payload FROM agent_messages WHERE owner_id=? AND thread_id=? ORDER BY seq DESC',
            );
            for (const r of statement.iterate(ownerId, thread.id)) {
                const message = this.envelope.decrypt<Message>(r.payload, 'message', ownerId, String(r.seq));
                if (message.content.toLowerCase().includes(q)) results.push({ thread, message });
                if (results.length >= limit) return results;
            }
        }
        return results;
    }
    getNeedsYouItems(ownerId: string) {
        const items: NeedsYouItem[] = [];
        const bindings = this.listBindings(ownerId);
        for (const binding of bindings) {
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
        for (const t of this.listThreads(ownerId)) {
            const b = byBinding.get(t.bindingId)!;
            if (b.status === 'disconnected' || t.archived) continue;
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
            for (const r of this.all(
                "SELECT id FROM delivery_journal WHERE owner_id=? AND thread_id=? AND state='uncertain'",
                ownerId,
                t.id,
            )) {
                const turn = this.getTurn(ownerId, String(r.id));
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
