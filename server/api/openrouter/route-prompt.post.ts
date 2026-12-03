import { useRuntimeConfig } from '#imports';
import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { z } from 'zod';
import { OpenRouterDecisionModelSchema } from '~~/shared/ai/decision-model';
import { FastModelSchema } from '~~/shared/ai/fast-model';
import { decideSystemPrompt, promptDecisionInput } from '~~/shared/chat/prompt-routing';
import { isOpenAiModel } from '~~/shared/openai/models';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { OPENAI_KEY_HEADER } from '../../secrets/openai';
import { resolveChatCredential } from '../../utils/ai/chat-router';
import { readFastModel } from '../../utils/ai/fast-model';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { checkRateLimit } from '../../utils/rate-limit';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';

const bodySchema = z.object({
    state: promptDecisionInput,
    decisionModel: OpenRouterDecisionModelSchema,
    model: FastModelSchema.optional(),
}).strict();

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireCloudMutation(event);
    const cloud = isSsrAuthEnabled(event);
    const session = cloud ? await resolveSessionContext(event) : null;
    const workspaceId = session?.workspace?.id;
    if (cloud) {
        if (!session?.authenticated || !session.user?.id || !workspaceId)
            throw createError({ statusCode: 401 });
        requireCan(session, 'workspace.write', { kind: 'workspace', id: workspaceId });
        if (getHeader(event, 'x-or3-account') !== JSON.stringify([session.provider, session.user.id, workspaceId]))
            throw createError({ statusCode: 409 });
    }

    const body = bodySchema.safeParse(await readLimitedJsonBody(event, 2 * 1024 * 1024));
    if (!body.success || (cloud ? body.data.model !== undefined : !isOpenAiModel(body.data.model)))
        throw createError({ statusCode: 400, statusMessage: 'Invalid prompt routing request.' });
    if (!cloud && !getHeader(event, OPENAI_KEY_HEADER)?.trim()) return { decision: null };
    if (!await checkRateLimit('prompt-routing:' + (session?.user?.id ?? event.node.req.socket.remoteAddress), { max: 60, window: 60 })) {
        setResponseHeader(event, 'Retry-After', 60);
        throw createError({ statusCode: 429 });
    }

    const fastModel = workspaceId ? await readFastModel(event, workspaceId) : body.data.model!;
    const { apiKey, source } = await resolveChatCredential(event, fastModel, session);
    if (!apiKey || (!cloud && source !== 'personal')) return { decision: null };
    const config = useRuntimeConfig(event);
    const controller = new AbortController();
    const stop = () => controller.abort();
    event.node.res.once('close', stop);
    try {
        const decision = await decideSystemPrompt(body.data.state, { apiKey, fastModel, decisionModel: body.data.decisionModel,
            baseUrl: isOpenAiModel(fastModel) ? config.openaiBaseUrl : config.openrouterBaseUrl,
            signal: controller.signal }).catch(() => null);
        return { decision };
    } finally {
        event.node.res.off('close', stop);
    }
});
