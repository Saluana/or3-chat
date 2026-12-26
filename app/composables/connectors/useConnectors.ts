import { computed, ref, shallowReactive } from 'vue';
import { registerChatConnectorsImpl } from './connector-bridge';
import { z } from 'zod';
import { cloudConnectors, cloudGrantUnconfirmed, cloudMode } from '~/utils/connectors/cloud-client';
import { CONNECTOR_APPROVAL_WAIT_MS, connectorApproval, connectorModelDescription, connectorPermission, connectorPermissionSchema,
    connectorPermissionUpdate, connectorUncertainResult, discoveredConnectorPermissions, isConnectorRead, mustAskConnectorAction,
    type CloudConnectorBinding, type CloudConnectorFailure, type ConnectorPermission } from '~~/shared/chat/cloud-connectors';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import { readChatToolPreferences, type ChatToolPreferences } from '~/utils/chat/tool-preferences';
import { useToolRegistry, type RegisteredTool } from '~/utils/chat/tool-registry';
import { classifyConnectorAction } from '~/utils/connectors/action-policy';
import { connectorToolParameters } from '~/utils/connectors/tool-parameters';
import { asConnectorRecord, CONNECTOR_ACTION_TIMEOUT_MS, ConnectorRequestError, withMcpSession, type McpSession } from '~/utils/connectors/mcp-client';
import { microsoftLearn } from '~/utils/connectors/preset';
import { CONNECTOR_TOOL_PREFIX, connectorImages, isConnectorToolName, readConnectorResult, serializeConnectorResult } from '~/utils/connectors/connector-result';
import { saveConnectorImages } from '~/utils/connectors/chat-files';
import { calendarModelResult, calendarOperation, calendarProposalParameters, checkedCalendarReply, readCalendarResult,
    type CalendarTarget } from '~/utils/connectors/calendar-actions';
import { bindCalendarCredential, discardLegacyCalendarFingerprint, readCalendarCredentialTag } from '~/utils/connectors/calendar-credential-binding';
import { bookCalendarInvitation, calendarWritePrefix, findCalendarInvitation, type CalendarWriteConnection } from '~/utils/connectors/write-actions';
import { onConnectorWriteDispatched, withConnectorReview, type ConnectorReviewContext } from '~/utils/connectors/action-review';
import { captureWorkspaceOperation } from '~/utils/chat/workspace-access';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { CONNECTOR_GRANT_PREFIX, DEVICE_CONNECTOR_TOOL_PREFIX, isDeviceConnectorToolName } from '~~/shared/chat/connector-tool-names';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { connectorValues, widgetReadAllowed, type WidgetConnector } from '~~/shared/workspace-chat-home/connector';
import { validateToolArguments, validateToolDefinition, type JsonSchemaObject } from '~~/shared/chat/tool-schema';
import { createRuntimeUuid } from '~~/shared/runtime-id';

export type ConnectorTestStatus = 'ready' | ConnectorRequestError['status'] | CloudConnectorFailure;
export type ConnectorStatus = 'untested' | 'disconnected' | ConnectorTestStatus;

const storagePrefix = 'or3.connectors.';
// Separate from anonymous/static storage, which is scoped to the browser origin.
const deviceStoragePrefix = 'or3.device-connectors.';
interface DeviceScope {
    ownerKey: string;
    workspaceId: string;
    recheck: () => Promise<boolean>;
}
let deviceScope: DeviceScope | undefined;
const namespace = () => deviceScope ? deviceStoragePrefix + encodeURIComponent(deviceScope.ownerKey) + ':' : storagePrefix;
const workspaceAllowed = (workspaceId: string | null) =>
    deviceScope ? deviceScope.workspaceId === workspaceId && getActiveWorkspaceId() === workspaceId
        : workspaceId === null || workspaceId === 'local';

async function requireCurrentDeviceScope() {
    const scope = deviceScope;
    if (scope && (!workspaceAllowed(scope.workspaceId) || !await scope.recheck() || scope !== deviceScope || !workspaceAllowed(scope.workspaceId))) {
        throw new Error('Device connectors are not available for this chat.');
    }
}
const validActionName = /^[A-Za-z0-9_.-]{1,128}$/;
const actionSchema = z.object({
    name: z.string().regex(validActionName),
    label: z.string(),
    toolName: z.string().refine(isConnectorToolName),
    description: z.string(),
    instructions: z.string().max(1200).optional(),
    readOnly: z.boolean().optional(),
    alwaysAsk: z.boolean().optional(),
    parameters: z.custom<JsonSchemaObject>(value => asConnectorRecord(value)?.type === 'object'),
    calendar: z.enum(['calendar-times', 'calendar-invitation']).optional(),
});
const connectorSchema = z.object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    url: z.string().max(2048).refine(url => normalizeAddress(url) === url),
    grant: z.string().uuid(),
    revision: z.string().uuid().optional(),
    disconnected: z.boolean(),
    requiresKey: z.boolean(),
    credentialFingerprint: z.string().transform(readCalendarCredentialTag).optional(),
    compatibility: z.enum(['unknown', 'compatible', 'incompatible']),
    lastTestedAt: z.number().nullable(),
    lastUsedAt: z.number().nullable(),
    actions: z.array(actionSchema),
    selectedActions: z.array(z.string()),
    actionModes: z.record(z.string(), connectorPermissionSchema).optional(),
});
type SavedConnector = z.infer<typeof connectorSchema>;
type SavedAction = SavedConnector['actions'][number];

function normalizeAddress(address: string) {
    try {
        const url = new URL(address.trim());
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
            url.username || url.password || url.hash || url.search || url.href.length > 2048) return;
        return url.href;
    } catch { return; }
}

const supported = ref(false);
const ready = ref(false);
const storageError = ref('');
const saved = shallowReactive(new Map<string, SavedConnector>());
const keys = shallowReactive(new Map<string, string>());
const temporaryFailures = shallowReactive(new Set<string>());
const checking = shallowReactive(new Map<string, AbortController>());
const lifetimes = new Map<string, AbortController>();
const registrations = new Map<string, Map<string, { tool: RegisteredTool; signature: string; category: string }>>();

