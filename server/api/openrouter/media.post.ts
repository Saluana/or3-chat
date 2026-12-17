import { createError, defineEventHandler, setResponseHeader, setResponseStatus } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { requireCloudAccess } from '../../cloud/access';
import { resolveOpenRouterCredential } from '../../secrets/openrouter';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody, MODEL_REQUEST_BODY_LIMIT_BYTES } from '../../utils/security/limited-json-body';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { readWorkspaceModels, requireWorkspaceModel } from '../../utils/chat/workspace-models';
import { isModelHidden } from '~~/shared/ai/workspace-models';
import { prepareMediaArgs } from '~~/shared/or-media/tools';
import { publicCatalog, selectModel } from '~~/shared/or-media/catalog';
import { chargeMediaRequest } from '../../utils/or-media/limits';
import { openVideo, videoProof, verifyVideoProof } from '../../utils/or-media-receipt';
import { images } from '~~/shared/or-media/images';
import { videos, VIDEO_MODEL } from '~~/shared/or-media/videos';
import { buildRequest, requestMedia, mediaType, routerBase, MediaFailure } from '~~/shared/or-media/provider';

const schema = z.object({
    workspaceId: z.string().min(1).max(200),
    kind: z.enum(['image', 'video']),
    args: z.record(z.string(), z.unknown()),
    refs: z.record(z.string(), z.string()),
    catalog: z.boolean().optional(),
    recovery: z.string().min(1).max(2048).optional(),
    receipt: z.object({ poll: z.string().max(512), expires: z.number(), proof: z.string(), model: z.string().min(1).max(180).optional() }).strict().optional(),
}).strict();

export default defineEventHandler(async event => {
    requireCloudMutation(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const session = await resolveSessionContext(event);
    const cloud = isSsrAuthEnabled(event);
    if (cloud) {
        requireCan(session, 'workspace.write', session.workspace ? { kind: 'workspace', id: session.workspace.id } : undefined);
        await requireCloudAccess(event, session);
    }
    const parsed = schema.safeParse(await readLimitedJsonBody(event, Math.min(MODEL_REQUEST_BODY_LIMIT_BYTES, 29 * 1024 * 1024)));
    if (!parsed.success) throw createError({ statusCode: 400 });
    const { workspaceId, kind, args, refs, recovery } = parsed.data;
    if (recovery && (!cloud || kind !== 'video' || parsed.data.receipt || parsed.data.catalog))
        throw createError({ statusCode: 400 });
    if (cloud && (!session.authenticated || !session.user?.id || session.workspace?.id !== workspaceId))
        throw createError({ statusCode: 403 });
    if (cloud) {
        const { authorizeMediaPackages } = await import('../../utils/or-media/packages');
        await authorizeMediaPackages(event, workspaceId, [kind]);
    }
    const config = useRuntimeConfig(event);
    const base = (config.openrouterBaseUrl || routerBase).replace(/\/+$/, '');
    const fail = (status: number, mediaError: string) => {
        setResponseStatus(event, status);
        return { mediaError };
    };
    const catalog = recovery || parsed.data.receipt ? undefined : await publicCatalog(kind, base).catch(() => null);
    if (catalog === null) return fail(503, 'OpenRouter model catalog temporarily unavailable.');
    if (parsed.data.catalog && catalog) {
        const policy = cloud ? await readWorkspaceModels(event, workspaceId) : null;
        return { models: policy ? catalog.filter(model => !isModelHidden(policy, model.id)) : catalog };
    }
    const live = recovery ? await (await import('../../utils/or-media/admission')).mediaCredential(event, session) : undefined;
    const { apiKey } = live ?? await resolveOpenRouterCredential(event, session);
    if (!apiKey) throw createError({ statusCode: 401 });
    const user = session.user?.id ?? '';
    const receipt = recovery && live ? openVideo(live.credential, user, workspaceId, recovery) : parsed.data.receipt;
    // Invalid recovery input must never fall through to a paid submission.
    if (recovery && !receipt) throw createError({ statusCode: 410 });
    if (parsed.data.receipt && (kind !== 'video' || !verifyVideoProof(apiKey, user, workspaceId, parsed.data.receipt)))
        throw createError({ statusCode: 403 });
    let body;
    try {
        if (receipt) {
            body = { model: receipt.model ?? VIDEO_MODEL };
        } else {
            if (!catalog) throw new Error('Missing model catalog');
            const plugin = kind === 'image' ? images : videos;
            const id = args.model === undefined ? plugin.defaultModel : args.model;
            if (typeof id !== 'string') throw new Error('Invalid model');
            const selected = selectModel(catalog, id);
            body = buildRequest(plugin, prepareMediaArgs(kind, selected, args), refs);
        }
    } catch { throw createError({ statusCode: 400, statusMessage: 'Invalid media request.' }); }
    if (cloud) await requireWorkspaceModel(event, workspaceId, body.model);
    await chargeMediaRequest(event, user, kind, !!receipt);
    try {
        const result = await requestMedia(apiKey, base, AbortSignal.timeout(180_000), receipt ? { poll: receipt.poll } : { kind, body });
        if (result.bytes) {
            setResponseHeader(event, 'Content-Type', mediaType(kind, result.bytes));
            setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
            return Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
        }
        const expires = receipt?.expires ?? Date.now() + 86400000;
        return { poll: result.poll, expires, model: body.model,
            proof: videoProof(apiKey, user, workspaceId, result.poll, expires, body.model) };
    } catch (error) {
        if (error instanceof MediaFailure && error.retryAfter) setResponseHeader(event, 'Retry-After', error.retryAfter);
        return error instanceof MediaFailure ? fail(error.status, error.message)
            : fail(502, 'Could not read or validate the generated media returned by OpenRouter.');
    }
});
