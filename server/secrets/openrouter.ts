import { createError, getHeader, setResponseHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import type { SessionContext } from '~/core/hooks/hook-types';
import { requireCan } from '../auth/can';
import { resolveSessionContext } from '../auth/session';
import { isSsrAuthEnabled } from '../utils/auth/is-ssr-auth-enabled';
import { requireCloudMutation } from '../utils/security/cloud-mutation';
import { checkRateLimit } from '../utils/rate-limit';
import { getActiveSecretStore } from './registry';
import { requiresPersonalAiCredentials } from '../cloud/access';

const KEY_NAME = 'api-key';
const unavailable = () => createError({ statusCode: 503, statusMessage: 'OpenRouter credential storage unavailable. Contact the administrator.' });

export function requireAccount(session: SessionContext | null, router = 'OpenRouter'): asserts session is SessionContext & { user: { id: string }; workspace: { id: string } } {
    if (!session?.authenticated || !session.user?.id || !session.workspace?.id)
        throw createError({ statusCode: 401, statusMessage: `Sign in to connect ${router}.` });
    requireCan(session, 'workspace.write', { kind: 'workspace', id: session.workspace.id });
}
/** Account-scoped personal credentials; each router has its own consumer. */
export function accountStore(session: SessionContext, consumerId = '@or3.openrouter', missing = unavailable) {
    const config = useRuntimeConfig();
    const store = getActiveSecretStore();
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Partial runtime configs can omit secrets.
    if (!store || !config.secrets?.namespace) throw missing();
    return { store, scope: { namespace: config.secrets.namespace, ownerUserId: session.user!.id,
        workspaceId: '@account', consumerId }, context: { actorId: session.user!.id } };
}
/** Every lookup, including a missing key, commits to the shared vault audit. */
export async function admitAccountKeyLookup(event: H3Event, ownerUserId: string) {
    if (await checkRateLimit(`personal-ai-key:${ownerUserId}`, { max: 240, window: 60 })) return;
    setResponseHeader(event, 'Retry-After', 60);
    throw createError({ statusCode: 429, statusMessage: 'Too many credential lookups. Try again in a minute.' });
}
function storageError(error: unknown): never {
    const code = (error as { code?: string }).code;
    if (code === 'revision_conflict') throw createError({ statusCode: 409, statusMessage: 'The connection changed. Refresh before trying again.' });
    throw unavailable();
}

/** The only billing-selection policy. The returned credential must stay on the server. */
export async function resolveOpenRouterCredential(event: H3Event, knownSession?: SessionContext | null): Promise<{ apiKey: string | undefined; source: 'personal' | 'server' }> {
    const config = useRuntimeConfig(event);
    const cloud = isSsrAuthEnabled(event);
    const required = (event.context as Partial<H3Event['context']> | undefined)?.remoteWorkspace === true || config.openrouterRequireUserKey === true || (cloud && requiresPersonalAiCredentials());
    const override = required || config.openrouterAllowUserOverride !== false;
    let personal: string | undefined;
    if (cloud) {
        const session = knownSession ?? await resolveSessionContext(event);
        requireAccount(session);
        if (required || override) {
            // An explicit opt-out supports instance billing only, never browser BYOK.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Partial runtime configs can omit secrets.
            if (config.secrets?.provider) {
                const { store, scope, context } = accountStore(session);
                await admitAccountKeyLookup(event, scope.ownerUserId);
                try { personal = (await store.resolve({ scope, selector: { name: KEY_NAME } }, context)).value; }
                catch (error) { if ((error as { code?: string }).code !== 'not_found') storageError(error); }
            } else if (required) throw unavailable();
        }
    } else if (required || override) {
        personal = getHeader(event, 'x-or3-openrouter-key')?.trim()
            || getHeader(event, 'authorization')?.match(/^Bearer (.+)$/)?.[1];
    }
    if (personal || required) return { apiKey: personal, source: 'personal' };
    const apiKey = config.openrouterApiKey || process.env.OPENROUTER_API_KEY || undefined;
    if (apiKey && !cloud) {
        requireCloudMutation(event);
        requireCan(knownSession ?? await resolveSessionContext(event), 'workspace.write');
    }
    return { apiKey, source: 'server' };
}

/** Metadata and write operations only. No user-facing read-for-disclosure operation. */
export async function openRouterCredentialOperation(session: SessionContext, body: unknown) {
    requireAccount(session);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw createError({ statusCode: 400 });
    const input = body as Record<string, unknown>;
    if (Object.keys(input).some(key => !['operation', 'key'].includes(key))
        || typeof input.operation !== 'string' || !['status', 'save', 'migrate', 'delete'].includes(input.operation)
        || (input.operation === 'save' || input.operation === 'migrate'
            ? typeof input.key !== 'string' || !/^sk-or-[A-Za-z0-9_-]{9,512}$/.test(input.key.trim())
            : input.key !== undefined)) throw createError({ statusCode: 400, statusMessage: 'Invalid OpenRouter connection request.' });
    // Explicit instance-only mode has no personal store to query. Distinguish
    // this from an unexpected vault outage, which must continue to fail closed.
    if (input.operation === 'status' && useRuntimeConfig().secrets.provider === '')
        return { connected: false, persisted: false, available: false };
    const { store, scope, context } = accountStore(session);
    try {
        let meta = await store.inspect({ scope, name: KEY_NAME }, context);
        if (input.operation === 'migrate' && meta)
            throw createError({ statusCode: 409, statusMessage: 'A server connection record already exists. Refresh connection status.' });
        if (input.operation === 'save' || input.operation === 'migrate')
            meta = await store.put({ scope, name: KEY_NAME, value: (input.key as string).trim(), expectedRevision: meta?.ref.revision ?? 0 }, context);
        else if (input.operation === 'delete' && meta?.state === 'available')
            meta = await store.delete({ scope, name: KEY_NAME, expectedRevision: meta.ref.revision }, context);
        return { connected: meta?.state === 'available', persisted: meta !== null };
    } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 409) throw error;
        storageError(error);
    }
}
