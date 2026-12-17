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
import { hasMediaGeneration } from '~~/shared/or-media/types';
import { toolDefinitionEquals } from '~~/shared/chat/tool-policy';
import { images } from '~~/shared/or-media/images';
import { authorizeMediaPackages, type MediaPackages } from './packages';
import { videos } from '~~/shared/or-media/videos';

const modelId = z.string().max(180).regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:-]+$/);
const defaults = z.object({
    image: modelId,
    video: modelId,
    prior: z.array(z.object({
        message: z.string().min(1).max(256),
        call: z.string().min(1).max(512),
        result: z.string().min(1).max(2600),
    })).max(12).optional(),
}).strict();
export type MediaAdmission = {
    packages: MediaPackages;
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
            !sync.admitChatGeneration || !sync.finalizeChatGeneration || !sync.getHistoryIncarnation || !sync.snapshot || !sync.push ||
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
        !Array.isArray(tools) || !hasMediaGeneration(tools) ||
        [images, videos].some(plugin => tools.some(def => def.function?.name === plugin.tool.name &&
            !toolDefinitionEquals(def, { type: 'function', function: plugin.tool }))) ||
        !await supportsBackgroundMedia()) throw createError({ statusCode: 409, statusMessage: 'Background media unavailable.' });
    const kinds = [images, videos].filter(plugin => tools.some(def => def.function?.name === plugin.tool.name))
        .map(plugin => plugin.kind);
    const packages = await authorizeMediaPackages(event, workspaceId, kinds);
    // Text turns can use another router. An unbound turn must never pick up
    // a newly connected account or fall back to instance billing mid-turn.
    const credential = (await resolveMediaCredential(event, session))?.credential ?? null;
    const incarnation = await getActiveSyncGatewayAdapter()!.getHistoryIncarnation!(event, { workspaceId });
    return { packages, provider: session.provider, providerUserId: session.providerUserId, defaults: parsed.data, credential,
        storage: getActiveStorageGatewayAdapter()!.id, incarnation };
}
