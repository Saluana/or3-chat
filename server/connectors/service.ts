import { connectorValues, widgetReadAllowed, type WidgetConnector } from '~~/shared/workspace-chat-home/connector';
import { policyNumber } from '../../shared/config/operator-policy';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createError, isError, type H3Event } from 'h3';
import { classifyConnectorAction } from '~/utils/connectors/action-policy';
import { connectorToolParameters } from '~/utils/connectors/tool-parameters';
import { asConnectorRecord, CONNECTOR_ACTION_TIMEOUT_MS, ConnectorRequestError, withMcpSession } from '~/utils/connectors/mcp-client';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { connectorImages, serializeConnectorResult } from '~/utils/connectors/connector-result';
import { CONNECTOR_TOOL_PREFIX } from '~~/shared/chat/connector-tool-names';
import { CONNECTOR_UPLOAD_ACTION, MAX_CLOUD_CONNECTOR_ACTIONS, MAX_CONNECTOR_UPLOAD_BYTES, cloudConnectorChangedText, connectorUploadAction, connectorUploadArgsSchema, connectorUploadHost, cloudConnectorDefinition, cloudConnectorRemoteDefinition, connectorPermission, connectorPermissionUpdate,
    connectorUncertainResult, discoveredConnectorPermissions, isConnectorRead, mustAskConnectorAction, type CloudConnectorAction, type CloudConnectorAdd, type CloudConnectorRegistration,
    type CloudConnectorBinding, type CloudConnectorRow, type CloudConnectorUnavailable, type CloudReadBinding, type ConnectorPermission, type ConnectorRequestCard, type ConnectorJobStatus, type ConnectorJobTarget } from '~~/shared/chat/cloud-connectors';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { validateToolArguments, validateToolDefinition } from '~~/shared/chat/tool-schema';
import { changed, connectorAccess, connectorFailure, denied, requireConnectorThread, type ConnectorAccess } from './access';
import { connectorFetch, connectorUrl } from './destination';
import { assertCalendarReview, authorizeCalendarCard, bookCloudInvitation, calendarAction, calendarPreview,
    findCloudInvitation, saveCalendarReplacementChoices, type CalendarApproval } from './calendar';
import { actionApprovalReceipt, prepareConnectorApproval, readConnectorJobReceipt, type ActionReview } from './action-approval';
import { connectorJobSnapshot, discoverConnectorJob } from './async-jobs';
import { calendarReceipt, claimCalendarAttempt } from './calendar-receipt';
import { claimUploadDestination, recordUploadDestinations } from './upload-destinations';
import { linkedPreviewImages } from './linked-images';
import { readBoundedBody } from '../utils/plugins/connections/bounded-body';
import { bearer, isConnectorAccessToken, refreshCredential, revokeCredential } from './oauth';
import { assertReconnectable, emptyMember, grantsKey, memberKey, openCatalog, openSettings, openVault, pastedKeyMember, readMember, saveMemberCredential, updateCatalog,
    type Credential, type Member, type Service } from './store';

const maxServices = policyNumber('integrations.connectors.maxPerWorkspace', 24);
const maxActionSchemaBytes = 32 * 1024;
let active = 0;
type OperationLease = { id: string; expiresAt: number };
export async function withMemberOperation<T>(event: H3Event, access: ConnectorAccess, id: string,
    operation: (state: Awaited<ReturnType<typeof getConnector>>, assertLease: (minimumRemainingMs?: number) => Promise<void>) => Promise<T>,
    options: { allowRetired?: boolean; waitForRead?: AbortSignal } = {}) {
    if (active >= 32) throw connectorFailure('temporary-failure');
    active++;
    try {
        const { settings } = await getConnector(event, access, id, options.allowRetired);
        const leaseKey = `chat.connectors.operation.${id}.${access.userId}`;
        const wait = options.waitForRead;
        const deadline = Date.now() + 12_000;
        // Only reads wait for a busy connection. Never retry an operation after dispatch.
        for (;;) {
            wait?.throwIfAborted();
            const previous = await settings.read<OperationLease | null>(leaseKey, null);
            const now = Date.now();
            if (!previous.value || previous.value.expiresAt <= now) {
                const lease = { id: randomUUID(), expiresAt: now + 120_000 };
                try {
                    await settings.write(leaseKey, previous.raw, lease);
                } catch (error) {
                    if (!wait || !isError(error) || error.statusCode !== 409) throw error;
                    if (Date.now() >= deadline) throw connectorFailure('temporary-failure');
                    await delay(80, undefined, { signal: wait });
                    continue;
                }
                const raw = JSON.stringify(lease);
                try {
                    wait?.throwIfAborted();
                    const state = await getConnector(event, access, id, options.allowRetired);
                    return await operation(state, async (minimumRemainingMs = 0) => {
                        if ((await settings.read(leaseKey, null)).raw !== raw || lease.expiresAt <= Date.now() + minimumRemainingMs)
                            throw changed();
                    });
                } finally {
                    // A replacement claim must survive a late release.
                    await settings.write(leaseKey, raw, null).catch(() => undefined);
                }
            }
            if (!wait) throw changed();
            if (Date.now() >= deadline) throw connectorFailure('temporary-failure');
            await delay(80, undefined, { signal: wait });
        }
    } finally { active--; }
}

export async function getConnector(event: H3Event, access: ConnectorAccess, id: string, allowRetired = false) {
    const settings = openSettings(event, access);
    const catalog = await openCatalog(settings);
    const service = catalog.value.find(item => item.id === id);
    if (!service || (service.retired && !allowRetired)) throw denied();
    const member = () => readMember(settings, access, service);
    const setMember = (previous: string | null, next: Member) =>
        settings.write(memberKey(id, access.userId), previous, next);
    return { settings, member, setMember, catalog, service };
}