const eligible = (entry: SavedConnector) => !entry.disconnected && entry.compatibility === 'compatible'
    && entry.selectedActions.length > 0;
const needsKey = (entry: SavedConnector) => entry.requiresKey && !keys.has(entry.id);
const grantKey = (entry: SavedConnector) => CONNECTOR_GRANT_PREFIX + entry.grant;
const entryRevision = (entry: SavedConnector) => entry.revision ?? entry.grant;
const isSelected = (entry: SavedConnector, preferences: ChatToolPreferences) =>
    preferences.connectorsEnabled !== false && preferences.tools[grantKey(entry)] === true;

function connectorStatus(entry: SavedConnector): ConnectorStatus {
    if (entry.disconnected) return 'disconnected';
    if (entry.compatibility === 'incompatible') return 'incompatible';
    if (temporaryFailures.has(entry.id)) return 'temporary-failure';
    if (needsKey(entry)) return 'needs-key';
    return entry.compatibility === 'compatible' ? 'ready' : 'untested';
}

const connectors = computed(() => Array.from(saved.values(), entry => ({
    id: entry.id, name: entry.name, url: entry.url, revision: entryRevision(entry),
    cloud: false as const, anonymous: false, signIn: false, account: null, accountId: null, disconnectPending: false,
    status: connectorStatus(entry), testing: checking.has(entry.id),
    // Independent of status: a temporary failure can outrank a missing key.
    requiresKey: entry.requiresKey, missingKey: needsKey(entry), compatibility: entry.compatibility,
    lastTestedAt: entry.lastTestedAt, lastUsedAt: entry.lastUsedAt,
    selectedActions: [...entry.selectedActions],
    actions: entry.actions.map(action => ({
        name: action.name, label: action.label, toolName: action.toolName, description: action.description,
        write: action.calendar === 'calendar-invitation', readOnly: action.readOnly, mode: connectorPermission(entry, action),
        alwaysAsk: mustAskConnectorAction(action), personalAuto: false, workspaceMode: connectorPermission(entry, action),
    })),
    canEnable: eligible(entry), retired: false,
})));
const pickerConnectors = computed(() => connectors.value.filter(entry => entry.compatibility !== 'incompatible'));

export function missingConnectorKeys(preferences: ChatToolPreferences) {
    if (!supported.value) return [];
    return Array.from(saved.values())
        .filter(entry => eligible(entry) && isSelected(entry, preferences) && needsKey(entry)
            && !preferences.automaticConnectorGrants?.includes(grantKey(entry)))
        .map(({ id, name }) => ({ id, name, message: `${name} needs your key again.` }));
}

function readStored(id: string): SavedConnector | undefined {
    const value = localStorage.getItem(namespace() + id);
    if (!value) return;
    try {
        const result = connectorSchema.safeParse(JSON.parse(value));
        if (result.success && result.data.id === id &&
            result.data.actions.every(action => deviceScope ? isDeviceConnectorToolName(action.toolName) && !action.calendar && isConnectorRead(action)
                : !isDeviceConnectorToolName(action.toolName)) &&
            (!deviceScope || result.data.url.startsWith('https://'))) return result.data;
    } catch { return; }
}

function requireSaved(id: string): SavedConnector {
    const entry = saved.get(id);
    if (!supported.value || !entry) throw new Error('This connector is unavailable.');
    return entry;
}

function save(entry: SavedConnector, changeRevision = true) {
    if (changeRevision) entry = { ...entry, revision: createRuntimeUuid() };
    try {
        localStorage.setItem(namespace() + entry.id, JSON.stringify(entry));
    } catch {
        throw new Error('Could not save connector settings on this device.');
    }
    applyEntry(entry.id, entry);
    return entryRevision(entry);
}

class StaleConnectorSettings extends Error {
    constructor() { super('This connector changed in another operation. Refresh its settings and try again.'); }
}

function withStoredEntry<T>(id: string, operation: (current: SavedConnector | undefined) => T) {
    const scope = deviceScope;
    return navigator.locks.request(namespace() + id, () => {
        if (!supported.value || scope !== deviceScope || (scope && !workspaceAllowed(scope.workspaceId))) throw new Error('Connectors are unavailable on this site.');
        return operation(readStored(id));
    });
}

function withCurrentEntry<T>(expected: SavedConnector, operation: (current: SavedConnector) => T) {
    return withStoredEntry(expected.id, current => {
        if (!current || entryRevision(current) !== entryRevision(expected)) {
            applyEntry(expected.id, current);
            throw new StaleConnectorSettings();
        }
        return operation(current);
    });
}

// Last use is best-effort metadata. Never turn a confirmed remote booking into an uncertain one.
async function recordLastUse(origin: SavedConnector) {
    const at = Date.now();
    try {
        await withStoredEntry(origin.id, latest => {
            if (latest?.grant === origin.grant && latest.url === origin.url &&
                latest.credentialFingerprint === origin.credentialFingerprint && at > (latest.lastUsedAt ?? 0))
                save({ ...latest, lastUsedAt: at }, false);
        });
    } catch { /* Storage may fill after the service completes the operation. */ }
}

function expectEntry(id: string, revision?: string) {
    const entry = saved.get(id);
    if (supported.value && revision !== undefined && (!entry || entryRevision(entry) !== revision))
        throw new StaleConnectorSettings();
    if (!supported.value || !entry) throw new Error('This connector is unavailable.');
    return entry;
}

function retire(id: string) {
    lifetimes.get(id)?.abort();
    lifetimes.delete(id);
    checking.get(id)?.abort();
    checking.delete(id);
    keys.delete(id);
    temporaryFailures.delete(id);
}

function lifetime(id: string) {
    let controller = lifetimes.get(id);
    if (!controller) {
        controller = new AbortController();
        lifetimes.set(id, controller);
    }
    return controller.signal;
}

const remoteDefinition = (action: SavedAction) => ({
    type: 'function' as const,
    function: { name: action.toolName, description: action.description, parameters: action.parameters },
    ui: { label: action.label },
});

