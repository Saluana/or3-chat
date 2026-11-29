import { liveQuery } from 'dexie';
import { computed, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useToolRegistry, type RegisteredTool } from '~/utils/chat/tool-registry';
import type { SessionContext } from '~/core/hooks/hook-types';
import { readChatToolPreferences, type ChatToolPreferences } from '~/utils/chat/tool-preferences';
import type { CalendarTarget, Invitation } from './calendar-actions';
import type { CalendarWriteConnection, WriteRecord } from './write-actions';
import type { CalendarBooking } from './calendar-protocol';
import { asConnectorRecord } from './mcp-client';
import { cloudConnectorDefinition, cloudConnectorMessages, type CloudConnectorFailure, type CloudConnectorRow } from '~~/shared/chat/cloud-connectors';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';
import { claimInterruptedConnectorRead, interruptedConnectorReads, interruptedReadKey, onConnectorReadInterrupted,
    resumeConnectorReadBinding, saveConnectorReadSignIn, type ConnectorReadContext, type PendingConnectorRead } from './read-recovery';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';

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
const canManage = ref(false);
export const cloudMode = ref(false);
export const cloudCalendarOwner = shallowRef<string>();

export class CloudConnectorError extends Error {
    constructor(message: string, readonly status?: CloudConnectorFailure, readonly account?: string | null, readonly accountId?: string | null) {
        super(message);
    }
}
export const lastCloudConnectorFailure = shallowRef<{
    connectorId: string;
    threadId: string;
    status: CloudConnectorFailure;
    account: string | null;
    accountId: string | null;
} | null>(null);

async function request<T>(body: object, options: { oauth?: boolean; signal?: AbortSignal; calendarApproval?: boolean } = {}): Promise<T> {
    const current = owner;
    if (!current) throw new CloudConnectorError('Sign in to use connectors.');
    const response = await fetch(options.oauth ? '/api/connectors/oauth' : '/api/connectors', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
            ...(options.calendarApproval ? { 'x-or3-connector-approval': 'calendar' } : {}),
            'x-or3-account': ownerKey(current) },
        body: JSON.stringify(body),
        signal: options.signal ? AbortSignal.any([current.signal, options.signal]) : current.signal,
    });
    if (owner !== current) throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
    if (response.ok) {
        const value = await response.json() as T;
        if (owner !== current) throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
        return value;
    }
    const payload = await response.json().catch(() => ({})) as {
        data?: { status?: CloudConnectorFailure; account?: string | null; accountId?: string | null }; statusMessage?: string;
    };
    const status = payload.data?.status;
    if (status && Object.hasOwn(cloudConnectorMessages, status))
        throw new CloudConnectorError(cloudConnectorMessages[status], status, payload.data?.account, payload.data?.accountId);
    throw new CloudConnectorError(response.status === 403 ? 'This connector is unavailable here.'
        : payload.statusMessage || 'Couldn’t complete the request. Try again.');
}

