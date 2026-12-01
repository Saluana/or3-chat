import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createError, defineEventHandler, deleteCookie, getCookie, getHeader, getQuery, parseCookies, sendRedirect, setCookie, setResponseHeader } from 'h3';
import { z } from 'zod';
import { changed, connectorFailure, connectorRequestAccess, denied } from '../../connectors/access';
import { discoverSignIn, exchangeCode, registerSignInClient, signInUrl, transactionRevision } from '../../connectors/oauth';
import { getConnector, withMemberOperation } from '../../connectors/service';
import { assertReconnectable, connectedMember, openVault, saveMemberCredential } from '../../connectors/store';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';

const opaque = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const transactionSchema = z.object({ id: z.string().uuid(), revision: z.string().uuid(), state: opaque, verifier: opaque,
    userId: z.string(), workspaceId: z.string(), member: opaque, redirect: z.string().max(2048), expires: z.number(), returnPath: z.string(), readRecovery: z.string().uuid().optional() });
const callbackPath = '/api/connectors/oauth';
const transactionLifetime = 600;
const maxPendingTransactions = 4;
const returnPath = z.string().regex(/^\/(?:chat(?:\/[A-Za-z0-9_-]{1,128})?)?$/);
const callbackCode = z.string().min(1).max(2048);
const callbackIssuer = z.string().max(2048).optional();
const completion = z.object({ code: callbackCode, iss: callbackIssuer });
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Registration = { clientId: string; issuer: string; redirect: string } | { claim: string; expiresAt: number };
async function signInClient({ service, settings }: Awaited<ReturnType<typeof getConnector>>,
    authorization: Awaited<ReturnType<typeof discoverSignIn>>, redirect: string,
    authorize?: () => Promise<void>) {
    if (service.clientId) return service.clientId;
    const key = 'chat.connectors.registration.' + service.id;
    const { issuer } = authorization.oauth;
    const previous = await settings.read<Registration | null>(key, null);
    const registration = previous.value;
    if (registration && 'clientId' in registration) {
        if (registration.issuer !== issuer || registration.redirect !== redirect)
            throw createError({ statusCode: 409, statusMessage: 'This service was set up for a different sign-in address. Ask a workspace admin for help.' });
        return registration.clientId;
    }
    if (!authorize) throw changed();
    if (registration && registration.expiresAt > Date.now())
        throw createError({ statusCode: 409, statusMessage: 'Sign-in is being set up for this service. Try again in a moment.' });
    const claim = { claim: randomUUID(), expiresAt: Date.now() + 30_000 };
    const raw = JSON.stringify(claim);
    await authorize();
    await settings.write(key, previous.raw, claim);
    try {
        const clientId = await registerSignInClient(authorization, redirect, authorize);
        await authorize();
        await settings.write(key, raw, { clientId, issuer, redirect });
        return clientId;
    } catch (error) {
        await settings.write(key, raw, null).catch(() => undefined);
        throw error;
    }
}

async function finishSignIn(event: Parameters<typeof connectorRequestAccess>[0], access: Awaited<ReturnType<typeof connectorRequestAccess>>,
    transaction: z.infer<typeof transactionSchema>, code: string, iss: string | undefined, stage: (value: string, upstreamStatus?: number) => void) {
    if (transaction.userId !== access.userId || transaction.workspaceId !== access.workspaceId || transaction.expires <= Date.now()) throw denied();
    stage('connector');
    await withMemberOperation(event, access, transaction.id, async (connection, assertLease) => {
        const { service, member, setMember } = connection;
        const current = await member();
        if (service.anonymous || (!service.clientId && !service.autoRegister) || service.revision !== transaction.revision ||
            transactionRevision(current.raw) !== transaction.member) throw changed();
        const authorize = async () => {
            await access.authorize();
            if ((await member()).raw !== current.raw ||
                (await getConnector(event, access, service.id)).service.revision !== service.revision) throw changed();
            await assertLease(10_000);
        };
        stage('discovery');
        const authorization = await discoverSignIn(service, authorize);
        stage('issuer');
        if ((authorization.issuerParameter || iss !== undefined) && iss !== authorization.oauth.issuer) throw denied();
        stage('vault-inspect');
        const vault = openVault(access, service.id);
        const meta = await vault.inspect();
        assertReconnectable(current.value, meta);
        const clientId = await signInClient(connection, authorization, transaction.redirect);
        stage('exchange');
        const { credential, account, accountId } = await exchangeCode(service, { ...authorization.oauth, clientId }, code,
            transaction.verifier, transaction.redirect, authorize, stage);
        const next = connectedMember(current.value, account, accountId);
        if (!next.grant) throw connectorFailure('temporary-failure');
        stage('save');
        await saveMemberCredential(vault, { ...credential, grant: next.grant },
            meta?.ref.revision ?? 0, current, next, setMember, authorize);
    });
}
const failureOutcome = (error: unknown) =>
    (error as { data?: { status?: string } } | null)?.data?.status === 'vault-unavailable' ? 'vault-unavailable' : 'incomplete';