const toolDefinition = (action: SavedAction, connectorName: string) => {
    const definition = remoteDefinition(action);
    if (action.calendar === 'calendar-times') definition.function.description =
        'Find times for an organizer and guest. Available times appear in an interactive card.';
    if (action.calendar === 'calendar-invitation') {
        definition.function.description = 'Propose an invitation for review using a slot ID returned by Find times. This does not send the invitation.';
        definition.function.parameters = calendarProposalParameters;
    }
    definition.function.description = connectorModelDescription(definition.function.description, action.instructions, connectorName);
    return definition;
};

const sameAction = (left: SavedAction, right: SavedAction) => left.calendar === right.calendar &&
    left.label === right.label && isConnectorRead(left) === isConnectorRead(right) &&
    mustAskConnectorAction(left) === mustAskConnectorAction(right) && toolDefinitionEquals(remoteDefinition(left), remoteDefinition(right));

function discoverActions(entry: SavedConnector, value: unknown[], key?: string, retainedKey = key) {
    const echoesKey = (field: unknown) => containsConnectorKey(field, key) ||
        (retainedKey !== key && containsConnectorKey(field, retainedKey));
    const actions = new Map<string, SavedAction>();
    const previous = new Map(entry.actions.map(action => [action.name, action.toolName]));
    const names = new Set<string>();
    for (const item of value) {
        const raw = asConnectorRecord(item);
        if (!raw) continue;
        const name = raw.name;
        if (typeof name !== 'string' || !validActionName.test(name) || name === '__proto__') continue;
        if (names.has(name)) { actions.delete(name); continue; }
        names.add(name);
        const policy = classifyConnectorAction(raw);
        if (!policy || echoesKey(raw)) continue;
        const { calendar, readOnly, alwaysAsk } = policy;
        if (deviceScope && (calendar || !isConnectorRead(policy))) continue;
        const title = calendar === 'calendar-invitation' ? 'Send invitations'
            : raw.title ?? asConnectorRecord(raw.annotations)?.title;
        const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').trim();
        const label = (typeof title === 'string' && title.trim() ? title.trim() :
            words ? words[0]!.toUpperCase() + words.slice(1) : 'Search').slice(0, 120);
        const parsed = actionSchema.safeParse({
            name, label,
            toolName: previous.get(name) ?? (deviceScope ? DEVICE_CONNECTOR_TOOL_PREFIX : CONNECTOR_TOOL_PREFIX) + createRuntimeUuid(),
            description: typeof raw.description === 'string' ? raw.description.slice(0, 2000) : label,
            parameters: connectorToolParameters(raw.inputSchema), calendar, readOnly, alwaysAsk,
        });
        if (!parsed.success || echoesKey(parsed.data) || !validateToolDefinition(remoteDefinition(parsed.data)).valid) continue;
        actions.set(name, parsed.data);
    }
    return [...actions.values()];
}

