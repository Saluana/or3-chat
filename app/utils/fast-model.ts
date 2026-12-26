import { useRuntimeConfig } from '#imports';
import { getActiveWorkspaceId, type Or3DB } from '~/db/client';
import { workspaceSettingCache } from '~/utils/workspace-setting-cache';
import { getKvRecordByName } from '~/db/kv';
import { DEFAULT_AI_SETTINGS, sanitizeAiSettings } from '~/composables/chat/useAiSettings';
import { DEFAULT_FAST_MODEL, FastModelSchema } from '~~/shared/ai/fast-model';
import { isOpenAiModel } from '~~/shared/openai/models';
import { getOpenAiKeyGeneration, readLocalOpenAiKey } from '~/core/auth/useOpenAiKey';
import { getUserApiKeyGeneration, useUserApiKey } from '~/core/auth/useUserApiKey';

/** This workspace's saved fast model, read from its own database rather than the shared settings cache. */
async function readInferenceSettings(db: Or3DB) {
    try {
        const record = await getKvRecordByName('ai_settings', db);
        return sanitizeAiSettings(record.row?.value ? JSON.parse(record.row.value) as unknown : null);
    } catch { return DEFAULT_AI_SETTINGS; }
}

export async function readLocalFastModel(db: Or3DB) {
    return (await readInferenceSettings(db)).titleGenerationModel;
}

export async function readDecisionModel(db: Or3DB) {
    return (await readInferenceSettings(db)).decisionModel;
}

const cloudModel = workspaceSettingCache<string>('fast-model');

/** The dashboard needs the real result, including a failed read. */
export function readCloudFastModel(refresh = false): Promise<string> {
    return cloudModel.read(getActiveWorkspaceId() ?? 'local', async signal => {
        const response = await fetch('/api/openrouter/title-model', { cache: 'no-store', credentials: 'same-origin', signal });
        if (!response.ok) throw new Error('Fast model unavailable.');
        return FastModelSchema.parse((await response.json() as { model?: unknown }).model);
    }, { refresh });
}

/** A failed inference read falls back once. The next caller may retry immediately. */
export function resolveFastModel(db: Or3DB): Promise<string> {
    if (useRuntimeConfig().public.ssrAuthEnabled !== true) return readLocalFastModel(db);
    return readCloudFastModel().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        return DEFAULT_FAST_MODEL;
    });
}

/** Called after this tab saves a new fast model. */
export function forgetFastModel(): void { cloudModel.invalidate(); }

/**
 * Browser inference for local installs: the fast model with this device's key for its router.
 * `current()` is synchronous so it can run inside a Dexie transaction.
 */
export async function resolveLocalInference(db: Or3DB): Promise<{ fastModel: string; decisionModel: string; apiKey: string; baseUrl: unknown; current(): boolean } | null> {
    const { titleGenerationModel: fastModel, decisionModel } = await readInferenceSettings(db);
    if (isOpenAiModel(fastModel)) {
        const generation = getOpenAiKeyGeneration();
        const apiKey = await readLocalOpenAiKey();
        // OpenAI inference is sent to the OR3 server with this key; the server owns the base URL.
        return apiKey ? { fastModel, decisionModel, apiKey, baseUrl: undefined, current: () => getOpenAiKeyGeneration() === generation } : null;
    }
    const { apiKey: stored } = useUserApiKey();
    const apiKey = stored.value;
    const generation = getUserApiKeyGeneration();
    return apiKey ? { fastModel, decisionModel, apiKey, baseUrl: (useRuntimeConfig().public as { openRouter?: { baseUrl?: string } }).openRouter?.baseUrl,
        current: () => getUserApiKeyGeneration() === generation && stored.value === apiKey } : null;
}
