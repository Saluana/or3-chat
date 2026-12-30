import { z } from 'zod';
import { createError, type H3Event } from 'h3';
import type { SessionContext } from '~/core/hooks/hook-types';
import { getWorkspaceSettingsStore } from '../../admin/stores/registry';
import { readLimitedJsonBody } from '../security/limited-json-body';
import { FAST_MODEL_SETTING, FastModelSchema } from '~~/shared/ai/fast-model';
import { stripModelVariantSuffix } from '~~/shared/openrouter/model-variants';
import { createOpenRouterClient, fetchOpenRouterCatalog } from '~~/shared/openrouter';
import { fetchOpenAiCatalog, isOpenAiModel } from '~~/shared/openai/models';
import { resolveChatCredential } from './chat-router';
import { useRuntimeConfig } from '#imports';

const BodySchema = z.object({ workspaceId: z.string().min(1).max(200),
    model: FastModelSchema }).strict();

export async function readFastModelBody(event: H3Event) {
    const body = BodySchema.safeParse(await readLimitedJsonBody(event, 2048));
    if (!body.success) throw createError({ statusCode: 400 });
    return body.data;
}

export async function saveFastModel(event: H3Event, session: SessionContext | undefined | null, workspaceId: string, selected: string) {
    const config = useRuntimeConfig(event) as { openrouterBaseUrl?: string; openaiBaseUrl?: string };
    const openAi = isOpenAiModel(selected);
    const { apiKey } = await resolveChatCredential(event, selected, session);
    if (openAi && !apiKey) throw createError({ statusCode: 400, statusMessage: 'Save an OpenAI key before choosing an OpenAI model.' });
    const catalog = await (openAi ? fetchOpenAiCatalog(apiKey!, config.openaiBaseUrl)
        : fetchOpenRouterCatalog(createOpenRouterClient({ apiKey, serverURL: config.openrouterBaseUrl }), undefined, { deadlineMs: 15000 }))
        .catch(() => { throw createError({ statusCode: 502, statusMessage: 'Model catalog unavailable.' }); });
    const base = openAi ? selected : stripModelVariantSuffix(selected);
    if (!catalog.some(model => model.id === base && (!model.architecture?.output_modalities || model.architecture.output_modalities.includes('text'))))
        throw createError({ statusCode: 400, statusMessage: 'Select a supported text model.' });
    await getWorkspaceSettingsStore(event).set(workspaceId, FAST_MODEL_SETTING, selected)
        .catch(() => { throw createError({ statusCode: 503, statusMessage: 'Fast model could not be saved.' }); });
    return { model: selected };
}
