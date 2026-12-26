import { tryGetHooks } from '~/core/hooks/useHooks';
import { abortableDelay } from '~~/shared/openrouter/deadlines';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { liveQuery } from 'dexie';
import { cloudMode } from './cloud-mode';
export { cloudMode };
import { computed, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useToolRegistry, type RegisteredTool } from '~/utils/chat/tool-registry';
import type { SessionContext } from '~/core/hooks/hook-types';
import { readChatToolPreferences, updateChatToolPreferences, type ChatToolPreferences } from '~/utils/chat/tool-preferences';
import type { CalendarTarget, Invitation } from './calendar-actions';
import type { CalendarWriteConnection, WriteRecord } from './write-actions';
import type { CalendarBooking } from './calendar-protocol';
import { asConnectorRecord, CONNECTOR_ACTION_TIMEOUT_MS } from './mcp-client';
import { CONNECTOR_APPROVAL_WAIT_MS, cloudConnectorChangedText, connectorApprovalSchema, connectorUploadArgsSchema, connectorUploadHost, connectorJobResultSchema, connectorJobStatusSchema, cloudConnectorDefinition, cloudConnectorMessages, connectorPermission, connectorUncertainResult, isConnectorRead, mustAskConnectorAction,
    type CloudConnectorAdd, type CloudConnectorBinding, type CloudConnectorFailure, type CloudConnectorInput, type CloudConnectorRegistration, type CloudConnectorRow,
    type ConnectorPermission, type ConnectorJobTarget, type ConnectorRequestCard } from '~~/shared/chat/cloud-connectors';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';
import { claimInterruptedConnectorRead, interruptedConnectorReads, interruptedReadKey, onConnectorReadInterrupted,
    resumeConnectorReadBinding, saveConnectorReadSignIn, type ConnectorReadContext, type PendingConnectorRead } from './read-recovery';
import { afterConnectorExecution, onConnectorWriteDispatched, showConnectorApproval, withConnectorReview, type ConnectorReviewContext } from './action-review';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import { readChatFile, saveConnectorImages } from './chat-files';
import type { ConnectorImage } from './connector-result';

type Owner = { provider: string | undefined; userId: string; workspaceId: string; signal: AbortSignal };
const ownerKey = (value: Owner) => JSON.stringify([value.provider, value.userId, value.workspaceId]);
type List = { connectors: CloudConnectorRow[]; canManage: boolean };
const rows = shallowReactive(new Map<string, CloudConnectorRow>());
const registrations = new Map<string, { signature: string; tool: RegisteredTool }>();
const checking = shallowReactive(new Set<string>());
let owner: Owner | undefined;
let controller: AbortController | undefined;
let loadSequence = 0;
const ready = ref(false);
const supported = ref(false);
const error = ref('');
const cloudPlanRequired = ref(false);
const canManage = ref(false);
export const cloudCalendarOwner = shallowRef<string>();

export class CloudConnectorError extends Error {
    constructor(message: string, readonly status?: CloudConnectorFailure, readonly account?: string | null, readonly accountId?: string | null) {
        super(message);
    }
}
class CloudConnectorPlanRequired extends CloudConnectorError {}

export const lastCloudConnectorFailure = shallowRef<{
    connectorId: string;
    threadId: string;
    status: CloudConnectorFailure;
    account: string | null;
    accountId: string | null;
} | null>(null);

class UnconfirmedCloudWrite extends Error {}
type CloudConnectorReply = { result: string; lastUsedAt?: number; images?: (ConnectorImage & { data: string })[]; catalogChanged?: true };

