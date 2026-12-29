/**
 * The trusted client's view of the connector.
 *
 * Chats, drafts and approvals stay in memory. Only an explicit “Send when it's back”
 * can save one encrypted outgoing message on the linked device, never in workspace sync.
 * Every async result checks `scopeEpoch`, so work captured before a logout,
 * disconnect or workspace switch is dropped instead of applied or replayed.
 */
import { computed, nextTick, reactive, shallowReactive, shallowRef, type ComputedRef } from 'vue';
import {
    birdAppearanceFromRecipe,
    isBirdAppearance,
    type BirdAppearance,
    isAgentEvent,
    isSafeErrorCode,
    safeErrors,
    type AgentEvent,
    type AgentModelCatalog,
    type AgentMedia,
    type AgentPlanStep,
    type AgentReasoning,
    type SafeErrorCode,
    type TurnRecord,
} from '../../../packages/agent-connector/src/contracts';
import { isLinkErrorCode, type ApiEvent, type LinkErrorCode } from '../../../packages/agent-link/src/contract';
import { birdGenerator } from '~/components/agents/bird-generator';
import { untouchedMetadata } from '~/utils/sidebar/agent-history';
import { linkedOutbox, type LinkedOutbox } from './linked/outbox';
import { useLinkedConnection } from './linkedTransport';
import { connectorApi } from '~~/shared/agents/connector-api';
import { agentName } from '~~/shared/agents/names';
import { buildNeedsYouItems } from '~~/shared/agents/needs-you';
import { checkAgentAttachments, evaluateAgentSendReadiness, supportsAgentSettings } from '~~/shared/agents/readiness';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import {
    detectedCardId,
    type AgentActivity,
    type AgentAnswer,
    type AgentAnswers,
    type AgentBinding,
    type BirdChoice,
    type AgentDraft,
    type AgentHostState,
    type AgentMessage,
    type AgentQueuedMessage,
    type AgentThread,
    type AgentTurn,
    type ApprovalRequest,
    type DetectedAgentCard,
    type NeedsYouItem,
    type TurnState,
} from '~~/shared/agents/types';
import { makePreviewUrl } from '~/components/chat/chat-input/attachment-preview';
import { getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { getLocalWorkspaceSession } from '~/composables/auth/useLocalWorkspaceSession';
import {
    AgentRequestError,
    agentClientKind,
    createAgentTransport,
    type AgentRequestMethod,
    type AgentTransport,
} from './agentTransport';

/** Shown or played as they are. Any other file an agent sends could run as a page of OR3's if opened, so it only downloads. */
const PLAYABLE = /^(image\/(png|jpeg|webp|gif)|(audio|video)\/[\w.+-]+)$/;

export type AgentSessionStatus =
    /** This page has no way to reach agents. */
    | 'launcher'
    | 'idle'
    | 'connecting'
    | 'ready'
    | 'reconnecting'
    | 'unavailable'
    | 'disabled';

export type AgentActionResult<T = object> =
    | ({ ok: true } & T)
    | { ok: false; error: string; code?: SafeErrorCode | LinkErrorCode; /** Null when no answer arrived. */ status?: number | null };

/** What moved on at the computer running the agents. */
export type HostNews = Extract<ApiEvent, { type: 'changed' }>['what'];

export interface AgentSendResult {
    /** `queued` is safe in the connector, waiting or held. */
    outcome: 'accepted' | 'queued' | 'uncertain' | 'rejected' | 'stale';
    requestId?: string;
    error?: string;
}

/** One line that says what was answered. */
function answerSummary(form: NonNullable<ApprovalRequest['form']>, answers: AgentAnswers) {
    return form.flatMap(({ id, options }) => {
        const value = answers[id];
        if (value === undefined || value === '') return [];
        if (typeof value === 'boolean') return value ? 'Yes' : 'No';
        return [value].flat().map(item => options?.find(option => option.value === item)?.label ?? String(item));
    }).join(', ');
}

/** Two messages in one box, in the order they were written. */
export function joinDrafts<Draft extends AgentDraft>(a: Draft, b: Draft): Draft {
    return {
        ...a,
        text: [a.text, b.text].filter(text => text.trim()).join('\n\n'),
        attachments: [...a.attachments, ...b.attachments],
        largeTexts: [...a.largeTexts, ...b.largeTexts],
    };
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
    /** The agent's thinking, by request. */
    reasoning: Record<string, string>;
    /** Messages written while the agent was busy, by thread. */
    queue: Record<string, AgentQueuedMessage[]>;
    progress: Record<string, string | undefined>;
    modelCatalogs: Record<string, AgentModelCatalog>;
    modelBusy: Record<string, boolean>;
    turns: Record<string, AgentTurn>;
    approvals: ApprovalRequest[];
    birdIds?: string[];
    birdPresetIds?: string[];
    canHatch?: boolean;
    detected: DetectedAgentCard[];
    deciding: Record<string, boolean>;
    /** What the owner answered, in this tab. The connector keeps only that they did. */
    answers: Record<string, string>;
    decisionErrors: Record<string, string>;
    activeThreadId: string | null;
    /** The detected agent whose own sign-in page is open. */
    signingIn: string | null;
    /** Agents that turned out to need their own sign-in command. */
    manualSignIn: Record<string, boolean>;
    /** A linked device that locks reading too: nothing loaded is shown until it is unlocked. */
    readingLocked: boolean;
    /** The explicit offline queue. Until saving finishes the only copy is in this tab. */
    held: { threadId: string; id: string; sending: boolean; saving?: boolean; saved?: boolean; error?: string } | null;
    /** Why the waiting message was put back in its box. */
    heldError: { threadId: string; message: string } | null;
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
        reasoning: Object.create(null) as AgentSessionState['reasoning'],
        queue: {},
        progress: {},
        modelCatalogs: {},
        modelBusy: {},
        turns: {},
        approvals: [],
        birdIds: undefined,
        birdPresetIds: undefined,
        canHatch: false,
        detected: [],
        deciding: {},
        answers: {},
        decisionErrors: {},
        activeThreadId: null,
        signingIn: null,
        manualSignIn: {},
        readingLocked: false,
        held: null,
        heldError: null,
    };
}

type MessageEvent = Extract<AgentEvent, { type: 'message.complete' }>;

/** What `GET /api/state` answers. Approvals and turns come with each thread. */
export interface ConnectorState {
    host: AgentHostState;
    bindings: AgentBinding[];
    pastBindings?: AgentBinding[];
    threads: AgentThread[];
    pastThreads?: AgentThread[];
    needsYou: { threadId?: string; kind?: NeedsYouItem['kind'] }[];
    catalog: unknown;
    birdIds?: string[];
    birdPresetIds?: string[];
    canHatch?: boolean;
    /** Journal position this snapshot reflects. */
    lastEventId?: number;
}

export interface ConnectorThreadDetail {
    /** Only what came after this event. Older computers always send everything. */
    after?: number;
    lastEventId?: number;
    thread?: AgentThread;
    messages: MessageEvent[];
    reasoning?: AgentReasoning[];
    partials?: (AgentReasoning & { timestamp: number })[];
    activity?: Extract<AgentEvent, { type: 'tool.activity' }>[];
    turns: TurnRecord[];
    approvals: ApprovalRequest[];
    queue?: AgentQueuedMessage[];
    queueRevision?: number;
}
type QueueReply = Pick<ConnectorThreadDetail, 'queue' | 'queueRevision'>;
type SendOutcome = ({ outcome: 'sent'; turn?: TurnRecord; message?: MessageEvent }
    | { outcome: 'queued' } | { outcome: 'none' }) & QueueReply;

interface QueuedContent { text: string; attachments: { name: string; mimeType: string; dataBase64: string }[] }
const toFile = ({ name, mimeType, dataBase64 }: QueuedContent['attachments'][number]) =>
    new File([decodeBase64(dataBase64)], name, { type: mimeType });
