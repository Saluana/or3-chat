import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createError, isError, type H3Event } from 'h3';
import { classifyConnectorAction } from '~/utils/connectors/action-policy';
import { connectorToolParameters } from '~/utils/connectors/tool-parameters';
import { asConnectorRecord, ConnectorRequestError, withMcpSession } from '~/utils/connectors/mcp-client';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { serializeConnectorResult } from '~/utils/connectors/connector-result';
import { CONNECTOR_TOOL_PREFIX } from '~~/shared/chat/connector-tool-names';
import { cloudConnectorDefinition, cloudConnectorRemoteDefinition, type CloudConnectorAction, type CloudConnectorRow, type CloudReadBinding } from '~~/shared/chat/cloud-connectors';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { validateToolArguments, validateToolDefinition } from '~~/shared/chat/tool-schema';
import { changed, connectorAccess, connectorFailure, denied, requireConnectorThread, type ConnectorAccess } from './access';
import { connectorFetch, connectorUrl } from './destination';
import { assertCalendarReview, authorizeCalendarCard, bookCloudInvitation, calendarAction, calendarPreview,
    findCloudInvitation, saveCalendarReplacementChoices, type CalendarApproval } from './calendar';
import { calendarReceipt, claimCalendarAttempt } from './calendar-receipt';
import { bearer, refreshCredential, revokeCredential } from './oauth';
import { assertReconnectable, connectedMember, emptyMember, grantsKey, memberKey, openCatalog, openSettings, openVault, saveMemberCredential, updateCatalog,
    type Credential, type Member, type Service } from './store';