async function request<T>(body: object, options: { oauth?: boolean; signal?: AbortSignal;
    approval?: 'calendar' | 'action' | 'widget'; write?: boolean; confirm?: (value: unknown) => boolean;
    onDispatch?: () => void; upload?: boolean } = {}): Promise<T> {
    const current = owner;
    if (!current) throw new CloudConnectorError('Sign in to use connectors.');
    const signal = options.signal ? AbortSignal.any([current.signal, options.signal]) : current.signal;
    const json = JSON.stringify(body);
    const confirm = options.confirm ?? (options.write ? (value: unknown) => typeof asConnectorRecord(value)?.result === 'string' : undefined);
    signal.throwIfAborted();
    const unconfirmed = (error: unknown): never => {
        if (confirm && owner === current) throw new UnconfirmedCloudWrite();
        throw error;
    };
    options.onDispatch?.();
    const response = await fetch(options.approval === 'widget' ? '/api/workspaces/home-connector' : options.oauth ? '/api/connectors/oauth' : '/api/connectors', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
            ...(options.approval ? { 'x-or3-connector-approval': options.approval } : {}),
            ...(options.upload ? { 'x-or3-connector-upload': 'file' } : {}),
            'x-or3-account': ownerKey(current) },
        body: json, signal,
    }).catch(unconfirmed);
    if (owner !== current) throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
    if (response.ok) {
        const value = await response.json().catch(unconfirmed) as T;
        if (owner !== current) throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
        if (confirm && !confirm(value)) throw new UnconfirmedCloudWrite();
        return value;
    }
    const payload = await response.json().catch(() => ({})) as {
        data?: { code?: string; status?: CloudConnectorFailure; account?: string | null; accountId?: string | null }; statusMessage?: string;
    };
    if (response.status === 402 && payload.data?.code === 'cloud_plan_required')
        throw new CloudConnectorPlanRequired('Cloud plan required');
    const status = payload.data?.status;
    if (status && Object.hasOwn(cloudConnectorMessages, status))
        throw new CloudConnectorError(cloudConnectorMessages[status], status, payload.data?.account, payload.data?.accountId);
    if (confirm && (response.status === 408 || response.status >= 500)) throw new UnconfirmedCloudWrite();
    throw new CloudConnectorError(response.status === 403 ? 'This connector is unavailable here.'
        : payload.statusMessage || 'Couldn’t complete the request. Try again.');
}

export async function readCloudConnectorJob(target: ConnectorJobTarget, card: ConnectorRequestCard, signal: AbortSignal) {
    const value = await request<unknown>({ operation: 'job-status', target, card }, { signal });
    return connectorJobStatusSchema.parse(value);
}

// Observe only server-issued job receipts. Stopping a chat cancels its tool
// request; observing an accepted job uses the originating account's lifetime.
async function observeAcceptedJob(result: string, current: Owner, context: ToolExecutionContext, tool: string) {
    const hook = 'ai.tool.task:action:completed';
    const hooks = tryGetHooks();
    if (!hooks?.hasAction(hook) || !context.messageId || !context.threadId) return;
    let value: unknown;
    try { value = JSON.parse(result); } catch { return; }
    const receipt = connectorJobResultSchema.safeParse(value);
    if (!receipt.success) return;
    const { target } = receipt.data;
    if (target.threadId !== context.threadId || target.toolName !== tool) return;
    const card = { messageId: context.messageId, callId: context.callId };
    const status = await pollCloudConnectorJob(target, card, current.signal);
    if (owner !== current || (status.state !== 'complete' && status.state !== 'failed')) return;
    await hooks.doAction(hook, Object.freeze({ ...card, threadId: target.threadId, workspaceId: current.workspaceId,
        requestId: context.requestId, taskId: target.requestId, tool, source: 'mcp', runtime: 'client', outcome: status.state }));
}

export async function pollCloudConnectorJob(target: ConnectorJobTarget, card: ConnectorRequestCard, signal: AbortSignal) {
    let failures = 0;
    for (;;) {
        try {
            signal.throwIfAborted();
            const status = await readCloudConnectorJob(target, card, signal);
            if (status.state !== 'working') return status;
            failures = 0;
            await abortableDelay(Math.max(1000, status.retryIn ?? 4000), signal);
        } catch {
            if (signal.aborted || ++failures >= 3) break;
            await abortableDelay(5000 * failures, signal);
        }
    }
    return { state: 'unknown' as const };
}