function decodeBase64(data: string) {
    const raw = atob(data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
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
    /** Null where agents can't be reached: nothing private can be loaded or sent. */
    transport: AgentTransport | null;
    now?: () => number;
    createId?: () => string;
    /** How long to wait after each failed connection. The last one repeats. */
    retryDelays?: number[];
    outbox?(): LinkedOutbox | undefined;
}

/** A linked device is often a phone coming back from a pocket, so it looks again soon. */
export const LINKED_RETRY_DELAYS = [1000, 2000, 5000, 10_000, 30_000];

export function createAgentSession(options: AgentSessionOptions) {
    const now = options.now ?? Date.now;
    const createId = options.createId ?? createRuntimeUuid;
    const transport = options.transport;
    const state = reactive(emptyState(transport ? 'idle' : 'launcher')) as AgentSessionState;
    const drafts = shallowReactive(new Map<string, AgentDraft>());
    const starting = new Map<string, Promise<AgentActionResult<{ threadId: string }>>>();
    /** The last message given back to a chat after its composer closed. */
    const returnedDraft = shallowRef<{ threadId: string; draft: AgentDraft; first: boolean }>();
    /** What this tab wrote, so Edit brings back previews too. Other tabs rebuild it from the connector. */
    const queuedDrafts = new Map<string, { threadId: string; text?: string; draft: AgentDraft }>();
    /** What this tab sent, by request, until the agent takes it. */
    const sentDrafts = new Map<string, { threadId: string; draft: AgentDraft; unconfirmed?: boolean }>();
    const queueSeen = new Map<string, number>();
    /** Shown while the agent decides whether to take it. */
    const outgoing = new Map<string, AgentQueuedMessage>();
    /** Queue rows with a request under way, so a second tap does nothing. */
    const changing = shallowReactive(new Set<string>());
    /** Half-written answers, by question. They outlast scrolling away and switching chats. */
    const answerDrafts = new Map<string, Record<string, AgentAnswer | undefined>>();
    const seenEvents = new Set<string>();
    const sending = shallowReactive(new Set<string>());
    /** A Stop pressed before the send was acknowledged belongs to that send alone. */
    const pendingStops = new Map<string, (requestId?: string) => void>();
    /** Chats whose settings are being read without holding up the composer. */
    const readingSettings = new Set<string>();
    const paneReads = new Map<string, Promise<boolean | undefined>>();
    const loadedUpdatedAt = new Map<string, number>();
    let historyRetry: ReturnType<typeof setTimeout> | undefined;
    let refreshRevision = 0;
    let historyGeneration = 0;
    let latestRefresh: Promise<boolean> | undefined;
    /** Deleted conversations. Late events and reads must not bring them back. */
    const removed = new Set<string>();
    const removalListeners = new Set<(threadId: string) => void>();
    const hostListeners = new Set<(what: HostNews) => void>();
    let signInAttempt: AbortController | undefined;
    // History and SSE share the connector's journal sequence. A history read
    // must never rewind a newer reply, turn or permission decision.
    const historyThrough = new Map<string, number>();
    /** Per chat, since a newer reply in one chat says nothing about the others. */
    const lastMessageSeq = new Map<string, number>();
    const turnSeq = new Map<string, number>();
    const approvalSeq = new Map<string, number>();
    /** Live text that a slower history read may not contain yet. */
    const replyTail = new Map<string, { seq: number; delta: string }[]>();
    const reasoningTail = new Map<string, { seq: number; delta: string }[]>();
    // All mounted panes need history updates. Only a focused one can acknowledge replies.
    const panes = new Map<symbol, { threadId: string; focused: () => boolean }>();
    const defaultPane = Symbol();
    const reading = (id: string) => (typeof document === 'undefined' || !document.hidden) &&
        [...panes.values()].some(pane => pane.threadId === id && pane.focused());
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false;
    let refreshAgain = false;

    function scheduleRefresh() {
        if (refreshTimer) return;
        if (refreshing) {
            refreshAgain = true;
            return;
        }
        const generation = historyGeneration;
        refreshTimer = setTimeout(async () => {
            refreshTimer = undefined;
            refreshing = true;
            await refresh();
            if (generation !== historyGeneration) return;
            refreshing = false;
            if (refreshAgain) {
                refreshAgain = false;
                scheduleRefresh();
            }
        }, 50);
    }

    let lastSeq = 0;
    let snapshotSeq: number | undefined;
    let unsubscribe: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    /** Failed connections since the last good one. */
    let failures = 0;
    /** What the held message says. */
    let heldInput: { text: string; files: File[]; draft: AgentDraft; box?: LinkedOutbox;
        bindingId: string; hostGeneration: number; bindingGeneration: number; createdAt: number; attempted?: boolean } | undefined;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    const lockedListeners = new Set<() => void>();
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

    function setThreads(threads: AgentThread[], through?: number) {
        threads = threads.filter(t => !removed.has(t.id));
        const existing = new Map(state.threads.map(t => [t.id, t]));
        for (const thread of threads) {
            knownAgentThreadIds.add(thread.id);
            const live = existing.get(thread.id);
            if (live && through !== undefined && (lastMessageSeq.get(thread.id) ?? 0) > through) {
                thread.updatedAt = Math.max(thread.updatedAt, live.updatedAt);
                thread.unreadCount = live.unreadCount;
            }
            if (live && (live.infoSeq ?? 0) > (thread.infoSeq ?? 0)) {
                const { infoSeq, usage, title, titleLocked, workingDirectory } = live;
                Object.assign(thread, { infoSeq, usage, title, titleLocked, workingDirectory });
            }
        }
        state.threads = threads;
    }

    function rememberThread(thread: AgentThread) {
        if (state.readingLocked || removed.has(thread.id) || !state.bindings.some(b => b.id === thread.bindingId)) return false;
        if (!state.threads.some(t => t.id === thread.id)) setThreads([thread, ...state.threads]);
        return true;
    }

    function applySnapshot(snapshot: ConnectorState, before: AgentThread[]) {
        state.readingLocked = false;
        const previousGeneration = state.host?.hostGeneration;
        const { host } = snapshot;
        if (previousGeneration !== undefined && previousGeneration !== host.hostGeneration) {
            // Authority changed on the host: nothing decided before still counts.
            authorizationGeneration++;
            state.deciding = {};
        }
        state.host = host;
        state.bindings = snapshot.bindings.filter((b) => b.status !== 'disconnected');
        const linked = new Set(state.bindings.map((b) => b.id));
        // Creation and fork receipts can beat a list request already on the wire.
        // Only preserve those additions until the next list request starts.
        const threads = snapshot.threads.filter(t => linked.has(t.bindingId));
        if (before !== state.threads) {
            const known = new Set([...before, ...threads].map(t => t.id));
            threads.unshift(...state.threads.filter(t => !known.has(t.id) && linked.has(t.bindingId)));
        }
        setThreads(threads, snapshot.lastEventId);
        // A sleeping host keeps its bindings. An unshared agent can no longer take a held message.
        if (state.held && !heldInput?.box && !bindingFor(state.held.threadId)) void cancelHeld();
        state.pastBindings = snapshot.pastBindings ?? [];
        state.pastThreads = (snapshot.pastThreads ?? []).filter(t => !removed.has(t.id));
        for (const thread of state.pastThreads) knownAgentThreadIds.add(thread.id);
        state.birdIds = snapshot.birdIds;
        state.birdPresetIds = snapshot.birdPresetIds;
        state.canHatch = snapshot.canHatch === true;
        pruneBirds();
        state.detected = detectedCards(snapshot.catalog);
        state.detection = Array.isArray(snapshot.catalog) ? 'ready' : 'unavailable';
        snapshotSeq = snapshot.lastEventId;
    }

    function applyToolActivity(event: Extract<AgentEvent, { type: 'tool.activity' }>) {
        const { requestId, toolCallId, toolName, status, summary, seq, subagent, parentToolCallId } = event;
        if (!requestId) return;
        const calls = state.activityByRequest[requestId] ??= [];
        const index = calls.findIndex(call => call.toolCallId === toolCallId);
        const call: AgentActivity = { timestamp: event.timestamp, toolCallId, toolName, status, summary, seq, subagent, parentToolCallId };
        // A snapshot can arrive after a newer live update.
        if (index < 0) calls.push(call);
        else if (calls[index]!.seq < seq) calls[index] = call;
    }

    function applyInfo(threadId: string, seq: number, info: Pick<Partial<AgentThread>, 'title' | 'usage' | 'workingDirectory'>) {
        const thread = state.threads.find(t => t.id === threadId);
        if (!thread || (thread.infoSeq ?? 0) >= seq) return;
        if (info.title) thread.title = info.title;
        if (info.usage) thread.usage = info.usage;
        if (info.workingDirectory) thread.workingDirectory = info.workingDirectory;
        thread.infoSeq = seq;
    }

    function applyPlan(requestId: string, seq: number, entries: AgentPlanStep[]) {
        if ((state.plans[requestId]?.seq ?? -1) < seq) state.plans[requestId] = { seq, entries };
    }

    const toMessage = (event: MessageEvent, threadId: string): AgentMessage => ({
        id: event.messageId,
        threadId,
        requestId: event.requestId,
        role: event.role,
        content: event.content,
        attachmentNames: event.attachmentNames,
        media: event.media,
        createdAt: event.timestamp,
        incomplete: event.incomplete === true,
    });

    function applyDetail(threadId: string, detail: ConnectorThreadDetail) {
        if (removed.has(threadId) || state.readingLocked) return;
        if (detail.thread?.id === threadId) applyInfo(threadId, detail.thread.infoSeq ?? 0, detail.thread);
        for (const event of detail.activity ?? []) {
            if (event.threadId === threadId) applyToolActivity(event);
        }
        const through = detail.lastEventId ?? 0;
        if (through < (historyThrough.get(threadId) ?? 0)) return;
        if (detail.thread?.id === threadId) {
            const thread = state.threads.find(t => t.id === threadId);
            if (thread && detail.thread.errorCode) thread.errorCode = detail.thread.errorCode;
            // History may reach the pane before the corresponding SSE completion.
            if (thread && through > (snapshotSeq ?? 0) && through >= (lastMessageSeq.get(threadId) ?? 0)) {
                thread.unreadCount = detail.thread.unreadCount;
                thread.updatedAt = Math.max(thread.updatedAt, detail.thread.updatedAt);
                lastMessageSeq.set(threadId, through);
            }
        }
        historyThrough.set(threadId, through);
        // A lost POST response leaves only the idempotency key in this tab.
        // Match that key exactly, even for two consecutive identical prompts.
        for (const turn of detail.turns) {
            if (turn.idempotencyKey !== turn.requestId && state.turns[turn.idempotencyKey]?.threadId === threadId)
                adoptRequestId(threadId, turn.idempotencyKey, turn.requestId);
        }
        for (const { requestId, text } of detail.reasoning ?? []) {
            const newer = (reasoningTail.get(requestId) ?? []).filter(part => part.seq > through);
            reasoningTail.set(requestId, newer);
            state.reasoning[requestId] = text + newer.map(part => part.delta).join('');
        }
        const messages = detail.messages.map(m => toMessage(m, threadId));
        const ids = new Set(messages.map(m => m.id));
        const echoed = new Set(messages.filter(m => m.role === 'user').map(m => m.requestId));
        const finished = new Set(messages.filter(m => m.role === 'assistant').map(m => m.requestId));
        // Journal messages are append-only. Keep newer live rows, including
        // unresolved local sends, until their durable counterparts appear.
        for (const id of finished) if (id) replyTail.delete(id);
        const pending = (state.messages[threadId] ?? []).filter(m => {
            if (ids.has(m.id)) return false;
            if (m.id.startsWith('local:')) return !echoed.has(m.requestId);
            if (m.id.startsWith('stream:')) return !finished.has(m.requestId);
            return true;
        });
        if (detail.after) {
            const own = (m: AgentMessage) => m.id.startsWith('local:') || m.id.startsWith('stream:');
            state.messages[threadId] = [
                ...[...pending.filter(m => !own(m)), ...messages].sort((a, b) => a.createdAt - b.createdAt),
                ...pending.filter(own),
            ];
        } else state.messages[threadId] = [...messages, ...pending];
        for (const { requestId, text, timestamp } of detail.partials ?? []) {
            if (state.messages[threadId].some(m => m.requestId === requestId && m.role === 'assistant' && !m.streaming)) continue;
            const newer = (replyTail.get(requestId) ?? []).filter(part => part.seq > through);
            replyTail.set(requestId, newer);
            upsertMessage({
                id: `stream:${requestId}`, requestId, threadId, role: 'assistant', streaming: true,
                content: text + newer.map(part => part.delta).join(''), createdAt: timestamp,
            });
        }
        for (const turn of detail.turns) {
            // An older computer may leave it out.
            const seq = (turn.lastConfirmedSeq as number | undefined) ?? through;
            if (seq < (turnSeq.get(turn.requestId) ?? 0)) continue;
            if (turn.plan) applyPlan(turn.requestId, seq, turn.plan);
            turnSeq.set(turn.requestId, seq);
            state.turns[turn.requestId] = {
                threadId, requestId: turn.requestId, state: turn.state,
                reason: turn.errorMessage ?? (turn.errorCode && safeErrors[turn.errorCode]), code: turn.errorCode,
            };
            returnRefused(turn.requestId);
        }
        if (!activeTurn(threadId)) state.progress[threadId] = undefined;
        if (through >= (approvalSeq.get(threadId) ?? 0)) {
            state.approvals = [...state.approvals.filter(a => a.threadId !== threadId), ...detail.approvals];
        }
        applyQueue(threadId, detail);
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
        else {
            // A message sent into a running reply comes before that reply, here as in the saved history.
            const reply = message.role === 'user' && !message.requestId ? list.findIndex(m => m.streaming) : -1;
            list.splice(reply < 0 ? list.length : reply, 0, message);
        }
        state.messages[message.threadId] = list;
    }

    /** The agent turned this message down unread, so its words go back where they were written. */
    function returnRefused(requestId: string) {
        const sent = sentDrafts.get(requestId);
        const turn = state.turns[requestId];
        if (!sent || !turn || ['stored', 'dispatched', 'uncertain'].includes(turn.state)) return;
        sentDrafts.delete(requestId);
        if (turn.state !== 'failed' || !['text_command_blocked', 'session_resume_failed'].includes(turn.code ?? '')) return;
        returnDraft(sent.threadId, renewPreviews(sent.draft), true);
    }

    // The composer releases its object URLs once a send leaves the editor.
    function renewPreviews(draft: AgentDraft): AgentDraft {
        const attachments = (draft.attachments as { file: File }[])
            .map(attachment => ({ ...attachment, url: makePreviewUrl(attachment.file) }));
        return { ...draft, attachments };
    }

    function setTurn(threadId: string, requestId: string, turnState: TurnState, reason?: string, seq?: number, code?: string) {
        if (seq !== undefined) {
            if (seq < (turnSeq.get(requestId) ?? 0)) return;
            turnSeq.set(requestId, seq);
        }
        state.turns[requestId] = {
            requestId, threadId, state: turnState,
            reason: isSafeErrorCode(reason) ? safeErrors[reason] : reason,
            code: isSafeErrorCode(code) ? code : undefined,
        };
        returnRefused(requestId);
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
        if (!isAgentEvent(value) || state.readingLocked) return;
        const event: AgentEvent = value;
        if (seenEvents.has(event.eventId) || (event.seq > 0 && event.seq <= lastSeq)) return;
        seenEvents.add(event.eventId);
        if (seenEvents.size > 4000) seenEvents.delete(seenEvents.values().next().value!);
        lastSeq = Math.max(lastSeq, event.seq);
        const { threadId, requestId } = event;
        knownAgentThreadIds.add(threadId);
        if (removed.has(threadId)) return;
        if ((!state.threads.some(t => t.id === threadId) && !state.pastThreads.some(t => t.id === threadId)) ||
            (event.type === 'connection.status' && !state.bindings.some(b => b.id === event.bindingId)))
            scheduleRefresh();
        // A snapshot may contain a completion before its queued SSE deltas.
        if (event.seq > 0 && event.seq <= (historyThrough.get(threadId) ?? 0) &&
            ['message.delta', 'message.complete', 'reasoning.delta', 'turn.state', 'approval.request', 'question.prompt', 'approval.resolved'].includes(event.type)) return;
        if (['approval.request', 'question.prompt', 'approval.resolved'].includes(event.type))
            approvalSeq.set(threadId, event.seq);
        switch (event.type) {
            case 'message.delta': {
                const id = `stream:${requestId ?? threadId}`;
                // Keep the array and row identity stable across deltas. A completed
                // reply replaces this row, so late deltas still hit the replay guard.
                const rows = state.messages[threadId];
                const tail = rows?.at(-1);
                const existing = tail?.id === id ? tail : rows?.find(m => m.id === id);
                if (requestId) {
                    const parts = replyTail.get(requestId) ?? [];
                    parts.push({ seq: event.seq, delta: event.delta });
                    replyTail.set(requestId, parts);
                }
                if (existing) {
                    existing.content += event.delta;
                    break;
                }
                if (requestId && rows?.some(m => m.requestId === requestId &&
                    m.role === 'assistant')) break;
                upsertMessage({
                    id,
                    threadId,
                    requestId,
                    role: 'assistant',
                    content: event.delta,
                    createdAt: event.timestamp,
                    streaming: true,
                });
                break;
            }
            case 'reasoning.delta': {
                if (!requestId) break;
                state.reasoning[requestId] = (state.reasoning[requestId] ?? '') + event.delta;
                const tail = reasoningTail.get(requestId);
                if (tail) tail.push({ seq: event.seq, delta: event.delta });
                else reasoningTail.set(requestId, [{ seq: event.seq, delta: event.delta }]);
                break;
            }
            case 'message.complete': {
                if (requestId && event.role === 'assistant') replyTail.delete(requestId);
                upsertMessage(
                    { ...toMessage(event, threadId), streaming: false },
                    (m) =>
                        m.role === event.role &&
                        !!requestId &&
                        m.requestId === requestId &&
                        (m.id === `stream:${requestId}` || m.id === `local:${requestId}`)
                );
                if (state.queue[threadId]) showQueue(threadId, state.queue[threadId]!);
                const thread = state.threads.find((t) => t.id === threadId);
                if (thread) {
                    thread.updatedAt = Math.max(thread.updatedAt, event.timestamp);
                    if (event.seq > 0) lastMessageSeq.set(threadId, event.seq);
                }
                if (thread && event.role === 'assistant' && !event.incomplete && !thread.muted) {
                    if (reading(threadId)) void markRead(threadId);
                    else if (event.seq > (snapshotSeq ?? 0)) thread.unreadCount += 1;
                }
                break;
            }
            case 'progress.update':
                state.progress[threadId] = event.active ? event.statusText : undefined;
                break;
            case 'session.info': {
                if (event.workingDirectory && event.folderPreference !== 'unchanged' && event.seq > (snapshotSeq ?? 0)) {
                    const binding = bindingFor(threadId);
                    if (binding) binding.lastFolder = event.folderPreference === 'forget' || event.workingDirectory.isDefaultSafeDir
                        ? undefined : event.workingDirectory;
                }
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
                if (event.reason === 'session_resume_failed') {
                    const thread = state.threads.find(t => t.id === threadId);
                    if (thread) thread.errorCode = event.reason;
                }
                setTurn(threadId, event.requestId, event.state, event.errorMessage ?? event.reason, event.seq, event.reason);
                break;
            case 'connection.status': {
                const binding = state.bindings.find((b) => b.id === event.bindingId);
                if (binding) {
                    // An agent that comes back may offer more, or less, than before.
                    if (event.status === 'connected' && binding.status !== 'connected') scheduleRefresh();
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

    function invalidateReads() {
        historyGeneration++;
        refreshRevision++;
        latestRefresh = undefined;
        paneReads.clear();
        clearTimeout(historyRetry);
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
        refreshing = refreshAgain = false;
    }

    function retryConnection(error?: unknown) {
        invalidateReads();
        unsubscribe?.();
        unsubscribe = null;
        clearTimeout(reconnectTimer);
        // Only a linked device set to lock reading is told this. Asking again would not help.
        if (isLockedOut(error)) return hideUntilUnlocked();
        if (error instanceof AgentRequestError && error.code === 'session_required') {
            state.status = 'unavailable';
            return;
        }
        state.status = 'reconnecting';
        const epoch = scopeEpoch;
        const delays = options.retryDelays;
        reconnectTimer = setTimeout(() => {
            if (current(epoch)) void connect();
        }, delays ? delays[Math.min(failures, delays.length - 1)] : Math.min(15_000, 1000 * 2 ** failures));
        failures++;
    }

    /** Hiding chats when the unlocked time runs out also drops the read a connection attempt was waiting for. */
    function keepLooking() {
        if ((state.status === 'reconnecting' || state.status === 'connecting') && !reconnectTimer) retryConnection();
    }

    /** Everything read from the computer leaves the screen. Drafts and the held message stay. */
    function hideUntilUnlocked(status: AgentSessionState['status'] = 'unavailable') {
        for (const finish of pendingStops.values()) finish();
        const { held, heldError } = state;
        invalidateReads();
        loadedUpdatedAt.clear();
        historyThrough.clear();
        lastMessageSeq.clear();
        turnSeq.clear();
        approvalSeq.clear();
        replyTail.clear();
        reasoningTail.clear();
        seenEvents.clear();
        queueSeen.clear();
        lastSeq = 0;
        snapshotSeq = undefined;
        Object.assign(state, emptyState(status), { readingLocked: true, held, heldError });
    }

    /** Refused because nothing has unlocked this device, or nothing to unlock it with is chosen yet. */
    const isLockedOut = (error: unknown) => error instanceof AgentRequestError &&
        (error.code === 'locked' || error.code === 'setup_required');

    function noteLocked(error: unknown) {
        if (isLockedOut(error)) for (const listener of lockedListeners) listener();
    }

    // A connect that overlaps a manual refresh must still subscribe after the newest snapshot.
    function refresh(): Promise<boolean> {
        clearTimeout(historyRetry);
        latestRefresh = refreshState(++refreshRevision);
        return latestRefresh;
    }

    async function refreshState(revision: number): Promise<boolean> {
        if (!transport) return false;
        const generation = historyGeneration;
        const superseded = () => generation === historyGeneration && latestRefresh ? latestRefresh : false;
        try {
            const before = state.threads;
            const snapshot = await transport.request<ConnectorState>('GET', connectorApi.state());
            if (revision !== refreshRevision) return superseded();
            // A restarted connector can now include the 3D appearance with
            // an unchanged portrait. Keep sharing the read on ordinary refreshes.
            if (state.status !== 'ready') {
                for (const key of artwork.keys()) if (key.endsWith('/portrait')) artwork.delete(key);
                state.decisionErrors = {};
            }
            applySnapshot(snapshot, before);
            // Restored panes register their thread when its metadata first appears.
            if (state.status !== 'ready') await nextTick();
            if (revision !== refreshRevision) return superseded();
            // Ordinary unread briefings already have their title and count in the snapshot.
            const wanted = new Set([...panes.values()].map(pane => pane.threadId));
            for (const item of snapshot.needsYou) {
                if (item.threadId && item.kind !== 'unread_briefing') wanted.add(item.threadId);
            }
            for (const turn of Object.values(state.turns)) {
                if (['stored', 'dispatched', 'agent_accepted', 'uncertain'].includes(turn.state)) wanted.add(turn.threadId);
            }
            const ids = [...wanted];
            // Catch up cached chats already answered and read on another device.
            for (const t of state.threads) {
                const loaded = loadedUpdatedAt.get(t.id);
                if (!wanted.has(t.id) && loaded !== undefined && loaded < t.updatedAt) ids.push(t.id);
            }
            await reconcileHistory(ids, revision);
            if (revision !== refreshRevision) return superseded();
            return true;
        } catch (error) {
            if (revision !== refreshRevision) return superseded();
            retryConnection(error);
            return false;
        }
    }

    // A new event stream cannot replay replies before its snapshot cursor. Retry failed
    // histories in bounded batches without reconnecting or blocking healthy threads.
    async function reconcileHistory(ids: string[], revision: number, delay = 1000) {
        const failed: string[] = [];
        const loaded: string[] = [];
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(6, ids.length) }, async () => {
            while (next < ids.length) {
                if (revision !== refreshRevision) return;
                const id = ids[next++]!;
                if (!bindingFor(id)) continue;
                const result = await loadMessages(id, revision);
                if (result === undefined) failed.push(id);
                else if (result) loaded.push(id);
            }
        }));
        if (revision !== refreshRevision) return;
        state.status = 'ready';
        for (const id of loaded) if (state.threads.find(t => t.id === id)?.unreadCount) void markRead(id);
        if (failed.length) {
            historyRetry = setTimeout(() => {
                void reconcileHistory(failed, revision, Math.min(15_000, delay * 2));
            }, delay);
        }
    }

    /** Frees attachment previews here, so no composer has to stay subscribed. */
    function releaseDraft(draft?: AgentDraft) {
        for (const file of (draft?.attachments ?? []) as { url?: string }[]) {
            if (file.url?.startsWith('blob:')) URL.revokeObjectURL(file.url);
        }
    }

    function setDraft(threadId: string, draft: AgentDraft | null) {
        if (removed.has(threadId)) return releaseDraft(draft ?? undefined);
        if (draft && (draft.text || draft.attachments.length || draft.largeTexts.length)) drafts.set(threadId, draft);
        else drafts.delete(threadId);
    }

    /** Gives a message back to a chat whose composer has closed. An open one adds it to what is there. */
    function returnDraft(threadId: string, draft: AgentDraft, first: boolean) {
        const saved = drafts.get(threadId);
        setDraft(threadId, !saved ? draft : first ? joinDrafts(draft, saved) : joinDrafts(saved, draft));
        returnedDraft.value = { threadId, draft, first };
    }

    function forgetThread(threadId: string) {
        if (removed.has(threadId)) return;
        removed.add(threadId);
        state.threads = state.threads.filter(t => t.id !== threadId);
        state.pastThreads = state.pastThreads.filter(t => t.id !== threadId);
        const requests = new Set((state.messages[threadId] ?? []).flatMap(m => m.requestId ?? []));
        for (const turn of Object.values(state.turns)) if (turn.threadId === threadId) requests.add(turn.requestId);
        for (const requestId of requests) {
            pendingStops.get(requestId)?.();
            for (const map of [state.turns, state.plans, state.activityByRequest, state.reasoning]) delete map[requestId];
            turnSeq.delete(requestId);
            reasoningTail.delete(requestId);
            replyTail.delete(requestId);
        }
        releaseDraft(drafts.get(threadId));
        drafts.delete(threadId);
        if (state.held?.threadId === threadId) {
            if (heldInput?.box) void heldInput.box.remove(state.held.id, state.held.sending || heldInput.attempted).catch(() => {});
            releaseDraft(heldInput?.draft);
            heldInput = undefined;
            state.held = null;
        }
        releaseQueued(threadId);
        outgoing.delete(threadId);
        sending.delete(threadId);
        for (const [id, sent] of sentDrafts) if (sent.threadId === threadId) sentDrafts.delete(id);
        queueSeen.delete(threadId);
        for (const map of [state.messages, state.queue, state.progress, state.modelCatalogs, state.modelBusy]) delete map[threadId];
        historyThrough.delete(threadId);
        lastMessageSeq.delete(threadId);
        loadedUpdatedAt.delete(threadId);
        paneReads.delete(threadId);
        approvalSeq.delete(threadId);
        for (const { approvalId } of state.approvals.filter(a => a.threadId === threadId)) {
            delete state.deciding[approvalId];
            delete state.decisionErrors[approvalId];
            delete state.answers[approvalId];
            answerDrafts.delete(approvalId);
        }
        state.approvals = state.approvals.filter(a => a.threadId !== threadId);
        for (const [pane, view] of panes) if (view.threadId === threadId) panes.delete(pane);
        state.activeThreadId = [...panes.values()].at(-1)?.threadId ?? null;
        for (const listener of removalListeners) listener(threadId);
    }

    /** Drop every private byte now. Pending work can no longer apply. */
    function disconnect(reason: 'disabled' | 'logout' | 'scope' | 'user' = 'user') {
        scopeEpoch++;
        clearTimeout(recoveryTimer);
        for (const finish of pendingStops.values()) finish();
        panes.clear();
        invalidateReads();
        artwork.clear();
        exportingBirds.clear();
        clearTimeout(reconnectTimer);
        failures = 0;
        connecting = false;
        releaseDraft(heldInput?.draft);
        heldInput = undefined;
        transport?.clear?.(reason === 'logout');
        if (reason === 'disabled') authorizationGeneration++;
        unsubscribe?.();
        unsubscribe = null;
        signInAttempt?.abort();
        signInAttempt = undefined;
        for (const draft of drafts.values()) releaseDraft(draft);
        drafts.clear();
        starting.clear();
        releaseQueued();
        sentDrafts.clear();
        readingSettings.clear();
        loadedUpdatedAt.clear();
        queueSeen.clear();
        outgoing.clear();
        changing.clear();
        answerDrafts.clear();
        reasoningTail.clear();
        replyTail.clear();
        removed.clear();
        seenEvents.clear();
        sending.clear();
        historyThrough.clear();
        lastMessageSeq.clear();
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
        reconnectTimer = undefined;
        const epoch = scopeEpoch;
        connecting = true;
        if (state.status !== 'reconnecting') state.status = 'connecting';
        try {
            if (launchNonce) await transport.exchange(launchNonce);
            if (!current(epoch)) return false;
            const loaded = await refresh();
            if (!current(epoch)) return false;
            if (!loaded) {
                keepLooking();
                return false;
            }
            unsubscribe?.();
            unsubscribe = transport.subscribe({
                event: (value) => current(epoch) && applyEvent(value),
                refresh: () => current(epoch) && scheduleRefresh(),
                deleted: (threadId) => current(epoch) && forgetThread(threadId),
                changed: (what) => { if (current(epoch)) for (const listener of hostListeners) listener(what); },
                lost: (error) => current(epoch) && retryConnection(error),
                restored: () => { if (current(epoch)) failures = 0; },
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

    /** One mutation with scope checks and plain failure text. `explain` names codes whose own text says more. */
    async function mutate<T>(
        method: AgentRequestMethod,
        path: string,
        body: unknown,
        failure: string,
        { explain = [], signal }: { explain?: SafeErrorCode[]; signal?: AbortSignal } = {}
    ): Promise<AgentActionResult<{ value: T }>> {
        if (!transport || (state.status !== 'ready' && state.status !== 'reconnecting')) {
            return { ok: false, error: 'The connector on this computer isn’t reachable.' };
        }
        const epoch = scopeEpoch;
        try {
            const value = await transport.request<T>(method, path, body, signal);
            if (!current(epoch)) return { ok: false, error: '' };
            return { ok: true, value };
        } catch (error) {
            if (!current(epoch) || signal?.aborted) return { ok: false, error: '' };
            noteLocked(error);
            const { code, status = null, message = '' } = error instanceof AgentRequestError ? error : {};
            if (isSafeErrorCode(code)) return { ok: false, error: explain.includes(code) ? safeErrors[code] : failure, code, status };
            // These already say what to do, and on which computer.
            if (isLinkErrorCode(code)) return { ok: false, error: message, code, status };
            return { ok: false, error: failure, code: undefined, status };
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
        const sent = sentDrafts.get(localId);
        if (sent) {
            sentDrafts.delete(localId);
            sentDrafts.set(requestId, { threadId, draft: sent.draft });
            returnRefused(requestId);
        }
        pendingStops.get(localId)?.(requestId);
    }

    async function openApp(binding: AgentBinding): Promise<AgentActionResult> {
        const failure = 'Couldn’t open the app on your Mac.';
        if (!binding.canOpenApp || binding.status !== 'connected' || state.status !== 'ready')
            return { ok: false, error: failure };
        const result = await mutate<{ opened: boolean } | null>(
            'POST', connectorApi.openApp(binding.id), authority(binding), failure,
            { explain: ['open_app_unavailable', 'open_app_failed', 'rate_limited'] },
        );
        if (!result.ok) return result;
        return result.value?.opened === true ? { ok: true } : { ok: false, error: failure };
    }

    async function sessionModels(
        threadId: string,
        change?: { modelId: string } | { effortId: string } | { permissionId: string; confirmed: true },
    ): Promise<AgentActionResult> {
        const binding = bindingFor(threadId);
        // Reading them from a channel agent opens nothing there, so the owner can keep sending.
        const background = !change && binding?.protocol === 'channel';
        if (!binding || !supportsAgentSettings(binding) || binding.status !== 'connected' ||
            state.modelBusy[threadId] || readingSettings.has(threadId) ||
            (!background && (activeTurn(threadId) || sending.has(threadId)))) {
            return { ok: false, error: '' };
        }
        const epoch = scopeEpoch;
        if (background) readingSettings.add(threadId);
        else state.modelBusy[threadId] = true;
        try {
            const before = state.modelCatalogs[threadId]?.commands;
            const failure = !change ? 'Couldn’t load agent settings.'
                : 'permissionId' in change ? 'The agent didn’t confirm the permission change. Check the current mode.'
                : 'effortId' in change ? 'Couldn’t change reasoning effort.' : 'Couldn’t switch models. Check the agent’s available models.';
            const path = change && 'permissionId' in change ? connectorApi.permission(threadId) : connectorApi.models(threadId);
            const result = await mutate<AgentModelCatalog>('POST', path, {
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
            if (current(epoch)) {
                if (background) readingSettings.delete(threadId);
                else delete state.modelBusy[threadId];
            }
        }
    }

    function messageProblem(binding: AgentBinding, text: string, files: File[]): string | undefined {
        const check = checkAgentAttachments(binding.capabilities, files, agentName(binding));
        if (!check.ok) return check.message;
        if (!text && !files.length) return 'Write a message first.';
        return text.length > 64_000 ? 'Keep the message and attached text under 64,000 characters.' : undefined;
    }

    function releaseQueued(threadId?: string, keep: AgentQueuedMessage[] = []) {
        for (const [id, kept] of queuedDrafts) {
            if ((threadId && kept.threadId !== threadId) || keep.some(item => item.id === id)) continue;
            releaseDraft(kept.draft);
            queuedDrafts.delete(id);
        }
    }

    function showQueue(threadId: string, items: AgentQueuedMessage[]) {
        // Its message may arrive before the queue is read again.
        const kept = items.filter(item => !state.messages[threadId]?.some(m => m.id === item.id));
        const leaving = outgoing.get(threadId);
        if (leaving && !kept.some(item => item.id === leaving.id)) kept.push(leaving);
        if (kept.length) state.queue[threadId] = kept;
        else delete state.queue[threadId];
        releaseQueued(threadId, kept);
    }

    /** The connector owns the queue. A read that started before a newer one is ignored. */
    function applyQueue(threadId: string, { queue, queueRevision = 0 }: QueueReply) {
        if (!queue || removed.has(threadId) || queueRevision < (queueSeen.get(threadId) ?? 0)) return;
        queueSeen.set(threadId, queueRevision);
        showQueue(threadId, queue);
    }

    /** Errors worth more than "try again". */
    const sendProblems: SafeErrorCode[] = ['agent_offline', 'agent_paused', 'host_paused', 'needs_auth', 'queue_full',
        'result_unconfirmed', 'session_resume_failed', 'stale_authority', 'text_command_blocked'];

    /** Sending on is the owner's decision to continue after an unknown result. It repeats nothing. */
    async function continueAfterUncertain(threadId: string): Promise<string | undefined> {
        if (activeTurn(threadId)?.state !== 'uncertain') return undefined;
        const result = await settleTurn(threadId, 'acknowledge');
        return !result.ok && activeTurn(threadId)?.state === 'uncertain' ? result.error || safeErrors.result_unconfirmed : undefined;
    }

    /** Include the attachment read in the lock so two taps cannot both recover the same edit. */
    async function changeQueued<T extends AgentActionResult>(threadId: string, id: string, run: (binding: AgentBinding) => Promise<T>) {
        const binding = bindingFor(threadId);
        if (!binding || changing.has(id)) return { ok: false as const, error: '' };
        changing.add(id);
        try {
            return await run(binding);
        } finally {
            changing.delete(id);
        }
    }

    async function changeQueuedOnce(binding: AgentBinding, method: 'POST' | 'DELETE', threadId: string, id: string, failure: string) {
        const blocked = method === 'POST' && await continueAfterUncertain(threadId);
        if (blocked) return { ok: false as const, error: blocked };
        const result = await mutate<QueueReply & { message?: QueuedContent }>(
            method, method === 'POST' ? connectorApi.sendQueued(threadId, id) : connectorApi.queued(threadId, id), authority(binding), failure,
            { explain: sendProblems });
        if (result.ok) {
            applyQueue(threadId, result.value);
            return result;
        }
        const reconciled = await loadMessages(threadId);
        // Another tab, or the end of the reply, got there first. The chat already shows how it went.
        return { ...result, error: result.status === 404 ? '' : result.error, reconciled: reconciled === true };
    }

    /** The owner's choice for a held message. While the agent is working, it goes next. */
    const sendQueued = (threadId: string, id: string): Promise<AgentActionResult> =>
        changeQueued(threadId, id, binding => changeQueuedOnce(binding, 'POST', threadId, id, 'Couldn’t send that message. Try again.'));

    async function editQueued(threadId: string, item: AgentQueuedMessage, text?: string): Promise<AgentActionResult> {
        const { id, editId } = item;
        return changeQueued(threadId, id, async binding => {
            if (state.status !== 'ready') return { ok: false, error: '' };
            const epoch = scopeEpoch;
            const edit = !editId ? { phase: 'begin', original: item.text }
                : text === undefined ? { phase: 'cancel', editId } : { phase: 'save', editId, text: text.trim() };
            const result = await mutate<QueueReply>('POST', connectorApi.editQueued(threadId, id),
                { ...authority(binding), ...edit }, 'Couldn’t edit that message. Try again.', { explain: sendProblems });
            if (!current(epoch) || removed.has(threadId)) return { ok: false, error: '' };
            if (result.ok) {
                applyQueue(threadId, result.value);
                return { ok: true };
            }
            const refreshed = await loadMessages(threadId);
            if (!current(epoch) || removed.has(threadId)) return { ok: false, error: '' };
            const row = state.queue[threadId]?.find(entry => entry.id === id);
            if (result.status === 404 && refreshed) {
                return { ok: false, error: row ? 'Update OR3 on your computer to edit queued messages.' : 'That message has already left the queue.' };
            }
            if (result.status === 409) return { ok: false, error: 'That message changed. Check the queue.' };
            return result;
        });
    }

    /** Take a queued message back, retaining the files for Undo. */
    const takeQueued = (threadId: string, id: string, purpose: 'edit' | 'remove' = 'edit') =>
        changeQueued(threadId, id, binding => takeQueuedOnce(binding, threadId, id, purpose));

    async function takeQueuedOnce(
        binding: AgentBinding,
        threadId: string,
        id: string,
        purpose: 'edit' | 'remove',
    ): Promise<AgentActionResult<{ draft?: AgentDraft; text: string; files: File[]; unconfirmed?: boolean; restore?: () => Promise<boolean> }>> {
        const failure = purpose === 'remove' ? 'Couldn’t remove that message. Try again.' : 'Couldn’t open that message. Try again.';
        if (state.status !== 'ready') return { ok: false, error: failure };
        const epoch = scopeEpoch;
        // Taken first: a refresh must not free previews that are about to be shown again.
        const kept = queuedDrafts.get(id);
        const rows = state.queue[threadId] ?? [];
        const index = rows.findIndex(entry => entry.id === id);
        const item = rows[index];
        if (!item || item.editId) return { ok: false, error: '' };
        const before = rows[index + 1]?.id;
        // Edits made here or on another device supersede the originally expanded text.
        const draftFor = (text: string) => kept && kept.text !== text
            ? { ...kept.draft, text, largeTexts: [] } : kept?.draft;
        queuedDrafts.delete(id);
        // Taking it out removes the only copy of its files, and that answer could get lost. So they are read first.
        let files: File[] = [];
        if (!kept && item.fileNames.length) {
            try {
                const { message } = await transport!.request<{ message: QueuedContent }>('GET', connectorApi.queued(threadId, id));
                files = message.attachments.map(toFile);
            } catch (error) {
                noteLocked(error);
                if (!current(epoch)) return { ok: false, error: '' };
                await loadMessages(threadId);
                return { ok: false, error: error instanceof AgentRequestError && error.status === 404 ? '' : 'Couldn’t open that message. Try again.' };
            }
        }
        if (!current(epoch) || removed.has(threadId)) {
            releaseDraft(kept?.draft);
            return { ok: false, error: '' };
        }
        const result = await changeQueuedOnce(binding, 'DELETE', threadId, id, failure);
        if (!current(epoch) || removed.has(threadId)) {
            releaseDraft(kept?.draft);
            return { ok: false, error: '' };
        }
        if (!result.ok || !result.value.message) {
            // A failed refresh can leave a stale queue row after the only server copy was removed.
            const lost = !result.ok && 'status' in result && result.error && (result.status === null || (result.status ?? 0) >= 500);
            const sent = state.messages[threadId]?.some(m => m.id === id);
            const queued = state.queue[threadId]?.some(entry => entry.id === id);
            const reconciled = 'reconciled' in result && result.reconciled;
            if (purpose === 'edit' && lost && !sent && (!reconciled || !queued))
                return { ok: true, draft: draftFor(item.text), text: item.text, files, unconfirmed: !reconciled };
            if (kept && queued) queuedDrafts.set(id, kept);
            else releaseDraft(kept?.draft);
            return result.ok ? { ok: false, error: '' } : result;
        }
        const { text, attachments } = result.value.message;
        return {
            ok: true, draft: draftFor(text), text,
            async restore() {
                const binding = bindingFor(threadId);
                if (!current(epoch) || !binding || removed.has(threadId)) return true;
                const restored = await mutate<QueueReply>('POST', connectorApi.restoreQueued(threadId, id), {
                    ...authority(binding), idempotencyKey: id, text, attachments, before, unsure: item.state === 'unsure',
                }, 'Couldn’t restore the queue.');
                if (!current(epoch)) return true;
                if (restored.ok) applyQueue(threadId, restored.value);
                else await loadMessages(threadId);
                return !current(epoch) || state.queue[threadId]?.some(row => row.id === id) === true ||
                    state.messages[threadId]?.some(row => row.id === id) === true;
            },
            files: kept ? [] : attachments.map(toFile),
        };
    }

    function showLocalMessage(threadId: string, requestId: string, text: string, attachmentNames?: string[]) {
        upsertMessage({
            id: `local:${requestId}`, threadId, requestId, role: 'user',
            content: text, attachmentNames, createdAt: now(),
        });
    }

    /** Queue by default. Only an explicit steer may join the running turn. */
    async function sendWhileWorking(
        threadId: string,
        input: { text: string; files?: File[]; draft: AgentDraft; steer?: boolean },
        id = createId(),
        stillAllowed?: () => boolean
    ): Promise<AgentSendResult> {
        const binding = bindingFor(threadId);
        const turn = activeTurn(threadId);
        if (!transport || !binding || !turn || turn.state === 'uncertain') return sendMessage(threadId, input, id, stillAllowed);
        const text = input.text.trim();
        const files = input.files ?? [];
        const error = messageProblem(binding, text, files);
        if (error) return { outcome: 'rejected', error };
        if (sending.has(threadId)) return { outcome: 'rejected', error: 'Still sending your last message.' };
        const epoch = scopeEpoch;
        const gone = () => !current(epoch) || removed.has(threadId);
        /** Where the message is now, whatever became of the answer. */
        const found = (): AgentSendResult | undefined => {
            if (state.messages[threadId]?.some(m => m.id === id)) return { outcome: 'accepted', requestId: id };
            if (!state.queue[threadId]?.some(item => item.id === id)) return undefined;
            queuedDrafts.set(id, { threadId, text, draft: input.draft });
            return { outcome: 'queued', requestId: id };
        };
        /** From here on the connector, or the caller, knows where it is. */
        const landed = () => {
            outgoing.delete(threadId);
            showQueue(threadId, (state.queue[threadId] ?? []).filter(item => item.id !== id || item.state !== 'sending'));
        };
        sending.add(threadId);
        outgoing.set(threadId, { id, text, fileNames: files.map(file => file.name), state: 'sending' });
        showQueue(threadId, state.queue[threadId] ?? []);
        try {
            const attachments = files.length ? await Promise.all(files.map(encodeAttachment)) : undefined;
            if (gone()) return { outcome: 'stale' };
            if (stillAllowed && !stillAllowed()) {
                landed();
                return { outcome: 'rejected', error: 'Review your queued message before sending it.' };
            }
            const result = await transport.request<QueueReply & { outcome: 'sent' | 'queued'; message?: MessageEvent }>(
                'POST', connectorApi.queue(threadId), { text, attachments, steer: input.steer, idempotencyKey: id, ...authority(binding) });
            if (gone()) return { outcome: 'stale' };
            landed();
            if (result.message) upsertMessage(toMessage(result.message, threadId));
            applyQueue(threadId, result);
            return found() ?? { outcome: 'accepted', requestId: id };
        } catch (failure) {
            if (gone()) return { outcome: 'stale' };
            landed();
            noteLocked(failure);
            if (!(failure instanceof AgentRequestError))
                return { outcome: 'rejected', error: 'Couldn’t read an attachment. Remove it and try again.' };
            const refused = `${agentName(binding)} didn’t accept that message. Your draft is kept.`;
            if (failure.status !== null && failure.status < 500) return { outcome: 'rejected', error: explained(failure) ?? refused };
            // A queued follow-up can start a turn before the response reaches this tab.
            // Resolve its original key even if loading the full transcript is unavailable.
            const known = found();
            if (known) return known;
            const receipt = await transport.request<SendOutcome | null>('GET', connectorApi.sendOutcome(threadId, id))
                .catch(() => undefined);
            if (gone() || state.readingLocked) return { outcome: 'stale' };
            if (receipt?.outcome === 'queued') {
                applyQueue(threadId, receipt);
                return found() ?? { outcome: 'accepted', requestId: id };
            }
            if (receipt?.outcome === 'sent' && (receipt.turn || receipt.message)) {
                if (receipt.message) upsertMessage(toMessage(receipt.message, threadId));
                if (receipt.turn) {
                    const turn = receipt.turn;
                    // The queue row is gone. Keep the text visible until the journal catches up.
                    if (!receipt.message && !state.messages[threadId]?.some(m =>
                        m.role === 'user' && (m.id === id || m.requestId === turn.requestId)
                    )) showLocalMessage(threadId, turn.requestId, text, files.map(file => file.name));
                    setTurn(threadId, turn.requestId, turn.state, turn.errorMessage ?? turn.errorCode, turn.lastConfirmedSeq, turn.errorCode);
                    void loadMessages(threadId);
                }
                return { outcome: 'accepted', requestId: receipt.turn?.requestId ?? id };
            }
            // Older connectors have only history. Check it before returning the draft.
            const checked = await loadMessages(threadId);
            if (gone()) return { outcome: 'stale' };
            return found() ?? { outcome: 'rejected', error: checked ? refused
                : `Lost contact with ${binding.hostName}. Your draft is kept; check the chat before sending it again.` };
        } finally {
            if (current(epoch)) sending.delete(threadId);
        }
    }

    const explained = ({ code, message }: AgentRequestError) => {
        if (isSafeErrorCode(code) && sendProblems.includes(code))
            return safeErrors[code] + (code === 'text_command_blocked' ? '' : ' Your draft is kept.');
        return !isSafeErrorCode(code) && isLinkErrorCode(code) ? message + ' Your draft is kept.' : undefined;
    };

    async function sendMessage(
        threadId: string,
        input: { text: string; files?: File[]; draft?: AgentDraft },
        localId = createId(),
        stillAllowed?: () => boolean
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
        const text = input.text.trim();
        const problem = messageProblem(binding, text, files);
        if (problem) return { outcome: 'rejected', error: problem };
        if (state.modelBusy[threadId]) return { outcome: 'rejected', error: 'Wait for the agent to finish updating this chat.' };
        if (sending.has(threadId)) return { outcome: 'rejected', error: 'Still sending your last message.' };
        sending.add(threadId);
        const epoch = scopeEpoch;
        const gone = () => !current(epoch) || removed.has(threadId);
        let attachments: Awaited<ReturnType<typeof encodeAttachment>>[] | undefined;
        if (files.length) {
            try {
                attachments = await Promise.all(files.map(encodeAttachment));
            } catch {
                if (gone()) return { outcome: 'stale' };
                sending.delete(threadId);
                return { outcome: 'rejected', error: 'Couldn’t read an attachment. Remove it and try again.' };
            }
            if (gone()) return { outcome: 'stale' };
        }
        if (stillAllowed && !stillAllowed()) {
            sending.delete(threadId);
            return { outcome: 'rejected', error: 'Review your queued message before sending it.' };
        }
        if (activeTurn(threadId)?.state === 'uncertain') {
            const blocked = await continueAfterUncertain(threadId);
            if (gone()) return { outcome: 'stale' };
            if (blocked) {
                sending.delete(threadId);
                return { outcome: 'rejected', error: blocked };
            }
        }
        showLocalMessage(threadId, localId, text, attachments?.map(file => file.name));
        setTurn(threadId, localId, 'stored');
        const forgetLocal = () => {
            delete state.turns[localId];
            state.messages[threadId] = (state.messages[threadId] ?? []).filter((m) => m.id !== `local:${localId}`);
        };
        try {
            const response = await transport.request<({ turn?: TurnRecord; outcome?: string; message?: MessageEvent } & QueueReply) | null>('POST', connectorApi.messages(threadId), {
                text,
                attachments,
                idempotencyKey: localId,
                hostGeneration: binding.hostGeneration,
                bindingGeneration: binding.bindingGeneration,
            });
            if (gone() || state.readingLocked) return { outcome: 'stale', requestId: localId };
            if (response?.outcome) {
                // A reply this tab hadn't heard of is running, so the message joined it or its queue.
                forgetLocal();
                if (response.message) upsertMessage(toMessage(response.message, threadId));
                applyQueue(threadId, response);
                if (!state.queue[threadId]?.some(item => item.id === localId)) return { outcome: 'accepted', requestId: localId };
                if (input.draft) queuedDrafts.set(localId, { threadId, text, draft: input.draft });
                return { outcome: 'queued', requestId: localId };
            }
            const requestId = response?.turn?.requestId ?? localId;
            if (requestId !== localId) adoptRequestId(threadId, localId, requestId);
            // Events may already be ahead of this response.
            if (!state.turns[requestId] || state.turns[requestId]!.state === 'stored') {
                setTurn(threadId, requestId, response?.turn?.state ?? 'agent_accepted', response?.turn?.errorMessage ?? response?.turn?.errorCode, response?.turn?.lastConfirmedSeq, response?.turn?.errorCode);
            }
            if (input.draft) {
                sentDrafts.set(requestId, { threadId, draft: input.draft });
                returnRefused(requestId);
            }
            return { outcome: state.turns[requestId]?.state === 'uncertain' ? 'uncertain' : 'accepted', requestId };
        } catch (error) {
            if (gone()) return { outcome: 'stale', requestId: localId };
            noteLocked(error);
            const status = error instanceof AgentRequestError ? error.status : null;
            if (status !== null && status >= 400 && status < 500) {
                forgetLocal();
                return { outcome: 'rejected', error: explained(error as AgentRequestError)
                    ?? `${agentName(binding)} didn’t accept that message. Your draft is kept.` };
            }
            // It may have arrived. Never send it again on our own.
            // A concurrent history read may already have matched this send.
            if (!state.turns[localId]) return { outcome: 'accepted' };
            const draft = input.draft ?? {
                text: input.text, largeTexts: [],
                attachments: files.map(file => ({ file, name: file.name, mime: file.type, status: 'ready' })),
            };
            sentDrafts.set(localId, { threadId, draft, unconfirmed: true });
            setTurn(threadId, localId, 'uncertain');
            return { outcome: 'uncertain', requestId: localId };
        } finally {
            if (current(epoch)) {
                sending.delete(threadId);
                // A lost response or a send routed to the queue may leave only the original key.
                const stop = pendingStops.get(localId);
                if (stop) stop(state.turns[localId] || state.queue[threadId]?.some(item => item.id === localId)
                    ? localId : undefined);
            }
        }
    }

    /** One explicit message per linked device and workspace. Never persist a draft or approval. */
    function holdMessage(threadId: string, input: { text: string; files: File[]; draft: AgentDraft }) {
        const binding = bindingFor(threadId);
        if (state.held || !binding) return false;
        const id = createId();
        const box = options.outbox?.();
        heldInput = { ...input, bindingId: binding.id, ...authority(binding), createdAt: now(), box };
        state.held = { threadId, id, sending: false, saving: !!box };
        state.heldError = null;
        if (box) void saveHeld(box, id, threadId, heldInput);
        return true;
    }

    async function saveHeld(box: LinkedOutbox, id: string, threadId: string, input: NonNullable<typeof heldInput>) {
        const wanted = () => heldInput === input && state.held?.id === id;
        try {
            const { text, bindingId, hostGeneration, bindingGeneration, createdAt } = input;
            const attachments = await Promise.all(input.files.map(encodeAttachment));
            const saved = await box.save({ id, text, threadId, bindingId, hostGeneration, bindingGeneration, createdAt, attachments }, wanted);
            if (!wanted()) return;
            if (!saved) {
                input.box = undefined;
                await cancelHeld('Another message may already be waiting. Check the chat when you reconnect.');
                return;
            }
            state.held!.saved = true;
        } catch {
            // Storage unavailable. Make the shorter lifetime visible, and keep the in-tab option.
            input.box = undefined;
        } finally {
            if (wanted()) {
                state.held!.saving = false;
            }
        }
    }

    /** Called only after the matching device is connected and unlocked. */
    async function restoreHeld(unlocked: () => boolean) {
        if (state.held || !unlocked()) return;
        const box = options.outbox?.();
        if (!box) return;
        const epoch = scopeEpoch;
        const wanted = () => current(epoch) && !state.held && unlocked();
        try {
            const saved = await box.read();
            if (!saved || !wanted()) return;
            const { message, attemptedAt } = saved;
            const { id, threadId, text, createdAt, bindingId, hostGeneration, bindingGeneration } = message;
            const binding = bindingFor(threadId);
            // A reconnect can publish an incomplete list. Never consume a message
            // while the destination is missing or belongs to another binding.
            if (!binding || binding.id !== bindingId) return;
            if (attemptedAt) {
                // Another tab may still be sending it. Never reclaim an attempted send for delivery.
                const wait = attemptedAt + 60_000 - now();
                if (wait > 0) {
                    clearTimeout(recoveryTimer);
                    recoveryTimer = setTimeout(() => { if (wanted()) void restoreHeld(unlocked); }, wait);
                    return;
                }
                // Journal message IDs and connector request IDs can differ from our idempotency key.
                if (!transport) return;
                const result = await transport.request<{ outcome: 'sent' | 'queued' | 'none' }>(
                    'GET', connectorApi.sendOutcome(threadId, id));
                if (!wanted() || !['sent', 'queued', 'none'].includes(result.outcome)) return;
                if (result.outcome !== 'none') {
                    if (await box.remove(id, true) && wanted()) await loadMessages(threadId);
                    return;
                }
            }
            const files = message.attachments.map(toFile);
            const draft = { text, largeTexts: [], attachments: files.map(file => ({
                file, name: file.name, mime: file.type, status: 'ready', url: makePreviewUrl(file),
                kind: file.type === 'application/pdf' ? 'pdf' : /^image|^audio|^video/.exec(file.type)?.[0] ?? 'text',
            })) };
            // Unconfirmed sends stay durable until the user explicitly takes them back.
            heldInput = { text, files, draft, box, bindingId, hostGeneration, bindingGeneration, createdAt, attempted: !!attemptedAt };
            state.held = { threadId, id, sending: false, saved: true,
                error: attemptedAt ? 'Delivery unconfirmed. Check the chat before sending again.' : undefined };
            state.heldError = null;
        } catch { /* An unavailable device store must never cause an automatic send. */ }
    }

    async function cancelHeld(message?: string) {
        const held = state.held;
        const input = heldInput;
        if (!held || held.sending || !input || (held.saving && input.box)) return;
        if (input.box) {
            held.saving = true;
            try {
                const removed = await input.box.remove(held.id, input.attempted, () => heldInput === input && !state.readingLocked);
                if (heldInput !== input) return;
                if (!removed && state.readingLocked) {
                    held.saving = false;
                    return;
                }
                if (!removed) {
                    releaseDraft(input.draft);
                    state.held = null;
                    heldInput = undefined;
                    state.heldError = { threadId: held.threadId, message: 'Another tab handled this message. Check the chat.' };
                    return;
                }
            } catch {
                held.error = 'Couldn’t cancel. Try again.';
                held.saving = false;
                return;
            }
        }
        heldInput = undefined;
        state.held = null;
        returnDraft(held.threadId, input.draft, true);
        if (message) state.heldError = { threadId: held.threadId, message };
    }

    /** At most one tab can move the durable message from waiting to attempted. */
    async function sendHeld(unlocked: () => boolean) {
        const held = state.held;
        const input = heldInput;
        if (!held || held.sending || held.saving || held.error || !input || !unlocked()) return;
        const { threadId, id } = held;
        const turn = activeTurn(threadId);
        const binding = bindingFor(threadId);
        const sameTarget = () => {
            const active = bindingFor(threadId);
            return active?.id === input.bindingId && active.hostGeneration === input.hostGeneration &&
                (active.bindingGeneration === input.bindingGeneration ||
                    (active.restartedFrom === input.bindingGeneration && active.bindingGeneration === input.bindingGeneration + 1));
        };
        if (!binding) return;
        if (!sameTarget() || now() - input.createdAt > 24 * 60 * 60_000 || turn?.state === 'uncertain') {
            if (input.box) {
                held.error = 'Check this message before sending it.';
                return;
            }
            return cancelHeld('Review your queued message before sending it.');
        }
        const { ready, reason } = evaluateAgentSendReadiness({
            linked: state.status === 'ready', binding, hostPaused: state.host?.paused, activeTurn: turn,
        });
        if ((!ready && reason !== 'busy') || sending.has(threadId) || state.modelBusy[threadId]) return;
        held.sending = true;
        const epoch = scopeEpoch;
        if (input.box) {
            try {
                const claimed = await input.box.claim(id, () => heldInput === input && sameTarget() && unlocked());
                if (!current(epoch) || heldInput !== input) return;
                if (!claimed) {
                    if (!unlocked() || !sameTarget()) {
                        held.sending = false;
                        return;
                    }
                    releaseDraft(input.draft);
                    heldInput = undefined;
                    state.held = null;
                    return;
                }
            } catch {
                held.error = 'Couldn’t check the queue. Cancel to edit your message.';
                held.sending = false;
                return;
            }
        }
        const stillAllowed = () => heldInput === input && unlocked() && sameTarget() && activeTurn(threadId)?.state !== 'uncertain';
        const result: AgentSendResult = !stillAllowed()
            ? { outcome: 'rejected', error: 'Review your queued message before sending it.' }
            : turn ? await sendWhileWorking(threadId, input, id, stillAllowed) : await sendMessage(threadId, input, id, stillAllowed);
        if (!current(epoch) || heldInput !== input || state.held?.id !== id) return;
        if (input.box) {
            if (result.outcome === 'accepted' || result.outcome === 'queued') {
                void input.box.remove(id, true).catch(() => {});
            } else if (result.outcome !== 'uncertain') {
                // A lock or disconnect can arrive just after the durable claim.
                // Keep the only copy until its owner explicitly takes it back.
                input.attempted = true;
                held.sending = false;
                held.error = result.error || 'Check this message before sending it.';
                return;
            }
        }
        state.held = null;
        heldInput = undefined;
        if (result.outcome === 'rejected') {
            returnDraft(threadId, input.draft, true);
            state.heldError = { threadId, message: result.error || 'Your message wasn’t sent.' };
        } else if (result.outcome !== 'queued') releaseDraft(input.draft);
    }

    /**
     * 'check' asks what happened. 'acknowledge' accepts not knowing and unlocks
     * the conversation. Neither sends the message again.
     */
    async function settleTurn(
        threadId: string,
        verb: 'check' | 'acknowledge'
    ): Promise<AgentActionResult<{ state: TurnState; restored?: boolean }>> {
        const turn = Object.values(state.turns).find((t) => t.threadId === threadId && t.state === 'uncertain');
        if (!turn || !transport) return { ok: false, error: 'Nothing left to check.' };
        const unreachable = `Still can’t reach ${hostName(bindingFor(threadId)?.id)}. Nothing was sent again.`;
        const epoch = scopeEpoch;
        let requestId = turn.requestId;
        // A lost reply leaves only our own key; find the connector's record of it.
        const sent = sentDrafts.get(requestId);
        if (sent?.unconfirmed) {
            const pending = () => current(epoch) && !state.readingLocked && !removed.has(threadId) && sentDrafts.get(requestId) === sent;
            let outcome: SendOutcome | undefined;
            let detail: ConnectorThreadDetail | undefined;
            try {
                outcome = await transport.request<SendOutcome>('GET', connectorApi.sendOutcome(threadId, requestId));
            } catch (error) {
                if (!(error instanceof AgentRequestError && error.status === 404))
                    return { ok: false, error: pending() ? unreachable : '' };
            }
            if (!pending()) return { ok: false, error: '' };
            // Older connectors only expose history. Match exact keys, never repeated message text.
            if (!outcome?.outcome) {
                try {
                    detail = await transport.request<ConnectorThreadDetail>('GET', connectorApi.messages(threadId));
                } catch {
                    return { ok: false, error: pending() ? unreachable : '' };
                }
                if (!pending()) return { ok: false, error: '' };
                const record = detail.turns.find(t => t.idempotencyKey === requestId || t.requestId === requestId);
                const message = detail.messages.find(m => m.messageId === requestId);
                if (record || message) outcome = { outcome: 'sent', turn: record, message };
                else if (detail.queue?.some(item => item.id === requestId)) outcome = { outcome: 'queued' };
                else outcome = { outcome: 'none' };
            }
            const record = outcome.outcome === 'sent' && outcome.turn;
            if (!record) {
                if (outcome.outcome === 'sent' && !outcome.message) return { ok: false, error: unreachable };
                sentDrafts.delete(requestId);
                delete state.turns[requestId];
                state.messages[threadId] = (state.messages[threadId] ?? []).filter(m => m.id !== `local:${requestId}`);
                if (detail) applyDetail(threadId, detail);
                if (outcome.outcome === 'queued') {
                    if (!detail) applyQueue(threadId, outcome);
                    if (state.queue[threadId]?.some(item => item.id === requestId))
                        queuedDrafts.set(requestId, { threadId, draft: renewPreviews(sent.draft) });
                    return { ok: true, state: 'stored' };
                }
                if (outcome.outcome === 'sent') {
                    if (!detail && outcome.message) upsertMessage(toMessage(outcome.message, threadId));
                    return { ok: true, state: 'completed' };
                }
                returnDraft(threadId, renewPreviews(sent.draft), true);
                return { ok: true, state: 'failed', restored: true };
            }
            if (requestId !== record.requestId) adoptRequestId(threadId, requestId, record.requestId);
            else sent.unconfirmed = false;
            requestId = record.requestId;
            if (detail) applyDetail(threadId, detail);
            else {
                setTurn(threadId, requestId, record.state, record.errorMessage ?? record.errorCode, record.lastConfirmedSeq, record.errorCode);
                await loadMessages(threadId);
                if (!current(epoch) || removed.has(threadId) || state.readingLocked) return { ok: false, error: '' };
            }
            const latest = state.turns[requestId]?.state ?? record.state;
            if (latest !== 'uncertain') return { ok: true, state: latest };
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
        setTurn(threadId, requestId, next, result.value?.turn?.errorMessage ?? result.value?.turn?.errorCode, result.value?.turn?.lastConfirmedSeq, result.value?.turn?.errorCode);
        if (next !== 'uncertain') await loadMessages(threadId);
        return { ok: true, state: next };
    }

    async function cancelTurn(threadId: string): Promise<AgentActionResult> {
        const turn = activeTurn(threadId);
        if (!turn) return { ok: false, error: 'Nothing to stop.' };
        let requestId = turn.requestId;
        if (turn.state === 'stored' && sending.has(threadId) &&
            state.messages[threadId]?.some(m => m.id === `local:${turn.requestId}`)) {
            const localId = turn.requestId;
            if (pendingStops.has(localId)) return { ok: true };
            const epoch = scopeEpoch;
            // Either history or Send can supply the real ID. Check the journal too, so a
            // stalled response doesn't keep the agent running after the user pressed Stop.
            const target = await new Promise<string | undefined>(resolve => {
                const lookup = new AbortController();
                const finish = (id?: string) => {
                    pendingStops.delete(localId);
                    lookup.abort();
                    resolve(id);
                };
                pendingStops.set(localId, finish);
                void transport?.request<{ turn?: TurnRecord; outcome?: string } | null>(
                    'GET', connectorApi.sendOutcome(threadId, localId), undefined, lookup.signal
                ).then(outcome => {
                    if (lookup.signal.aborted) return;
                    if (outcome?.turn) finish(outcome.turn.requestId);
                    else if (outcome?.outcome === 'queued') finish(localId);
                }).catch(() => { /* Send may still be on its way, or the connector predates this lookup. */ });
            });
            if (!target || !current(epoch) || state.readingLocked || removed.has(threadId)) return { ok: false, error: '' };
            requestId = target;
        }
        const result = await mutate<QueueReply | undefined>(
            'POST',
            connectorApi.cancelTurn(threadId, requestId),
            {},
            'Couldn’t ask the agent to stop.',
            { explain: ['agent_still_running'] }
        );
        if (!result.ok) return result;
        if (result.value && !state.readingLocked) applyQueue(threadId, result.value);
        return { ok: true };
    }

    /** Resolves at most once per request; concurrent taps are ignored. */
    async function decide(approvalId: string, optionId: string, answers?: AgentAnswers): Promise<AgentActionResult> {
        const approval = state.approvals.find((a) => a.approvalId === approvalId);
        if (!approval || approval.status !== 'pending') {
            return { ok: false, error: 'This request is no longer waiting.' };
        }
        const binding = state.bindings.find((b) => b.id === approval.bindingId);
        // An answer the agent isn't waiting for is an ordinary message, sent with today's access.
        const authorized = approval.detached && binding ? binding : approval;
        if (
            !approval.detached && ((state.host && approval.hostGeneration !== state.host.hostGeneration) ||
            (binding && approval.bindingGeneration !== binding.bindingGeneration))
        ) {
            approval.status = 'cancelled';
            return { ok: false, error: 'Access changed, so this request was cancelled.' };
        }
        const option = approval.options.find((o) => o.id === optionId);
        if (!option || state.deciding[approvalId]) return { ok: false, error: '' };
        state.deciding[approvalId] = true;
        delete state.decisionErrors[approvalId];
        try {
            const blocked = approval.detached && option.kind === 'answer' && await continueAfterUncertain(approval.threadId);
            if (blocked) {
                state.decisionErrors[approvalId] = blocked;
                return { ok: false, error: blocked };
            }
            const result = await mutate<{ approval?: ApprovalRequest } & QueueReply | null>(
                'POST',
                connectorApi.resolveApproval(approvalId),
                {
                    optionId,
                    action: approval.action,
                    target: approval.target,
                    ...(answers ? { answers } : {}),
                    hostGeneration: authorized.hostGeneration,
                    bindingGeneration: authorized.bindingGeneration,
                },
                approval.detached ? 'Your answer wasn’t sent. Try again.'
                    : `Couldn’t confirm with ${approval.hostName}. Check the result before trying again.`,
                { explain: approval.detached ? ['invalid_answer', ...sendProblems] : ['invalid_answer'] }
            );
            if (!result.ok) {
                if (result.error) state.decisionErrors[approvalId] = result.error;
                return result;
            }
            if (result.value) applyQueue(approval.threadId, result.value);
            approval.status =
                result.value?.approval?.status ??
                (option.kind === 'deny' ? 'denied' : option.kind === 'answer' ? 'answered' : 'allowed_once');
            approval.resolvedAt = result.value?.approval?.resolvedAt ?? approval.resolvedAt ?? now();
            approval.selectedOptionId = optionId;
            if (answers && approval.form && option.kind === 'answer') state.answers[approvalId] = answerSummary(approval.form, answers);
            answerDrafts.delete(approvalId);
            return { ok: true };
        } finally {
            delete state.deciding[approvalId];
        }
    }

    async function searchChats(query: string, signal: AbortSignal) {
        const epoch = scopeEpoch;
        if (!transport || state.status !== 'ready' || !query || query.length > 256) return { results: [], partial: false };
        try {
            const { results, partial = false } = await transport.request<{
                results: { thread?: AgentThread; message?: MessageEvent }[];
                partial?: boolean;
            }>('GET', connectorApi.search(query), undefined, signal);
            return { partial, results: current(epoch) && !signal.aborted ? results.slice(0, 50).flatMap(({ thread, message }) =>
                thread?.id && message?.threadId === thread.id && typeof message.content === 'string' &&
                !removed.has(thread.id) ? [{ thread, message }] : []) : [] };
        } catch {
            return { results: [], partial: false }; // Older connectors may have no search route.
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
        const bytes = decodeBase64(result.dataBase64);
        return bytes.length === file.sizeBytes ? new Blob([bytes], { type: PLAYABLE.test(file.mimeType) ? file.mimeType : 'application/octet-stream' }) : undefined;
    }

    async function loadMessages(threadId: string, revision?: number) {
        if (!transport || (revision === undefined && state.status !== 'ready')) return false;
        const generation = historyGeneration;
        const updatedAt = state.threads.find(t => t.id === threadId)?.updatedAt;
        try {
            // Whatever is already here never changes, so only the rest is fetched.
            const known = state.messages[threadId] ? historyThrough.get(threadId) : undefined;
            const detail = await transport.request<ConnectorThreadDetail>('GET', connectorApi.messages(threadId, known));
            if (generation !== historyGeneration || (revision !== undefined && revision !== refreshRevision) ||
                removed.has(threadId) || state.readingLocked) return false;
            applyDetail(threadId, detail);
            if (updatedAt !== undefined && state.threads.find(t => t.id === threadId)?.updatedAt === updatedAt)
                loadedUpdatedAt.set(threadId, updatedAt);
            return true;
        } catch (error) {
            // Only retry transient failures. Removed chats and locked devices need a new snapshot.
            if (error instanceof AgentRequestError && error.status !== null &&
                error.status < 500 && error.status !== 408 && error.status !== 429) return false;
            return undefined;
        }
    }

    // A click can join a hover read. A post-mutation check must always start a fresh request.
    function readForPane(threadId: string) {
        const pending = paneReads.get(threadId);
        if (pending) return pending;
        const read = loadMessages(threadId).finally(() => {
            if (paneReads.get(threadId) === read) paneReads.delete(threadId);
        });
        paneReads.set(threadId, read);
        return read;
    }

    /** Reads a chat the pointer has reached, so it is there when it opens. It is not marked as read. */
    function preload(threadId: string) {
        if (!state.messages[threadId]) void readForPane(threadId);
    }

    // A read is a point-in-time acknowledgement. A view lease would outlive a hidden tab.
    async function markRead(threadId: string) {
        const thread = state.threads.find((t) => t.id === threadId);
        if (!thread || !reading(threadId)) return;
        thread.unreadCount = 0;
        await mutate('PATCH', connectorApi.thread(threadId), { markRead: true }, '');
    }

    async function openThread(threadId: string | null, pane = defaultPane, focused = () => true) {
        panes.delete(pane);
        if (threadId) panes.set(pane, { threadId, focused });
        state.activeThreadId = [...panes.values()].at(-1)?.threadId ?? null;
        if (!threadId || !state.threads.some((t) => t.id === threadId)) return;
        const revision = refreshRevision;
        const loaded = await readForPane(threadId);
        if (panes.get(pane)?.threadId !== threadId) return;
        // Retry transient failures through the same bounded backoff used after reconnect.
        if (loaded === undefined && revision === refreshRevision) scheduleRefresh();
        if (loaded && state.threads.find(t => t.id === threadId)?.unreadCount) await markRead(threadId);
    }

    function hasActivity(id: string) {
        return !!(state.messages[id]?.length || state.queue[id]?.length || sending.has(id) ||
            state.progress[id] || state.approvals.some(a => a.threadId === id) ||
            Object.values(state.turns).some(turn => turn.threadId === id));
    }

    function reusable(t: AgentThread, binding: AgentBinding) {
        return t.bindingId === binding.id && t.workspaceId === binding.workspaceId && t.ownerId === binding.ownerId &&
            untouchedMetadata(t) && !drafts.has(t.id) && !hasActivity(t.id) &&
            (t.workingDirectory ?? binding.workingDirectory).path === (binding.lastFolder ?? binding.workingDirectory).path;
    }

    const agentReady = () => state.status === 'ready';
    async function startChat(bindingId: string, failure: string): Promise<AgentActionResult<{ threadId: string }>> {
        const epoch = scopeEpoch;
        const binding = state.bindings.find(b => b.id === bindingId);
        const candidate = binding && state.threads.filter(t => reusable(t, binding))
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (candidate && transport && agentReady()) {
            // Confirm even a previously opened chat: another tab may have sent since.
            const detail = await transport.request<Partial<ConnectorThreadDetail>>(
                'GET', connectorApi.messages(candidate.id), undefined, AbortSignal.timeout(5000),
            )
                .catch(() => undefined);
            if (!current(epoch) || !agentReady()) return { ok: false, error: '' };
            const live = state.threads.find(t => t.id === candidate.id);
            const agent = bindingFor(candidate.id);
            if (live && agent && detail?.thread?.id === live.id && reusable(live, agent) && reusable(detail.thread, agent) &&
                detail.messages?.length === 0 && detail.turns?.length === 0 && detail.queue?.length === 0 &&
                detail.approvals?.length === 0 && !detail.partials?.length) return { ok: true, threadId: live.id };
        }
        const result = await mutate<{ thread: AgentThread }>('POST', connectorApi.threads(), { bindingId }, failure);
        if (!result.ok) return result;
        const thread = result.value.thread;
        if (!current(epoch) || thread.bindingId !== bindingId || !rememberThread(thread)) return { ok: false, error: '' };
        return { ok: true, threadId: thread.id };
    }

    function newSession(bindingId: string) {
        const pending = starting.get(bindingId);
        if (pending) return pending;
        const task = startChat(bindingId, 'Couldn’t start a new chat.').finally(() => {
            if (starting.get(bindingId) === task) starting.delete(bindingId);
        });
        starting.set(bindingId, task);
        return task;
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
            if (!current(epoch) || next.bindingId !== binding.id || !rememberThread(next)) return { ok: false, error: '' };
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
        const epoch = scopeEpoch;
        const result = await mutate<{ thread: AgentThread }>(
            'POST',
            connectorApi.freshSession(threadId),
            summaryText?.trim() ? { summaryText: summaryText.trim() } : {},
            'Couldn’t start a fresh conversation.'
        );
        if (!result.ok) return result;
        if (!current(epoch) || !rememberThread(result.value.thread)) return { ok: false, error: '' };
        const next = result.value.thread.id;
        // What the agent never got comes along, for the owner to send.
        const draft = current(epoch) && drafts.get(threadId);
        if (draft) {
            drafts.delete(threadId);
            setDraft(next, draft);
        }
        await refresh();
        return current(epoch) ? { ok: true, threadId: next } : { ok: false, error: '' };
    }

    const authority = (binding: AgentBinding) => ({
        hostGeneration: binding.hostGeneration, bindingGeneration: binding.bindingGeneration,
    });

    /** The connector asks on its own screen; the page never names a path. */
    async function chooseFolder(threadId: string, choice: 'choose' | 'default' | 'remember' | 'forget'): Promise<AgentActionResult> {
        const binding = bindingFor(threadId);
        if (!binding) return { ok: false, error: '' };
        const folder = () => (state.threads.find(t => t.id === threadId)?.workingDirectory ?? binding.workingDirectory).path;
        const before = folder();
        const result = await mutate<{ thread: AgentThread; binding?: AgentBinding }>('POST', connectorApi.folder(threadId),
            { choice: choice === 'choose' ? 'once' : choice, ...authority(binding),
                ...(choice === 'remember' || choice === 'forget' ? { infoSeq: state.threads.find(t => t.id === threadId)?.infoSeq ?? 0 } : {}) },
            'Couldn’t change the folder. Try again.',
            { explain: ['folder_dialog_unavailable', 'folder_refused', 'working_dir_unconfirmed'] });
        if (!result.ok) return result;
        const thread = state.threads.find(t => t.id === threadId);
        const { infoSeq, workingDirectory } = result.value.thread;
        if (thread && (infoSeq ?? 0) >= (thread.infoSeq ?? 0)) {
            Object.assign(thread, { infoSeq, workingDirectory });
            const live = bindingFor(threadId);
            if (live && result.value.binding?.id === live.id) live.lastFolder = result.value.binding.lastFolder;
        }
        // The agent starts again in the new folder, so its choices may differ.
        if (folder() !== before) void sessionModels(threadId);
        return { ok: true };
    }

    async function renameThread(threadId: string, title: string): Promise<AgentActionResult> {
        const result = await mutate<{ thread: AgentThread }>('PATCH', connectorApi.thread(threadId),
            { title: title.trim() }, 'Couldn’t rename this chat. Try again.');
        if (!result.ok) return result;
        const thread = state.threads.find(t => t.id === threadId);
        const { infoSeq, title: saved, titleLocked } = result.value.thread;
        if (thread && (infoSeq ?? 0) >= (thread.infoSeq ?? 0)) Object.assign(thread, { infoSeq, title: saved, titleLocked });
        return { ok: true };
    }

    async function deleteThread(threadId: string, deleteAgentCopy = false): Promise<AgentActionResult> {
        const binding = bindingFor(threadId);
        if (!binding) return { ok: false, error: 'This chat is no longer here.' };
        const result = await mutate('DELETE', connectorApi.thread(threadId),
            { ...authority(binding), ...(deleteAgentCopy ? { deleteAgentCopy } : {}) },
            deleteAgentCopy
                ? `Couldn’t delete ${agentName(binding)}’s copy, so this chat was kept.`
                : 'Couldn’t delete this chat. Try again.',
            { explain: ['agent_still_running'] });
        if (!result.ok) return result;
        forgetThread(threadId);
        return { ok: true };
    }

    const cardFor = (binding: Pick<AgentBinding, 'agentKey' | 'profileId'>) =>
        state.detected.find(card => card.agentKey === binding.agentKey && card.profileId === ((binding.profileId as string | undefined) ?? 'default'));

    /** Opens the agent's own sign-in page. No key or token passes through OR3. */
    async function signIn(card: DetectedAgentCard): Promise<AgentActionResult> {
        const id = detectedCardId(card);
        signInAttempt?.abort();
        const attempt = (signInAttempt = new AbortController());
        state.signingIn = id;
        try {
            const result = await mutate('POST', connectorApi.signIn(), { agentKey: card.agentKey, profileId: card.profileId },
                safeErrors.sign_in_failed, { explain: ['sign_in_unavailable'], signal: attempt.signal });
            if (!result.ok) {
                if (result.code === 'sign_in_unavailable') state.manualSignIn[id] = true;
                return result;
            }
            const binding = state.bindings.find(b => cardFor(b) === card);
            return binding ? await reconnect(binding.id) : await rescan();
        } finally {
            if (signInAttempt === attempt) {
                signInAttempt = undefined;
                state.signingIn = null;
            }
        }
    }

    const reconnect = (bindingId: string) =>
        change(connectorApi.reconnect(bindingId), {}, 'Couldn’t reconnect. Check that the agent can run on that computer.');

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

    /** Adds one agent and no more, so several can go together. Refresh once they have all answered. */
    async function addAgent(card: DetectedAgentCard, failure: string): Promise<AgentActionResult<{ bindingId: string; binding: AgentBinding }>> {
        const result = await mutate<{ binding: AgentBinding }>('POST', connectorApi.bindings(),
            { agentKey: card.agentKey, profileId: card.profileId }, failure);
        return result.ok ? { ok: true, bindingId: result.value.binding.id, binding: result.value.binding } : result;
    }

    /** Connects, then starts a chat. */
    async function connectAgent(
        card: DetectedAgentCard
    ): Promise<AgentActionResult<{ threadId: string; bindingId: string }>> {
        const generation = historyGeneration;
        const added = await addAgent(card, `Couldn’t connect ${agentName(card)}. Nothing was changed; try again.`);
        if (!added.ok) return added;
        if (generation !== historyGeneration || state.readingLocked) return { ok: false, error: '' };
        const { bindingId, binding } = added;
        // The first chat can arrive before the connector announces the new agent.
        // Use its receipt immediately and supersede any pre-connection list read.
        if (!state.bindings.some(b => b.id === bindingId)) state.bindings.push(binding);
        void refresh();
        const thread = await newSession(bindingId);
        if (thread.ok) return { ok: true, bindingId, threadId: thread.threadId };
        // It is connected all the same, so its row must say so.
        if (thread.error) await refresh();
        return thread;
    }

    // Session-scoped and shared across tabs, sidebar rows and the current chat.
    type BirdArt = { birdImage: string; birdAppearance?: BirdAppearance };
    const artwork = new Map<string, Promise<BirdArt>>();
    function birdKey(agent: AgentBinding) {
        return [agent.id, agent.bindingGeneration, agent.bird?.lastHatch, agent.bird?.mode].join('/');
    }
    const exportingBirds = new Set<string>();
    function pruneBirds() {
        const kept = new Set(state.bindings.map(birdKey));
        for (const key of artwork.keys()) if (!kept.has(key.slice(0, key.lastIndexOf('/')))) artwork.delete(key);
    }
    async function loadBird(id: string, part: 'portrait' | 'poses') {
        return (await readBirdArt(id, part))?.birdImage;
    }
    async function loadBirdAppearance(id: string) {
        if (!id.startsWith('custom-')) return;
        return (await readBirdArt(id, 'portrait', true))?.birdAppearance;
    }
    async function readBirdArt(id: string, part: 'portrait' | 'poses', activeOnly = false) {
        const agent = state.bindings.find(b => b.bird?.lastHatch === id && (!activeOnly || b.bird.mode === 'hatched'));
        if (!agent || !transport) return;
        if (part === 'poses' && !agent.bird?.animated) {
            // Only a visible, motion-enabled host avatar needs to resume an interrupted export.
            if (state.canHatch && state.status === 'ready' && id.startsWith('custom-')) {
                void finishBird(agent.id, id);
            }
            return;
        }
        const key = birdKey(agent) + '/' + part;
        let pending = artwork.get(key);
        if (!pending) {
            pending = transport.request<BirdArt>('GET', connectorApi.birdImage(agent.id, id, part))
                .then(({ birdImage, birdAppearance }) => {
                    if (!/^data:image\/(webp|png);base64,[a-zA-Z0-9+/]+={0,2}$/.test(birdImage)) throw Error('Invalid portrait');
                    return part === 'portrait' && isBirdAppearance(birdAppearance) ? { birdImage, birdAppearance } : { birdImage };
                });
            artwork.set(key, pending);
        }
        try {
            const value = await pending;
            if (artwork.get(key) === pending) return value;
        } catch {
            if (artwork.get(key) === pending) artwork.delete(key);
        }
    }

    async function finishBird(bindingId: string, id: string, render?: () => Promise<string>) {
        if (!transport || exportingBirds.has(id)) return;
        const epoch = scopeEpoch;
        const binding = () => current(epoch) && state.bindings.find(b => b.id === bindingId && b.bird?.lastHatch === id);
        exportingBirds.add(id);
        try {
            if (!render) {
                const pending = await transport.request<{ recipe: string } | { animated: true }>(
                    'GET', connectorApi.pendingHatch(bindingId, id));
                const live = binding();
                if (!live || !live.bird || live.bird.animated) return;
                // A different window may already have saved the strip.
                if ('animated' in pending) {
                    live.bird = { ...live.bird, animated: true };
                    return;
                }
                render = () => birdGenerator().animate(pending.recipe);
            }
            const poses = await render();
            if (!binding()) return;
            const saved = await mutate('PATCH', connectorApi.binding(bindingId), { birdAnimation: { id, poses } },
                'Couldn’t save the animation.');
            const live = binding();
            if (saved.ok && live && live.bird) {
                artwork.set(birdKey(live) + '/poses', Promise.resolve({ birdImage: poses }));
                live.bird = { ...live.bird, animated: true };
            }
        } catch {
            // The saved portrait remains usable until the next visit or reconnect.
        } finally {
            if (current(epoch)) exportingBirds.delete(id);
        }
    }

    async function chooseBird(bindingId: string, bird: BirdChoice): Promise<AgentActionResult> {
        const epoch = scopeEpoch;
        const result = await mutate<{ binding?: AgentBinding }>('PATCH', connectorApi.binding(bindingId), { bird },
            'Couldn’t save this bird. Check the connection and try again.');
        if (!current(epoch)) return { ok: false, error: '' };
        if (result.ok) {
            const live = state.bindings.find(item => item.id === bindingId);
            const saved = result.value.binding;
            if (live && saved?.bird && saved.id === bindingId && saved.bindingGeneration === live.bindingGeneration) {
                live.bird = saved.bird;
                pruneBirds();
                if (bird.kind === 'hatched' && bird.art && saved.bird.mode === 'hatched' && saved.bird.lastHatch === bird.id) {
                    artwork.set(birdKey(live) + '/portrait', Promise.resolve({
                        birdImage: bird.art.portrait,
                        birdAppearance: birdAppearanceFromRecipe(bird.art.recipe),
                    }));
                }
                return { ok: true };
            }
            return { ok: false, error: 'The agent changed. Reopen settings and try again.' };
        }
        // The write may have reached the computer even if its reply was lost.
        if (!result.status && await refresh() && current(epoch)) {
            const saved = state.bindings.find(item => item.id === bindingId)?.bird;
            if (saved?.mode === bird.kind &&
                (bird.kind !== 'hatched' || bird.id === saved.lastHatch) &&
                (bird.kind !== 'preset' || (saved.mode === 'preset' && bird.id === saved.id))) return { ok: true };
        }
        return result;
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
        isSending: (threadId: string) => sending.has(threadId),
        sendMessage,
        sendWhileWorking,
        heldPreview(threadId: string) {
            if (state.readingLocked || state.held?.threadId !== threadId || !heldInput) return '';
            const text = heldInput.text.trim().replace(/\s+/g, ' ');
            const count = heldInput.files.length;
            return [text.length > 80 ? text.slice(0, 79) + '…' : text,
                count ? count + (count === 1 ? ' attachment' : ' attachments') : ''].filter(Boolean).join(' · ');
        },
        holdMessage,
        cancelHeld,
        sendHeld,
        restoreHeld,
        hideUntilUnlocked,
        /** Hears that the computer refused something because this device is locked. */
        onLockedOut(listener: () => void) {
            lockedListeners.add(listener);
            return () => lockedListeners.delete(listener);
        },
        sendQueued,
        editQueued,
        takeQueued,
        isQueueChanging: (id: string) => changing.has(id),
        answerDraft(approvalId: string) {
            const draft = answerDrafts.get(approvalId) ?? reactive<Record<string, AgentAnswer | undefined>>({});
            answerDrafts.set(approvalId, draft);
            return draft;
        },
        checkResult: (threadId: string) => settleTurn(threadId, 'check'),
        acknowledgeTurn: (threadId: string) => settleTurn(threadId, 'acknowledge'),
        cancelTurn,
        decide,
        openThread,
        loadPreview,
        searchChats,
        showInHistory: (t: AgentThread) => t.id === state.activeThreadId || drafts.has(t.id) ||
            !untouchedMetadata(t) || hasActivity(t.id),
        loadMedia,
        markRead,
        addAgent,
        connectAgent,
        newSession,
        freshSession,
        forkThread,
        chooseFolder,
        renameThread,
        deleteThread,
        /** Hears about a deletion from any tab. Returns its own cleanup. */
        onThreadDeleted(listener: (threadId: string) => void) {
            removalListeners.add(listener);
            return () => removalListeners.delete(listener);
        },
        /** For screens that keep their own data, such as installs and linked devices. */
        call: mutate,
        /** Hears when to read that data again. Returns its own cleanup. */
        onHostNews(listener: (what: HostNews) => void) {
            hostListeners.add(listener);
            return () => hostListeners.delete(listener);
        },
        reconnect,
        rescan,
        setUserEnabled: (userEnabled: boolean) =>
            change(connectorApi.toggles(), { userEnabled }, 'Couldn’t save that setting.', 'PATCH'),
        setPaused: (bindingId: string, paused: boolean) =>
            paused
                ? change(connectorApi.pause(bindingId), {}, 'Couldn’t pause.')
                : change(connectorApi.resume(bindingId), {}, 'Couldn’t resume.'),
        sessionModels,
        openApp,
        preload,
        setMuted: (threadId: string, muted: boolean) =>
            change(connectorApi.thread(threadId), { muted }, 'Couldn’t change notifications.', 'PATCH'),
        cardFor,
        signIn,
        cancelSignIn: () => signInAttempt?.abort(),
        chooseBird,
        finishBird,
        loadBird,
        loadBirdAppearance,
        renameAgent: (bindingId: string, displayName: string) =>
            change(connectorApi.binding(bindingId), { displayName }, 'Couldn’t rename the agent. Try again.', 'PATCH'),
        disconnectAgent: (bindingId: string) =>
            change(connectorApi.binding(bindingId), undefined, 'Couldn’t disconnect. Try again.', 'DELETE'),
        draft: (threadId: string) => drafts.get(threadId),
        setDraft,
        returnedDraft,
        returnDraft,
    };
}

export type AgentSession = ReturnType<typeof createAgentSession>;

let shared: AgentSession | null = null;

/** Whose agents these are: the account and workspace in this tab. */
export function agentScope() {
    return `${getLocalWorkspaceSession()?.user?.id ?? 'local'}|${getActiveWorkspaceId() ?? 'local'}`;
}

/** Logout or an account/workspace switch drops everything at once. */
function watchScope(session: AgentSession) {
    if (typeof window === 'undefined') return;
    let owner = agentScope();
    let account = getLocalWorkspaceSession()?.user?.id;
    const check = () => {
        const next = agentScope();
        if (next === owner) return;
        owner = next;
        const nextAccount = getLocalWorkspaceSession()?.user?.id;
        session.disconnect(account && !nextAccount ? 'logout' : 'scope');
        account = nextAccount;
    };
    subscribeActiveWorkspaceDb(() => check());
    window.addEventListener('or3:auth-session-changed', check);
}

export function useAgentSession(): AgentSession {
    if (!shared) {
        shared = createAgentSession({
            transport: createAgentTransport(agentScope),
            ...(agentClientKind() === 'linked' && {
                retryDelays: LINKED_RETRY_DELAYS,
                outbox: () => {
                    const saved = useLinkedConnection()?.state.saved;
                    return saved ? linkedOutbox(saved.deviceId, agentScope()) : undefined;
                },
            }),
        });
        watchScope(shared);
    }
    return shared;
}

/** Tests and the trusted bootstrap supply their own session. */
export function setAgentSession(session: AgentSession | null) {
    shared = session;
}