const maxServices = 24;
const maxActions = 24;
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
        while (true) {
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

const operationSettings = (event: H3Event, access: ConnectorAccess, id: string) => {
    const settings = openSettings(event, access);
    const key = memberKey(id, access.userId);
    const member = () => settings.read(key, emptyMember);
    const setMember = (previous: string | null, next: Member) => settings.write(key, previous, next);
    return { settings, member, setMember };
};

export async function getConnector(event: H3Event, access: ConnectorAccess, id: string, allowRetired = false) {
    const state = operationSettings(event, access, id);
    const catalog = await openCatalog(state.settings);
    const service = catalog.value.find(item => item.id === id);
    if (!service || (service.retired && !allowRetired)) throw denied();
    return { ...state, catalog, service };
}

export async function listConnectors(event: H3Event, access: ConnectorAccess) {
    const settings = openSettings(event, access);
    const catalog = await openCatalog(settings);
    let available = true;
    if (catalog.value.length) {
        try { await openVault(access, catalog.value[0]!.id).available(); }
        catch { available = false; }
    }
    const connectors = await Promise.all(catalog.value.map(async (service): Promise<CloudConnectorRow | null> => {
        const { value: member } = await settings.read(memberKey(service.id, access.userId), emptyMember);
        let status: CloudConnectorRow['status'] | undefined;
        let disconnectPending = member.status === 'connecting' || member.status === 'disconnecting';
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
        else status = member.status === 'disconnected' && !member.grant && member.account === null && !service.clientId
            ? 'needs-key' : 'disconnected';
        return { id: service.id, revision: service.revision, name: service.name, url: service.url, signIn: !!service.clientId,
            retired: !!service.retired, disconnectPending, account: member.account, accountId: member.accountId,
            grant: disconnectPending ? null : member.grant, status, actions: service.actions,
            selectedActions: service.selectedActions, lastTestedAt: service.lastTestedAt, lastUsedAt: member.lastUsedAt ?? null,
        };
    }));
    return { connectors: connectors.filter(row => row !== null), canManage: access.canManage };
}

export async function createService(event: H3Event, access: ConnectorAccess,
    input: { name: string; url: string; clientId?: string; issuer?: string }) {
    await access.authorize(true);
    let url: string;
    let issuer: string | undefined;
    try {
        url = connectorUrl(input.url).href;
        issuer = input.issuer?.trim();
        if (issuer) connectorUrl(issuer);
    } catch { throw createError({ statusCode: 400, statusMessage: 'Enter a secure web address.' }); }
    const settings = openSettings(event, access);
    const catalog = await openCatalog(settings);
    const registered = catalog.value.filter(service => !service.retired);
    if (registered.length >= maxServices || registered.some(service => service.url === url))
        throw createError({ statusCode: 409, statusMessage: 'This workspace already has this connector or has reached its limit.' });
    const service = { id: randomUUID(), revision: randomUUID(), name: input.name, url, issuer, clientId: input.clientId,
        actions: [], selectedActions: [], lastTestedAt: null };
    await updateCatalog(settings, catalog, [...catalog.value, service]);
    return { id: service.id };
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

function discoverActions(service: Service, raw: unknown[], secrets: readonly string[]) {
    const previous = new Map(service.actions.map(action => [action.name, action]));
    const actions = new Map<string, CloudConnectorAction>();
    const names = new Set<string>();
    for (const item of raw) {
        const record = asConnectorRecord(item);
        if (typeof record?.name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(record.name)) continue;
        const { name } = record;
        if (names.has(name)) { actions.delete(name); continue; }
        names.add(name);
        const kind = classifyConnectorAction(record);
        if (!kind || secrets.some(secret => containsConnectorKey(record, secret)) ||
            !asConnectorRecord(record.inputSchema) ||
            Buffer.byteLength(JSON.stringify(record.inputSchema)) > 8192 || actions.size >= maxActions) continue;
        const parameters = connectorToolParameters(record.inputSchema);
        if (!parameters) continue;
        if (kind === 'calendar-invitation' && !(['find_times', 'check_time', 'find_invitation'] as const)
            .every(name => calendarAction(raw, name, secrets))) continue;
        const label = kind === 'calendar-invitation' ? 'Send invitations' : (typeof record.title === 'string' && record.title.trim() ? record.title.trim() :
            name.replace(/[_.-]+/g, ' ')).slice(0, 120);
        const action: CloudConnectorAction = { name, label, toolName: previous.get(name)?.toolName ?? CONNECTOR_TOOL_PREFIX + randomUUID(),
            description: typeof record.description === 'string' ? record.description.slice(0, 2000) : label,
            parameters,
            calendar: kind === 'read' ? undefined : kind };
        if (validateToolDefinition(cloudConnectorRemoteDefinition(action)).valid) actions.set(name, action);
    }
    return [...actions.values()];
}

const sameAction = (left: CloudConnectorAction, right: CloudConnectorAction) => left.label === right.label &&
    left.calendar === right.calendar && toolDefinitionEquals(cloudConnectorRemoteDefinition(left), cloudConnectorRemoteDefinition(right));

export async function approveActions(event: H3Event, access: ConnectorAccess, id: string, revision: string, names: string[]) {
    await access.authorize(true);
    const { catalog, settings, service } = await getConnector(event, access, id);
    if (revision !== service.revision || names.some(name => !service.actions.some(action => action.name === name))) throw changed();
    const next = { ...service, revision: randomUUID(), selectedActions: [...new Set(names)] };
    await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? next : item));
}

export async function setChatGrants(event: H3Event, access: ConnectorAccess, threadId: string,
    entries: { id: string; grant: string; enabled: boolean }[], signal: AbortSignal) {
    const settings = openSettings(event, access);
    const key = grantsKey(threadId, access.userId);
    const current = await settings.read<Record<string, string>>(key, {});
    for (const entry of entries) {
        const { service, member } = await getConnector(event, access, entry.id);
        const { value } = await member();
        if (entry.enabled) {
            if (value.grant !== entry.grant || value.status !== 'connected' || !service.selectedActions.length) throw denied();
            current.value[entry.id] = entry.grant;
        } else if (current.value[entry.id] === entry.grant) delete current.value[entry.id];
    }
    await requireConnectorThread(access, threadId, signal);
    await settings.write(key, current.raw, current.value);
}