export async function listConnectors(event: H3Event, access: ConnectorAccess) {
    const settings = openSettings(event, access);
    const catalog = await openCatalog(settings);
    let available = true;
    const credentialed = catalog.value.find(service => !service.anonymous);
    if (credentialed) {
        try { await openVault(access, credentialed.id).available(); }
        catch { available = false; }
    }
    const connectors = await Promise.all(catalog.value.map(async (service): Promise<CloudConnectorRow | null> => {
        if (service.anonymous && service.retired) return null;
        const signIn = !service.anonymous && Boolean(service.clientId || service.autoRegister);
        const state = await readMember(settings, access, service).catch((error: unknown) => {
            if (isError<{ status?: string }>(error) && error.data?.status === 'vault-unavailable') return null;
            throw error;
        });
        const member = state?.value ?? emptyMember;
        let status: CloudConnectorRow['status'] | undefined = state ? undefined : 'vault-unavailable';
        let disconnectPending = false;
        const lastTestedAt = service.anonymous ? member.lastTestedAt ?? service.lastTestedAt : service.lastTestedAt;
        if (service.anonymous) {
            status = member.failedTest?.status ?? (member.grant ? lastTestedAt === null ? 'untested' : 'ready' : 'disconnected');
        } else {
            disconnectPending = member.status === 'connecting' || member.status === 'disconnecting';
            if (available && member.status === 'disconnected') {
                // Recover credentials written by older builds that stopped before recording the connection.
                try { disconnectPending = (await openVault(access, service.id).inspect())?.state === 'available'; }
                catch { status = 'vault-unavailable'; }
            }
            if (service.retired && !(disconnectPending || member.grant || status === 'vault-unavailable')) return null;
            if (status === 'vault-unavailable' || !available) status = 'vault-unavailable';
            else if (disconnectPending || service.retired) status = 'disconnected';
            else if (member.status === 'connected' && member.grant) {
                try {
                    const credential = await openVault(access, service.id).inspect();
                    const failure = member.failedTest;
                    status = credential?.state !== 'available' ? 'sign-in-expired'
                        : failure?.credentialId === credential.ref.id && failure.credentialRevision === credential.ref.revision
                            ? failure.status : 'ready';
                } catch { status = 'vault-unavailable'; }
            } else if (member.status === 'expired') status = 'sign-in-expired';
            else status = member.status === 'disconnected' && !member.grant && member.account === null && !signIn
                ? 'needs-key' : 'disconnected';
        }
        return { id: service.id, revision: service.revision, name: service.name, url: service.url,
            anonymous: !!service.anonymous, signIn,
            retired: !!service.retired, disconnectPending, account: member.account, accountId: member.accountId,
            grant: disconnectPending ? null : member.grant, status, actions: service.actions,
            selectedActions: service.selectedActions, actionModes: service.actionModes, unavailableActions: service.unavailableActions,
            personalAutoActions: personalAutoActions(service, member), personalUploadHosts: member.autoUploadHosts,
            lastTestedAt, lastUsedAt: member.lastUsedAt ?? null,
        };
    }));
    return { connectors: connectors.filter(row => row !== null), canManage: access.canManage };
}

export async function createService(event: H3Event, access: ConnectorAccess,
    input: CloudConnectorAdd): Promise<CloudConnectorRegistration> {
    await access.authorize(true);
    const { requestId, replaces } = input;
    if (replaces && !requestId) throw changed();
    const settings = openSettings(event, access);
    const catalog = await openCatalog(settings);
    const replay = requestId ? catalog.value.find(item => item.addRequest?.id === requestId &&
        item.addRequest.userId === access.userId && item.addRequest.replaces === replaces?.id) : undefined;
    const service = replay ?? await commitNewService();
    if (service.retired) throw changed();
    // A failed cleanup can be retried with the same Add request after the catalog commits.
    if (replaces) await disconnectMember(event, access, replaces.id);
    const { id, revision, name, url, clientId, issuer } = service;
    return { id, revision, name, url, clientId, issuer,
        signIn: service.anonymous ? 'none' : service.autoRegister || clientId ? 'members' : undefined };

    async function commitNewService() {
        const anonymous = input.signIn === 'none';
        let url: string;
        let issuer: string | undefined;
        try {
            url = connectorUrl(input.url).href;
            issuer = anonymous ? undefined : input.issuer?.trim();
            if (issuer) connectorUrl(issuer);
        } catch { throw createError({ statusCode: 400, statusMessage: 'Enter a secure web address.' }); }
        const service: Service = { id: randomUUID(), revision: randomUUID(), name: input.name, url,
            ...(anonymous ? { anonymous: true } : {
                issuer, clientId: input.clientId, autoRegister: input.signIn === 'members' && !input.clientId ? true : undefined,
            }),
            addRequest: requestId ? { id: requestId, userId: access.userId, replaces: replaces?.id } : undefined,
            actions: [], selectedActions: [], lastTestedAt: null };
        const assertRoom = (services: Service[]) => {
            const registered = services.filter(item => !item.retired && item.id !== replaces?.id);
            if (registered.length >= maxServices || registered.some(item => item.url === url))
                throw createError({ statusCode: 409, statusMessage: 'This workspace already has this connector or has reached its limit.' });
        };
        if (replaces) {
            await withMemberOperation(event, access, replaces.id, async ({ service: previous, catalog, settings }, assertLease) => {
                if (previous.revision !== replaces.revision || previous.actions.length ||
                    previous.addRequest?.id !== requestId || previous.addRequest?.userId !== access.userId) throw changed();
                assertRoom(catalog.value);
                const retired = { ...previous, retired: true as const, revision: randomUUID() };
                await access.authorize(true);
                await assertLease();
                await updateCatalog(settings, catalog, [...catalog.value.map(item => item.id === previous.id ? retired : item), service]);
            });
        } else {
            assertRoom(catalog.value);
            await updateCatalog(settings, catalog, [...catalog.value, service]);
        }
        return service;
    }
}

export async function renameService(event: H3Event, access: ConnectorAccess, id: string, revision: string, name: string) {
    await access.authorize(true);
    const { catalog, settings, service } = await getConnector(event, access, id);
    if (service.revision !== revision) throw changed();
    if (service.name === name) return;
    const renamed = { ...service, name, revision: randomUUID() };
    await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? renamed : item));
}

export async function removeService(event: H3Event, access: ConnectorAccess, id: string, revision: string) {
    await access.authorize(true);
    const { catalog, settings, service } = await getConnector(event, access, id);
    if (service.revision !== revision) throw changed();
    // Retain the original registration for members to revoke their own credentials
    // and for already-submitted calendar receipts.
    const retired = { ...service, retired: true as const, revision: randomUUID() };
    await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? retired : item));
}