function synchronizeTools() {
    const wanted = new Map<string, { row: CloudConnectorRow; action: CloudConnectorRow['actions'][number] }>();
    for (const row of rows.values()) {
        if (row.retired || !row.grant || row.status === 'disconnected') continue;
        for (const action of row.actions) if (row.selectedActions.includes(action.name)) wanted.set(action.toolName, { row, action });
    }
    const signature = (selected: NonNullable<ReturnType<typeof wanted.get>>) => JSON.stringify([selected.row.grant, selected.row.revision, selected.row.name, selected.action]);
    for (const [name, registration] of registrations) {
        const next = wanted.get(name);
        if (!next || signature(next) !== registration.signature) {
            registration.tool.dispose();
            registrations.delete(name);
        }
    }
    for (const [name, selected] of wanted) {
        if (registrations.has(name)) continue;
        const { row, action } = selected;
        if (!row.grant) continue;
        const binding = { grant: row.grant, revision: row.revision };
        const current = owner;
        const definition = cloudConnectorDefinition(action, row.name);
        const tool = useToolRegistry().registerTool({ ...definition, ui: { ...definition.ui, category: row.name, cloudConnector: binding } }, async (args, context) => {
            const { threadId } = context;
            if (!threadId || !current || owner !== current || context.workspaceId !== current.workspaceId)
                throw new CloudConnectorError('This connector is unavailable for this chat.');
            const assertCurrent = () => {
                context.abortSignal.throwIfAborted();
                if (owner !== current) throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
            };
            await context.assertToolAuthorized?.();
            assertCurrent();
            const connection = rows.get(row.id);
            // The upload action sends a chat file. Read it once, so approval and dispatch use the same bytes.
            const file = action.upload ? await readChatFile(threadId, connectorUploadArgsSchema.safeParse(args).data?.file)
                .catch((failure: unknown) => { throw new CloudConnectorError(failure instanceof Error ? failure.message : 'This file can’t be sent.'); })
                : undefined;
            const needsReview = connection && connectorPermission(connection, action, action.upload ? connectorUploadHost(args) : undefined) === 'ask' &&
                action.calendar !== 'calendar-invitation';
            const readContext = context as ConnectorReadContext;
            const resumeRead = readContext[resumeConnectorReadBinding];
            try {
                const foreground = context as ConnectorReviewContext;
                const refreshCatalog = () => {
                    const refresh = async () => {
                        if (owner === current) await reload();
                    };
                    const defer = foreground[afterConnectorExecution];
                    if (defer) defer(refresh);
                    else void refresh();
                };
                const write = action.calendar !== 'calendar-invitation' && !isConnectorRead(action);
                const onDispatch = write ? foreground[onConnectorWriteDispatched] : undefined;
                assertCurrent();
                if (needsReview && (!context.messageId || resumeRead || !foreground[showConnectorApproval]))
                    throw new CloudConnectorError('This action needs a new request.');
                const { result, lastUsedAt, images, catalogChanged } = await request<CloudConnectorReply>({
                    operation: needsReview ? 'prepare-action' : 'call', id: row.id, ...binding, threadId, toolName: name, args, resumeRead,
                    ...(needsReview && { card: { messageId: context.messageId, callId: context.callId } }),
                    ...(file && (needsReview ? { fileHash: file.sha256 } : { file: { data: file.data } })),
                },
                    { signal: context.abortSignal, write: !needsReview && write, onDispatch: needsReview ? undefined : onDispatch,
                        upload: Boolean(file && !needsReview) });
                if (needsReview) {
                    const target = connectorApprovalSchema.parse(JSON.parse(result));
                    if (target.connectorId !== row.id || target.toolName !== name || target.threadId !== threadId ||
                        target.revision !== binding.revision || target.grant !== binding.grant)
                        throw new CloudConnectorError('This action needs a new request.');
                    const card = { messageId: context.messageId!, callId: context.callId };
                    const signal = AbortSignal.any([context.abortSignal, current.signal]);
                    const review = { operation: 'review-action', target, card, args };
                    return await withConnectorReview(foreground, result, signal, async decision => {
                        await context.assertToolAuthorized?.();
                        assertCurrent();
                        const reply = await request<CloudConnectorReply>({ ...review, decision, ...(file && { file: { data: file.data } }) },
                            { approval: 'action', signal, write, onDispatch, upload: Boolean(file) });
                        updateLastUse(row.id, reply.lastUsedAt);
                        void observeAcceptedJob(reply.result, current, context, name).catch(() => {});
                        await saveConnectorImages(reply.images, assertCurrent);
                        if (decision === 'always' || reply.catalogChanged) refreshCatalog();
                        return reply.result;
                    }, async () => {
                        // Stop aborts the tool's signal. Use the originating account's signal for cleanup.
                        if (owner === current) await request({ ...review, decision: 'decline' }, { approval: 'action' });
                    });
                }
                if (!write) await context.assertToolAuthorized?.();
                assertCurrent();
                if (owner === current) updateLastUse(row.id, lastUsedAt);
                await saveConnectorImages(images, assertCurrent);
                // The service changed its tools and the server saved the new list. Pick it up for the next request.
                if (catalogChanged) refreshCatalog();
                if (lastCloudConnectorFailure.value?.connectorId === row.id) lastCloudConnectorFailure.value = null;
                return result;
            } catch (failure) {
                if (failure instanceof UnconfirmedCloudWrite && owner === current) return connectorUncertainResult();
                if (failure instanceof CloudConnectorError && failure.message === cloudConnectorChangedText && owner === current) void reload();
                if (owner === current && !context.abortSignal.aborted && failure instanceof CloudConnectorError && failure.status) {
                    lastCloudConnectorFailure.value = { connectorId: row.id, threadId, status: failure.status,
                        account: failure.account ?? rows.get(row.id)?.account ?? null,
                        accountId: failure.accountId ?? rows.get(row.id)?.accountId ?? null };
                    if (failure.status === 'sign-in-expired' && connection?.signIn &&
                        connection.grant === row.grant && connection.grant && connection.accountId &&
                        failure.accountId === connection.accountId && context.messageId && !needsReview && isConnectorRead(action)) {
                        readContext[onConnectorReadInterrupted]?.({
                            owner: ownerKey(current), threadId, messageId: context.messageId,
                            callId: context.callId, generationId: context.requestId, projectId: context.projectId ?? null,
                            toolName: name, connectorId: row.id, connectorName: connection.name, revision: connection.revision,
                            grant: connection.grant, accountId: connection.accountId, account: connection.account ?? 'the original account',
                        });
                    }
                    setStatus(row.id, failure.status);
                }
                throw failure;
            }
        }, { runtime: 'client', timeoutMs: CONNECTOR_ACTION_TIMEOUT_MS + CONNECTOR_APPROVAL_WAIT_MS + 35_000, enabled: false, chatOptInKey: CONNECTOR_GRANT_PREFIX + row.grant,
            workflowPolicy: isConnectorRead(action) ? { sideEffect: 'none' } : undefined,
            available: context => owner === current && context.workspaceId === current?.workspaceId });
        registrations.set(name, { tool, signature: signature(selected) });
    }
}