function safeDiagnostic(stage: string, error: unknown, upstreamStatus?: number) {
    // Do not log the URL, query, provider error message, or identifiers.
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    console.warn('[connector-oauth] Return did not complete', { stage, status: typeof statusCode === 'number' ? statusCode : undefined, upstreamStatus });
}

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    setResponseHeader(event, 'Referrer-Policy', 'no-referrer');
    const local = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(getHeader(event, 'host') ?? '');
    const cookiePrefix = local ? 'or3-connector-local-' : '__Host-or3-connector-';
    const options = { httpOnly: true, secure: !local, sameSite: 'lax' as const, path: '/' };
    if (event.method === 'POST') {
        requireCloudMutation(event);
        const access = await connectorRequestAccess(event, true);
        const body = await readLimitedJsonBody(event);
        const continueInput = z.object({ complete: opaque }).safeParse(body);
        if (continueInput.success) {
            const state = continueInput.data.complete;
            const name = cookiePrefix + state;
            const pending = name + '-return';
            let stage = 'deferred-transaction';
            let upstreamStatus: number | undefined;
            try {
                const transaction = transactionSchema.parse(JSON.parse(getCookie(event, name) ?? 'null'));
                const { code, iss } = completion.parse(JSON.parse(getCookie(event, pending) ?? 'null'));
                if (!equal(transaction.state, state) || transaction.userId !== access.userId ||
                    transaction.workspaceId !== access.workspaceId || transaction.expires <= Date.now()) throw denied();
                deleteCookie(event, name, options);
                deleteCookie(event, pending, options);
                await finishSignIn(event, access, transaction, code, iss, (value, status) => { stage = value; upstreamStatus = status; });
                return { outcome: 'connected', id: transaction.id };
            } catch (error) {
                safeDiagnostic(stage, error, upstreamStatus);
                return { outcome: failureOutcome(error) };
            }
        }
        const input = z.object({ id: z.string().uuid(), returnPath: returnPath.optional().catch(undefined),
            readRecovery: z.string().uuid().optional() }).safeParse(body);
        const origin = getHeader(event, 'origin');
        if (!input.success || !origin || (new URL(origin).protocol !== 'https:' && !local)) throw createError({ statusCode: 400 });
        if (Object.keys(parseCookies(event)).filter(name => name.startsWith(cookiePrefix) &&
            opaque.safeParse(name.slice(cookiePrefix.length)).success).length >= maxPendingTransactions)
            throw createError({ statusCode: 429, statusMessage: 'Finish an existing connector sign-in or wait for it to expire.' });
        const connection = await getConnector(event, access, input.data.id);
        const { service, member } = connection;
        if (service.anonymous || (!service.clientId && !service.autoRegister)) throw denied();
        const current = await member();
        assertReconnectable(current.value, await openVault(access, service.id).inspect());
        const authorization = await discoverSignIn(service, access.authorize);
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        const redirect = new URL(callbackPath, origin).href;
        const clientId = await signInClient(connection, authorization, redirect, async () => {
            await access.authorize();
            if ((await getConnector(event, access, service.id)).service.revision !== service.revision) throw changed();
        });
        setCookie(event, cookiePrefix + state, JSON.stringify({ id: service.id, revision: service.revision, state, verifier, redirect,
            userId: access.userId, workspaceId: access.workspaceId, member: transactionRevision(current.raw), expires: Date.now() + transactionLifetime * 1000, returnPath: input.data.returnPath ?? '/chat',
            readRecovery: input.data.readRecovery }),
        { ...options, maxAge: transactionLifetime });
        return { url: signInUrl(authorization, service, clientId, redirect, state, verifier) };
    }
    if (event.method !== 'GET') throw createError({ statusCode: 405 });
    let outcome = 'incomplete';
    let destination = '/chat';
    let readRecovery: string | undefined;
    let serviceId: string | undefined;
    let deferred: string | undefined;
    let stage = 'transaction';
    let upstreamStatus: number | undefined;
    try {
        const query = getQuery(event);
        const state = opaque.parse(query.state);
        const name = cookiePrefix + state;
        const transaction = transactionSchema.parse(JSON.parse(getCookie(event, name) ?? 'null'));
        if (transaction.expires <= Date.now() || !equal(state, transaction.state)) throw denied();
        destination = returnPath.safeParse(transaction.returnPath).data ?? '/chat';
        readRecovery = transaction.readRecovery;
        if (query.code === undefined && typeof query.error === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(query.error)) {
            deleteCookie(event, name, options);
            outcome = query.error === 'access_denied' ? 'cancelled' : 'incomplete';
        } else {
            if (query.error !== undefined) throw denied();
            const code = callbackCode.parse(query.code);
            const iss = callbackIssuer.parse(query.iss);
            stage = 'session';
            const access = await connectorRequestAccess(event, false).catch((error: unknown) => {
                if ((error as { statusCode?: number } | null)?.statusCode !== 401 || readRecovery) throw error;
                // A provider redirect can arrive before the first-party session has recovered.
                // Keep the code HttpOnly; only an authenticated, same-origin POST from the
                // original account and workspace can finish. Never repeat on exchange failure.
                const payload = JSON.stringify({ code, iss });
                if (encodeURIComponent(payload).length > 3400) throw error;
                const maxAge = Math.min(120, Math.floor((transaction.expires - Date.now()) / 1000));
                if (maxAge <= 0) throw error;
                setCookie(event, name + '-return', payload, { ...options, maxAge });
                deferred = state;
                return null;
            });
            if (access) {
                if (transaction.userId !== access.userId || transaction.workspaceId !== access.workspaceId) throw denied();
                deleteCookie(event, name, options);
                await finishSignIn(event, access, transaction, code, iss, (value, status) => { stage = value; upstreamStatus = status; });
                outcome = 'connected';
                serviceId = transaction.id;
            } else outcome = 'pending';
        }
    } catch (error) {
        outcome = failureOutcome(error);
        safeDiagnostic(stage, error, upstreamStatus);
    }
    const params = new URLSearchParams({ 'connector-sign-in': outcome,
        ...(serviceId ? { 'connector-id': serviceId } : {}),
        ...(deferred ? { 'connector-return': deferred } : {}),
        ...(readRecovery ? { 'connector-read-recovery': readRecovery } : {}) });
    return sendRedirect(event, destination + '?' + params, 303);
});
