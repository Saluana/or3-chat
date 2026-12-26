import { createHmac } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { z } from 'zod';
import type { SessionContext } from '~/core/hooks/hook-types';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { resolveOpenRouterCredential } from '../../secrets/openrouter';
import { getBackgroundJobEncryptionKey, getJobProvider } from '../background-jobs/store';
import { supportsClientToolHandoff, supportsDurableBackgroundJobs } from '../background-jobs/capabilities';
import { isStorageEnabled } from '../storage/is-storage-enabled';
import { isSyncEnabled } from '../sync/is-sync-enabled';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { publicCatalog } from '~~/shared/or-media/catalog';
import { routerBase } from '~~/shared/or-media/provider';
import { pendingRead } from './parallel';
import { selectedMedia, type BoundMedia } from './packages';

const modelId = z.string().max(180).regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:-]+$/);
const defaults = z.object({
    image: modelId.optional(),
    video: modelId.optional(),
    uploads: z.array(z.string().min(1).max(256)).max(100).optional(),
    prior: z.array(z.object({
        message: z.string().min(1).max(256),
        call: z.string().min(1).max(512),
        result: z.string().min(1).max(2600),
    })).max(12).optional(),
}).strict();
export type MediaAdmission = {
    bindings: BoundMedia[];
    sources?: { kind: BoundMedia['kind']; name: string }[];
    defaults: z.infer<typeof defaults>;
    provider: string;
    providerUserId: string;
    credential: string | null;
    incarnation: string;
    storage: string;
};

export async function supportsBackgroundMedia() {
    try {
        const jobs = await getJobProvider();
        const sync = getActiveSyncGatewayAdapter();
        const storage = getActiveStorageGatewayAdapter();
        if (!isStorageEnabled() || !isSyncEnabled() || jobs.name === 'memory' || !supportsDurableBackgroundJobs(jobs) ||
            !supportsClientToolHandoff(jobs) || sync?.capabilities?.canonicalChatHistory !== 'v1' ||
            sync.capabilities.backgroundGenerationHistory !== 'v1' || sync.capabilities.workspaceItems !== 'v1' ||
            !sync.admitChatGeneration || !sync.finalizeChatGeneration || !sync.getHistoryIncarnation || !sync.snapshot || typeof sync.push !== 'function' ||
            !sync.queryCanonicalStorage || !sync.readChatHistory || !sync.readChatToolResult || !sync.retainChatToolResult ||
            !getBackgroundJobEncryptionKey() || !storage?.presignUpload ||
            (storage.externalStorageGenerations && !storage.commit)) return false;
        return !!(storage.readChatAttachment || storage.readBackupFile || storage.presignDownload);
    } catch { return false; }
}

// Bind billing to the selected account and provider endpoint. Never persist a
// second plaintext key or fall through to owner billing after a BYOK change.
async function resolveMediaCredential(event: H3Event, session: SessionContext) {
    const { apiKey, source } = await resolveOpenRouterCredential(event, session);
    if (!apiKey) return null;
    const credential = createHmac('sha256', getBackgroundJobEncryptionKey())
        .update(JSON.stringify([source, apiKey, useRuntimeConfig().openrouterBaseUrl])).digest('hex');
    return { apiKey, credential };
}

export async function mediaCredential(event: H3Event, session: SessionContext) {
    const live = await resolveMediaCredential(event, session);
    if (!live) throw createError({ statusCode: 401, statusMessage: 'Connect OpenRouter.' });
    return live;
}

export async function admitMedia(event: H3Event, session: SessionContext | null, tools: unknown, choices: unknown) {
    const parsed = defaults.safeParse(choices);
    const workspaceId = session?.workspace?.id;
    if (!parsed.success || !session?.authenticated || !session.user?.id || !session.provider || !session.providerUserId || !workspaceId ||
        !Array.isArray(tools) || !await supportsBackgroundMedia())
        throw createError({ statusCode: 409, statusMessage: 'Background media unavailable.' });
    const history = pendingRead(getActiveSyncGatewayAdapter()!.getHistoryIncarnation!(event, { workspaceId }));
    const installed = await selectedMedia(event, workspaceId);
    const bindings = installed.filter(item => tools.some(def => def?.function?.name === item.tool.name));
    const names = new Set(bindings.map(b => b.tool.name));
    if (!bindings.length || bindings.length > 16 || names.size !== bindings.length ||
        bindings.some(item => {
            const matching = tools.filter(def => def?.function?.name === item.tool.name);
            return matching.length !== 1 || !toolDefinitionEquals(matching[0], { type: 'function', function: item.tool });
        })) throw createError({ statusCode: 409, statusMessage: 'Background media unavailable.' });
    const kinds = new Set(bindings.map(item => item.kind));
    // A prior output can be referenced without enabling its generator this turn.
    const sources = installed.filter(item => !names.has(item.tool.name))
        .map(({ kind, tool }) => ({ kind, name: tool.name }));
    const base = (useRuntimeConfig().openrouterBaseUrl || routerBase).replace(/\/+$/, '');
    for (const kind of kinds) void publicCatalog(kind, base).catch(() => {});
    // Credential lookup consumes a per-account limit. Only start it after authorization.
    // Text turns can use another router. An unbound turn must never pick up
    // a newly connected account or fall back to instance billing mid-turn.
    const credential = (await resolveMediaCredential(event, session))?.credential ?? null;
    const incarnation = await history;
    return { bindings, sources, provider: session.provider, providerUserId: session.providerUserId, defaults: parsed.data, credential,
        storage: getActiveStorageGatewayAdapter()!.id, incarnation };
}
