import { createError, defineEventHandler } from 'h3';
import { useRuntimeConfig } from '#imports';
import { z } from 'zod';
import { toolDecisionInput, decideToolActions } from '~~/shared/chat/tool-routing';
import { OpenRouterDecisionModelSchema } from '~~/shared/ai/decision-model';
import { isOpenAiModel } from '~~/shared/openai/models';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { connectorRequestAccess } from '../../connectors/access';
import { resolveSessionContext } from '../../auth/session';
import { readFastModel } from '../../utils/ai/fast-model';
import { resolveChatCredential } from '../../utils/ai/chat-router';

const bodySchema = z.object({
    state: toolDecisionInput,
    decisionModel: OpenRouterDecisionModelSchema,
}).strict();

export default defineEventHandler(async event => {
    requireCloudMutation(event);
    const access = await connectorRequestAccess(event, true, 'cloud-tool-routing');
    const body = bodySchema.safeParse(await readLimitedJsonBody(event, 48 * 1024));
    if (!body.success) throw createError({ statusCode: 400, statusMessage: 'Invalid tool routing request.' });
    const fastModel = await readFastModel(event, access.workspaceId);
    const session = await resolveSessionContext(event);
    const { apiKey } = await resolveChatCredential(event, fastModel, session);
    if (!apiKey) return { decision: null };
    const config = useRuntimeConfig(event);
    const controller = new AbortController();
    const stop = () => controller.abort();
    event.node.res.once('close', stop);
    try {
        const decision = await decideToolActions(body.data.state, { apiKey, fastModel,
            decisionModel: body.data.decisionModel, baseUrl: isOpenAiModel(fastModel) ? config.openaiBaseUrl : config.openrouterBaseUrl,
            signal: controller.signal }).catch(() => null);
        return { decision };
    } finally { event.node.res.off('close', stop); }
});
