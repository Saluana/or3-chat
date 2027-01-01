import { createError, defineEventHandler, setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { requireCloudAccess } from '../../cloud/access';
import { resolveOpenRouterCredential } from '../../secrets/openrouter';
import { pendingRead } from '../../utils/or-media/parallel';
import { mediaUploadBlock } from '../../utils/or-media/preflight';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { ANONYMOUS_UPLOAD_DEADLINE, anonymousModelBodies, readLimitedJsonBody, MODEL_REQUEST_BODY_LIMIT_BYTES } from '../../utils/security/limited-json-body';
import { getClientKey, normalizeProxyTrustConfig } from '../../utils/net/request-identity';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { readWorkspaceModels, requireWorkspaceModel } from '../../utils/chat/workspace-models';
import { isModelHidden } from '~~/shared/ai/workspace-models';
import { validateToolArguments } from '~~/shared/chat/tool-schema';
import { prepareMediaArgs } from '~~/shared/or-media/tools';
import { publicCatalog } from '~~/shared/or-media/catalog';
import { chargeMediaRequest } from '../../utils/or-media/limits';
import { openVideo, videoProof, verifyVideoProof } from '../../utils/or-media-receipt';
import { continueVideo, videoHash, videoHistory } from '../../utils/or-media/continuation';
import { checkSceneSource, joinScene } from '../../utils/or-media/scenes';
import { build } from '~~/shared/or-media/operations';
import { buildRequest, requestMedia, mediaType, routerBase, MediaFailure, MAX_REFERENCE_BYTES } from '~~/shared/or-media/provider';

const schema = z.object({
    workspaceId: z.string().min(1).max(200),
    kind: z.enum(['image', 'video']),
    tool: z.string().max(64).optional(),
    args: z.record(z.string(), z.unknown()),
    refs: z.record(z.string(), z.string()),
    catalog: z.boolean().optional(),
    recovery: z.string().min(1).max(2048).optional(),
    sceneOnly: z.literal(true).optional(),
    receipt: z.object({ appendHash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(), ready: z.literal(true).optional(), poll: z.string().max(512), expires: z.number(), proof: z.string(), model: z.string().min(1).max(180).optional() }).strict().optional(),
}).strict();

async function generateMedia(event: H3Event, bodyClaim: ReturnType<typeof anonymousModelBodies.claim> | null) {
    requireCloudMutation(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const session = await resolveSessionContext(event);
    const cloud = isSsrAuthEnabled(event);
    if (cloud) requireCan(session, 'workspace.write', session.workspace ? { kind: 'workspace', id: session.workspace.id } : undefined);
    if (cloud) await requireCloudAccess(event, session);
    // Read only once the caller may generate here; a refused upload is never buffered.
    const parsed = schema.safeParse(await readLimitedJsonBody(event, Math.min(MODEL_REQUEST_BODY_LIMIT_BYTES, 29 * 1024 * 1024),
        bodyClaim ? { onBytes: bodyClaim.add, deadline: ANONYMOUS_UPLOAD_DEADLINE } : {}));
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
    if (parsed.data.sceneOnly && !parsed.data.receipt?.appendHash) throw createError({ statusCode: 400 });
    const live = recovery || (cloud && kind === 'video') ? await (await import('../../utils/or-media/admission')).mediaCredential(event, session) : undefined;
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
    let original: Buffer | undefined;
    let appendHash = parsed.data.receipt?.appendHash;
    const clip = (value: string | undefined) => {
        if (!value?.startsWith('data:video/mp4;base64,')) throw new Error('Expected MP4.');
        const bytes = Buffer.from(value.slice('data:video/mp4;base64,'.length), 'base64');
        if (bytes.length > MAX_REFERENCE_BYTES) throw new Error('Clip too large.');
        mediaType('video', bytes);
        return bytes;
    };
    try {
        if (receipt) {
            if (!receipt.model && !fallback) throw new Error('Missing video model.');
            body = { model: receipt.model ?? fallback };
            if (appendHash && refs.original) {
                original = clip(refs.original);
                if (videoHash(original) !== appendHash) throw new Error('Changed source.');
            }
        } else {
            if (!catalog) throw new Error('Missing model catalog');
            if (!selected) throw new Error('Invalid model');
            body = buildRequest({ build: (input, resolve) => build(kind, input, resolve, fallback) },
                prepareMediaArgs(kind, selected, args), refs);
            if (kind === 'video' && typeof args.appendTo === 'string') {
                original = clip(refs[args.appendTo]);
                appendHash = videoHash(original);
            }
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
    const history = live && kind === 'video' && body.model
        ? videoHistory(live.credential, user, workspaceId, base, body.model) : undefined;
    await chargeMediaRequest(event, user, kind, !!receipt);
    if (!receipt && original) {
        try { await checkSceneSource(original, AbortSignal.timeout(15000)); }
        catch (err) { return fail(400, err instanceof MediaFailure ? err.message : 'Could not prepare the original MP4.'); }
    }
    const previous = !receipt && history && args.action === 'extend' && typeof args.source === 'string'
        ? history.lookup(videoHash(clip(refs[args.source]))) : undefined;
    try {
        const result = await requestMedia(apiKey, base, AbortSignal.timeout(180_000), receipt
            ? { poll: receipt.poll, waitForOriginal: !!appendHash && !original && !parsed.data.sceneOnly }
            : { kind, body: continueVideo(body, previous) });
        if (result.bytes) {
            if (appendHash) {
                if (original) {
                    try { result.bytes = await joinScene(original, result.bytes, AbortSignal.timeout(110000)); }
                    catch { setResponseHeader(event, 'X-OR3-Scene', 'separate'); }
                } else setResponseHeader(event, 'X-OR3-Scene', 'separate');
            } else if (receipt && history) {
                history.remember(receipt.poll, result.bytes, receipt.expires);
            }
            setResponseHeader(event, 'Content-Type', mediaType(kind, result.bytes));
            setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
            return Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
        }
        const expires = receipt?.expires ?? Date.now() + 86400000;
        return { poll: result.poll, expires, model: body.model, ...(result.ready && { ready: true }),
            ...(appendHash && { appendHash }), ...(result.needsOriginal && { needsOriginal: true }),
            proof: videoProof(apiKey, user, workspaceId, result.poll, expires, body.model, appendHash) };
    } catch (error) {
        if (error instanceof MediaFailure && error.retryAfter) setResponseHeader(event, 'Retry-After', error.retryAfter);
        return error instanceof MediaFailure ? fail(error.status, error.message)
            : fail(502, 'Could not read or validate the generated media returned by OpenRouter.');
    }
}

export default defineEventHandler(async event => {
    const bodyClaim = isSsrAuthEnabled(event) ? null : anonymousModelBodies.claim(event,
        getClientKey(event, normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy)));
    try {
        return await generateMedia(event, bodyClaim);
    } finally {
        bodyClaim?.release();
    }
});