function syncRegistrations(id: string, entry?: SavedConnector) {
    const existing = registrations.get(id) ?? new Map<string, { tool: RegisteredTool; signature: string; category: string }>();
    const actions = entry && eligible(entry) ? entry.actions.filter(action => entry.selectedActions.includes(action.name)) : [];
    const optInKey = entry && grantKey(entry);
    for (const [name, registration] of existing) {
        if (registration.category !== entry?.name || !actions.some(action => action.toolName === name && registration.tool.chatOptInKey === optInKey && registration.signature === JSON.stringify(action))) {
            registration.tool.dispose();
            existing.delete(name);
        }
    }
    if (entry) for (const action of actions) {
        if (existing.has(action.toolName) || !validateToolDefinition(toolDefinition(action, entry.name)).valid) continue;
        const signature = JSON.stringify(action);
        const approved = (candidate?: SavedConnector) => candidate?.grant === entry.grant &&
            candidate.url === entry.url && eligible(candidate) && candidate.selectedActions.includes(action.name) &&
            candidate.actions.some(item => item.toolName === action.toolName && JSON.stringify(item) === signature);
        const definition = toolDefinition(action, entry.name);
        const tool = useToolRegistry().registerTool({ ...definition, ui: { ...definition.ui, category: entry.name } }, async (args, context) => {
            const { threadId, workspaceId } = context;
            const unavailable = () => new Error('This connector is unavailable for this chat.');
            if (!threadId || !workspaceAllowed(workspaceId) || (deviceScope && context.projectId)) throw unavailable();
            const scope = deviceScope;
            if (scope) await requireCurrentDeviceScope();
            if (scope !== deviceScope || !workspaceAllowed(workspaceId)) throw unavailable();
            const db = getDb();
            const generation = getWorkspaceGeneration();
            const storedAtStart = readStored(id);
            if (!storedAtStart || !approved(storedAtStart)) throw unavailable();
            const current = storedAtStart;
            const mode = connectorPermission(current, action);
            const needsReview = mode === 'ask' && action.calendar !== 'calendar-invitation';
            const key = keys.get(id);
            const signal = AbortSignal.any([lifetime(id), context.abortSignal]);
            const findTimes = current.actions.find(item => item.calendar === 'calendar-times' &&
                current.selectedActions.includes(item.name));
            const assertConnection = () => {
                // Catch a disconnect from another tab before its storage event arrives.
                const stored = readStored(id);
                if (current.grant !== entry.grant || !stored || !approved(stored) ||
                    stored.credentialFingerprint !== current.credentialFingerprint || connectorPermission(stored, action) !== mode ||
                    (needsReview && entryRevision(stored) !== entryRevision(current)) ||
                    keys.get(id) !== key || (stored.requiresKey && !key))
                    throw new ConnectorRequestError('temporary-failure');
                if (action.calendar === 'calendar-invitation' && (!findTimes ||
                    connectorPermission(stored, findTimes) !== 'auto' || !stored.actions.some(item => sameAction(item, findTimes))))
                    throw new Error('Enable Find times for this calendar before proposing an invitation.');
                signal.throwIfAborted();
            };
            const assertGrant = async (assertReadPolicy?: () => Promise<void>) => {
                await context.assertToolAuthorized?.();
                const preferences = await readChatToolPreferences(db, threadId);
                if (!isSelected(current, preferences) || getDb() !== db || getWorkspaceGeneration() !== generation)
                    throw unavailable();
                await assertReadPolicy?.();
                assertConnection();
            };
            if (containsConnectorKey(args, key)) throw new Error('Private information was withheld.');
            const runAction = async () => {
                const dispatch = { dispatched: false };
                const write = action.calendar !== 'calendar-invitation' && !isConnectorRead(action);
                const beforeDispatch = () => {
                    dispatch.dispatched = true;
                    if (write) (context as ConnectorReviewContext)[onConnectorWriteDispatched]?.();
                };
                let result: string;
                try {
                    async function withAction<T>(
                        operation: (session: McpSession, listed: unknown[]) => Promise<T>,
                        assertReadPolicy?: () => Promise<void>,
                    ) {
                        if (action.calendar === 'calendar-invitation') assertConnection();
                        if (assertReadPolicy) await assertGrant(assertReadPolicy);
                        return withMcpSession(current.url, key, async session => {
                            const listed = await session.list();
                            const matches = listed.filter(item => asConnectorRecord(item)?.name === action.name);
                            const [fresh] = matches.length === 1 ? discoverActions(current, matches, key) : [];
                            if (!fresh || !sameAction(action, fresh)) {
                                await withCurrentEntry(current, latest => {
                                    // Recorded as Off so the next check can't treat the changed action as returning.
                                    save({ ...latest, actions: latest.actions.filter(item => item.name !== action.name),
                                        selectedActions: latest.selectedActions.filter(name => name !== action.name),
                                        actionModes: { ...latest.actionModes, [action.name]: 'off' } });
                                }).catch(() => { /* The current call still fails closed. */ });
                                throw new ConnectorRequestError('temporary-failure', `Test ${current.name} again in Connectors before using it in chat.`);
                            }
                            return operation(session, listed);
                        }, signal, () => assertGrant(assertReadPolicy));
                    }
                    if (!action.calendar) {
                        result = await withAction(async session => {
                            const reply = await session.call(action.name, args, beforeDispatch);
                            const images = await connectorImages(reply);
                            const serialized = serializeConnectorResult(reply, key, current.url === microsoftLearn.url &&
                                (action.name === 'microsoft_docs_search' || action.name === 'microsoft_code_sample_search'), images);
                            await saveConnectorImages(images, () => {
                                if (getDb() !== db || getWorkspaceGeneration() !== generation) throw unavailable();
                                signal.throwIfAborted();
                            });
                            return serialized;
                        });
                    } else {
                        const write = current.actions.find(item => item.calendar === 'calendar-invitation'
                            && current.selectedActions.includes(item.name));
                        const target = write && {
                            id, tool: write.toolName, grant: current.grant, revision: entryRevision(current),
                            threadId, projectId: context.projectId ?? null, service: current.name,
                        };
                        result = await calendarModelResult(action.calendar, args, target, async participants => {
                            let assertReadPolicy: (() => Promise<void>) | undefined;
                            if (action.calendar === 'calendar-invitation' && findTimes && context.projectId) {
                                const projectId = context.projectId;
                                const scope = captureWorkspaceOperation(context);
                                const { assertProjectToolAllowed } = await import('~/utils/projects/context');
                                assertReadPolicy = () =>
                                    assertProjectToolAllowed(scope, threadId, findTimes.toolName, participants, undefined, projectId);
                            }
                            const reply = await withAction(async (session, listed) => {
                                if (action.calendar === 'calendar-invitation') {
                                    const definition = assertCalendarOperation(listed, 'find_times', key);
                                    const [fresh] = discoverActions(current, [definition], key);
                                    if (!findTimes || !fresh || !sameAction(findTimes, fresh))
                                        throw new Error('Test this calendar again before proposing an invitation.');
                                }
                                return session.call('find_times', participants, beforeDispatch);
                            }, assertReadPolicy);
                            if (assertReadPolicy) await assertGrant(assertReadPolicy);
                            return reply;
                        }, key ? [key] : []);
                        if (containsConnectorKey(result, key)) throw new Error('Private information was withheld.');
                    }
                } catch (error) {
                    if (dispatch.dispatched && write) return connectorUncertainResult();
                    if (!signal.aborted && saved.get(id)?.grant === current.grant && keys.get(id) === key &&
                        error instanceof ConnectorRequestError) {
                        if (error.status === 'needs-key') {
                            try {
                                await withStoredEntry(id, latest => {
                                    if (latest?.grant !== current.grant || latest.url !== current.url ||
                                        signal.aborted || keys.get(id) !== key) return;
                                    keys.delete(id);
                                    temporaryFailures.delete(id);
                                    if (!latest.requiresKey) save({ ...latest, requiresKey: true });
                                });
                            } catch { /* A newer change or a failed write cannot restore the old settings. */ }
                        } else temporaryFailures.add(id);
                    }
                    throw error;
                }
                if (!write) await assertGrant();
                if (!readConnectorResult(result)?.isError) await recordLastUse(current);
                temporaryFailures.delete(id);
                return result;
            };
            if (!needsReview) return runAction();
            await assertGrant();
            const preview = connectorApproval({ requestId: createRuntimeUuid(), connectorId: id, revision: entryRevision(current),
                grant: current.grant, threadId, toolName: action.toolName, service: current.name,
                action: action.label, alwaysAsk: mustAskConnectorAction(action) });
            return withConnectorReview(context, preview, signal, async decision => {
                await assertGrant();
                const result = await runAction();
                if (decision === 'always') {
                    const value = asConnectorRecord(JSON.parse(result));
                    const outcome = readConnectorResult(value);
                    if (outcome && !outcome.isError && value?.kind !== 'connector-decision') {
                        const revision = await setActionPermission(id, action.name, 'auto', entryRevision(current)).catch(() => undefined);
                        const calendar = readCalendarResult(value);
                        if (revision && calendar?.kind === 'calendar-times' && calendar.choices.target) {
                            // The settings lock verified the card's original revision before saving the permission.
                            calendar.choices.target.revision = revision;
                            return JSON.stringify({ ...value, ...calendar });
                        }
                    }
                }
                return result;
            });
        }, {
            runtime: 'client',
            timeoutMs: CONNECTOR_ACTION_TIMEOUT_MS + CONNECTOR_APPROVAL_WAIT_MS + 10_000,
            enabled: false,
            chatOptInKey: optInKey,
            workflowPolicy: isConnectorRead(action) ? { sideEffect: 'none' } : undefined,
            available: context => {
                const current = saved.get(id);
                if (!supported.value || !workspaceAllowed(context.workspaceId) ||
                    current?.grant !== entry.grant || needsKey(current)) return false;
                const stored = readStored(id);
                return Boolean(stored && approved(stored) && !needsKey(stored) &&
                    stored.credentialFingerprint === current.credentialFingerprint);
            },
        });
        existing.set(action.toolName, { tool, signature, category: entry.name });
    }
    if (existing.size) registrations.set(id, existing);
    else registrations.delete(id);
}