export async function verifyCloudConnectorTools(event: H3Event, session: Parameters<typeof connectorAccess>[0],
    threadId: unknown, definitions: unknown[]) {
    const access = connectorAccess(session);
    const { thread } = await requireConnectorThread(access, threadId, AbortSignal.timeout(8_000));
    const settings = openSettings(event, access);
    const { value: grants } = await settings.read<Record<string, string>>(grantsKey(thread.id, access.userId), {});
    const catalog = await openCatalog(settings);
    const allowed = new Map<string, CloudConnectorAction>();
    for (const service of catalog.value) {
        if (service.retired || !grants[service.id]) continue;
        const { value: member } = await settings.read(memberKey(service.id, access.userId), emptyMember);
        if (member.grant !== grants[service.id] || (member.status !== 'connected' && member.status !== 'expired')) continue;
        for (const action of service.actions) if (service.selectedActions.includes(action.name)) allowed.set(action.toolName, action);
    }
    for (const definition of definitions) {
        const name = asConnectorRecord(asConnectorRecord(definition)?.function)?.name;
        if (typeof name !== 'string' || !name.startsWith(CONNECTOR_TOOL_PREFIX)) continue;
        const action = allowed.get(name);
        if (!action || !toolDefinitionEquals(cloudConnectorDefinition(action), definition)) throw denied();
    }
}

