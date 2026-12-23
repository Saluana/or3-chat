/**
 * The trusted client's view of the connector.
 *
 * Everything private (threads, messages, drafts, approvals) lives only in this
 * memory. Nothing here is written to Dexie, localStorage, sync or plugin hooks.
 * Every async result checks `scopeEpoch`, so work captured before a logout,
 * disconnect or workspace switch is dropped instead of applied or replayed.
 */
import { computed, nextTick, reactive, type ComputedRef } from 'vue';
import {
    isAgentEvent,
    isSafeErrorCode,
    safeErrors,
    type AgentEvent,
    type AgentModelCatalog,
    type AgentMedia,
    type AgentPlanStep,
    type TurnRecord,
} from '../../../packages/agent-connector/src/contracts';
import { connectorApi } from '~~/shared/agents/connector-api';
import { buildNeedsYouItems } from '~~/shared/agents/needs-you';
import { checkAgentAttachments, evaluateAgentSendReadiness } from '~~/shared/agents/readiness';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import type {
    AgentActivity,
    AgentBinding,
    AgentHostState,
    AgentMessage,
    AgentThread,
    AgentTurn,
    ApprovalRequest,
    DetectedAgentCard,
    DeviceScope,
    NeedsYouItem,
    PairingInvitation,
    TrustedDevice,
    TurnState,
} from '~~/shared/agents/types';
import { getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import {
    AgentRequestError,
    createLoopbackTransport,
    isTrustedAgentClient,
    type AgentRequestMethod,
    type AgentTransport,
} from './agentTransport';

export type AgentSessionStatus =
    /** Agent transport is unavailable on hosted pages. */
    | 'launcher'
    | 'idle'
    | 'connecting'
    | 'ready'
    | 'reconnecting'
    | 'unavailable'
    | 'disabled';

export interface AgentDraft {
    text: string;
    attachments: unknown[];
    largeTexts: unknown[];
}

export type AgentActionResult<T = object> =
    | ({ ok: true } & T)
    | { ok: false; error: string };

export interface AgentSendResult {
    outcome: 'accepted' | 'uncertain' | 'rejected' | 'stale';
    requestId?: string;
    error?: string;
}

export interface AgentSessionState {
    status: AgentSessionStatus;
    host: AgentHostState | null;
    bindings: AgentBinding[];
    threads: AgentThread[];
    /** Disconnected agents and replaced conversations: read-only history. */
    pastBindings: AgentBinding[];
    pastThreads: AgentThread[];
    /** 'unavailable' is not the same as finding no agents. */
    detection: 'unknown' | 'ready' | 'unavailable';
    messages: Record<string, AgentMessage[]>;
    /** Calls are scoped to a turn, even when an agent reuses a tool id. */
    plans: Record<string, { seq: number; entries: AgentPlanStep[] }>;
    activityByRequest: Record<string, AgentActivity[]>;
    progress: Record<string, string | undefined>;
    modelCatalogs: Record<string, AgentModelCatalog>;
    modelBusy: Record<string, boolean>;
    turns: Record<string, AgentTurn>;
    approvals: ApprovalRequest[];
    detected: DetectedAgentCard[];
    devices: TrustedDevice[];
    pairing: PairingInvitation | null;
    deciding: Record<string, boolean>;
    decisionErrors: Record<string, string>;
    activeThreadId: string | null;
}

/** Opaque ids seen this page load, so a cleared session still isolates them. */
const knownAgentThreadIds = new Set<string>();
/** Matches the connector's `or3-agent-<uuid>` ids, so a reload still isolates them. */
export const AGENT_THREAD_PREFIX = 'or3-agent-';
export function isAgentThreadId(threadId: string | null | undefined): boolean {
    return !!threadId && (threadId.startsWith(AGENT_THREAD_PREFIX) || knownAgentThreadIds.has(threadId));
}

function emptyState(status: AgentSessionStatus): AgentSessionState {
    return {
        status,
        host: null,
        bindings: [],
        threads: [],
        pastBindings: [],
        pastThreads: [],
        detection: 'unknown',
        messages: {},
        activityByRequest: Object.create(null) as AgentSessionState['activityByRequest'],
        plans: Object.create(null) as AgentSessionState['plans'],
        progress: {},
        modelCatalogs: {},
        modelBusy: {},
        turns: {},
        approvals: [],
        detected: [],
        devices: [],
        pairing: null,
        deciding: {},
        decisionErrors: {},
        activeThreadId: null,
    };
}

/** What `GET /api/state` answers. Approvals and turns come with each thread. */
export interface ConnectorState {
    host: Omit<AgentHostState, 'remoteAccessAvailable'>;
    bindings: AgentBinding[];
    pastBindings?: AgentBinding[];
    threads: AgentThread[];
    pastThreads?: AgentThread[];
    needsYou: { threadId?: string }[];
    devices: TrustedDevice[];
    catalog: unknown;
    /** Journal position this snapshot reflects. */
    lastEventId?: number;
}

export interface ConnectorThreadDetail {
    lastEventId?: number;
    thread?: AgentThread;
    messages: Extract<AgentEvent, { type: 'message.complete' }>[];
    activity?: Extract<AgentEvent, { type: 'tool.activity' }>[];
    turns: TurnRecord[];
    approvals: ApprovalRequest[];
}

function encodeAttachment(file: File): Promise<{ name: string; mimeType: string; dataBase64: string }> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reader.onabort = () => reject(new Error('File unreadable'));
        reader.onload = () => resolve({
            name: file.name,
            mimeType: file.type,
            dataBase64: String(reader.result).split(',')[1] ?? '',
        });
        reader.readAsDataURL(file);
    });
}

