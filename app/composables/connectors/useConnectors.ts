import { computed, ref, shallowReactive } from 'vue';
import { z } from 'zod';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb } from '~/db/client';
import { useChatToolPreferences } from '~/composables/chat/useChatToolPreferences';
import { readChatToolPreferences, type ChatToolPreferences } from '~/utils/chat/tool-preferences';
import { useToolRegistry, type RegisteredTool } from '~/utils/chat/tool-registry';
import { asConnectorRecord, ConnectorRequestError, withMcpSession } from '~/utils/connectors/mcp-client';
import { CONNECTOR_TOOL_PREFIX, isConnectorToolName, serializeConnectorResult } from '~/utils/connectors/connector-result';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { validateToolDefinition, type JsonSchemaObject } from '~~/shared/chat/tool-schema';
import { createRuntimeUuid } from '~~/shared/runtime-id';

export type ConnectorTestStatus = 'ready' | ConnectorRequestError['status'];
export type ConnectorStatus = 'untested' | 'disconnected' | ConnectorTestStatus;

const storagePrefix = 'or3.connectors.';
const validActionName = /^[A-Za-z0-9_.-]{1,128}$/;
const actionSchema = z.object({
    name: z.string().regex(validActionName),
    label: z.string(),
    toolName: z.string().refine(isConnectorToolName),
    description: z.string(),
    parameters: z.custom<JsonSchemaObject>(value => asConnectorRecord(value)?.type === 'object'),
});
const connectorSchema = z.object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    url: z.string().max(2048).refine(url => normalizeAddress(url) === url),
    grant: z.string().uuid(),
    revision: z.string().uuid().optional(),
    disconnected: z.boolean(),
    requiresKey: z.boolean(),
    compatibility: z.enum(['unknown', 'compatible', 'incompatible']),
    lastTestedAt: z.number().nullable(),
    lastUsedAt: z.number().nullable(),
    actions: z.array(actionSchema),
    selectedActions: z.array(z.string()),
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
const registrations = new Map<string, Map<string, { tool: RegisteredTool; signature: string }>>();

const eligible = (entry: SavedConnector) => !entry.disconnected && entry.compatibility === 'compatible'
    && entry.selectedActions.length > 0;
const needsKey = (entry: SavedConnector) => entry.requiresKey && !keys.has(entry.id);
const grantKey = (entry: SavedConnector) => CONNECTOR_GRANT_PREFIX + entry.grant;
const entryRevision = (entry: SavedConnector) => entry.revision ?? entry.grant;
const isSelected = (entry: SavedConnector, preferences: ChatToolPreferences) =>
    preferences.tools[grantKey(entry)] === true;

function connectorStatus(entry: SavedConnector): ConnectorStatus {
    if (entry.disconnected) return 'disconnected';
    if (entry.compatibility === 'incompatible') return 'incompatible';
    if (temporaryFailures.has(entry.id)) return 'temporary-failure';
    if (needsKey(entry)) return 'needs-key';
    return entry.compatibility === 'compatible' ? 'ready' : 'untested';
}

const connectors = computed(() => Array.from(saved.values(), entry => ({
    id: entry.id, name: entry.name, url: entry.url, revision: entryRevision(entry),
    status: connectorStatus(entry), testing: checking.has(entry.id),
    // Independent of status: a temporary failure can outrank a missing key.
    requiresKey: entry.requiresKey, missingKey: needsKey(entry), compatibility: entry.compatibility,
    lastTestedAt: entry.lastTestedAt, lastUsedAt: entry.lastUsedAt,
    selectedActions: [...entry.selectedActions],
    actions: entry.actions.map(({ name, label, toolName, description }) => ({ name, label, toolName, description })),
    canEnable: eligible(entry),
})));
const pickerConnectors = computed(() => connectors.value.filter(entry => entry.compatibility !== 'incompatible'));

export function missingConnectorKeys(preferences: ChatToolPreferences) {
    if (!supported.value) return [];
    return Array.from(saved.values())
        .filter(entry => eligible(entry) && isSelected(entry, preferences) && needsKey(entry))
        .map(({ id, name }) => ({ id, name, message: `${name} needs your key again.` }));
}