function assertCalendarOperation(listed: unknown[], name: 'find_times' | 'check_time' | 'find_invitation', key?: string) {
    const matches = listed.map(asConnectorRecord).filter(item => item?.name === name);
    const [raw] = matches;
    if (matches.length !== 1 || !raw || containsConnectorKey(raw, key) ||
        calendarOperation(raw) !== (name === 'find_times' ? 'calendar-times' : name))
        throw new Error('This calendar no longer supports invitations.');
    return raw;
}

export function requirePrivateCalendarDraft(target: CalendarTarget, text: string) {
    if (cloudMode.value) return;
    const entry = readStored(target.id);
    const key = keys.get(target.id);
    if (!entry || entry.disconnected || entry.grant !== target.grant ||
        (entry.requiresKey && (!key || entry.credentialFingerprint !== saved.get(target.id)?.credentialFingerprint)))
        throw new Error('Reconnect the calendar before saving invitation changes.');
    if (entry.requiresKey && entryRevision(entry) !== target.revision)
        throw new Error('Prepare a new invitation before saving changes.');
    if (containsConnectorKey(text, key)) throw new Error('Remove your connection key from the invitation.');
}

export function staticCalendarConnection(target: CalendarTarget, cardSignal: AbortSignal): CalendarWriteConnection {
    const { id, threadId, tool, projectId } = target;
    const signal = AbortSignal.any([cardSignal, lifetime(id)]);
    const scope = captureWorkspaceOperation({
        threadId, workspaceId: 'local', subject: null, messageId: null, callId: '', requestId: '', abortSignal: signal,
    });
    const initial = requireSaved(id);
    const key = keys.get(id);
    const credentialFingerprint = key ? initial.credentialFingerprint : null;
    const run = async <T>(
        args: Record<string, unknown>, operation: Parameters<typeof withMcpSession<T>>[2], lookup = false,
    ) => {
        const canUse = (entry: SavedConnector) => entry.grant === target.grant &&
            (lookup || entryRevision(entry) === target.revision) &&
            entry.credentialFingerprint === initial.credentialFingerprint &&
            eligible(entry) && keys.get(id) === key && !(entry.requiresKey && !key) &&
            entry.actions.some(action => action.toolName === tool && action.calendar === 'calendar-invitation'
                && entry.selectedActions.includes(action.name));
        const { assertProjectToolAllowed } = await import('~/utils/projects/context');
        const assertGrant = async () => {
            const thread = await scope.db.threads.get(threadId);
            await assertProjectToolAllowed(scope, threadId, tool, args, undefined, projectId, true);
            const prefs = await readChatToolPreferences(scope.db, threadId);
            const stored = readStored(id);
            scope.assertCurrent('write');
            if (!supported.value || !thread || thread.deleted || !stored || !canUse(stored) || !isSelected(stored, prefs))
                throw new Error('This calendar is unavailable for this chat.');
        };
        if (!canUse(initial) || containsConnectorKey(args, key) || (lookup && key && !credentialFingerprint))
            throw new Error('This calendar is unavailable for this chat.');
        const result = await withMcpSession(initial.url, key, operation, signal, assertGrant);
        if (lookup) await assertGrant();
        if (result !== undefined) await recordLastUse(initial);
        return result;
    };
    return {
        credentialFingerprint,
        book: (invitation, requestId, beforeDispatch) => run(invitation, async session => {
            const listed = await session.list();
            const current = requireSaved(id);
            const original = current.actions.find(action => action.toolName === tool);
            const matches = listed.filter(raw => asConnectorRecord(raw)?.name === 'send_invitation');
            const [fresh] = matches.length === 1 ? discoverActions(current, matches, key) : [];
            if (!original || !fresh || !sameAction(original, fresh))
                throw new Error('Check this calendar again before sending invitations.');
            assertCalendarOperation(listed, 'check_time', key);
            return bookCalendarInvitation(invitation, requestId, async (name, args, dispatch) =>
                checkedCalendarReply(await session.call(name, args, dispatch), key), beforeDispatch);
        }),
        find: (invitation, requestId) => run(invitation, async session => {
            const definition = assertCalendarOperation(await session.list(), 'find_invitation', key);
            const properties = asConnectorRecord(asConnectorRecord(definition.inputSchema)?.properties);
            const { organizer, guest, slot, destination, text, account } = invitation;
            const details = Object.fromEntries(Object.entries({ organizer, guest, slot, destination, text, account })
                .filter(([name, value]) => value !== undefined && properties && Object.hasOwn(properties, name)));
            return findCalendarInvitation(requestId, async (name, args) =>
                checkedCalendarReply(await session.call(name, args), key), details);
        }, true).then(outcome => outcome ?? 'unknown'),
    };
}

function applyEntry(id: string, entry?: SavedConnector) {
    const previous = saved.get(id);
    if (!entry || (previous && previous.grant !== entry.grant)) retire(id);
    else if (previous?.credentialFingerprint !== entry.credentialFingerprint) keys.delete(id);
    if (entry) saved.set(id, entry);
    else saved.delete(id);
    syncRegistrations(id, entry);
}