function updateLastUse(id: string, at: number | undefined) {
    const row = rows.get(id);
    if (row && at !== undefined && at > (row.lastUsedAt ?? 0)) rows.set(id, { ...row, lastUsedAt: at });
}

function setStatus(id: string, status: CloudConnectorFailure) {
    const current = rows.get(id);
    if (current) rows.set(id, { ...current, status });
}

let initialList: Promise<void> | undefined;

export function ensureCloudConnectorsLoaded() {
    if (!owner || (ready.value && !error.value)) return Promise.resolve();
    if (initialList) return initialList;
    const current = owner;
    initialList = reload().finally(() => {
        if (owner === current) initialList = undefined;
    });
    return initialList;
}

async function reload() {
    if (!owner) return;
    const current = owner;
    const sequence = ++loadSequence;
    try {
        const result = await request<List>({ operation: 'list' });
        if (sequence !== loadSequence || owner !== current) return;
        // A call can finish after the server reads the list and before this reply arrives.
        for (const row of result.connectors) {
            const usedAt = rows.get(row.id)?.lastUsedAt;
            if (usedAt && usedAt > (row.lastUsedAt ?? 0)) row.lastUsedAt = usedAt;
        }
        rows.clear();
        for (const row of result.connectors) rows.set(row.id, row);
        canManage.value = result.canManage;
        error.value = '';
        cloudPlanRequired.value = false;
        synchronizeTools();
    } catch (failure) {
        if (sequence !== loadSequence || owner !== current) return;
        cloudPlanRequired.value = failure instanceof CloudConnectorPlanRequired;
        error.value = failure instanceof CloudConnectorError ? failure.message : 'Couldn’t load connectors. Try again.';
        if (cloudPlanRequired.value) {
            rows.clear();
            canManage.value = false;
            synchronizeTools();
        }
    } finally {
        if (sequence === loadSequence && owner === current) ready.value = true;
    }
}