function discoverActions(service: Service, raw: unknown[], secrets: readonly string[],
    unavailable?: Map<string, CloudConnectorUnavailable['reason']>) {
    if (raw.length > MAX_CLOUD_CONNECTOR_ACTIONS)
        throw createError({ statusCode: 422, statusMessage: `This connector lists more than ${MAX_CLOUD_CONNECTOR_ACTIONS} tools. No partial catalog was saved.` });
    const previous = new Map(service.actions.map(action => [action.name, action]));
    const actions = new Map<string, CloudConnectorAction>();
    const names = new Set<string>();
    for (const item of raw) {
        const record = asConnectorRecord(item);
        if (typeof record?.name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(record.name) || record.name === '__proto__') continue;
        const { name } = record;
        const echoesSecret = secrets.some(secret => containsConnectorKey(record, secret));
        if (names.has(name)) {
            actions.delete(name);
            if (!echoesSecret && !secrets.some(secret => containsConnectorKey(name, secret)))
                unavailable?.set(name, 'duplicate-name');
            continue;
        }
        names.add(name);
        if (echoesSecret) continue;
        const policy = classifyConnectorAction(record);
        if (!policy) {
            if (asConnectorRecord(record.execution)?.taskSupport === 'required') unavailable?.set(name, 'task-required');
            continue;
        }
        const schema = asConnectorRecord(record.inputSchema);
        if (schema && Buffer.byteLength(JSON.stringify(schema)) > maxActionSchemaBytes) {
            unavailable?.set(name, 'schema-too-large');
            continue;
        }
        const parameters = connectorToolParameters(schema);
        if (!parameters) {
            unavailable?.set(name, 'unsupported-schema');
            continue;
        }
        const { calendar, readOnly, alwaysAsk } = policy;
        if (calendar === 'calendar-invitation' && !(['find_times', 'check_time', 'find_invitation'] as const)
            .every(name => calendarAction(raw, name, secrets))) continue;
        const label = calendar === 'calendar-invitation' ? 'Send invitations' : (typeof record.title === 'string' && record.title.trim() ? record.title.trim() :
            name.replace(/[_.-]+/g, ' ')).slice(0, 120);
        const action: CloudConnectorAction = { name, label, toolName: previous.get(name)?.toolName ?? CONNECTOR_TOOL_PREFIX + randomUUID(),
            description: typeof record.description === 'string' ? record.description.slice(0, 2000) : label,
            parameters, calendar, readOnly, alwaysAsk };
        if (validateToolDefinition(cloudConnectorRemoteDefinition(action)).valid) actions.set(name, action);
        else unavailable?.set(name, 'unsupported-schema');
    }
    // Offer the app's file upload action only to services whose tools work with uploads.
    if (actions.size && actions.size < MAX_CLOUD_CONNECTOR_ACTIONS && [...actions.values()]
        .some(action => /upload/i.test([action.name, action.label, action.description].join(' ')))) {
        const toolName = previous.get(CONNECTOR_UPLOAD_ACTION)?.toolName ?? CONNECTOR_TOOL_PREFIX + randomUUID();
        actions.set(CONNECTOR_UPLOAD_ACTION, connectorUploadAction(toolName));
    }
    return [...actions.values()];
}

const sameAction = (left: CloudConnectorAction, right: CloudConnectorAction) => left.label === right.label &&
    left.calendar === right.calendar && isConnectorRead(left) === isConnectorRead(right) &&
    mustAskConnectorAction(left) === mustAskConnectorAction(right) && toolDefinitionEquals(cloudConnectorRemoteDefinition(left), cloudConnectorRemoteDefinition(right));

const actionBinding = (action: CloudConnectorAction) => toolCallFingerprint(action.toolName, JSON.stringify([
    action.label, action.calendar, isConnectorRead(action), cloudConnectorRemoteDefinition(action).function,
]));

function personalAutoActions(service: Service, member: Member) {
    return service.actions.filter(action => !mustAskConnectorAction(action) &&
        member.autoActions?.[action.toolName] === actionBinding(action)).map(action => action.toolName);
}

export async function undoAutomaticApproval(event: H3Event, access: ConnectorAccess, id: string, revision: string, name: string) {
    return withMemberOperation(event, access, id, async ({ service, member, setMember }, assertLease) => {
        const action = service.actions.find(item => item.name === name);
        if (!action || service.revision !== revision) throw changed();
        const current = await member();
        const autoActions = { ...current.value.autoActions };
        delete autoActions[action.toolName];
        await access.authorize();
        await assertLease();
        await setMember(current.raw, { ...current.value, autoActions,
            autoUploadHosts: action.upload ? undefined : current.value.autoUploadHosts });
    });
}

export async function approveActions(event: H3Event, access: ConnectorAccess, id: string, revision: string, names: string[]) {
    await access.authorize(true);
    const { catalog, settings, service } = await getConnector(event, access, id);
    if (revision !== service.revision || names.some(name => !service.actions.some(action => action.name === name))) throw changed();
    const selectedActions = [...new Set(names)];
    const next = { ...service, revision: randomUUID(), selectedActions, actionModes: Object.fromEntries(
        [
            ...Object.entries(service.actionModes ?? {}).filter(([name]) => !service.actions.some(action => action.name === name)
                || (service.selectedActions.includes(name) && selectedActions.includes(name))),
            // Record turned-off actions so a later check can't switch them back on by default.
            ...service.actions.filter(action => !selectedActions.includes(action.name)).map(action => [action.name, 'off'] as const),
        ],
    ) };
    await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? next : item));
}

export async function setActionPermission(event: H3Event, access: ConnectorAccess, id: string,
    revision: string, name: string, mode: ConnectorPermission) {
    await access.authorize(true);
    const { catalog, settings, service } = await getConnector(event, access, id);
    const action = service.actions.find(item => item.name === name);
    if (!action || service.revision !== revision) throw changed();
    if (mode === 'auto' && mustAskConnectorAction(action)) throw denied();
    if (connectorPermission(service, action) === mode) return;
    const next = { ...service, ...connectorPermissionUpdate(service, name, mode), revision: randomUUID() };
    await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? next : item));
}