function detectedCards(catalog: unknown): DetectedAgentCard[] {
    if (!Array.isArray(catalog)) return [];
    return catalog.filter(
        (card): card is DetectedAgentCard =>
            !!card && typeof card.agentKey === 'string' && typeof card.displayName === 'string'
    );
}

export interface AgentSessionOptions {
    /** Null on hosted pages: nothing private can be loaded or sent. */
    transport: AgentTransport | null;
    now?: () => number;
    createId?: () => string;
}

export function createAgentSession(options: AgentSessionOptions) {
    const now = options.now ?? Date.now;
    const createId = options.createId ?? createRuntimeUuid;
    const transport = options.transport;
    const state = reactive(emptyState(transport ? 'idle' : 'launcher')) as AgentSessionState;
    /** Not rendered, so kept out of reactivity. */
    const drafts = new Map<string, AgentDraft>();
    const seenEvents = new Set<string>();
    const sending = new Set<string>();
    // History and SSE share the connector's journal sequence. A history read
    // must never rewind a newer reply, turn or permission decision.
    const historyThrough = new Map<string, number>();
    const turnSeq = new Map<string, number>();
    const approvalSeq = new Map<string, number>();
    let lastSeq = 0;
    let snapshotSeq: number | undefined;
    let unsubscribe: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1000;
    let connecting = false;
    let scopeEpoch = 0;
    let authorizationGeneration = 0;

    const current = (epoch: number) => epoch === scopeEpoch;
    const bindingFor = (threadId: string) => {
        const thread = state.threads.find((t) => t.id === threadId);
        return thread && state.bindings.find((b) => b.id === thread.bindingId);
    };
    const hostName = (bindingId?: string) =>
        state.bindings.find((b) => b.id === bindingId)?.hostName ?? state.host?.hostName ?? 'your computer';

    function setThreads(threads: AgentThread[]) {
        const existing = new Map(state.threads.map(t => [t.id, t]));
        for (const thread of threads) {
            knownAgentThreadIds.add(thread.id);
            const live = existing.get(thread.id);
            if (live && (live.infoSeq ?? 0) > (thread.infoSeq ?? 0)) {
                Object.assign(thread, { infoSeq: live.infoSeq, usage: live.usage, title: live.title });
            }
        }
        state.threads = threads;
    }

    function applySnapshot(snapshot: ConnectorState) {
        const previousGeneration = state.host?.hostGeneration;
        // Phones can't reach this connector yet, so nothing offers to link one.
        const host: AgentHostState = { ...snapshot.host, remoteAccessAvailable: false };
        if (previousGeneration !== undefined && previousGeneration !== host.hostGeneration) {
            // Authority changed on the host: nothing decided before still counts.
            authorizationGeneration++;
            state.deciding = {};
        }
        state.host = host;
        state.bindings = snapshot.bindings.filter((b) => b.status !== 'disconnected');
        const linked = new Set(state.bindings.map((b) => b.id));
        setThreads(snapshot.threads.filter((t) => linked.has(t.bindingId)));
        state.pastBindings = snapshot.pastBindings ?? [];
        state.pastThreads = snapshot.pastThreads ?? [];
        for (const thread of state.pastThreads) knownAgentThreadIds.add(thread.id);
        state.detected = detectedCards(snapshot.catalog);
        state.detection = Array.isArray(snapshot.catalog) ? 'ready' : 'unavailable';
        state.devices = snapshot.devices;
        snapshotSeq = snapshot.lastEventId;
    }

    function applyToolActivity(event: Extract<AgentEvent, { type: 'tool.activity' }>) {
        const { requestId, toolCallId, toolName, status, summary, seq, subagent, parentToolCallId } = event;
        if (!requestId) return;
        const calls = state.activityByRequest[requestId] ??= [];
        const index = calls.findIndex(call => call.toolCallId === toolCallId);
        const call: AgentActivity = { toolCallId, toolName, status, summary, seq, subagent, parentToolCallId };
        // A snapshot can arrive after a newer live update.
        if (index < 0) calls.push(call);
        else if (calls[index]!.seq < seq) calls[index] = call;
    }

    function applyInfo(threadId: string, seq: number, info: Pick<Partial<AgentThread>, 'title' | 'usage'>) {
        const thread = state.threads.find(t => t.id === threadId);
        if (!thread || (thread.infoSeq ?? 0) >= seq) return;
        if (info.title) thread.title = info.title;
        if (info.usage) thread.usage = info.usage;
        thread.infoSeq = seq;
    }

    function applyPlan(requestId: string, seq: number, entries: AgentPlanStep[]) {
        if ((state.plans[requestId]?.seq ?? -1) < seq) state.plans[requestId] = { seq, entries };
    }

    function applyDetail(threadId: string, detail: ConnectorThreadDetail) {
        if (detail.thread?.id === threadId) applyInfo(threadId, detail.thread.infoSeq ?? 0, detail.thread);
        for (const event of detail.activity ?? []) {
            if (event.threadId === threadId) applyToolActivity(event);
        }
        const through = detail.lastEventId ?? 0;
        if (through < (historyThrough.get(threadId) ?? 0)) return;
        historyThrough.set(threadId, through);
        // A lost POST response leaves only the idempotency key in this tab.
        // Match that key exactly, even for two consecutive identical prompts.
        for (const turn of detail.turns) {
            if (turn.idempotencyKey !== turn.requestId && state.turns[turn.idempotencyKey]?.threadId === threadId)
                adoptRequestId(threadId, turn.idempotencyKey, turn.requestId);
        }
        const messages = detail.messages.map((m) => ({
            id: m.messageId,
            threadId,
            requestId: m.requestId,
            role: m.role,
            content: m.content,
            attachmentNames: m.attachmentNames,
            media: m.media,
            createdAt: m.timestamp,
            incomplete: m.incomplete === true,
        }));
        const ids = new Set(messages.map(m => m.id));
        const echoed = new Set(messages.filter(m => m.role === 'user').map(m => m.requestId));
        const finished = new Set(messages.filter(m => m.role === 'assistant').map(m => m.requestId));
        // Journal messages are append-only. Keep newer live rows, including
        // unresolved local sends, until their durable counterparts appear.
        const pending = (state.messages[threadId] ?? []).filter(m => {
            if (ids.has(m.id)) return false;
            if (m.id.startsWith('local:')) return !echoed.has(m.requestId);
            if (m.id.startsWith('stream:')) return !finished.has(m.requestId);
            return true;
        });
        state.messages[threadId] = [...messages, ...pending];
        for (const turn of detail.turns) {
            const seq = turn.lastConfirmedSeq ?? through;
            if (seq < (turnSeq.get(turn.requestId) ?? 0)) continue;
            if (turn.plan) applyPlan(turn.requestId, seq, turn.plan);
            turnSeq.set(turn.requestId, seq);
            state.turns[turn.requestId] = {
                threadId, requestId: turn.requestId, state: turn.state,
                reason: turn.errorMessage ?? (turn.errorCode && safeErrors[turn.errorCode]),
            };
        }
        if (!activeTurn(threadId)) state.progress[threadId] = undefined;
        if (through >= (approvalSeq.get(threadId) ?? 0)) {
            state.approvals = [...state.approvals.filter(a => a.threadId !== threadId), ...detail.approvals];
        }
    }

    function upsertMessage(message: AgentMessage, replaces?: (existing: AgentMessage) => boolean) {
        const list = [...(state.messages[message.threadId] ?? [])];
        let index = list.findIndex(m => m.id === message.id);
        if (replaces) {
            const placeholder = list.findIndex(replaces);
            if (index < 0) index = placeholder;
            else if (placeholder >= 0 && placeholder !== index) {
                list.splice(placeholder, 1);
                if (placeholder < index) index--;
            }
        }
        if (index >= 0) list[index] = { ...list[index]!, ...message };
        else list.push(message);
        state.messages[message.threadId] = list;
    }

    function setTurn(threadId: string, requestId: string, turnState: TurnState, reason?: string, seq?: number) {
        if (seq !== undefined) {
            if (seq < (turnSeq.get(requestId) ?? 0)) return;
            turnSeq.set(requestId, seq);
        }
        state.turns[requestId] = {
            requestId, threadId, state: turnState,
            reason: isSafeErrorCode(reason) ? safeErrors[reason] : reason,
        };
        if (['completed', 'failed', 'cancelled', 'uncertain'].includes(turnState)) {
            state.progress[threadId] = undefined;
            const list = state.messages[threadId];
            if (list?.some((m) => m.streaming && m.requestId === requestId)) {
                state.messages[threadId] = list.map((m) =>
                    m.requestId === requestId ? { ...m, streaming: false } : m
                );
            }
        }
    }

    function applyEvent(value: unknown) {
        // Untrusted shapes are ignored; only typed prompts can ask for authority.
        if (!isAgentEvent(value)) return;
        const event: AgentEvent = value;
        if (seenEvents.has(event.eventId) || (event.seq > 0 && event.seq <= lastSeq)) return;
        seenEvents.add(event.eventId);
        if (seenEvents.size > 4000) seenEvents.delete(seenEvents.values().next().value!);
        lastSeq = Math.max(lastSeq, event.seq);
        const { threadId, requestId } = event;
        knownAgentThreadIds.add(threadId);
        // A snapshot may contain a completion before its queued SSE deltas.
        if (event.seq > 0 && event.seq <= (historyThrough.get(threadId) ?? 0) &&
            ['message.complete', 'turn.state', 'approval.request', 'question.prompt', 'approval.resolved'].includes(event.type)) return;
        if (['approval.request', 'question.prompt', 'approval.resolved'].includes(event.type))
            approvalSeq.set(threadId, event.seq);
        switch (event.type) {
            case 'message.delta': {
                const id = `stream:${requestId ?? threadId}`;
                if (requestId && state.messages[threadId]?.some(m => m.requestId === requestId &&
                    m.role === 'assistant' && m.id !== id)) break;
                const existing = state.messages[threadId]?.find((m) => m.id === id);
                upsertMessage({
                    id,
                    threadId,
                    requestId,
                    role: 'assistant',
                    content: (existing?.content ?? '') + event.delta,
                    createdAt: existing?.createdAt ?? event.timestamp,
                    streaming: true,
                });
                break;
            }
            case 'message.complete': {
                upsertMessage(
                    {
                        id: event.messageId,
                        threadId,
                        requestId,
                        role: event.role,
                        content: event.content,
                        attachmentNames: event.attachmentNames,
                        media: event.media,
                        createdAt: event.timestamp,
                        streaming: false,
                        incomplete: event.incomplete === true,
                    },
                    (m) =>
                        m.role === event.role &&
                        !!requestId &&
                        m.requestId === requestId &&
                        (m.id === `stream:${requestId}` || m.id === `local:${requestId}`)
                );
                const thread = state.threads.find((t) => t.id === threadId);
                if (thread) thread.updatedAt = Math.max(thread.updatedAt, event.timestamp);
                if (thread && event.role === 'assistant') {
                    if (state.activeThreadId === threadId) void markRead(threadId);
                    else thread.unreadCount += 1;
                }
                break;
            }
            case 'progress.update':
                state.progress[threadId] = event.active ? event.statusText : undefined;
                break;
            case 'session.info': {
                applyInfo(threadId, event.seq, event);
                // Command discovery may arrive before the first catalog request resolves.
                const permission = state.modelCatalogs[threadId]?.permission;
                if (event.permissionId && permission) permission.current = event.permissionId;
                if (event.commands) {
                    const catalog = state.modelCatalogs[threadId] ??= { models: [] };
                    catalog.commands = event.commands;
                }
                break;
            }
            case 'plan.update':
                if (requestId) applyPlan(requestId, event.seq, event.entries);
                break;
            case 'tool.activity':
                applyToolActivity(event);
                break;
            case 'approval.request':
            case 'question.prompt': {
                const request = event.type === 'approval.request' ? event.approval : event.question;
                const index = state.approvals.findIndex((a) => a.approvalId === request.approvalId);
                if (index >= 0) state.approvals[index] = request;
                else state.approvals.push(request);
                break;
            }
            case 'approval.resolved': {
                const approval = state.approvals.find((a) => a.approvalId === event.approvalId);
                if (approval) {
                    approval.status = event.status;
                    approval.resolvedAt = event.resolvedAt;
                }
                break;
            }
            case 'turn.state':
                setTurn(threadId, event.requestId, event.state, event.errorMessage ?? event.reason, event.seq);
                break;
            case 'connection.status': {
                const binding = state.bindings.find((b) => b.id === event.bindingId);
                if (binding) {
                    binding.status = event.status;
                    if (event.lastContactAt) binding.lastContactAt = event.lastContactAt;
                }
                break;
            }
            case 'error':
                if (requestId) state.turns[requestId] ??= { requestId, threadId, state: 'failed', reason: event.message };
                break;
        }
    }

    function retryConnection(error?: unknown) {
        unsubscribe?.();
        unsubscribe = null;
        clearTimeout(reconnectTimer);
        if (error instanceof AgentRequestError && error.code === 'session_required') {
            state.status = 'unavailable';
            return;
        }
        state.status = 'reconnecting';
        const epoch = scopeEpoch;
        reconnectTimer = setTimeout(() => {
            if (current(epoch)) void connect();
        }, retryDelay);
        retryDelay = Math.min(15_000, retryDelay * 2);
    }

    async function refresh(): Promise<boolean> {
        if (!transport) return false;
        const epoch = scopeEpoch;
        try {
            const snapshot = await transport.request<ConnectorState>('GET', connectorApi.state());
            if (!current(epoch)) return false;
            applySnapshot(snapshot);
            // Restored panes register their thread when its metadata first appears.
            if (state.status !== 'ready') await nextTick();
            if (!current(epoch)) return false;
            // Only threads that are open or waiting for the owner are loaded.
            const wanted = new Set(snapshot.needsYou.flatMap((item) => item.threadId ?? []));
            if (state.activeThreadId) wanted.add(state.activeThreadId);
            for (const turn of Object.values(state.turns)) {
                if (['stored', 'dispatched', 'agent_accepted', 'uncertain'].includes(turn.state)) wanted.add(turn.threadId);
            }
            await Promise.all(state.threads.filter((t) => wanted.has(t.id)).map((t) => loadMessages(t.id, true)));
            if (!current(epoch)) return false;
            state.status = 'ready';
            return true;
        } catch (error) {
            if (current(epoch)) retryConnection(error);
            return false;
        }
    }

    /** Frees attachment previews here, so no composer has to stay subscribed. */
    function releaseDrafts() {
        for (const draft of drafts.values()) {
            for (const file of draft.attachments as { url?: string }[]) {
                if (file.url?.startsWith('blob:')) URL.revokeObjectURL(file.url);
            }
        }
        drafts.clear();
    }

    /** Drop every private byte now. Pending work can no longer apply. */
    function disconnect(reason: 'disabled' | 'logout' | 'scope' | 'user' = 'user') {
        scopeEpoch++;
        clearTimeout(reconnectTimer);
        retryDelay = 1000;
        connecting = false;
        transport?.clear?.(reason === 'logout');
        if (reason === 'disabled') authorizationGeneration++;
        unsubscribe?.();
        unsubscribe = null;
        releaseDrafts();
        seenEvents.clear();
        sending.clear();
        historyThrough.clear();
        turnSeq.clear();
        approvalSeq.clear();
        lastSeq = 0;
        snapshotSeq = undefined;
        Object.assign(state, emptyState(!transport ? 'launcher' : reason === 'disabled' ? 'disabled' : 'idle'));
    }

    async function connect(launchNonce?: string): Promise<boolean> {
        if (!transport) {
            state.status = 'launcher';
            return false;
        }
        if ((state.status === 'ready' && unsubscribe) || connecting) return true;
        clearTimeout(reconnectTimer);
        const epoch = scopeEpoch;
        connecting = true;
        if (state.status !== 'reconnecting') state.status = 'connecting';
        try {
            if (launchNonce) await transport.exchange(launchNonce);
            if (!current(epoch) || !(await refresh()) || !current(epoch)) return false;
            unsubscribe?.();
            unsubscribe = transport.subscribe({
                event: (value) => current(epoch) && applyEvent(value),
                refresh: () => current(epoch) && void refresh(),
                lost: (error) => current(epoch) && retryConnection(error),
                restored: () => { if (current(epoch)) retryDelay = 1000; },
            }, snapshotSeq);
            return true;
        } catch (error) {
            if (current(epoch)) {
                if (launchNonce) state.status = 'unavailable';
                else retryConnection(error);
            }
            return false;
        } finally {
            if (current(epoch)) connecting = false;
        }
    }

    /** One mutation with scope checks and plain failure text. */
    async function mutate<T>(
        method: Exclude<AgentRequestMethod, 'GET'>,
        path: string,
        body: unknown,
        failure: string
    ): Promise<AgentActionResult<{ value: T }>> {
        if (!transport || (state.status !== 'ready' && state.status !== 'reconnecting')) {
            return { ok: false, error: 'The connector on this computer isn’t reachable.' };
        }
        const epoch = scopeEpoch;
        try {
            const value = await transport.request<T>(method, path, body);
            if (!current(epoch)) return { ok: false, error: '' };
            return { ok: true, value };
        } catch {
            return { ok: false, error: current(epoch) ? failure : '' };
        }
    }

    function activeTurn(threadId: string): AgentTurn | undefined {
        const turns = Object.values(state.turns).filter((t) => t.threadId === threadId);
        return (
            turns.find((t) => ['stored', 'dispatched', 'agent_accepted'].includes(t.state)) ??
            turns.find((t) => t.state === 'uncertain')
        );
    }

    /** Swap the local placeholder for the connector's request id. */
    function adoptRequestId(threadId: string, localId: string, requestId: string) {
        const list = state.messages[threadId] ?? [];
        const echoed = list.some((m) => m.requestId === requestId && m.role === 'user');
        state.messages[threadId] = echoed
            ? list.filter((m) => m.id !== `local:${localId}`)
            : list.map((m) => (m.id === `local:${localId}` ? { ...m, id: `local:${requestId}`, requestId } : m));
        delete state.turns[localId];
    }

    async function sessionModels(
        threadId: string,
        change?: { modelId: string } | { effortId: string } | { permissionId: string; confirmed: true },
    ): Promise<AgentActionResult> {
        const binding = bindingFor(threadId);
        if (!binding || binding.protocol !== 'acp' || binding.status !== 'connected' ||
            state.modelBusy[threadId] || activeTurn(threadId) || sending.has(threadId)) {
            return { ok: false, error: '' };
        }
        const epoch = scopeEpoch;
        state.modelBusy[threadId] = true;
        try {
            const before = state.modelCatalogs[threadId]?.commands;
            const failure = !change ? 'Couldn’t load agent settings.'
                : 'permissionId' in change ? 'The agent didn’t confirm the permission change. Check the current mode.'
                : 'effortId' in change ? 'Couldn’t change reasoning effort.' : 'Couldn’t switch models. Check the agent’s available models.';
            const result = await mutate<AgentModelCatalog>('POST', connectorApi.models(threadId), {
                hostGeneration: binding.hostGeneration,
                bindingGeneration: binding.bindingGeneration,
                ...change,
            }, failure);
            const live = bindingFor(threadId);
            if (!current(epoch) || live?.status !== 'connected' || live.id !== binding.id ||
                live.hostGeneration !== binding.hostGeneration || live.bindingGeneration !== binding.bindingGeneration)
                return { ok: false, error: '' };
            if (!result.ok) return result;
            const late = state.modelCatalogs[threadId]?.commands;
            if (late && late !== before) result.value.commands = late;
            state.modelCatalogs[threadId] = result.value;
            return { ok: true };
        } finally {
            if (current(epoch)) delete state.modelBusy[threadId];
        }
    }

    async function sendMessage(
        threadId: string,
        input: { text: string; files?: File[] }
    ): Promise<AgentSendResult> {
        const binding = bindingFor(threadId);
        const readiness = evaluateAgentSendReadiness({
            linked: state.status === 'ready',
            binding,
            hostPaused: state.host?.paused,
            activeTurn: activeTurn(threadId),
        });
        if (!transport || !readiness.ready || !binding) {
            return { outcome: 'rejected', error: readiness.message ?? 'This agent isn’t connected here.' };
        }
        const files = input.files ?? [];
        const check = checkAgentAttachments(binding.capabilities, files, binding.displayName);
        if (!check.ok) return { outcome: 'rejected', error: check.message };
        const text = input.text.trim();
        if (!text && !files.length) return { outcome: 'rejected', error: 'Write a message first.' };
        if (text.length > 64_000) return { outcome: 'rejected', error: 'Keep the message and attached text under 64,000 characters.' };
        if (state.modelBusy[threadId]) return { outcome: 'rejected', error: 'Wait for the agent to finish updating this session.' };
        if (sending.has(threadId)) return { outcome: 'rejected', error: 'Still sending your last message.' };
        sending.add(threadId);
        const epoch = scopeEpoch;
        let attachments: Awaited<ReturnType<typeof encodeAttachment>>[] | undefined;
        if (files.length) {
            try {
                attachments = await Promise.all(files.map(encodeAttachment));
            } catch {
                if (!current(epoch)) return { outcome: 'stale' };
                sending.delete(threadId);
                return { outcome: 'rejected', error: 'Couldn’t read an attachment. Remove it and try again.' };
            }
            if (!current(epoch)) return { outcome: 'stale' };
        }
        const localId = createId();
        upsertMessage({
            id: `local:${localId}`,
            threadId,
            requestId: localId,
            role: 'user',
            content: text,
            attachmentNames: attachments?.map(file => file.name),
            createdAt: now(),
        });
        setTurn(threadId, localId, 'stored');
        try {
            const response = await transport.request<{ turn?: TurnRecord } | null>('POST', connectorApi.messages(threadId), {
                text,
                attachments,
                idempotencyKey: localId,
                hostGeneration: binding.hostGeneration,
                bindingGeneration: binding.bindingGeneration,
            });
            if (!current(epoch)) return { outcome: 'stale', requestId: localId };
            const requestId = response?.turn?.requestId ?? localId;
            if (requestId !== localId) adoptRequestId(threadId, localId, requestId);
            // Events may already be ahead of this response.
            if (!state.turns[requestId] || state.turns[requestId]!.state === 'stored') {
                setTurn(threadId, requestId, response?.turn?.state ?? 'agent_accepted', response?.turn?.errorMessage ?? response?.turn?.errorCode, response?.turn?.lastConfirmedSeq);
            }
            return { outcome: state.turns[requestId]?.state === 'uncertain' ? 'uncertain' : 'accepted', requestId };
        } catch (error) {
            if (!current(epoch)) return { outcome: 'stale', requestId: localId };
            const status = error instanceof AgentRequestError ? error.status : null;
            if (status !== null && status >= 400 && status < 500) {
                delete state.turns[localId];
                state.messages[threadId] = (state.messages[threadId] ?? []).filter((m) => m.id !== `local:${localId}`);
                return { outcome: 'rejected', error: `${binding.displayName} didn’t accept that message. Your draft is kept.` };
            }
            // It may have arrived. Never send it again on our own.
            // A concurrent history read may already have matched this send.
            if (!state.turns[localId]) return { outcome: 'accepted' };
            setTurn(threadId, localId, 'uncertain');
            return { outcome: 'uncertain', requestId: localId };
        } finally {
            if (current(epoch)) sending.delete(threadId);
        }
    }

    /**
     * 'check' asks what happened. 'acknowledge' accepts not knowing and unlocks
     * the conversation. Neither sends the message again.
     */
    async function settleTurn(
        threadId: string,
        verb: 'check' | 'acknowledge'
    ): Promise<AgentActionResult<{ state: TurnState }>> {
        const turn = Object.values(state.turns).find((t) => t.threadId === threadId && t.state === 'uncertain');
        if (!turn || !transport) return { ok: false, error: 'Nothing left to check.' };
        const unreachable = `Still can’t reach ${hostName(bindingFor(threadId)?.id)}. Nothing was sent again.`;
        const epoch = scopeEpoch;
        let requestId = turn.requestId;
        // A lost reply leaves only our own key; find the connector's record of it.
        if (state.messages[threadId]?.some((m) => m.id === `local:${requestId}`)) {
            let detail: ConnectorThreadDetail;
            try {
                detail = await transport.request<ConnectorThreadDetail>('GET', connectorApi.messages(threadId));
            } catch {
                return { ok: false, error: current(epoch) ? unreachable : '' };
            }
            if (!current(epoch)) return { ok: false, error: '' };
            const record = detail.turns.find(t => t.idempotencyKey === turn.requestId || t.requestId === turn.requestId);
            if (!record) {
                setTurn(threadId, turn.requestId, 'failed');
                return { ok: false, error: 'It never reached the agent. Send it again if you still want to.' };
            }
            if (turn.requestId !== record.requestId) adoptRequestId(threadId, turn.requestId, record.requestId);
            applyDetail(threadId, detail);
            requestId = record.requestId;
            if (record.state !== 'uncertain') return { ok: true, state: record.state };
        }
        const result = await mutate<{ turn?: TurnRecord } | null>(
            'POST',
            verb === 'check'
                ? connectorApi.checkTurn(threadId, requestId)
                : connectorApi.acknowledgeTurn(threadId, requestId),
            {},
            unreachable
        );
        if (!result.ok) return result;
        const next = result.value?.turn?.state ?? 'uncertain';
        setTurn(threadId, requestId, next, result.value?.turn?.errorMessage ?? result.value?.turn?.errorCode, result.value?.turn?.lastConfirmedSeq);
        if (next !== 'uncertain') await loadMessages(threadId);
        return { ok: true, state: next };
    }

    async function cancelTurn(threadId: string): Promise<AgentActionResult> {
        const turn = activeTurn(threadId);
        if (!turn) return { ok: false, error: 'Nothing to stop.' };
        const result = await mutate(
            'POST',
            connectorApi.cancelTurn(threadId, turn.requestId),
            {},
            'Couldn’t ask the agent to stop.'
        );
        return result.ok ? { ok: true } : result;
    }

    /** Resolves at most once per request; concurrent taps are ignored. */
    async function decide(approvalId: string, optionId: string): Promise<AgentActionResult> {
        const approval = state.approvals.find((a) => a.approvalId === approvalId);
        if (!approval || approval.status !== 'pending') {
            return { ok: false, error: 'This request is no longer waiting.' };
        }
        if (approval.expiresAt <= now()) {
            approval.status = 'expired';
            return { ok: false, error: 'This request expired. Nothing was allowed.' };
        }
        const binding = state.bindings.find((b) => b.id === approval.bindingId);
        if (
            (state.host && approval.hostGeneration !== state.host.hostGeneration) ||
            (binding && approval.bindingGeneration !== binding.bindingGeneration)
        ) {
            approval.status = 'cancelled';
            return { ok: false, error: 'Access changed, so this request was cancelled.' };
        }
        const option = approval.options.find((o) => o.id === optionId);
        if (!option || state.deciding[approvalId]) return { ok: false, error: '' };
        state.deciding[approvalId] = true;
        delete state.decisionErrors[approvalId];
        try {
            const result = await mutate<{ approval?: ApprovalRequest } | null>(
                'POST',
                connectorApi.resolveApproval(approvalId),
                {
                    optionId,
                    action: approval.action,
                    target: approval.target,
                    hostGeneration: approval.hostGeneration,
                    bindingGeneration: approval.bindingGeneration,
                },
                `Couldn’t confirm with ${approval.hostName}. Check the result before trying again.`
            );
            if (!result.ok) {
                if (result.error) state.decisionErrors[approvalId] = result.error;
                return result;
            }
            approval.status =
                result.value?.approval?.status ??
                (option.kind === 'deny' ? 'denied' : option.kind === 'answer' ? 'answered' : 'allowed_once');
            approval.selectedOptionId = optionId;
            return { ok: true };
        } finally {
            delete state.deciding[approvalId];
        }
    }

    // A sidebar preview never marks a thread as viewed or loads its approvals.
    async function loadPreview(threadId: string) {
        if (!transport || state.status !== 'ready') return '';
        const epoch = scopeEpoch;
        try {
            const result = await transport.request<{ preview?: string; messages?: AgentMessage[] }>(
                'GET', connectorApi.messages(threadId) + '?preview=1',
            );
            // Earlier connectors return the normal messages response.
            return current(epoch) ? result.preview ?? result.messages?.at(-1)?.content.slice(0, 160) ?? '' : '';
        } catch {
            return '';
        }
    }

    async function loadMedia(threadId: string, file: AgentMedia) {
        if (!transport || !state.messages[threadId]?.some(m => m.media?.some(item => item.id === file.id))) return;
        const epoch = scopeEpoch;
        const result = await transport.request<{ dataBase64: string }>('GET', connectorApi.media(threadId, file.id));
        if (!current(epoch)) return;
        const raw = atob(result.dataBase64);
        if (raw.length !== file.sizeBytes) return;
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return new Blob([bytes], { type: file.mimeType });
    }

    async function loadMessages(threadId: string, connecting = false) {
        if (!transport || (!connecting && state.status !== 'ready')) return;
        const epoch = scopeEpoch;
        try {
            const detail = await transport.request<ConnectorThreadDetail>('GET', connectorApi.messages(threadId));
            if (current(epoch)) applyDetail(threadId, detail);
        } catch {
            // Keep what is shown; the connection banner explains the outage.
        }
    }

    /** The connector owns unread counts; this tells it the conversation is open. */
    async function markRead(threadId: string) {
        const thread = state.threads.find((t) => t.id === threadId);
        if (thread) thread.unreadCount = 0;
        await mutate('PATCH', connectorApi.thread(threadId), { markRead: true, viewed: true }, '');
    }

    async function openThread(threadId: string | null) {
        state.activeThreadId = threadId;
        if (!threadId || !state.threads.some((t) => t.id === threadId)) return;
        await loadMessages(threadId);
        if (state.activeThreadId === threadId) await markRead(threadId);
    }

    async function createThread(bindingId: string, failure: string): Promise<AgentActionResult<{ threadId: string }>> {
        const result = await mutate<{ thread: AgentThread }>('POST', connectorApi.threads(), { bindingId }, failure);
        if (!result.ok) return result;
        const threadId = result.value.thread.id;
        knownAgentThreadIds.add(threadId);
        await refresh();
        return { ok: true, threadId };
    }

    async function forkThread(threadId: string): Promise<AgentActionResult<{ threadId: string }>> {
        const binding = bindingFor(threadId);
        if (!binding || binding.status !== 'connected' || !state.modelCatalogs[threadId]?.canFork ||
            state.modelBusy[threadId] || activeTurn(threadId) || sending.has(threadId)) {
            return { ok: false, error: 'This conversation can’t be forked right now.' };
        }
        const epoch = scopeEpoch;
        state.modelBusy[threadId] = true;
        try {
            const result = await mutate<{ thread: AgentThread }>('POST', connectorApi.fork(threadId), {
                hostGeneration: binding.hostGeneration,
                bindingGeneration: binding.bindingGeneration,
            }, 'Couldn’t confirm the fork. Check your conversations before trying again.');
            if (!result.ok) return result;
            const next = result.value.thread;
            if (!current(epoch) || next.bindingId !== binding.id) return { ok: false, error: '' };
            setThreads([next, ...state.threads.filter(t => t.id !== next.id)]);
            return { ok: true, threadId: next.id };
        } finally {
            if (current(epoch)) delete state.modelBusy[threadId];
        }
    }

    /** For an agent that lost its memory. Only user-reviewed text is carried over. */
    async function freshSession(
        threadId: string,
        summaryText?: string
    ): Promise<AgentActionResult<{ threadId: string }>> {
        const result = await mutate<{ thread: AgentThread }>(
            'POST',
            connectorApi.freshSession(threadId),
            summaryText?.trim() ? { summaryText: summaryText.trim() } : {},
            'Couldn’t start a fresh conversation.'
        );
        if (!result.ok) return result;
        const next = result.value.thread.id;
        knownAgentThreadIds.add(next);
        await refresh();
        return { ok: true, threadId: next };
    }

    async function rescan(): Promise<AgentActionResult> {
        const result = await mutate<{ catalog?: unknown }>('POST', connectorApi.detect(), {}, 'Agent detection unavailable.');
        if (!result.ok) {
            if (result.error) state.detection = 'unavailable';
            return result;
        }
        state.detected = detectedCards(result.value.catalog);
        state.detection = 'ready';
        return { ok: true };
    }

    /** Connects, then opens a fresh conversation. */
    async function connectAgent(
        card: DetectedAgentCard
    ): Promise<AgentActionResult<{ threadId: string; bindingId: string }>> {
        const failure = `Couldn’t connect ${card.displayName}. Nothing was changed; try again.`;
        const result = await mutate<{ binding: AgentBinding }>(
            'POST',
            connectorApi.bindings(),
            { agentKey: card.agentKey, profileId: card.profileId },
            failure
        );
        if (!result.ok) return result;
        const bindingId = result.value.binding.id;
        const thread = await createThread(bindingId, failure);
        return thread.ok ? { ok: true, bindingId, threadId: thread.threadId } : thread;
    }

    async function change(
        path: string,
        body: unknown,
        failure: string,
        method: Exclude<AgentRequestMethod, 'GET'> = 'POST'
    ): Promise<AgentActionResult> {
        const result = await mutate(method, path, body, failure);
        if (!result.ok) return result;
        await refresh();
        return { ok: true };
    }

    const needsYou: ComputedRef<NeedsYouItem[]> = computed(() =>
        buildNeedsYouItems({
            bindings: state.bindings,
            threads: state.threads,
            approvals: state.approvals,
            turns: Object.values(state.turns),
            now: now(),
        })
    );
    const unreadCount = computed(() =>
        state.threads.reduce((total, t) => total + (t.muted || t.archived ? 0 : t.unreadCount), 0)
    );

    return {
        state,
        needsYou,
        unreadCount,
        get scopeEpoch() {
            return scopeEpoch;
        },
        get authorizationGeneration() {
            return authorizationGeneration;
        },
        connect,
        disconnect,
        refresh,
        applyEvent,
        bindingFor,
        activeTurn,
        isAgentThread: (threadId: string | null | undefined) =>
            isAgentThreadId(threadId) || state.threads.some((t) => t.id === threadId),
        sendMessage,
        checkResult: (threadId: string) => settleTurn(threadId, 'check'),
        acknowledgeTurn: (threadId: string) => settleTurn(threadId, 'acknowledge'),
        cancelTurn,
        decide,
        openThread,
        loadPreview,
        loadMedia,
        markRead,
        connectAgent,
        newSession: (bindingId: string) => createThread(bindingId, 'Couldn’t start a new session.'),
        freshSession,
        forkThread,
        reconnect: (bindingId: string) =>
            change(connectorApi.reconnect(bindingId), {}, 'Couldn’t reconnect. Check that the agent can run on that computer.'),
        rescan,
        setUserEnabled: (userEnabled: boolean) =>
            change(connectorApi.toggles(), { userEnabled }, 'Couldn’t save that setting.', 'PATCH'),
        setPaused: (bindingId: string, paused: boolean) =>
            paused
                ? change(connectorApi.pause(bindingId), {}, 'Couldn’t pause.')
                : change(connectorApi.resume(bindingId), {}, 'Couldn’t resume.'),
        sessionModels,
        setMuted: (threadId: string, muted: boolean) =>
            change(connectorApi.thread(threadId), { muted }, 'Couldn’t change notifications.', 'PATCH'),
        signIn: async (bindingId: string): Promise<AgentActionResult> => {
            const binding = state.bindings.find((b) => b.id === bindingId);
            return {
                ok: false,
                error: `Sign in with ${binding?.displayName ?? 'the agent'} on ${hostName(bindingId)}, then send your message.`,
            };
        },
        renameAgent: (bindingId: string, displayName: string) =>
            change(connectorApi.binding(bindingId), { displayName }, 'Couldn’t rename the agent. Try again.', 'PATCH'),
        disconnectAgent: (bindingId: string) =>
            change(connectorApi.binding(bindingId), undefined, 'Couldn’t disconnect. Try again.', 'DELETE'),
        async removeDevice(deviceId: string): Promise<AgentActionResult> {
            const device = state.devices.find((d) => d.deviceId === deviceId);
            if (device) device.removalPending = true;
            return change(
                connectorApi.device(deviceId),
                undefined,
                'The connector didn’t confirm. This device may still have access.',
                'DELETE'
            );
        },
        async startPairing(scope: DeviceScope, agentIds: string[]): Promise<AgentActionResult> {
            const result = await mutate<{ invitation: PairingInvitation }>(
                'POST',
                connectorApi.invitations(),
                { scope, agentIds },
                'Couldn’t start linking.'
            );
            if (!result.ok) return result;
            state.pairing = result.value.invitation;
            return { ok: true };
        },
        async approvePairing(invitationId: string, confirmedCode: string): Promise<AgentActionResult> {
            const result = await change(
                connectorApi.approveInvitation(invitationId),
                { confirmedCode },
                'Linking didn’t finish. Start again.'
            );
            if (result.ok) state.pairing = null;
            return result;
        },
        /** Invitations expire on their own after two minutes. */
        cancelPairing: async (_invitationId?: string): Promise<AgentActionResult> => {
            state.pairing = null;
            return { ok: true };
        },
        setRemoteEnabled: (hostRemoteEnabled: boolean) =>
            change(connectorApi.toggles(), { hostRemoteEnabled }, 'Couldn’t change phone access.', 'PATCH'),
        stopAllRemote: () =>
            change(connectorApi.stopAllRemote(), {}, 'Couldn’t reach the connector. Close it to stop all access.'),
        draft: (threadId: string) => drafts.get(threadId),
        setDraft(threadId: string, draft: AgentDraft | null) {
            if (draft && (draft.text || draft.attachments.length || draft.largeTexts.length)) drafts.set(threadId, draft);
            else drafts.delete(threadId);
        },
    };
}

export type AgentSession = ReturnType<typeof createAgentSession>;

let shared: AgentSession | null = null;

function identity() {
    return `${getLocalWorkspaceSession()?.user?.id ?? 'local'}|${getActiveWorkspaceId() ?? 'local'}`;
}

/** Logout or an account/workspace switch drops everything at once. */
function watchScope(session: AgentSession) {
    if (typeof window === 'undefined') return;
    let owner = identity();
    let account = getLocalWorkspaceSession()?.user?.id;
    const check = (authChange = false) => {
        const next = identity();
        if (next === owner) return;
        owner = next;
        const nextAccount = getLocalWorkspaceSession()?.user?.id;
        session.disconnect(authChange && account && !nextAccount ? 'logout' : 'scope');
        account = nextAccount;
    };
    subscribeActiveWorkspaceDb(() => check());
    window.addEventListener('or3:auth-session-changed', () => check(true));
}

export function useAgentSession(): AgentSession {
    if (!shared) {
        shared = createAgentSession({ transport: isTrustedAgentClient() ? createLoopbackTransport(identity) : null });
        watchScope(shared);
    }
    return shared;
}

/** Tests and the trusted bootstrap supply their own session. */
export function setAgentSession(session: AgentSession | null) {
    shared = session;
}
