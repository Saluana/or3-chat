import { createError, defineEventHandler, setResponseHeader, setResponseStatus } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { requireCloudAccess } from '../../cloud/access';
import { resolveOpenRouterCredential } from '../../secrets/openrouter';
import { pendingRead } from '../../utils/or-media/parallel';
import { mediaUploadBlock } from '../../utils/or-media/preflight';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody, MODEL_REQUEST_BODY_LIMIT_BYTES } from '../../utils/security/limited-json-body';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { readWorkspaceModels, requireWorkspaceModel } from '../../utils/chat/workspace-models';
import { isModelHidden } from '~~/shared/ai/workspace-models';
import { validateToolArguments } from '~~/shared/chat/tool-schema';
import { prepareMediaArgs } from '~~/shared/or-media/tools';
import { publicCatalog } from '~~/shared/or-media/catalog';
import { chargeMediaRequest } from '../../utils/or-media/limits';
import { openVideo, videoProof, verifyVideoProof } from '../../utils/or-media-receipt';
import { build } from '~~/shared/or-media/operations';
import { buildRequest, requestMedia, mediaType, routerBase, MediaFailure } from '~~/shared/or-media/provider';

const schema = z.object({
    workspaceId: z.string().min(1).max(200),
    kind: z.enum(['image', 'video']),
    tool: z.string().max(64).optional(),
    args: z.record(z.string(), z.unknown()),
    refs: z.record(z.string(), z.string()),
    catalog: z.boolean().optional(),
    recovery: z.string().min(1).max(2048).optional(),
    receipt: z.object({ ready: z.literal(true).optional(), poll: z.string().max(512), expires: z.number(), proof: z.string(), model: z.string().min(1).max(180).optional() }).strict().optional(),
}).strict();

export default defineEventHandler(async event => {
    requireCloudMutation(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const input = pendingRead(readLimitedJsonBody(event, Math.min(MODEL_REQUEST_BODY_LIMIT_BYTES, 29 * 1024 * 1024)));
    const session = await resolveSessionContext(event);
    const cloud = isSsrAuthEnabled(event);
    if (cloud) {
        requireCan(session, 'workspace.write', session.workspace ? { kind: 'workspace', id: session.workspace.id } : undefined);
        await requireCloudAccess(event, session);
    }
    const parsed = schema.safeParse(await input);
    if (!parsed.success) throw createError({ statusCode: 400 });
    const { workspaceId, kind, args, refs, recovery, tool } = parsed.data;
    if (parsed.data.catalog && parsed.data.receipt) throw createError({ statusCode: 400 });
    if (recovery && (!cloud || kind !== 'video' || parsed.data.receipt || parsed.data.catalog))
        throw createError({ statusCode: 400 });
    if (cloud && (!session.authenticated || !session.user?.id || session.workspace?.id !== workspaceId))
        throw createError({ statusCode: 403 });
    const packages = cloud ? pendingRead(import('../../utils/or-media/packages')
        .then(({ selectedMedia }) => selectedMedia(event, workspaceId, kind))) : undefined;
    const config = useRuntimeConfig(event);
    const base = (config.openrouterBaseUrl || routerBase).replace(/\/+$/, '');
    const fail = (status: number, mediaError: string) => {
        setResponseStatus(event, status);
        return { mediaError };
    };
    const submitting = !recovery && !parsed.data.receipt;
    const models = submitting ? publicCatalog(kind, base).catch(() => null) : undefined;
    const visibility = cloud && submitting && parsed.data.catalog ? pendingRead(readWorkspaceModels(event, workspaceId)) : null;
    const uploads = cloud && submitting && !parsed.data.catalog && config.storage.enabled
        ? pendingRead(mediaUploadBlock(event, kind, args.outputFormat)) : undefined;
    const approved = await packages;
    const matches = approved?.filter(row => !tool || row.tool.name === tool);
    if (matches && (!matches.length || (!parsed.data.catalog && matches.length !== 1)))
        throw createError({ statusCode: 403 });
    const binding = matches?.[0];
    if (binding && submitting && !parsed.data.catalog &&
        !validateToolArguments(JSON.stringify(args), binding.tool.parameters).valid)
        throw createError({ statusCode: 400, statusMessage: 'Invalid media request.' });
    const fallback = binding?.defaultModel ?? '';
    const catalog = await models;
    if (catalog === null) return fail(503, 'OpenRouter model catalog temporarily unavailable.');
    if (parsed.data.catalog && catalog) {
        const policy = await visibility;
        return { models: policy ? catalog.filter(model => !isModelHidden(policy, model.id)) : catalog };
    }
    // A key lookup is rate-limited. Keep it after package authorization and
    // catalog validation, and overlap it with model selection and policy.
    const live = recovery ? await (await import('../../utils/or-media/admission')).mediaCredential(event, session) : undefined;
    const credentials = live ?? resolveOpenRouterCredential(event, session);
    const id = args.model === undefined ? fallback : args.model;
    const selected = catalog && typeof id === 'string' ? catalog.find(row => row.id === id || row.canonicalSlug === id) : undefined;
    const policy = cloud && selected ? pendingRead(requireWorkspaceModel(event, workspaceId, selected.id)) : undefined;
    const { apiKey } = await credentials;
    if (!apiKey) throw createError({ statusCode: 401 });
    const user = session.user?.id ?? '';
    const receipt = recovery && live ? openVideo(live.credential, user, workspaceId, recovery) : parsed.data.receipt;
    // Invalid recovery input must never fall through to a paid submission.
    if (receipt === 'expired') return fail(410, 'This video job expired.');
    if (recovery && !receipt) throw createError({ statusCode: 410 });
    if (parsed.data.receipt && (kind !== 'video' || !verifyVideoProof(apiKey, user, workspaceId, parsed.data.receipt)))
        throw createError({ statusCode: 403 });
    let body;
    try {
        if (receipt) {
            if (!receipt.model && !fallback) throw new Error('Missing video model.');
            body = { model: receipt.model ?? fallback };
        } else {
            if (!catalog) throw new Error('Missing model catalog');
            if (!selected) throw new Error('Invalid model');
            body = buildRequest({ build: (input, resolve) => build(kind, input, resolve, fallback) },
                prepareMediaArgs(kind, selected, args), refs);
        }
    } catch { throw createError({ statusCode: 400, statusMessage: 'Invalid media request.' }); }
    if (cloud) {
        if (selected && selected.id === body.model) await policy;
        else await requireWorkspaceModel(event, workspaceId, body.model);
    }
    if (uploads) {
        const block = await uploads;
        if (block) return fail(503, block);
    }
    await chargeMediaRequest(event, user, kind, !!receipt);
    try {
        const result = await requestMedia(apiKey, base, AbortSignal.timeout(180_000), receipt ? { poll: receipt.poll } : { kind, body });
        if (result.bytes) {
            setResponseHeader(event, 'Content-Type', mediaType(kind, result.bytes));
            setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
            return Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
        }
        const expires = receipt?.expires ?? Date.now() + 86400000;
        return { poll: result.poll, expires, model: body.model, ...(result.ready && { ready: true }),
            proof: videoProof(apiKey, user, workspaceId, result.poll, expires, body.model) };
    } catch (error) {
        if (error instanceof MediaFailure && error.retryAfter) setResponseHeader(event, 'Retry-After', error.retryAfter);
        return error instanceof MediaFailure ? fail(error.status, error.message)
            : fail(502, 'Could not read or validate the generated media returned by OpenRouter.');
    }
});