export async function setChatGrants(event: H3Event, access: ConnectorAccess, threadId: string,
    entries: { id: string; grant: string; enabled: boolean }[], signal: AbortSignal, initial?: true) {
    const settings = openSettings(event, access);
    const key = grantsKey(threadId, access.userId);
    const current = await settings.read<Record<string, string>>(key, {});
    // An explicit picker choice, including an empty grant set, takes precedence over a draft handoff.
    if (initial && current.raw !== null) throw changed();
    for (const entry of entries) {
        const { service, member } = await getConnector(event, access, entry.id);
        const { value } = await member();
        if (entry.enabled) {
            if (value.grant !== entry.grant || value.status !== 'connected' || !service.selectedActions.length) throw denied();
            current.value[entry.id] = entry.grant;
        } else if (current.value[entry.id] === entry.grant) delete current.value[entry.id];
    }
    await requireConnectorThread(access, threadId, signal, { allowProject: true });
    await settings.write(key, current.raw, current.value);
}

export async function readCloudChatGrants(event: H3Event, access: ConnectorAccess, threadId: string, signal: AbortSignal) {
    const { thread } = await requireConnectorThread(access, threadId, signal, { allowProject: true });
    const { value } = await openSettings(event, access).read<Record<string, string>>(grantsKey(thread.id, access.userId), {});
    signal.throwIfAborted();
    return value;
}

export async function readCloudConnectorOffers(event: H3Event, access: ConnectorAccess, threadId: unknown, signal: AbortSignal) {
    const { thread } = await requireConnectorThread(access, threadId, signal);
    const settings = openSettings(event, access);
    const { value: grants } = await settings.read<Record<string, string>>(grantsKey(thread.id, access.userId), {});
    const catalog = await openCatalog(settings);
    const allowed = new Map<string, { action: CloudConnectorAction; grant: string; revision: string; name: string }>();
    for (const service of catalog.value) {
        const grant = grants[service.id];
        if (service.retired || !grant) continue;
        const { value: member } = await readMember(settings, access, service);
        if (member.grant !== grant || (member.status !== 'connected' && member.status !== 'expired')) continue;
        for (const action of service.actions) {
            if (connectorPermission(service, action) !== 'off')
                allowed.set(action.toolName, { action, grant, revision: service.revision, name: service.name });
        }
    }
    signal.throwIfAborted();
    return allowed;
}

/** Checks each connector tool's name and parameters, then sends the server's own description.
 * A tab that has not seen a rename yet still matches, and the model never sees client-written text. */
export async function verifyCloudConnectorTools(event: H3Event, session: Parameters<typeof connectorAccess>[0],
    threadId: unknown, definitions: unknown[]) {
    const allowed = await readCloudConnectorOffers(event, connectorAccess(session), threadId, AbortSignal.timeout(8_000));
    return definitions.map(definition => {
        const fn = asConnectorRecord(asConnectorRecord(definition)?.function);
        const name = fn?.name;
        if (typeof name !== 'string' || !name.startsWith(CONNECTOR_TOOL_PREFIX)) return definition;
        const offer = allowed.get(name);
        if (!offer) throw denied();
        const canonical = cloudConnectorDefinition(offer.action, offer.name);
        const sameShape = { ...canonical, function: { ...canonical.function, description: fn?.description } };
        if (!toolDefinitionEquals(sameShape, definition)) throw denied();
        return { type: canonical.type, function: canonical.function };
    });
}

class UpstreamSignInRequired extends Error {}
async function runMcp<T>(service: Service, accessToken: string | undefined, authorize: () => Promise<void>,
    execute: Parameters<typeof withMcpSession<T>>[2], signal?: AbortSignal, secrets: readonly string[] = []) {
    let failure: unknown;
    try {
        return await withMcpSession(service.url, accessToken, async session => {
            try { return await execute(session); }
            catch (error) {
                if (isError(error)) failure ??= error;
                throw error;
            }
        }, signal, async () => {
            try { await authorize(); }
            catch (error) { failure = error; throw error; }
        }, async (url, init, legacyMessages) => {
            try {
                if (init.method === 'DELETE') await authorize();
                if (legacyMessages && secrets.some(secret => containsConnectorKey(url, secret)))
                    throw connectorFailure('incompatible');
                const response = await connectorFetch(new URL(url), init, {
                    origin: new URL(service.url).origin, legacyMessages,
                });
                if (init.method !== 'DELETE' && (response.status === 401 || response.status === 403)) {
                    await response.body?.cancel();
                    if (service.anonymous) throw connectorFailure('temporary-failure');
                    throw response.status === 401 ? new UpstreamSignInRequired() : denied();
                }
                return response;
            } catch (error) {
                if (init.method !== 'DELETE') failure = error;
                throw error;
            }
        });
    } catch (error) {
        if (failure) throw failure;
        if (error instanceof ConnectorRequestError && error.status === 'incompatible') throw connectorFailure('incompatible');
        throw connectorFailure('temporary-failure');
    }
}

export async function savePastedKey(event: H3Event, access: ConnectorAccess, id: string, key: string, signal: AbortSignal, replacement?: CloudConnectorBinding) {
    return withMemberOperation(event, access, id, async ({ service, member, setMember }, assertLease) => {
        if (service.anonymous) throw denied();
        const current = await member();
        if (!bearer.test(key) || containsConnectorKey([service.name, service.url], key))
            throw createError({ statusCode: 400, statusMessage: 'Enter a valid key separately from the web address.' });
        const vault = openVault(access, id);
        const meta = await vault.inspect();
        if (replacement) {
            if (current.value.status !== 'connected' || replacement.grant !== current.value.grant ||
                replacement.revision !== service.revision || meta?.state !== 'available') throw changed();
            const { credential } = await vault.resolve(meta.ref);
            if (credential?.grant !== replacement.grant) throw changed();
            if (credential.oauth) throw createError({ statusCode: 400,
                statusMessage: 'Disconnect your signed-in account before using a key.' });
        } else assertReconnectable(current.value, meta);
        const authorize = async () => {
            signal.throwIfAborted();
            await access.authorize();
            if ((await member()).raw !== current.raw ||
                (await getConnector(event, access, id)).service.revision !== service.revision) throw changed();
            await assertLease(10_000);
        };
        try {
            const raw = await runMcp(service, key, async () => {
                await vault.available();
                await authorize();
            }, session => session.list(), signal);
            if (!discoverActions(service, raw, [key]).length) throw connectorFailure('incompatible');
        } catch (error) {
            if (error instanceof UpstreamSignInRequired)
                throw createError({ statusCode: 400, statusMessage: 'That key didn’t work. Check it and try again.' });
            throw error;
        }
        const grant = randomUUID();
        const next = pastedKeyMember(current.value, grant);
        const credential = { accessToken: key, grant };
        const revision = meta?.ref.revision ?? 0;
        if (!replacement) {
            await saveMemberCredential(vault, credential, revision, current, next, setMember, authorize);
            return;
        }
        const pending = { ...current.value, replacementGrant: grant };
        await authorize();
        await setMember(current.raw, pending);
        try {
            await vault.put(credential, revision);
        } finally {
            // The credential and matching grant remain usable even if we can't
            // compact the transition now, or the vault's response was lost.
            await (async () => {
                const settled = await member();
                if (settled.raw !== JSON.stringify(pending)) return;
                await assertLease();
                await setMember(settled.raw, settled.value);
            })().catch(() => undefined);
        }
    });
}