export function startCloudConnectors(session: Readonly<Ref<SessionContext | null>>) {
    cloudMode.value = true;
    const activeWorkspace = ref(getActiveWorkspaceId());
    const unsubscribe = subscribeActiveWorkspaceDb(() => { activeWorkspace.value = getActiveWorkspaceId(); });
    const clear = () => {
        owner = undefined;
        initialList = undefined;
        cloudCalendarOwner.value = undefined;
        controller?.abort();
        rows.clear();
        synchronizeTools();
        lastCloudConnectorFailure.value = null;
        checking.clear();
        ready.value = false;
        error.value = '';
        cloudPlanRequired.value = false;
        canManage.value = false;
    };
    const stop = watch([
        () => session.value?.authenticated, () => session.value?.user?.id, () => session.value?.provider,
        () => session.value?.workspace?.id, () => session.value?.role, activeWorkspace,
    ] as const, ([authenticated, userId, provider, workspaceId, role, active]) => {
        clear();
        supported.value = !!authenticated && !!userId && !!workspaceId && role !== 'viewer';
        if (supported.value && workspaceId === active && userId && workspaceId) {
            controller = new AbortController();
            owner = { userId, provider, workspaceId, signal: controller.signal };
            cloudCalendarOwner.value = ownerKey(owner);
            void ensureCloudConnectorsLoaded();
        } else ready.value = true;
    }, { immediate: true, flush: 'sync' });
    return () => {
        stop();
        unsubscribe();
        clear();
        cloudMode.value = false;
        supported.value = false;
    };
}

const list = computed(() => [...rows.values()].map(row => ({
    ...row, cloud: true as const, compatibility: row.actions.length ? 'compatible' as const : 'unknown' as const,
    requiresKey: !row.anonymous && !row.signIn, missingKey: row.status === 'needs-key',
    actions: row.actions.map(action => ({ ...action, write: action.calendar === 'calendar-invitation',
        mode: connectorPermission(row, action), workspaceMode: connectorPermission({ ...row, personalAutoActions: undefined }, action),
        personalAuto: (action.upload ? !!row.personalUploadHosts?.length : row.personalAutoActions?.includes(action.toolName)) ?? false,
        personalUploadHosts: action.upload ? row.personalUploadHosts : undefined, alwaysAsk: mustAskConnectorAction(action) })), testing: checking.has(row.id), canEnable: row.status === 'ready' && row.selectedActions.length > 0,
})));

async function mutation<T>(body: object, signal?: AbortSignal): Promise<T> {
    const current = owner;
    try { return await request<T>(body, { signal }); }
    finally { if (owner === current) await reload(); }
}

async function test(id: string, signal?: AbortSignal) {
    const current = owner;
    if (rows.get(id)?.status === 'vault-unavailable' && !rows.get(id)?.grant) {
        await reload();
        return rows.get(id)?.status === 'vault-unavailable' ? 'vault-unavailable' : null;
    }
    checking.add(id);
    try {
        await mutation({ operation: 'test', id }, signal);
        return 'ready' as const;
    } catch (failure) {
        if (owner === current && failure instanceof CloudConnectorError && failure.status) {
            // The mutation already reloaded the current member and credential state.
            return failure.status;
        }
        throw failure;
    } finally { if (owner === current) checking.delete(id); }
}

async function withSyncedConnectorRow<T>(table: 'threads' | 'messages', id: string, signal: AbortSignal | undefined,
    saved: (db: ReturnType<typeof getDb>) => Promise<boolean>, run: (db: ReturnType<typeof getDb>, assertCurrent: () => void) => Promise<T>) {
    const current = owner;
    if (!current) throw new CloudConnectorError('Sign in to use connectors.');
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const deadline = AbortSignal.timeout(10_000);
    const waitSignal = AbortSignal.any([current.signal, deadline, ...(signal ? [signal] : [])]);
    waitSignal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const changes = liveQuery(() => db.transaction('r', db.table(table), db.pending_ops, async () => {
            if (!(await saved(db))) return false;
            return await db.pending_ops.where('[tableName+pk]').equals([table, id])
                .filter(op => op.status !== 'applied' && op.status !== 'discarded').count() === 0;
        }));
        const finish = (error?: unknown) => {
            subscription.unsubscribe();
            waitSignal.removeEventListener('abort', abort);
            if (error) reject(error); else resolve();
        };
        const abort = () => finish(deadline.aborted
            ? new CloudConnectorError('This chat is still syncing. Try again after sync finishes.') : waitSignal.reason);
        const subscription = changes.subscribe({ next: synced => { if (synced) finish(); }, error: finish });
        waitSignal.addEventListener('abort', abort, { once: true });
        if (waitSignal.aborted) abort();
    });
    const assertCurrent = () => {
        signal?.throwIfAborted();
        if (owner !== current || getDb() !== db || getWorkspaceGeneration() !== generation)
            throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
    };
    assertCurrent();
    return run(db, assertCurrent);
}

export async function readCloudConnectorOffers(threadId: string, signal: AbortSignal) {
    const { offers } = await request<{ offers: Partial<Record<string, CloudConnectorBinding>> }>({
        operation: 'verify-offers', threadId,
    }, { signal });
    return offers;
}