/** Client plugin owns registration and the lifetime of all in-memory credentials. */
export function startConnectors(authEnabled: boolean, scope?: DeviceScope) {
    deviceScope = scope;
    function clear() {
        supported.value = false;
        for (const id of saved.keys()) applyEntry(id);
    }
    function load() {
        clear();
        ready.value = false;
        storageError.value = '';
        supported.value = Boolean(navigator.locks) && (scope
            ? deviceScope === scope && workspaceAllowed(scope.workspaceId)
            : !authEnabled && getActiveWorkspaceId() === null);
        const prefix = namespace();
        if (supported.value) {
            try {
                for (const key of Object.keys(localStorage)) {
                    if (!scope && (key.startsWith(prefix) || key.startsWith(calendarWritePrefix)))
                        discardLegacyCalendarFingerprint(key);
                    if (!key.startsWith(prefix)) continue;
                    const id = key.slice(prefix.length);
                    applyEntry(id, readStored(id));
                }
            } catch { storageError.value = 'Could not load connectors saved on this device.'; }
        }
        ready.value = true;
    }
    function onStorage(event: StorageEvent) {
        if (!supported.value || event.storageArea !== localStorage) return;
        if (event.key === null) load();
        else if (event.key.startsWith(namespace())) {
            const id = event.key.slice(namespace().length);
            const entry = readStored(id);
            const previous = saved.get(id);
            if (entry?.requiresKey && !entry.credentialFingerprint && previous && entryRevision(previous) !== entryRevision(entry))
                keys.delete(id);
            applyEntry(id, entry);
        }
    }
    const unsubscribe = subscribeActiveWorkspaceDb(load);
    window.addEventListener('storage', onStorage);
    load();
    return () => {
        unsubscribe();
        window.removeEventListener('storage', onStorage);
        clear();
        if (deviceScope === scope) deviceScope = undefined;
        ready.value = false;
    };
}

type ConnectorInput = { name: string; url: string; key?: string };

function parseKey(input?: string) {
    const key = input?.trim() || undefined;
    if (key && (!/^[A-Za-z0-9._~+/-]+=*$/.test(key) || key.length > 4096))
        throw new Error('Enter a valid key.');
    return key;
}

function saveConnector(input: ConnectorInput & { id?: undefined }): string;
function saveConnector(input: ConnectorInput & { id: string; revision?: string }): Promise<string>;
function saveConnector(input: ConnectorInput & { id?: string; revision?: string }): string | Promise<string>;
function saveConnector(input: ConnectorInput & { id?: string; revision?: string }) {
    if (!supported.value) throw new Error('Connectors are unavailable on this site.');
    const name = input.name.trim();
    const url = normalizeAddress(input.url);
    if (!name || name.length > 120) throw new Error('Enter a name of up to 120 characters.');
    if (!url || (deviceScope && !url.startsWith('https://'))) throw new Error('Enter a secure web address without a key or other details in the address.');
    const key = parseKey(input.key);
    const fields = [input.name, input.url, name, url];
    const write = (previous?: SavedConnector) => {
        const retainedKey = previous && keys.get(previous.id);
        if (containsConnectorKey(fields, key) || (retainedKey !== key && containsConnectorKey(fields, retainedKey)))
            throw new Error('Enter the key separately.');
        const entry: SavedConnector = previous?.url === url ? { ...previous, name } : {
            id: previous?.id ?? createRuntimeUuid(), name, url, grant: createRuntimeUuid(),
            requiresKey: false, disconnected: false, compatibility: 'unknown',
            lastTestedAt: null, lastUsedAt: previous?.lastUsedAt ?? null, actions: [], selectedActions: [], actionModes: {},
        };
        save(entry);
        return entry.id;
    };
    // New entries have a unique storage key and cannot race an existing edit.
    if (!input.id) return write();
    return withCurrentEntry(expectEntry(input.id, input.revision), write);
}

async function setActionPermission(id: string, name: string, mode: ConnectorPermission, revision?: string) {
    return withCurrentEntry(expectEntry(id, revision), entry => {
        const action = entry.actions.find(action => action.name === name);
        if (!action || (mode === 'auto' && mustAskConnectorAction(action)))
            throw new Error('This choice is unavailable for this action.');
        return connectorPermission(entry, action) === mode
            ? entryRevision(entry) : save({ ...entry, ...connectorPermissionUpdate(entry, name, mode) });
    });
}

async function setSelectedActions(id: string, names: readonly string[], revision?: string) {
    const selectedActions = [...new Set(names)];
    await withCurrentEntry(expectEntry(id, revision), entry => {
        if (selectedActions.some(name => !entry.actions.some(action => action.name === name)))
            throw new Error('Check this connector again before choosing what it can do.');
        save({ ...entry, selectedActions, actionModes: Object.fromEntries(
            [
            ...Object.entries(entry.actionModes ?? {}).filter(([name]) => !entry.actions.some(action => action.name === name)
                || (entry.selectedActions.includes(name) && selectedActions.includes(name))),
            // Record turned-off actions so a later check can't switch them back on by default.
            ...entry.actions.filter(action => !selectedActions.includes(action.name)).map(action => [action.name, 'off'] as const),
        ],
        ) });
    });
}