export async function disconnectMember(event: H3Event, access: ConnectorAccess, id: string) {
    return withMemberOperation(event, access, id, async ({ service, member, setMember }, assertLease) => {
        const current = await member();
        const disconnected = { ...emptyMember, lastUsedAt: current.value.lastUsedAt };
        if (service.anonymous) {
            if (current.value.grant) {
                await access.authorize();
                await assertLease();
                await setMember(current.raw, disconnected);
            }
            return;
        }
        if (current.value.status === 'disconnected' &&
            (await openVault(access, id).inspect())?.state !== 'available') return;
        const pending: Member = { ...disconnected, status: 'disconnecting' };
        if (current.value.status !== 'disconnecting') {
            await assertLease();
            await setMember(current.raw, pending);
        }
        const operation = await member();
        const authorize = async () => {
            await access.authorize();
            if ((await member()).raw !== operation.raw) throw changed();
            await assertLease();
        };
        await authorize();
        const vault = openVault(access, id);
        const meta = await vault.inspect();
        if (meta?.state === 'available') {
            const { credential } = await vault.resolve(meta.ref);
            if (credential) {
                await revokeCredential(service, credential, async () => {
                    await vault.available();
                    await authorize();
                });
                await authorize();
                await vault.delete(meta.ref.revision);
            }
        }
        await authorize();
        await setMember(operation.raw, disconnected);
    }, { allowRetired: true });
}