function synchronizeTools() {
    const wanted = new Map<string, { row: CloudConnectorRow; action: CloudConnectorRow['actions'][number] }>();
    for (const row of rows.values()) {
        if (row.retired || !row.grant || row.status === 'disconnected') continue;
        for (const action of row.actions) if (row.selectedActions.includes(action.name)) wanted.set(action.toolName, { row, action });
    }
    const signature = (selected: NonNullable<ReturnType<typeof wanted.get>>) => JSON.stringify([selected.row.grant, selected.action]);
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
        const current = owner;
        const tool = useToolRegistry().registerTool(cloudConnectorDefinition(action), async (args, context) => {
            const { threadId } = context;
            if (!threadId || !current || owner !== current || context.workspaceId !== current.workspaceId)
                throw new CloudConnectorError('This connector is unavailable for this chat.');
            await context.assertToolAuthorized?.();
            const connection = rows.get(row.id);
            const readContext = context as ConnectorReadContext;
            const resumeRead = readContext[resumeConnectorReadBinding];
            try {
                const { result, lastUsedAt } = await request<{ result: string; lastUsedAt?: number }>({ operation: 'call',
                    id: row.id, threadId, toolName: name, args, resumeRead },
                    { signal: context.abortSignal });
                await context.assertToolAuthorized?.();
                if (owner === current) updateLastUse(row.id, lastUsedAt);
                if (lastCloudConnectorFailure.value?.connectorId === row.id) lastCloudConnectorFailure.value = null;
                return result;
            } catch (failure) {
                if (owner === current && !context.abortSignal.aborted && failure instanceof CloudConnectorError && failure.status) {
                    lastCloudConnectorFailure.value = { connectorId: row.id, threadId, status: failure.status,
                        account: failure.account ?? rows.get(row.id)?.account ?? null,
                        accountId: failure.accountId ?? rows.get(row.id)?.accountId ?? null };
                    if (failure.status === 'sign-in-expired' && connection?.signIn &&
                        connection.grant === row.grant && connection.grant && connection.accountId &&
                        failure.accountId === connection.accountId && context.messageId && action.calendar !== 'calendar-invitation' &&
                        action.name !== 'send_invitation') {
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
        }, { runtime: 'client', timeoutMs: 26_000, enabled: false, chatOptInKey: CONNECTOR_GRANT_PREFIX + row.grant,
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
        synchronizeTools();
    } catch (failure) {
        if (sequence === loadSequence && owner === current)
            error.value = failure instanceof CloudConnectorError ? failure.message : 'Couldn’t load connectors. Try again.';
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
        cloudCalendarOwner.value = undefined;
        controller?.abort();
        rows.clear();
        synchronizeTools();
        lastCloudConnectorFailure.value = null;
        checking.clear();
        ready.value = false;
        error.value = '';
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
            void reload();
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
    requiresKey: !row.signIn, missingKey: row.status === 'needs-key',
    actions: row.actions.map(action => ({ ...action, write: action.calendar === 'calendar-invitation' })), testing: checking.has(row.id), canEnable: row.status === 'ready' && row.selectedActions.length > 0,
})));

async function mutation<T>(body: object): Promise<T> {
    const current = owner;
    try { return await request<T>(body); }
    finally { if (owner === current) await reload(); }
}

async function test(id: string) {
    const current = owner;
    if (rows.get(id)?.status === 'vault-unavailable' && !rows.get(id)?.grant) {
        await reload();
        return rows.get(id)?.status === 'vault-unavailable' ? 'vault-unavailable' : null;
    }
    checking.add(id);
    try {
        await mutation({ operation: 'test', id });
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
    saved: (db: ReturnType<typeof getDb>) => Promise<boolean>, run: () => Promise<T>) {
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
    if (owner !== current || getDb() !== db || getWorkspaceGeneration() !== generation)
        throw new CloudConnectorError('The signed-in account changed. Open the connector again.');
    return run();
}

async function persistGrants(threadId: string, entries: { id: string; grant: string; enabled: boolean }[], signal?: AbortSignal) {
    await withSyncedConnectorRow('threads', threadId, signal, async db => {
        const thread = await db.threads.get(threadId);
        if (!thread || thread.deleted) throw new CloudConnectorError('This connector is unavailable for this chat.');
        return true;
    }, () => request({ operation: 'grant', threadId, entries }, { signal }));
}

export async function persistCloudDraftGrants(threadId: string, preferences: ChatToolPreferences, signal: AbortSignal) {
    if (!cloudMode.value) return;
    const entries = [...rows.values()].flatMap(row => !row.retired && !row.disconnectPending && row.grant && preferences.tools[CONNECTOR_GRANT_PREFIX + row.grant] === true
        ? [{ id: row.id, grant: row.grant, enabled: true }] : []);
    if (entries.length) await persistGrants(threadId, entries, signal);
}

export const cloudConnectors = {
    ready, supported, error, canManage, list, reload, test,
    selected(id: string, preferences: ChatToolPreferences) {
        const grant = rows.get(id)?.grant;
        return !!grant && preferences.tools[CONNECTOR_GRANT_PREFIX + grant] === true;
    },
    grantKey(id: string) {
        const grant = rows.get(id)?.grant;
        return grant ? CONNECTOR_GRANT_PREFIX + grant : undefined;
    },
    async toggle(id: string, threadId: string, enabled: boolean) {
        const grant = rows.get(id)?.grant;
        if (!grant) throw new CloudConnectorError('This connector is unavailable for this chat.');
        await persistGrants(threadId, [{ id, grant, enabled }]);
    },
    async add(input: { name: string; url: string; clientId?: string; issuer?: string }) {
        return (await mutation<{ id: string }>({ operation: 'add', ...input })).id;
    },
    approve: (id: string, names: readonly string[], revision?: string) => mutation({ operation: 'approve', id, names, revision }),
    remove: (id: string, revision?: string) => mutation({ operation: 'remove', id, revision }),
    disconnect: (id: string) => mutation({ operation: 'disconnect', id }),
    async connect(id: string, key: string) {
        await mutation({ operation: 'key', id, key });
        return 'ready' as const;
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
        row.actions.some(action => action.toolName === read.toolName && action.calendar !== 'calendar-invitation' &&
            action.name !== 'send_invitation' && row.selectedActions.includes(action.name)) ? row : undefined;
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
        const row = rows.get(target.id);
        const thread = await db.threads.get(target.threadId);
        const preferences = await readChatToolPreferences(db, target.threadId);
        if (!current || owner !== current || getDb() !== db || getWorkspaceGeneration() !== generation ||
            !thread || thread.deleted || thread.project_id || !row || row.retired || row.grant !== target.grant || row.revision !== target.revision ||
            !cloudConnectors.selected(target.id, preferences)) throw new CloudConnectorError('This calendar is unavailable for this chat.');
        signal.throwIfAborted();
        dispatch?.();
        const reply = await request<T & { lastUsedAt?: number }>({ operation: 'calendar', mode, invitation, card, requestId,
            ...(mode === 'book' && { preview }) },
            { calendarApproval: true, signal });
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