function readStored(id: string): SavedConnector | undefined {
    const value = localStorage.getItem(storagePrefix + id);
    if (!value) return;
    try {
        const result = connectorSchema.safeParse(JSON.parse(value));
        if (result.success && result.data.id === id) return result.data;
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
        localStorage.setItem(storagePrefix + entry.id, JSON.stringify(entry));
    } catch {
        throw new Error('Could not save connector settings on this device.');
    }
    applyEntry(entry.id, entry);
}

class StaleConnectorSettings extends Error {
    constructor() { super('This connector changed in another operation. Refresh its settings and try again.'); }
}

function withStoredEntry<T>(id: string, operation: (current: SavedConnector | undefined) => T) {
    return navigator.locks.request(storagePrefix + id, () => {
        if (!supported.value) throw new Error('Connectors are unavailable on this site.');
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

const toolDefinition = (action: SavedAction) => ({
    type: 'function' as const,
    function: { name: action.toolName, description: action.description, parameters: action.parameters },
    ui: { label: action.label },
});

const sameAction = (left: SavedAction, right: SavedAction) =>
    left.label === right.label && toolDefinitionEquals(toolDefinition(left), toolDefinition(right));

function discoverActions(entry: SavedConnector, value: unknown[], key?: string, retainedKey = key) {
    const echoesKey = (field: unknown) => containsConnectorKey(field, key) ||
        (retainedKey !== key && containsConnectorKey(field, retainedKey));
    const actions = new Map<string, SavedAction>();
    const previous = new Map(entry.actions.map(action => [action.name, action.toolName]));
    for (const item of value) {
        const raw = asConnectorRecord(item);
        if (!raw) continue;
        if (echoesKey(raw)) continue;
        const name = raw.name;
        if (typeof name !== 'string' || !validActionName.test(name) || actions.has(name) ||
            asConnectorRecord(raw.annotations)?.readOnlyHint !== true ||
            asConnectorRecord(raw.execution)?.taskSupport === 'required') continue;
        const title = raw.title ?? asConnectorRecord(raw.annotations)?.title;
        const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').trim();
        const label = (typeof title === 'string' && title.trim() ? title.trim() :
            words ? words[0]!.toUpperCase() + words.slice(1) : 'Search').slice(0, 120);
        const parsed = actionSchema.safeParse({
            name, label,
            toolName: previous.get(name) ?? CONNECTOR_TOOL_PREFIX + createRuntimeUuid(),
            description: typeof raw.description === 'string' ? raw.description.slice(0, 2000) : label,
            parameters: raw.inputSchema,
        });
        if (!parsed.success || echoesKey(parsed.data) || !validateToolDefinition(toolDefinition(parsed.data)).valid) continue;
        actions.set(name, parsed.data);
    }
    return [...actions.values()];
}

function syncRegistrations(id: string, entry?: SavedConnector) {
    const existing = registrations.get(id) ?? new Map<string, { tool: RegisteredTool; signature: string }>();
    const actions = entry && eligible(entry) ? entry.actions.filter(action => entry.selectedActions.includes(action.name)) : [];
    const optInKey = entry && grantKey(entry);
    for (const [name, registration] of existing) {
        if (!actions.some(action => action.toolName === name && registration.tool.chatOptInKey === optInKey && registration.signature === JSON.stringify(action))) {
            registration.tool.dispose();
            existing.delete(name);
        }
    }
    if (entry) for (const action of actions) {
        if (existing.has(action.toolName) || !validateToolDefinition(toolDefinition(action)).valid) continue;
        const signature = JSON.stringify(action);
        const approved = (candidate?: SavedConnector) => candidate?.grant === entry.grant &&
            candidate.url === entry.url && eligible(candidate) && candidate.selectedActions.includes(action.name) &&
            candidate.actions.some(item => item.toolName === action.toolName && JSON.stringify(item) === signature);
        const tool = useToolRegistry().registerTool(toolDefinition(action), async (args, context) => {
            const { threadId, workspaceId } = context;
            const unavailable = () => new Error('This connector is unavailable for this chat.');
            if (!threadId || (workspaceId !== null && workspaceId !== 'local')) throw unavailable();
            const db = getDb();
            const generation = getWorkspaceGeneration();
            const current = requireSaved(id);
            const key = keys.get(id);
            const signal = AbortSignal.any([lifetime(id), context.abortSignal]);
            const assertConnection = () => {
                // Catch a disconnect from another tab before its storage event arrives.
                const stored = readStored(id);
                if (current.grant !== entry.grant || !stored || !approved(stored) ||
                    keys.get(id) !== key || (stored.requiresKey && !key))
                    throw new ConnectorRequestError('temporary-failure');
                signal.throwIfAborted();
            };
            const assertGrant = async () => {
                await context.assertToolAuthorized?.();
                const preferences = await readChatToolPreferences(db, threadId);
                if (!isSelected(current, preferences) || getDb() !== db || getWorkspaceGeneration() !== generation)
                    throw unavailable();
                assertConnection();
            };
            let result: string;
            try {
                const reply = await withMcpSession(current.url, key, async session => {
                    const matches = (await session.list()).filter(item => asConnectorRecord(item)?.name === action.name);
                    const [fresh] = matches.length === 1 ? discoverActions(current, matches, key) : [];
                    if (!fresh || !sameAction(action, fresh)) {
                        await withCurrentEntry(current, latest => {
                            save({ ...latest, actions: latest.actions.filter(item => item.name !== action.name),
                                selectedActions: latest.selectedActions.filter(name => name !== action.name) });
                        }).catch(() => { /* The current call still fails closed. */ });
                        throw new ConnectorRequestError('temporary-failure', `Test ${current.name} again in Connectors before using it in chat.`);
                    }
                    return session.call(action.name, args);
                }, signal, assertGrant);
                result = serializeConnectorResult(reply, key);
            } catch (error) {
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
            await assertGrant();
            // The answer is usable even if local storage fills after dispatch.
            try {
                await withCurrentEntry(current, latest => save({ ...latest, lastUsedAt: Date.now() }, false));
            } catch { /* Connection settings are already saved. */ }
            temporaryFailures.delete(id);
            return result;
        }, {
            runtime: 'client',
            enabled: false,
            chatOptInKey: optInKey,
            available: context => {
                const current = saved.get(id);
                if (!supported.value || (context.workspaceId !== null && context.workspaceId !== 'local') ||
                    current?.grant !== entry.grant || needsKey(current)) return false;
                const stored = readStored(id);
                return Boolean(stored && approved(stored) && !needsKey(stored));
            },
        });
        existing.set(action.toolName, { tool, signature });
    }
    if (existing.size) registrations.set(id, existing);
    else registrations.delete(id);
}

function applyEntry(id: string, entry?: SavedConnector) {
    const previous = saved.get(id);
    if (!entry || (previous && previous.grant !== entry.grant)) retire(id);
    if (entry) saved.set(id, entry);
    else saved.delete(id);
    syncRegistrations(id, entry);
}

/** Client plugin owns registration and the lifetime of all in-memory credentials. */
export function startConnectors(authEnabled: boolean) {
    function clear() {
        supported.value = false;
        for (const id of saved.keys()) applyEntry(id);
    }
    function load() {
        clear();
        ready.value = false;
        storageError.value = '';
        supported.value = !authEnabled && getActiveWorkspaceId() === null && Boolean(navigator.locks);
        if (supported.value) {
            try {
                for (const key of Object.keys(localStorage)) {
                    if (!key.startsWith(storagePrefix)) continue;
                    const id = key.slice(storagePrefix.length);
                    applyEntry(id, readStored(id));
                }
            } catch { storageError.value = 'Could not load connectors saved on this device.'; }
        }
        ready.value = true;
    }
    function onStorage(event: StorageEvent) {
        if (!supported.value || event.storageArea !== localStorage) return;
        if (event.key === null) load();
        else if (event.key.startsWith(storagePrefix)) {
            const id = event.key.slice(storagePrefix.length);
            applyEntry(id, readStored(id));
        }
    }
    const unsubscribe = subscribeActiveWorkspaceDb(load);
    window.addEventListener('storage', onStorage);
    load();
    return () => {
        unsubscribe();
        window.removeEventListener('storage', onStorage);
        clear();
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
    if (!url) throw new Error('Enter a secure web address without a key or other details in the address.');
    const key = parseKey(input.key);
    const fields = [input.name, input.url, name, url];
    const write = (previous?: SavedConnector) => {
        const retainedKey = previous && keys.get(previous.id);
        if (containsConnectorKey(fields, key) || (retainedKey !== key && containsConnectorKey(fields, retainedKey)))
            throw new Error('Enter the key separately.');
        const entry: SavedConnector = previous?.url === url ? { ...previous, name } : {
            id: previous?.id ?? createRuntimeUuid(), name, url, grant: createRuntimeUuid(),
            requiresKey: false, disconnected: false, compatibility: 'unknown',
            lastTestedAt: null, lastUsedAt: previous?.lastUsedAt ?? null, actions: [], selectedActions: [],
        };
        save(entry);
        return entry.id;
    };
    // New entries have a unique storage key and cannot race an existing edit.
    if (!input.id) return write();
    return withCurrentEntry(expectEntry(input.id, input.revision), write);
}

async function setSelectedActions(id: string, names: readonly string[], revision?: string) {
    const selectedActions = [...new Set(names)];
    await withCurrentEntry(expectEntry(id, revision), entry => {
        if (selectedActions.some(name => !entry.actions.some(action => action.name === name)))
            throw new Error('Check this connector again before choosing what it can do.');
        save({ ...entry, selectedActions });
    });
}

async function check(id: string, input: { key?: string; revision?: string } = {}, reconnect = false): Promise<ConnectorTestStatus | null> {
    const controller = new AbortController();
    try {
        const entry = expectEntry(id, input.revision);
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
            const raw = await withMcpSession(entry.url, key, session => session.list(), controller.signal);
            actions = discoverActions(entry, raw, key, retainedKey);
            if (!actions.length) status = 'incompatible';
        } catch (error) {
            status = error instanceof ConnectorRequestError ? error.status : 'temporary-failure';
        }
        return await withCurrentEntry(entry, latest => {
            if (!stillCurrent()) return null;
            const next = { ...latest, lastTestedAt: Date.now() };
            if (status === 'ready') {
                next.compatibility = 'compatible';
                next.requiresKey = latest.requiresKey || Boolean(key);
                next.actions = actions;
                next.selectedActions = latest.selectedActions.filter(name => {
                    const approved = latest.actions.find(action => action.name === name);
                    return approved && actions.some(action => action.name === name && sameAction(approved, action));
                });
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
        try { localStorage.removeItem(storagePrefix + id); }
        catch { throw new Error('Could not remove this connector from this device.'); }
        applyEntry(id);
    });
}

export function useConnectors() {
    return {
        supported: computed(() => supported.value), ready: computed(() => ready.value),
        error: computed(() => storageError.value), connectors, pickerConnectors,
        saveConnector, setSelectedActions, disconnect, removeConnector,
        testConnector: (id: string, input?: { key?: string; revision?: string }) => check(id, input),
        reconnect: (id: string, input?: { key?: string; revision?: string }) => check(id, input, true),
    };
}

export function useChatConnectors(options: Parameters<typeof useChatToolPreferences>[0]) {
    const chat = useChatToolPreferences(options);
    return {
        ready: computed(() => ready.value && chat.ready.value),
        saving: chat.saving, error: chat.error,
        connectors: computed(() => pickerConnectors.value.map(entry => ({
            ...entry,
            selected: isSelected(requireSaved(entry.id), chat.preferences.value),
        }))),
        missingKeys: computed(() => missingConnectorKeys(chat.preferences.value)),
        setEnabled(id: string, enabled: boolean) {
            const entry = requireSaved(id);
            if (enabled && !eligible(entry)) return;
            return chat.setTools({ [grantKey(entry)]: enabled });
        },
    };
}