export async function useService(event: H3Event, access: ConnectorAccess, id: string,
    signal: AbortSignal, invocation?: CloudConnectorBinding & { threadId: string; toolName: string; args?: Record<string, unknown>;
        approval?: CalendarApproval; resumeRead?: CloudReadBinding; prepare?: ConnectorRequestCard;
        review?: ActionReview & { decision: 'once' | 'always' };
        /** A chat file's bytes for the upload action, or its SHA-256 when only preparing approval. */
        upload?: Uint8Array<ArrayBuffer>; fileHash?: string }, widget?: WidgetConnector) {
    const approval = invocation?.approval;
    const checkingInvitation = approval?.operation === 'find';
    const review = invocation?.review;
    const staleInvocation = () => createError({ statusCode: 409, statusMessage: cloudConnectorChangedText });
    const cardKey = approval ? JSON.stringify([approval.card.messageId, approval.card.callId]) : '';
    let freshClick = false;
    if (approval?.operation === 'book') {
        const { service, settings } = await getConnector(event, access, id);
        await authorizeCalendarCard(access, approval, service, signal);
        if (approval.invitation.target.revision !== service.revision) throw staleInvocation();
        freshClick = await claimCalendarAttempt(settings, access.userId, id, approval.invitation.target.threadId,
            cardKey, approval.requestId);
    }
    return withMemberOperation(event, access, id, async ({ service, catalog, settings, member, setMember }, assertLease) => {
        const current = await member();
        const reconnecting = service.anonymous && !invocation && !current.value.grant;
        const grant = reconnecting ? randomUUID() : current.value.grant;
        if (invocation && invocation.grant !== grant) throw denied();
        if (invocation && !checkingInvitation && invocation.revision !== service.revision) throw staleInvocation();
        const action = invocation && service.actions.find(candidate => candidate.toolName === invocation.toolName
            && service.selectedActions.includes(candidate.name));
        const uploadHost = action?.upload ? connectorUploadHost(review?.args ?? invocation?.args) : undefined;
        const mode = action && connectorPermission({ ...service, personalAutoActions: personalAutoActions(service, current.value),
            personalUploadHosts: current.value.autoUploadHosts }, action, uploadHost);
        // Only the Home endpoint supplies this separate argument. A chat
        // invocation cannot select widget authority through its request body.
        if (widget && (!invocation || !action || widget.id !== service.id || widget.tool !== action.name ||
            widget.args !== invocation.args || !grant || current.value.status !== 'connected' ||
            !widgetReadAllowed({ ...service, personalAutoActions: personalAutoActions(service, current.value) }, action) ||
            mode !== 'auto' || approval || review || invocation.prepare))
            throw denied();
        const genericAsk = mode === 'ask' && action?.calendar !== 'calendar-invitation';
        if (invocation && ((!review && genericAsk !== Boolean(invocation.prepare)) ||
            (review && action?.calendar === 'calendar-invitation'))) throw denied();
        // File bytes go only to the upload action, and only when it dispatches.
        if (invocation && (action?.upload
            ? invocation.prepare ? !invocation.fileHash || invocation.upload : !invocation.upload
            : invocation.upload || invocation.fileHash)) throw denied();
        if (invocation?.upload && invocation.upload.byteLength > MAX_CONNECTOR_UPLOAD_BYTES)
            throw createError({ statusCode: 413, statusMessage: 'This file is too large to send.' });
        if (action?.upload) {
            try { connectorUrl(String(connectorUploadArgsSchema.safeParse(review?.args ?? invocation?.args).data?.upload_url), undefined, true); }
            catch { throw createError({ statusCode: 400, statusMessage: 'Use the public HTTPS upload address this connector returned.' }); }
        }
        // An approval covers the exact file the card showed, not just its position in the chat.
        const fileHash = invocation?.upload
            ? 'sha256:' + createHash('sha256').update(invocation.upload).digest('hex') : invocation?.fileHash;
        const approvalArgs = (args: Record<string, unknown>) => action?.upload ? { ...args, '#file': fileHash } : args;
        const resume = invocation?.resumeRead;
        if (resume && (service.anonymous || (!service.clientId && !service.autoRegister) || resume.grant !== grant || resume.revision !== service.revision ||
            resume.accountId !== current.value.accountId || !action || !isConnectorRead(action) || mode !== 'auto')) throw denied();
        const authorizeOrigin = () => invocation && !widget
            ? requireConnectorThread(access, invocation.threadId, signal) : access.authorize();
        const authorize = async () => {
            signal.throwIfAborted();
            await authorizeOrigin();
            if ((await member()).raw !== current.raw) throw denied();
            if ((await openCatalog(settings)).value.find(item => item.id === id)?.revision !== service.revision)
                throw invocation ? staleInvocation() : changed();
            if (invocation && !widget) {
                const { value: grants } = await settings.read<Record<string, string>>(grantsKey(invocation.threadId, access.userId), {});
                if (!action || !grant || grants[id] !== grant) throw denied();
            }
            if (approval && action?.calendar !== 'calendar-invitation') throw denied();
            await assertLease();
            signal.throwIfAborted();
        };
        await authorize();
        const expired = () => connectorFailure('sign-in-expired', { account: current.value.account, accountId: current.value.accountId });
        if (!grant || (!reconnecting && current.value.status !== 'connected')) {
            if (current.value.status === 'expired') throw expired();
            throw denied();
        }
        const card = approval && await authorizeCalendarCard(access, approval, service, signal);
        const receipt = approval && approval.operation !== 'validate'
            ? await calendarReceipt(settings, access.userId, cardKey,
                approval.invitation, approval.requestId)
            : undefined;
        if (approval?.operation === 'book' && receipt && card) {
            const known = await receipt.knownBooking(freshClick);
            if (known) return { booking: known };
            await assertCalendarReview(card, approval, settings, access.userId);
        }
        const genericReceipt = review && await actionApprovalReceipt(settings, access, { ...review, args: approvalArgs(review.args) });
        if (genericReceipt) {
            const { record } = genericReceipt;
            if (record.phase === 'settled') return { result: record.result };
            if (record.phase === 'sending') return { result: connectorUncertainResult() };
            if (record.phase === 'canceled' || !(record.expiresAt > Date.now())) throw denied();
            if (!genericAsk || (review.decision === 'always' && (!action || mustAskConnectorAction(action)))) throw denied();
        }
        const suppliedArgs = review?.args ?? invocation?.args;
        const parsedArgs = action && suppliedArgs
            ? validateToolArguments(JSON.stringify(suppliedArgs), cloudConnectorDefinition(action, '').function.parameters)
            : undefined;
        if (parsedArgs && !parsedArgs.valid)
            throw createError({ statusCode: 400, statusMessage: 'This connector could not use those details.' });
        const args = parsedArgs?.valid ? parsedArgs.value : undefined;
        const vault = service.anonymous ? undefined : openVault(access, id);
        // Read custody after acquiring the shared claim so a waiter cannot use a superseded refresh token.
        let meta = await vault?.inspect();
        const authorizeCall = async () => {
            await authorize();
            if (!vault) return;
            const latest = await vault.inspect();
            if (latest?.state !== meta?.state || latest?.ref.id !== meta?.ref.id || latest?.ref.revision !== meta?.ref.revision)
                throw changed();
            await assertLease();
        };
        const expire = async (): Promise<never> => {
            await authorizeCall();
            await assertLease(10_000);
            await setMember(current.raw, { ...current.value, status: 'expired' });
            throw expired();
        };
        let credential: Credential | undefined;
        if (vault) {
            if (meta?.state !== 'available') return expire();
            await authorize();
            const resolved = await vault.resolve(meta.ref);
            if (!resolved.credential) {
                meta = resolved.meta;
                return expire();
            }
            credential = resolved.credential;
            if (credential.grant !== grant) throw denied();
            if (!isConnectorAccessToken(credential.accessToken, service, credential.oauth)) return expire();
        }
        const secrets = credential ? [credential.accessToken, ...(credential.refreshToken ? [credential.refreshToken] : [])] : [];
        if (approval?.operation === 'validate') {
            if (secrets.some(secret => containsConnectorKey(approval.invitation, secret)))
                throw createError({ statusCode: 400, statusMessage: 'Remove private connection details from the invitation.' });
            await authorizeCall();
            return { ok: true };
        }
        if (invocation?.prepare && action && args && grant) {
            if (secrets.some(secret => containsConnectorKey(args, secret))) throw denied();
            if (action.upload) await claimUploadDestination(settings, access.userId, id, invocation.threadId,
                String(args.upload_url), false);
            await authorizeCall();
            return { result: await prepareConnectorApproval(settings, access, {
                threadId: invocation.threadId, card: invocation.prepare, args: approvalArgs(args),
            }, service, action, grant, mustAskConnectorAction(action)) };
        }
        let usedAt: number | undefined;
        // What the service lists now, so the saved tool list can follow it without a manual check.
        let live: { actions: CloudConnectorAction[]; unavailableActions: { name: string; reason: CloudConnectorUnavailable['reason'] }[] } | undefined;
        const dispatch = { dispatched: false };
        let successfulAction = false;
        const write = action && action.calendar !== 'calendar-invitation' && !isConnectorRead(action);
        const actionMayHaveRun = () => dispatch.dispatched && (review || write);
        const beforeAction = async () => {
            if (review && genericReceipt) {
                await authorizeCall();
                await genericReceipt.claim();
            }
            dispatch.dispatched = true;
        };
        const run = (accessToken: string | undefined) => runMcp(service, accessToken, authorizeCall, async session => {
            const call = async (name: string, args: Record<string, unknown>, beforeDispatch?: () => Promise<void>) => {
                const reply = await session.call(name, args, beforeDispatch);
                if (!reply.isError) usedAt = Date.now();
                return reply;
            };
            const listed = await session.list();
            if (secrets.some(secret => containsConnectorKey(args ?? approval?.invitation, secret))) return { refused: true };
            if (checkingInvitation && receipt)
                return { outcome: await receipt.find(requestId => findCloudInvitation(requestId, call, listed, secrets)) };
            const unavailable = new Map<string, CloudConnectorUnavailable['reason']>();
            const actions = discoverActions(service, listed, secrets, unavailable);
            if (!invocation && !actions.length) throw connectorFailure('incompatible');
            const instructions = session.instructions(secrets);
            live = { actions: instructions ? actions.map(item => ({ ...item, instructions })) : actions,
                unavailableActions: [...unavailable].map(([name, reason]) => ({ name, reason })) };
            if (!invocation || !action) return { actions: live.actions, unavailableActions: live.unavailableActions };
            const fresh = actions.find(candidate => candidate.name === action.name);
            if (!fresh || !sameAction(fresh, action)) return { refused: true, changed: true };
            if (approval && receipt) {
                const booking = await bookCloudInvitation(approval, call, listed, secrets, async () => {
                    await assertCalendarReview(await authorizeCalendarCard(access, approval, service, signal),
                        approval, settings, access.userId);
                    await receipt.beforeDispatch();
                });
                await receipt.conclude(booking);
                if (booking.status === 'taken') {
                    await authorizeCall();
                    await saveCalendarReplacementChoices(settings, access.userId, approval, booking.choices.slots);
                }
                return { booking };
            }
            if (!args) return { refused: true };
            if (action.calendar === 'calendar-invitation') {
                const approvedTimes = service.actions.find(item => item.name === 'find_times' && item.calendar === 'calendar-times'
                    && connectorPermission({ ...service, personalAutoActions: personalAutoActions(service, current.value) }, item) === 'auto');
                const liveTimes = actions.find(item => item.name === 'find_times');
                if (!approvedTimes || !liveTimes || !sameAction(approvedTimes, liveTimes)) return { refused: true };
            }
            if (action.calendar) {
                const result = await calendarPreview(action.calendar, service, grant, invocation.threadId, args,
                    (name, details) => call(name, details, beforeAction), secrets);
                successfulAction = usedAt !== undefined;
                return { result };
            }
            const reply = await call(action.name, args, beforeAction);
            if (secrets.some(secret => containsConnectorKey(reply, secret))) throw denied();
            if (widget) {
                if (reply.isError) throw connectorFailure('temporary-failure');
                const values = connectorValues(widget, reply, value => {
                    if (secrets.some(secret => containsConnectorKey(value, secret))) throw denied();
                });
                successfulAction = true;
                return { result: JSON.stringify(values) };
            }
            const images = await connectorImages({ content: [...Array.isArray(reply.content) ? reply.content as unknown[] : [],
                ...await linkedPreviewImages(reply, signal)] });
            const result = serializeConnectorResult(reply, secrets, false, images);
            successfulAction = !reply.isError;
            if (!reply.isError && service.actions.some(item => item.upload && service.selectedActions.includes(item.name)))
                await recordUploadDestinations(settings, access.userId, id, invocation.threadId, reply).catch(() => undefined);
            const queued = review && write ? discoverConnectorJob(service.url, action.name, args, result) : undefined;
            return { result, queued, images };
        }, signal, secrets);
        const runWithRefresh = async () => {
            if (!vault || !credential || meta?.state !== 'available') throw denied();
            let activeCredential = credential;
            const refreshRevision = meta.ref.revision;
            let refreshed = false;
            const refresh = async () => {
                if (refreshed) return expire();
                refreshed = true;
                const next = await refreshCredential(service, activeCredential, async () => {
                    await authorizeCall();
                    // The token request and bounded response have an eight-second network deadline.
                    await assertLease(10_000);
                });
                if (!next) return expire();
                // The provider can consume the old token even if the chat closed during exchange.
                await assertLease(10_000);
                meta = await vault.put(next, refreshRevision);
                activeCredential = next;
                secrets.push(next.accessToken);
                if (next.refreshToken) secrets.push(next.refreshToken);
            };
            if (activeCredential.expiresAt !== undefined && activeCredential.expiresAt <= Date.now() + 5_000) await refresh();
            try { return await run(activeCredential.accessToken); } catch (error) {
                if (!(error instanceof UpstreamSignInRequired)) throw error;
                if (resume) return expire();
                if (receipt?.hasDispatched() || actionMayHaveRun())
                    throw connectorFailure('temporary-failure');
                await refresh();
                try { return await run(activeCredential.accessToken); } catch (retryError) {
                    if (retryError instanceof UpstreamSignInRequired) return expire();
                    throw retryError;
                }
            }
        };
        const sendFile = async (): ReturnType<typeof run> => {
            const parsed = connectorUploadArgsSchema.safeParse(args);
            if (!invocation?.upload || !parsed.success) return { refused: true };
            const destination = connectorUrl(parsed.data.upload_url, undefined, true);
            await authorizeCall();
            await claimUploadDestination(settings, access.userId, id, invocation.threadId, parsed.data.upload_url, true);
            await beforeAction();
            // Only the file and its declared type leave the app. Never the connector's own credential.
            const response = await connectorFetch(destination, {
                method: parsed.data.method ?? 'POST',
                headers: { 'content-type': parsed.data.content_type ?? 'application/octet-stream', accept: 'application/json, text/plain;q=0.9, */*;q=0.5' },
                body: invocation.upload, signal: AbortSignal.any([signal, AbortSignal.timeout(CONNECTOR_ACTION_TIMEOUT_MS)]),
            }, { origin: destination.origin, legacyMessages: true });
            const body = await readBoundedBody(response, { maxBytes: 16_384 });
            const reply = body.ok ? body.text.trim() : '';
            if (secrets.some(secret => containsConnectorKey(reply, secret))) throw denied();
            successfulAction = response.ok;
            if (response.ok) usedAt = Date.now();
            const text = response.ok
                ? `The upload finished (HTTP ${response.status}).` + (reply ? ' The service replied:\n' + reply.slice(0, 4000) : '')
                : `The service rejected the upload (HTTP ${response.status}).` + (reply ? ' It replied:\n' + reply.slice(0, 2000) : '')
                    + '\nUpload addresses usually work once. Ask the connector for a new one before trying again.';
            return { result: JSON.stringify(response.ok ? { text } : { text, isError: true }) };
        };
        const result = await (action?.upload ? sendFile() : service.anonymous ? run(undefined) : runWithRefresh()).catch(async (error: unknown): ReturnType<typeof run> => {
            if (actionMayHaveRun())
                return { result: connectorUncertainResult() };
            const status = isError<{ status?: unknown }>(error) ? error.data?.status : undefined;
            if (!invocation && (status === 'temporary-failure' || status === 'incompatible')) {
                await authorizeCall();
                await setMember(current.raw, { ...current.value, failedTest: {
                    status, ...(meta && { credentialId: meta.ref.id, credentialRevision: meta.ref.revision }),
                } });
            }
            throw error;
        });
        if (genericReceipt && dispatch.dispatched && result.result) {
            if (result.queued && action) {
                const { job, delay } = result.queued;
                const target = { requestId: review.target.requestId, connectorId: id, threadId: review.target.threadId,
                    toolName: action.toolName };
                const pending = JSON.stringify({ kind: 'connector-job', target,
                    text: 'The connector accepted the action. Its tool card will show the outcome. If you reply, say only that the request was submitted and point to the card; do not describe its current status, claim success, or submit it again.' });
                const now = Date.now();
                result.result = await genericReceipt.conclude(pending, { ...job, toolName: action.toolName,
                    nextCheck: now + delay, deadline: now + 30 * 60_000 }).then(() => pending, () => connectorUncertainResult());
            } else await genericReceipt.conclude(result.result).catch(() => undefined);
        }
        // Anyone who can manage the connector keeps its saved tool list current as they use it. The first
        // discovery is saved whoever runs it, so a member who signs in before an owner can use the tools.
        const refreshCatalog = async () => {
            const firstDiscovery = !service.actions.length;
            if (!live?.actions.length || !(access.canManage || firstDiscovery)) return false;
            const { actions, unavailableActions } = live;
            const definitionsChanged = service.actions.length !== actions.length ||
                actions.some(action => !service.actions.some(previous => previous.name === action.name &&
                    previous.instructions === action.instructions && sameAction(previous, action)));
            if (invocation && !definitionsChanged) return false;
            await access.authorize(!firstDiscovery);
            const next = { ...service, revision: definitionsChanged ? randomUUID() : service.revision,
                ...discoveredConnectorPermissions(service, actions, sameAction), actions,
                unavailableActions: unavailableActions.length ? unavailableActions : undefined, lastTestedAt: Date.now() };
            await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? next : item));
            return definitionsChanged;
        };
        // A chat refreshes its tools after this, so the model's next try uses the new definition.
        const catalogChanged = () => invocation ? refreshCatalog().catch(() => false) : Promise.resolve(false);
        if (result.refused) {
            if ('changed' in result && await catalogChanged()) throw staleInvocation();
            throw denied();
        }
        const lastUsedAt = usedAt === undefined ? undefined : Math.max(current.value.lastUsedAt ?? 0, usedAt);
        const saveLastUse = async () => {
            if (lastUsedAt === undefined) return;
            const autoUploadHosts = successfulAction && action?.upload && uploadHost && review?.decision === 'always'
                ? [...new Set([...current.value.autoUploadHosts ?? [], uploadHost])].slice(-10) : current.value.autoUploadHosts;
            const autoActions = successfulAction && action && !action.upload && review?.decision === 'always'
                ? { ...Object.fromEntries(Object.entries(current.value.autoActions ?? {})
                    .filter(([name]) => service.actions.some(item => item.toolName === name))),
                    [action.toolName]: actionBinding(action) }
                : current.value.autoActions;
            await setMember(current.raw, { ...current.value, lastUsedAt, autoActions, autoUploadHosts });
        };
        if (dispatch.dispatched && write) {
            // Keep disclosure scoped to the originating chat even after the write runs.
            if (!await authorizeOrigin().then(() => true, () => false)) return { result: connectorUncertainResult() };
            // A connection change can suppress bookkeeping while preserving the service's outcome.
            const saved = await authorizeCall().then(saveLastUse).then(() => lastUsedAt, () => undefined);
            return { result: result.result, booking: result.booking, outcome: result.outcome, lastUsedAt: saved, images: result.images,
                ...(await catalogChanged() && { catalogChanged: true as const }) };
        }
        await authorizeCall();
        const refreshed = invocation ? await catalogChanged() : await refreshCatalog();
        if (!invocation && service.anonymous)
            await setMember(current.raw, { ...current.value, status: 'connected', grant, lastTestedAt: Date.now(), failedTest: undefined });
        else if (!invocation && current.value.failedTest)
            await setMember(current.raw, { ...current.value, failedTest: undefined });
        await saveLastUse();
        return { result: result.result, booking: result.booking, outcome: result.outcome, lastUsedAt, images: result.images,
            ...(invocation && refreshed && { catalogChanged: true as const }) };
    }, { waitForRead: invocation && !approval && !review ? signal : undefined });
}


