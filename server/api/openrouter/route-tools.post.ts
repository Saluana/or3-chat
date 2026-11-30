import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { useRuntimeConfig } from '#imports';
import { z } from 'zod';
import { toolDecisionInput, decideToolActions } from '~~/shared/chat/tool-routing';
import { OpenRouterDecisionModelSchema } from '~~/shared/ai/decision-model';
import { FastModelSchema } from '~~/shared/ai/fast-model';
import { isOpenAiModel } from '~~/shared/openai/models';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { connectorRequestAccess } from '../../connectors/access';
import { resolveSessionContext } from '../../auth/session';
import { readFastModel } from '../../utils/ai/fast-model';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { checkRateLimit } from '../../utils/rate-limit';
import { OPENAI_KEY_HEADER } from '../../secrets/openai';
import { resolveChatCredential } from '../../utils/ai/chat-router';

const bodySchema = z.object({
    state: toolDecisionInput,
    decisionModel: OpenRouterDecisionModelSchema,
    model: FastModelSchema.optional(),
}).strict();

export default defineEventHandler(async event => {
    requireCloudMutation(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const cloud = isSsrAuthEnabled(event);
    const access = cloud ? await connectorRequestAccess(event, true, 'cloud-tool-routing') : undefined;
    const body = bodySchema.safeParse(await readLimitedJsonBody(event, 48 * 1024));
    if (!body.success || (cloud ? body.data.model !== undefined : !isOpenAiModel(body.data.model)))
        throw createError({ statusCode: 400, statusMessage: 'Invalid tool routing request.' });
    if (!cloud && !getHeader(event, OPENAI_KEY_HEADER)?.trim()) return { decision: null };
    if (!cloud && !await checkRateLimit('local-tool-routing:' + event.node.req.socket.remoteAddress, { max: 60, window: 60 }))
        throw createError({ statusCode: 429 });
    const fastModel = access ? await readFastModel(event, access.workspaceId) : body.data.model!;
    const session = cloud ? await resolveSessionContext(event) : null;
    const { apiKey, source } = await resolveChatCredential(event, fastModel, session);
    if (!apiKey || (!cloud && source !== 'personal')) return { decision: null };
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