class UpstreamSignInRequired extends Error {}
async function runMcp<T>(service: Service, credential: { accessToken: string }, authorize: () => Promise<void>,
    execute: Parameters<typeof withMcpSession<T>>[2], signal?: AbortSignal) {
    let failure: unknown;
    try {
        return await withMcpSession(service.url, credential.accessToken, async session => {
            try { return await execute(session); }
            catch (error) {
                if (isError(error)) failure ??= error;
                throw error;
            }
        }, signal, async () => {
            try { await authorize(); }
            catch (error) { failure = error; throw error; }
        }, async (url, init) => {
            try {
                if (init.method === 'DELETE') await authorize();
                const response = await connectorFetch(connectorUrl(url, new URL(service.url).origin), init);
                if (init.method !== 'DELETE' && (response.status === 401 || response.status === 403)) {
                    await response.body?.cancel();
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

export async function savePastedKey(event: H3Event, access: ConnectorAccess, id: string, key: string, signal: AbortSignal) {
    return withMemberOperation(event, access, id, async ({ service, member, setMember }, assertLease) => {
        const current = await member();
        if (!bearer.test(key) || containsConnectorKey([service.name, service.url], key))
            throw createError({ statusCode: 400, statusMessage: 'Enter a valid key separately from the web address.' });
        const vault = openVault(access, id);
        const meta = await vault.inspect();
        assertReconnectable(current.value, meta);
        const authorize = async () => {
            await access.authorize();
            if ((await member()).raw !== current.raw ||
                (await getConnector(event, access, id)).service.revision !== service.revision) throw changed();
            await assertLease(10_000);
        };
        try {
            const raw = await runMcp(service, { accessToken: key }, async () => {
                await vault.available();
                await authorize();
            }, session => session.list(), signal);
            if (!discoverActions(service, raw, [key]).length) throw connectorFailure('incompatible');
        } catch (error) {
            if (error instanceof UpstreamSignInRequired)
                throw createError({ statusCode: 400, statusMessage: 'That key didn’t work. Check it and try again.' });
            throw error;
        }
        const next = connectedMember(current.value, null, null);
        await saveMemberCredential(vault, { accessToken: key, grant: next.grant! },
            meta?.ref.revision ?? 0, current, next, setMember, authorize);
    });
}

export async function disconnectMember(event: H3Event, access: ConnectorAccess, id: string) {
    return withMemberOperation(event, access, id, async ({ service, member, setMember }, assertLease) => {
        const current = await member();
        if (current.value.status === 'disconnected' &&
            (await openVault(access, id).inspect())?.state !== 'available') return;
        const disconnected = { ...emptyMember, lastUsedAt: current.value.lastUsedAt };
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
    signal: AbortSignal, invocation?: { threadId: string; toolName: string; args?: Record<string, unknown>; approval?: CalendarApproval; resumeRead?: CloudReadBinding }) {
    const approval = invocation?.approval;
    const cardKey = approval ? JSON.stringify([approval.card.messageId, approval.card.callId]) : '';
    let freshClick = false;
    if (approval?.operation === 'book') {
        const { service, settings } = await getConnector(event, access, id);
        await authorizeCalendarCard(access, approval, service, signal);
        freshClick = await claimCalendarAttempt(settings, access.userId, id, approval.invitation.target.threadId,
            cardKey, approval.requestId);
    }
    return withMemberOperation(event, access, id, async ({ service, catalog, settings, member, setMember }, assertLease) => {
        const current = await member();
        const grant = current.value.grant;
        const action = invocation && service.actions.find(candidate => candidate.toolName === invocation.toolName
            && service.selectedActions.includes(candidate.name));
        const resume = invocation?.resumeRead;
        if (resume && (!service.clientId || resume.grant !== grant || resume.revision !== service.revision ||
            resume.accountId !== current.value.accountId || !action || action.calendar === 'calendar-invitation' ||
            action.name === 'send_invitation')) throw denied();
        const authorize = async () => {
            signal.throwIfAborted();
            if (invocation) await requireConnectorThread(access, invocation.threadId, signal);
            else await access.authorize();
            if ((await member()).raw !== current.raw) throw denied();
            if ((await openCatalog(settings)).value.find(item => item.id === id)?.revision !== service.revision) throw changed();
            if (invocation) {
                const { value: grants } = await settings.read<Record<string, string>>(grantsKey(invocation.threadId, access.userId), {});
                if (!action || !grant || grants[id] !== grant) throw denied();
            }
            if (approval && (action?.calendar !== 'calendar-invitation'
                || approval.invitation.target.grant !== grant || approval.invitation.target.revision !== service.revision))
                throw denied();
            await assertLease();
            signal.throwIfAborted();
        };
        await authorize();
        const expired = () => connectorFailure('sign-in-expired', { account: current.value.account, accountId: current.value.accountId });
        if (!grant || current.value.status !== 'connected') {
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
        if (invocation?.args && action &&
            !validateToolArguments(JSON.stringify(invocation.args), cloudConnectorDefinition(action).function.parameters).valid)
            throw createError({ statusCode: 400, statusMessage: 'This connector could not use those details.' });
        const vault = openVault(access, id);
        // Read custody after acquiring the shared claim so a waiter cannot use a superseded refresh token.
        let meta = await vault.inspect();
        const authorizeCredential = async () => {
            await authorize();
            const latest = await vault.inspect();
            if (latest?.state !== meta?.state || latest?.ref.id !== meta?.ref.id || latest?.ref.revision !== meta?.ref.revision)
                throw changed();
            await assertLease();
        };
        const expire = async (): Promise<never> => {
            await authorizeCredential();
            await assertLease(10_000);
            await setMember(current.raw, { ...current.value, status: 'expired' });
            throw expired();
        };
        if (meta?.state !== 'available') return expire();
        await authorize();
        const resolved = await vault.resolve(meta.ref);
        if (!resolved.credential) {
            meta = resolved.meta;
            return expire();
        }
        let credential = resolved.credential;
        const refreshRevision = meta.ref.revision;
        if (credential.grant !== grant) throw denied();
        const secrets = [credential.accessToken, ...(credential.refreshToken ? [credential.refreshToken] : [])];
        if (approval?.operation === 'validate') {
            if (secrets.some(secret => containsConnectorKey(approval.invitation, secret)))
                throw createError({ statusCode: 400, statusMessage: 'Remove private connection details from the invitation.' });
            await authorizeCredential();
            return { ok: true };
        }
        let refreshed = false;
        const refresh = async () => {
            if (refreshed) return expire();
            refreshed = true;
            const next = await refreshCredential(service, credential, async () => {
                await authorizeCredential();
                // The token request and bounded response have an eight-second network deadline.
                await assertLease(10_000);
            });
            if (!next) return expire();
            // The provider may have consumed the old token even if the chat was closed during the exchange.
            await assertLease(10_000);
            meta = await vault.put(next, refreshRevision);
            credential = next;
            secrets.push(credential.accessToken);
            if (credential.refreshToken) secrets.push(credential.refreshToken);
        };
        let usedAt: number | undefined;
        const run = () => runMcp(service, credential, authorizeCredential, async session => {
            const call = async (name: string, args: Record<string, unknown>, beforeDispatch?: () => Promise<void>) => {
                const reply = await session.call(name, args, beforeDispatch);
                if (!reply.isError) usedAt = Date.now();
                return reply;
            };
            const listed = await session.list();
            const actions = discoverActions(service, listed, secrets);
            if (!invocation && !actions.length) throw connectorFailure('incompatible');
            if (!invocation || !action) return { actions };
            const fresh = actions.find(candidate => candidate.name === action.name);
            if (!fresh || !sameAction(fresh, action)) return { refused: true };
            if (secrets.some(secret => containsConnectorKey(invocation.args ?? approval?.invitation, secret))) return { refused: true };
            if (approval && receipt) {
                if (approval.operation === 'find')
                    return { outcome: await receipt.find(requestId => findCloudInvitation(requestId, call, listed, secrets)) };
                const booking = await bookCloudInvitation(approval, call, listed, secrets, async () => {
                    await assertCalendarReview(await authorizeCalendarCard(access, approval, service, signal),
                        approval, settings, access.userId);
                    await receipt.beforeDispatch();
                });
                await receipt.conclude(booking);
                if (booking.status === 'taken') {
                    await authorizeCredential();
                    await saveCalendarReplacementChoices(settings, access.userId, approval, booking.choices.slots);
                }
                return { booking };
            }
            if (!invocation.args) return { refused: true };
            if (action.calendar === 'calendar-invitation') {
                const approvedTimes = service.actions.find(item => item.name === 'find_times' && item.calendar === 'calendar-times'
                    && service.selectedActions.includes(item.name));
                const liveTimes = actions.find(item => item.name === 'find_times');
                if (!approvedTimes || !liveTimes || !sameAction(approvedTimes, liveTimes)) return { refused: true };
            }
            if (action.calendar)
                return { result: await calendarPreview(action.calendar, service, grant, invocation.threadId, invocation.args, call, secrets) };
            // Defense in depth for older catalog entries. Calendar sends require the approval branch.
            if (action.name === 'send_invitation') return { refused: true };
            const reply = await call(action.name, invocation.args);
            if (secrets.some(secret => containsConnectorKey(reply, secret))) return { refused: true };
            return { result: serializeConnectorResult(reply, credential.accessToken) };
        }, signal);
        const runWithRefresh = async () => {
            if (credential.expiresAt !== undefined && credential.expiresAt <= Date.now() + 5_000) await refresh();
            try { return await run(); } catch (error) {
                if (!(error instanceof UpstreamSignInRequired)) throw error;
                if (resume) return expire();
                if (receipt?.hasDispatched()) throw connectorFailure('temporary-failure');
                await refresh();
                try { return await run(); } catch (retryError) {
                    if (retryError instanceof UpstreamSignInRequired) return expire();
                    throw retryError;
                }
            }
        };
        const result = await runWithRefresh().catch(async (error: unknown) => {
            const status = isError<{ status?: unknown }>(error) ? error.data?.status : undefined;
            if (!invocation && meta && (status === 'temporary-failure' || status === 'incompatible')) {
                await authorizeCredential();
                await setMember(current.raw, { ...current.value, failedTest: {
                    status, credentialId: meta.ref.id, credentialRevision: meta.ref.revision,
                } });
            }
            throw error;
        });
        await authorizeCredential();
        if (result.refused) throw denied();
        if (result.actions && access.canManage && result.actions.length) {
            await access.authorize(true);
            const actions = result.actions;
            const definitionsChanged = service.actions.length !== actions.length ||
                actions.some(action => !service.actions.some(previous => previous.name === action.name && sameAction(previous, action)));
            // A first successful check turns on every read; anything that changes data stays off.
            const next = { ...service, revision: definitionsChanged ? randomUUID() : service.revision,
                actions, lastTestedAt: Date.now(),
                selectedActions: service.actions.length ? service.selectedActions.filter(name => {
                    const previous = service.actions.find(action => action.name === name);
                    return previous && actions.some(fresh => fresh.name === name && sameAction(previous, fresh));
                }) : actions.filter(action => action.calendar !== 'calendar-invitation').map(action => action.name) };
            await updateCatalog(settings, catalog, catalog.value.map(item => item.id === id ? next : item));
        }
        if (!invocation && current.value.failedTest)
            await setMember(current.raw, { ...current.value, failedTest: undefined });
        const lastUsedAt = usedAt === undefined ? undefined : Math.max(current.value.lastUsedAt ?? 0, usedAt);
        if (lastUsedAt !== undefined) await setMember(current.raw, { ...current.value, lastUsedAt });
        return { result: result.result, booking: result.booking, outcome: result.outcome, lastUsedAt };
    }, { waitForRead: invocation && !approval ? signal : undefined });
}