export async function checkConnectorJob(event: H3Event, access: ConnectorAccess, target: ConnectorJobTarget,
    card: ConnectorRequestCard, signal: AbortSignal): Promise<ConnectorJobStatus> {
    const { service, settings, member } = await getConnector(event, access, target.connectorId);
    const receipt = await readConnectorJobReceipt(settings, access, target, card);
    const { record, job } = receipt;
    await requireConnectorThread(access, target.threadId, signal);
    const current = (await member()).value;
    const { value: grants } = await settings.read<Record<string, string>>(grantsKey(target.threadId, access.userId), {});
    if (service.revision !== record.revision || current.status !== 'connected' || current.grant !== record.grant ||
        grants[service.id] !== record.grant) throw denied();
    const observation = service.actions.find(candidate => candidate.name === job.statusAction);
    if (!observation || !isConnectorRead(observation) || connectorPermission(service, observation) !== 'auto') throw denied();
    if (job.outcome) return job.outcome;
    const now = Date.now();
    if (job.deadline <= now) return { state: 'unknown', url: job.url };
    if (job.nextCheck > now) return { state: 'working', retryIn: Math.min(30_000, job.nextCheck - now) };
    // Claim this check across tabs. A disconnected observer can only delay another read, never repeat the write.
    try { await receipt.save({ ...job, nextCheck: now + 15_000 }); }
    catch (error) {
        if (isError(error) && error.statusCode === 409) return { state: 'working', retryIn: 2_000 };
        throw error;
    }
    const live = await readConnectorJobReceipt(settings, access, target, card);
    const reply = await useService(event, access, service.id, signal, {
        threadId: target.threadId, toolName: observation.toolName, revision: record.revision,
        grant: record.grant, args: { task_id: job.id },
    });
    const snapshot = connectorJobSnapshot(job, reply.result ?? '');
    const status: ConnectorJobStatus = snapshot.state === 'working'
        ? { state: 'working', retryIn: snapshot.delay }
        : { state: snapshot.state, url: snapshot.url ?? job.url };
    await live.save({ ...live.job, nextCheck: Date.now() + snapshot.delay,
        ...(status.state !== 'working' && { outcome: status }) });
    return status;
}