async function check(id: string, input: { key?: string; revision?: string } = {}, reconnect = false): Promise<ConnectorTestStatus | null> {
    const controller = new AbortController();
    try {
        const entry = expectEntry(id, input.revision);
        const scope = deviceScope;
        if (scope) {
            await requireCurrentDeviceScope();
            if (scope !== deviceScope) return null;
            expectEntry(id, entryRevision(entry));
        }
        const retainedKey = keys.get(id);
        const key = input.key === undefined ? retainedKey : parseKey(input.key);
        const fields = [entry.url, entry.name];
        if (containsConnectorKey(fields, key) || (retainedKey !== key && containsConnectorKey(fields, retainedKey)))
            throw new Error('Enter the key separately.');
        checking.get(id)?.abort();
        checking.set(id, controller);
        // Do not send a key to an address that was already revoked in another tab.
        const stillCurrent = () => !controller.signal.aborted && keys.get(id) === retainedKey;
        if (!await withCurrentEntry(entry, stillCurrent)) return null;
        let actions: SavedAction[] = [];
        let status: ConnectorTestStatus = 'ready';
        try {
            const { raw, instructions } = await withMcpSession(entry.url, key, async session => {
                const raw = await session.list();
                return { raw, instructions: session.instructions(retainedKey && retainedKey !== key ? [retainedKey] : []) };
            }, controller.signal);
            actions = discoverActions(entry, raw, key, retainedKey);
            // Re-parse so field order matches a stored copy: approval compares the two as JSON.
            if (instructions) actions = actions.map(action => actionSchema.parse({ ...action, instructions }));
            if (actions.some(action => action.calendar === 'calendar-invitation')) {
                try {
                    for (const name of ['find_times', 'check_time', 'find_invitation'] as const) {
                        assertCalendarOperation(raw, name, key);
                        if (retainedKey !== key) assertCalendarOperation(raw, name, retainedKey);
                    }
                } catch { actions = actions.filter(action => action.calendar !== 'calendar-invitation'); }
            }
            if (!actions.length) status = 'incompatible';
        } catch (error) {
            status = error instanceof ConnectorRequestError ? error.status : 'temporary-failure';
        }
        const tracksCalendarWrites = entry.credentialFingerprint || actions.some(action => action.calendar === 'calendar-invitation');
        const fingerprint = status === 'ready' && key && tracksCalendarWrites ? await bindCalendarCredential(entry.grant, key) : undefined;
        return await withCurrentEntry(entry, latest => {
            if (!stillCurrent()) return null;
            const next = { ...latest, lastTestedAt: Date.now() };
            if (status === 'ready') {
                next.compatibility = 'compatible';
                next.requiresKey = latest.requiresKey || Boolean(key);
                next.credentialFingerprint = fingerprint;
                next.actions = actions;
                Object.assign(next, discoveredConnectorPermissions(latest, actions, sameAction));
                if (reconnect && (key || !next.requiresKey)) next.disconnected = false;
            }
            if (status === 'needs-key') next.requiresKey = true;
            if (status === 'incompatible') next.compatibility = 'incompatible';
            save(next);
            if (status === 'needs-key' || status === 'ready' && (!key || next.disconnected)) keys.delete(id);
            else if (status === 'ready' && key) keys.set(id, key);
            if (status === 'temporary-failure') temporaryFailures.add(id);
            else temporaryFailures.delete(id);
            return status === 'ready' && needsKey(next) ? 'needs-key' : status;
        });
    } catch (error) {
        if (error instanceof StaleConnectorSettings || controller.signal.aborted) return null;
        throw error;
    } finally {
        if (checking.get(id) === controller) checking.delete(id);
    }
}

async function disconnect(id: string, revision?: string) {
    await withCurrentEntry(expectEntry(id, revision), entry =>
        save({ ...entry, grant: createRuntimeUuid(), disconnected: true }));
}

async function removeConnector(id: string, revision?: string) {
    await withCurrentEntry(expectEntry(id, revision), () => {
        try { localStorage.removeItem(namespace() + id); }
        catch { throw new Error('Could not remove this connector from this device.'); }
        applyEntry(id);
    });
}

// Dashboard owns credential lifetime. The model only sees catalog metadata
// from list_widget_connectors, never these per-member grant identifiers.
export function widgetReads() {
    if (cloudMode.value) return cloudConnectors.widgetRows.value.flatMap(entry =>
        entry.grant && entry.status === 'ready' && !entry.retired && !entry.disconnectPending
            ? entry.actions.filter(action => widgetReadAllowed(entry, action)).map(action => ({
                cloud: true, id: entry.id, name: entry.name, grant: entry.grant!, revision: entry.revision, action,
            })) : []);
    if (!deviceScope || !supported.value) return [];
    return [...saved.values()].flatMap(entry =>
        connectorStatus(entry) === 'ready' && eligible(entry) && !needsKey(entry)
            ? entry.actions.filter(action => widgetReadAllowed(entry, action)).map(action => ({
                cloud: false, id: entry.id, name: entry.name, grant: entry.grant, revision: entryRevision(entry), action,
            })) : []);
}

export async function readWidgetConnector(
    target: ReturnType<typeof widgetReads>[number], connector: WidgetConnector,
    context: { userId: string; workspaceId: string; blockId: string; assetId: string; preview: boolean },
    signal: AbortSignal,
) {
    const { id, action, grant, revision } = target;
    const { userId, workspaceId, ...widget } = context;
    const parsed = validateToolArguments(JSON.stringify(connector.args), action.parameters);
    if (!parsed.valid || id !== connector.id || action.name !== connector.tool) throw Error('Invalid widget read');
    if (target.cloud) return cloudConnectors.readWidget({
        ...widget, connector, grant, revision, toolName: action.toolName,
    }, userId, workspaceId, signal);
    const scope = deviceScope;
    const key = keys.get(id);
    const initial = readStored(id);
    const assertCurrent = () => {
        signal.throwIfAborted();
        const stored = readStored(id);
        const live = stored?.actions.find(item => item.toolName === action.toolName);
        if (!scope || scope !== deviceScope || JSON.parse(scope.ownerKey)[1] !== userId || !workspaceAllowed(workspaceId)
            || !stored || !initial || !live || !sameAction(action, live) || !widgetReadAllowed(stored, live)
            || !eligible(stored) || stored.grant !== grant || entryRevision(stored) !== revision
            || stored.url !== initial.url || stored.credentialFingerprint !== initial.credentialFingerprint
            || keys.get(id) !== key || needsKey(stored)) throw Error('Connector changed');
    };
    assertCurrent();
    await requireCurrentDeviceScope();
    assertCurrent();
    if (!initial || containsConnectorKey(parsed.value, key)) throw Error('Connector unavailable');
    return withMcpSession(initial.url, key, async session => {
        const matches = (await session.list()).filter(item => asConnectorRecord(item)?.name === action.name);
        const [fresh] = matches.length === 1 ? discoverActions(initial, matches, key) : [];
        if (!fresh || !sameAction(action, fresh) || !widgetReadAllowed(initial, fresh)) throw Error('Action changed');
        const reply = await session.call(action.name, parsed.value, async () => assertCurrent());
        assertCurrent();
        if (containsConnectorKey(reply, key)) throw Error('Private information withheld');
        return connectorValues(connector, reply, value => {
            if (containsConnectorKey(value, key)) throw Error('Private information withheld');
        });
    }, signal, async () => assertCurrent());
}