export const cloudGrantUnconfirmed = 'Couldn’t confirm the connector change. Check the picker before retrying.';

async function persistGrants(threadId: string, entries: { id: string; grant: string; enabled: boolean }[],
    signal?: AbortSignal, initial?: true) {
    const current = owner;
    const db = getDb();
    const generation = getWorkspaceGeneration();
    try {
        await withSyncedConnectorRow('threads', threadId, signal, async db => {
            const thread = await db.threads.get(threadId);
            if (!thread || thread.deleted) throw new CloudConnectorError('This connector is unavailable for this chat.');
            return true;
        }, () => request({ operation: 'grant', threadId, entries, initial }, {
            signal, confirm: value => asConnectorRecord(value)?.ok === true,
        }));
    } catch (cause) {
        signal?.throwIfAborted();
        if (!(cause instanceof UnconfirmedCloudWrite) || owner !== current || db !== getDb()
            || generation !== getWorkspaceGeneration()) throw cause;
        const deadline = AbortSignal.timeout(8_000);
        const { grants } = await request<{ grants: Record<string, string> }>({ operation: 'read-grants', threadId },
            { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
        if (!asConnectorRecord(grants)) throw cause;
        return grants;
    }
}

export async function grantCloudDraftConnectors(input: {
    threadId: string; userId?: string; db: ReturnType<typeof getDb>; preferences: ChatToolPreferences;
    signal: AbortSignal; ownsTurn: () => boolean;
}) {
    const { threadId, userId, db, preferences, signal, ownsTurn } = input;
    const current = owner;
    const generation = getWorkspaceGeneration();
    const isValid = () => !signal.aborted && ownsTurn() && owner === current && current?.userId === userId
        && getDb() === db && getWorkspaceGeneration() === generation;
    const selected = [...rows.values()].filter(row => row.grant && !row.retired && !row.disconnectPending
        && preferences.tools[CONNECTOR_GRANT_PREFIX + row.grant] === true);
    const requested = Object.keys(preferences.tools).filter(key => key.startsWith(CONNECTOR_GRANT_PREFIX) && preferences.tools[key]);
    let notice = cloudGrantUnconfirmed;
    try {
        if (!current || !isValid() || selected.length !== requested.length)
            throw new CloudConnectorError(cloudGrantUnconfirmed);
        const entries = selected.map(row => ({ id: row.id, grant: row.grant!, enabled: true }));
        const grants = await persistGrants(threadId, entries, signal, true);
        notice = `Couldn’t update the picker for ${selected.map(row => row.name).join(', ')}. Check the picker before retrying.`;
        const saved = await updateChatToolPreferences(db, { threadId, isValid }, latest => {
            const confirmed = entries.filter(({ id, grant }) => (grants === undefined || grants[id] === grant)
                && !Object.hasOwn(latest.tools, CONNECTOR_GRANT_PREFIX + grant));
            // The handoff left these keys absent. A boolean is a newer explicit picker choice.
            if (!confirmed.length) return;
            return { ...latest, tools: { ...latest.tools, ...Object.fromEntries(
                confirmed.map(({ grant }) => [CONNECTOR_GRANT_PREFIX + grant, true])) } };
        });
        if (requested.some(key => !Object.hasOwn(saved.tools, key))) {
            // An empty read may have raced the write. It cannot confirm an opt-in.
            notice = cloudGrantUnconfirmed;
            throw new CloudConnectorError(cloudGrantUnconfirmed);
        }
    } catch (cause) {
        signal.throwIfAborted();
        if (!ownsTurn()) throw new DOMException('Connector handoff cancelled.', 'AbortError');
        throw new Error(notice, { cause });
    }
    signal.throwIfAborted();
}

/** @internal Registration details used by the dashboard Add form. */
export function addCloudConnectorRegistration(input: CloudConnectorAdd) {
    return mutation<CloudConnectorRegistration>({ operation: 'add', ...input });
}

export async function confirmConnectorSignIn(id: string, signal: AbortSignal, discoverTools: boolean) {
    const current = owner;
    if (!current) return undefined;
    await reload();
    if (signal.aborted || owner !== current || error.value) return undefined;
    const row = rows.get(id);
    if (!row?.signIn || row.status !== 'ready' || !row.grant) return undefined;
    // Recovering a paused read must keep the revision captured by that read.
    if (!discoverTools) return { name: row.name, toolsReady: true };
    const status = await test(id, signal).catch(() => null);
    const updated = rows.get(id);
    if (owner !== current || updated?.grant !== row.grant) return undefined;
    return { name: row.name, toolsReady: status === 'ready' && !error.value && !!updated.actions.length };
}

export function finishPendingConnectorSignIn(complete: string, signal: AbortSignal) {
    return request<{ outcome: string; id?: string }>({ complete }, { oauth: true, signal });
}

export const cloudConnectors = {
    widgetRows: computed(() => [...rows.values()]),
    async readWidget(body: object, userId: string, workspaceId: string, signal: AbortSignal) {
        if (!owner || owner.userId !== userId || owner.workspaceId !== workspaceId) throw new Error('Session changed');
        const result = await request<{ values: import('~~/shared/workspace-chat-home/source').BindingValues }>(
            body, { signal, approval: 'widget' });
        return result.values;
    },
    ready, supported, error, cloudPlanRequired, canManage, list, reload, test,
    selected(id: string, preferences: ChatToolPreferences) {
        const grant = rows.get(id)?.grant;
        return !!grant && preferences.connectorsEnabled !== false && preferences.tools[CONNECTOR_GRANT_PREFIX + grant] === true;
    },
    grantKey(id: string) {
        const grant = rows.get(id)?.grant;
        return grant ? CONNECTOR_GRANT_PREFIX + grant : undefined;
    },
    async toggle(id: string, threadId: string, enabled: boolean) {
        const grant = rows.get(id)?.grant;
        if (!grant) throw new CloudConnectorError('This connector is unavailable for this chat.');
        const grants = await persistGrants(threadId, [{ id, grant, enabled }]);
        return { enabled: grants === undefined ? enabled : grants[id] === grant, recovered: grants !== undefined };
    },
    async add(input: CloudConnectorInput) {
        return (await addCloudConnectorRegistration(input)).id;
    },
    rename: (id: string, name: string, revision: string) => mutation({ operation: 'rename', id, name, revision }),
    setActionPermission: (id: string, name: string, mode: ConnectorPermission, revision?: string) =>
        mutation({ operation: 'permission', id, name, mode, revision }),
    undoAutomaticApproval: (id: string, name: string, revision: string) =>
        mutation({ operation: 'undo-automatic-approval', id, name, revision }),
    approve: (id: string, names: readonly string[], revision?: string) => mutation({ operation: 'approve', id, names, revision }),
    remove: (id: string, revision?: string) => mutation({ operation: 'remove', id, revision }),
    disconnect: (id: string) => mutation({ operation: 'disconnect', id }),
    async connect(id: string, key: string, replacement?: CloudConnectorBinding) {
        await mutation({ operation: 'key', id, key, replacement });
        return test(id);
    },
    async signIn(id: string) {
        const { url } = await request<{ url: string }>({ id, returnPath: location.pathname }, { oauth: true });
        location.assign(url);
    },
};

export function ownsInterruptedConnectorRead(read: PendingConnectorRead, threadId?: string) {
    return ready.value && owner !== undefined && ownerKey(owner) === read.owner && read.threadId === threadId;
}

function matchingReadConnection(read: PendingConnectorRead) {
    const row = rows.get(read.connectorId);
    return row?.signIn && row.grant === read.grant && row.accountId === read.accountId && row.revision === read.revision &&
        row.actions.some(action => action.toolName === read.toolName && isConnectorRead(action) && connectorPermission(row, action) === 'auto') ? row : undefined;
}

export function canResumeConnectorRead(read: PendingConnectorRead) {
    return ownsInterruptedConnectorRead(read, read.threadId) && matchingReadConnection(read)?.status === 'ready';
}

export async function startConnectorReadSignIn(read: PendingConnectorRead, prepareDraft: () => Promise<() => boolean>) {
    const isCurrent = () => interruptedConnectorReads.get(interruptedReadKey(read)) === read &&
        ownsInterruptedConnectorRead(read, read.threadId) && matchingReadConnection(read)?.status === 'sign-in-expired';
    if (!isCurrent()) throw new CloudConnectorError('This read’s connection changed.');
    const draftSaved = await prepareDraft();
    if (!isCurrent()) throw new CloudConnectorError('This read’s connection changed.');
    const nonce = crypto.randomUUID();
    const returnPath = '/chat/' + read.threadId;
    const { url } = await request<{ url: string }>({ id: read.connectorId, returnPath, readRecovery: nonce }, { oauth: true });
    if (!isCurrent()) throw new CloudConnectorError('This read’s connection changed.');
    if (!draftSaved()) throw new CloudConnectorError('Your draft changed or could not be saved. Try again from this chat.');
    try { saveConnectorReadSignIn(read, nonce); }
    catch { throw new CloudConnectorError('Browser storage could not save this read. Free up storage and try again.'); }
    location.assign(url);
}

export async function resumeInterruptedConnectorRead(read: PendingConnectorRead, signal: AbortSignal, isViewing: () => boolean) {
    const current = owner;
    if (!current) throw new CloudConnectorError('Sign in to use connectors.');
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const assertCurrent = () => {
        signal.throwIfAborted();
        if (owner !== current || getDb() !== db || generation !== getWorkspaceGeneration() ||
            !isViewing() || !ownsInterruptedConnectorRead(read, read.threadId) || matchingReadConnection(read)?.status !== 'ready')
            throw new CloudConnectorError('This read’s connection or chat changed.');
    };
    assertCurrent();
    const claimed = await claimInterruptedConnectorRead(db, read, assertCurrent);
    const context: ConnectorReadContext = {
        subject: current.userId, workspaceId: current.workspaceId, threadId: read.threadId, projectId: read.projectId,
        messageId: read.messageId, callId: read.callId, requestId: read.generationId, abortSignal: signal,
        assertToolAuthorized: async () => assertCurrent(),
        [resumeConnectorReadBinding]: { accountId: read.accountId, grant: read.grant, revision: read.revision },
    };
    const result = await useToolRegistry().executeTool(read.toolName, claimed.args, context);
    if (result.error || !result.result) throw new CloudConnectorError('The read is still paused.');
    await claimed.save(result.result);
}

export async function readCloudCalendarReceipt(target: CalendarTarget, card: { messageId: string; callId: string }, signal: AbortSignal) {
    // Foreground tool results can render before the assistant row becomes syncable.
    const { receipt } = await withSyncedConnectorRow('messages', card.messageId, signal, async db => {
        const message = await db.messages.get(card.messageId);
        if (!message || message.pending || message.deleted || message.thread_id !== target.threadId) return false;
        const calls = asConnectorRecord(message.data)?.tool_calls;
        return Array.isArray(calls) && calls.some(value => {
            const call = asConnectorRecord(value);
            return call?.id === card.callId && call.status === 'complete';
        });
    }, () => request<{ receipt: WriteRecord | null }>({ operation: 'calendar-receipt', target, card }, { signal }));
    return receipt;
}

export function cloudCalendarConnection(target: CalendarTarget, card: { messageId: string; callId: string },
    signal: AbortSignal, preview?: string): CalendarWriteConnection & { validateDraft(invitation: Invitation): Promise<void> } {
    const current = owner;
    const db = getDb();
    const generation = getWorkspaceGeneration();
    const run = async <T>(mode: 'book' | 'find' | 'validate', invitation: Invitation, requestId: string, dispatch?: () => void) => {
        const thread = await db.threads.get(target.threadId);
        const preferences = await readChatToolPreferences(db, target.threadId);
        const row = rows.get(target.id);
        if (!current || owner !== current || getDb() !== db || getWorkspaceGeneration() !== generation ||
            !thread || thread.deleted || thread.project_id || !row || row.retired || row.grant !== target.grant ||
            (mode !== 'find' && row.revision !== target.revision) || !cloudConnectors.selected(target.id, preferences) ||
            !row.actions.some(action => action.toolName === target.tool && action.calendar === 'calendar-invitation' &&
                connectorPermission(row, action) === 'ask')) throw new CloudConnectorError('This calendar is unavailable for this chat.');
        signal.throwIfAborted();
        dispatch?.();
        const reply = await request<T & { lastUsedAt?: number }>({ operation: 'calendar', mode, invitation, card, requestId,
            ...(mode === 'book' && { preview }) },
            { approval: 'calendar', signal });
        if (owner === current) updateLastUse(target.id, reply.lastUsedAt);
        return reply;
    };
    return {
        async validateDraft(invitation) {
            await run('validate', invitation, crypto.randomUUID());
        },
        async book(invitation, requestId, beforeDispatch) {
            const reply = await run<{ booking: CalendarBooking }>('book', invitation, requestId, beforeDispatch);
            return reply.booking;
        },
        async find(invitation, requestId) {
            const reply = await run<{ outcome: 'sent' | 'not_sent' | 'unknown' }>('find', invitation, requestId);
            return reply.outcome;
        },
    };
}