export function useConnectors() {
    const cloud = cloudConnectors;
    return {
        cloudMode, canManage: computed(() => !cloudMode.value || cloud.canManage.value),
        supported: computed(() => cloudMode.value ? cloud.supported.value : supported.value),
        ready: computed(() => cloudMode.value ? cloud.ready.value : ready.value),
        error: computed(() => cloudMode.value ? cloud.error.value : storageError.value),
        cloudPlanRequired: computed(() => cloudMode.value && cloud.cloudPlanRequired.value),
        connectors: computed(() => cloudMode.value ? cloud.list.value : connectors.value),
        pickerConnectors: computed(() => cloudMode.value ? cloud.list.value.filter(row => !row.retired) : pickerConnectors.value),
        addCloudConnector: cloud.add, renameCloudConnector: cloud.rename, undoAutomaticApproval: cloud.undoAutomaticApproval,
        signInConnector: cloud.signIn, reloadCloudConnectors: cloud.reload,
        saveConnector,
        removeConnector: (id: string, revision?: string) =>
            cloudMode.value ? cloud.remove(id, revision) : removeConnector(id, revision),
        setActionPermission: async (id: string, name: string, mode: ConnectorPermission, revision?: string) => {
            await (cloudMode.value ? cloud.setActionPermission(id, name, mode, revision) : setActionPermission(id, name, mode, revision));
        },
        setSelectedActions: (id: string, names: readonly string[], revision?: string) =>
            cloudMode.value ? cloud.approve(id, names, revision) : setSelectedActions(id, names, revision),
        disconnect: (id: string, revision?: string) =>
            cloudMode.value ? cloud.disconnect(id) : disconnect(id, revision),
        testConnector: (id: string, input?: { key?: string; revision?: string }) =>
            cloudMode.value ? cloud.test(id) : check(id, input),
        reconnect: (id: string, input?: { key?: string; revision?: string; replacement?: CloudConnectorBinding }) =>
            cloudMode.value ? (input?.key ? cloud.connect(id, input.key, input.replacement) : cloud.test(id)) : check(id, input, true),
    };
}

/** Ready connectors start selected in a new draft. Explicit per-connector choices win. */
export function withDefaultDraftConnectorGrants(preferences: ChatToolPreferences): ChatToolPreferences {
    if (preferences.connectorsEnabled === false) return preferences;
    const keys = cloudMode.value
        ? cloudConnectors.list.value.filter(row => row.canEnable && !row.retired && !row.disconnectPending)
            .map(row => cloudConnectors.grantKey(row.id))
        : supported.value ? Array.from(saved.values()).filter(entry => eligible(entry) && connectorStatus(entry) === 'ready')
            .map(grantKey) : [];
    const defaults = keys.filter((key): key is string => !!key && !Object.hasOwn(preferences.tools, key));
    return defaults.length ? {
        ...preferences, tools: { ...preferences.tools, ...Object.fromEntries(defaults.map(key => [key, true])) },
        automaticConnectorGrants: [...preferences.automaticConnectorGrants ?? [], ...defaults],
    } : preferences;
}

export function useChatConnectors(options: Parameters<typeof useChatToolPreferences>[0], chat = useChatToolPreferences(options)) {
    const api = useConnectors();
    const cloudSaving = ref(false);
    const cloudError = ref('');
    const effective = computed(() => options.threadId() ? chat.preferences.value : withDefaultDraftConnectorGrants(chat.preferences.value));
    return {
        ready: computed(() => api.ready.value && chat.ready.value),
        saving: computed(() => chat.saving.value || cloudSaving.value),
        error: computed(() => cloudError.value || chat.error.value),
        preferences: effective,
        connectors: computed(() => api.pickerConnectors.value.map(entry => ({
            ...entry,
            selected: entry.cloud ? cloudConnectors.selected(entry.id, effective.value)
                : isSelected(requireSaved(entry.id), effective.value),
        }))),
        missingKeys: computed(() => missingConnectorKeys(chat.preferences.value)),
        async setEnabled(id: string, enabled: boolean) {
            if (!cloudMode.value) {
                const entry = requireSaved(id);
                if (!enabled || eligible(entry)) await chat.setTools({ [grantKey(entry)]: enabled });
                return;
            }
            const row = cloudConnectors.list.value.find(entry => entry.id === id);
            const key = cloudConnectors.grantKey(id);
            if (!key || (enabled && !row?.canEnable) || cloudSaving.value) return;
            const threadId = options.threadId();
            if (!threadId) { await chat.setTools({ [key]: enabled }); return; }
            const db = getDb();
            const generation = getWorkspaceGeneration();
            const current = () => getDb() === db && getWorkspaceGeneration() === generation && options.threadId() === threadId;
            const previous = chat.preferences.value.tools[key];
            cloudSaving.value = true;
            cloudError.value = '';
            try {
                const result = await cloudConnectors.toggle(id, threadId, enabled);
                if (!current()) return;
                await chat.setTools({ [key]: result.enabled },
                    result.recovered ? latest => latest.tools[key] === previous : undefined);
                if (current() && result.enabled !== enabled && !chat.error.value)
                    cloudError.value = cloudGrantUnconfirmed;
            } catch {
                if (current()) cloudError.value = cloudGrantUnconfirmed;
            } finally {
                cloudSaving.value = false;
            }
        },
    };
}

registerChatConnectorsImpl(useChatConnectors);
