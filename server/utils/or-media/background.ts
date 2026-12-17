import { setTimeout as delay } from 'node:timers/promises';
import { useRuntimeConfig } from '#imports';
import { redactErrorText } from '~~/shared/errors';
import { requireCloudAccess } from '../../cloud/access';
import { backgroundWorkspaceEvent } from '../../auth/session';
import { getActiveStorageGatewayAdapter } from '../../storage/gateway/registry';
import { getActiveSyncGatewayAdapter } from '../../sync/gateway/registry';
import { assertServerProjectExecutionSupported } from '../chat/project-policy';
import { readWorkspaceModels, requireWorkspaceModel } from '../chat/workspace-models';
import { getChatJobExecution, type BackgroundJob } from '../background-jobs/types';
import { logBackgroundEvent } from '../background-jobs/logging';
import { saveToolFile } from '../background-jobs/tool-files';
import type { DurableStep, DurableTool, Outcome } from '../background-jobs/durable-tools';
import { isModelHidden } from '~~/shared/ai/workspace-models';
import { images, MAX_IMAGES_PER_REPLY } from '~~/shared/or-media/images';
import { videos } from '~~/shared/or-media/videos';
import { publicCatalog, modelRules, selectModel, searchModels } from '~~/shared/or-media/catalog';
import { independentMedia, mediaResultSummary, savedMediaSummary, prepareMediaArgs, searchDefinition, rulesDefinition } from '~~/shared/or-media/tools';
import { requestMedia, buildRequest, mediaType, routerBase, MediaFailure } from '~~/shared/or-media/provider';
import type { MediaKind, MediaPlugin } from '~~/shared/or-media/types';
import { sealVideo } from '../or-media-receipt';
import { authorizeMediaPackages } from './packages';
import { mediaCredential } from './admission';
import { resolveMediaInputs } from './references';
import { mediaSlot } from './slots';
import { chargeMediaRequest } from './limits';

export function backgroundMediaTools(job: BackgroundJob, assertLease: () => Promise<void>) {
    const execution = getChatJobExecution(job)!;
    const media = execution.media!;
    const { workspaceId } = execution;
    const base = (useRuntimeConfig().openrouterBaseUrl || routerBase).replace(/\/+$/, '');
    const tools = new Map<string, DurableTool>();
    async function authorize(signal: AbortSignal) {
        signal.throwIfAborted();
        await assertLease();
        const { event, session } = await backgroundWorkspaceEvent(job);
        await requireCloudAccess(event, session, 'background');
        await assertServerProjectExecutionSupported({ subject: job.userId, workspaceId,
            threadId: job.threadId, abortSignal: signal }, 'workspace.write');
        const sync = getActiveSyncGatewayAdapter();
        if (!sync?.getHistoryIncarnation || media.incarnation !== await sync.getHistoryIncarnation(event, { workspaceId }) ||
            getActiveStorageGatewayAdapter()?.id !== media.storage) throw new Error('Workspace storage changed.');
        const page = await sync.readChatHistory!({ userId: job.userId, workspaceId },
            { kind: 'messages', message_ids: [job.messageId] }, signal);
        const current = page.status === 'ok' && page.messages?.find(row => row.id === job.messageId);
        if (!current || current.deleted || current.thread_id !== job.threadId || current.role !== 'assistant' ||
            !current.pending || !execution.history ||
            (current.data as { generation_id?: string })?.generation_id !== execution.history.generationId)
            throw new Error('Generation superseded.');
        return { event, session };
    }
    for (const definition of [searchDefinition, rulesDefinition]) {
        tools.set(definition.function.name, { definition, async execute({ signal, args }) {
            try {
                const { event } = await authorize(signal);
                const kind = args.kind as MediaKind;
                if (!media.packages?.[kind]) throw new Error('Media tool unavailable.');
                const policy = await readWorkspaceModels(event, workspaceId);
                const rows = (await publicCatalog(kind, base)).filter(row => !isModelHidden(policy, row.id));
                const defaultModel = media.defaults[kind];
                const value = definition === searchDefinition ? { kind, defaultModel, ...searchModels(kind, rows,
                    args.query as string | undefined, args.provider as string | undefined, args.offset as number | undefined) }
                    : modelRules(kind, selectModel(rows, String(args.model ?? defaultModel)));
                return { result: JSON.stringify(value) };
            } catch { return { error: 'Media model lookup unavailable.' }; }
        } });
    }
    for (const plugin of [images, videos]) {
        if (!media.packages?.[plugin.kind]) continue;
        tools.set(plugin.tool.name, { definition: { type: 'function', function: plugin.tool },
            parallel: args => independentMedia(plugin.kind, args),
            execute: step => generate(plugin, step),
        });
    }

    async function generate(plugin: MediaPlugin, step: DurableStep): Promise<Outcome> {
        const { kind } = plugin;
        const credential = media.credential;
        if (!credential) return { error: 'Connect OpenRouter to generate media. Do not retry automatically.' };
        const { state, startedAt } = step.receipt;
        const signal = step.signal;
        let model = String(state.model ?? step.args.model ?? media.defaults[kind]);
        let parents = state.parents as string[] | undefined;
        let index = state.imageIndex;
        let summary = typeof state.summary === 'string' ? state.summary : savedMediaSummary;
        let phase = 'preparing';
        async function check() {
            const { event } = await authorize(signal);
            await requireWorkspaceModel(event, workspaceId, model);
            return event;
        }
        async function key(poll: boolean) {
            const event = await check();
            await authorizeMediaPackages(event, workspaceId, [kind], media.packages);
            const { resolveSessionContext } = await import('../../auth/session');
            const live = await mediaCredential(event, await resolveSessionContext(event));
            if (live.credential !== credential) throw new MediaFailure('OpenRouter connection changed.', 403);
            await chargeMediaRequest(event, job.userId, kind, poll);
            await assertLease();
            signal.throwIfAborted();
            return live.apiKey;
        }
        try {
            await check();
            if (state.upload) phase = 'saving';
            let fileId = state.upload ? await saveToolFile(job, step, check) : undefined;
            if (!fileId) {
                let bytes: Uint8Array | undefined;
                let poll = typeof state.poll === 'string' ? state.poll : undefined;
                if (!poll) {
                    if (state.submitted || state.upload) return { error: 'The provider outcome is unknown. Check Files before trying again. Do not retry automatically.' };
                    const chosen = selectModel(await publicCatalog(kind, base), model);
                    model = chosen.id;
                    let args;
                    try {
                        args = prepareMediaArgs(kind, chosen, step.args);
                    } catch (error) {
                        throw new MediaFailure(redactErrorText((error as Error).message, 260), 400);
                    }
                    const inputs = await resolveMediaInputs(job, step, plugin, check, chosen, args);
                    parents = inputs.parents;
                    const body = buildRequest(plugin, args, inputs.refs);
                    const limit = Math.min(MAX_IMAGES_PER_REPLY, execution.chatLimits?.generatedImages ?? MAX_IMAGES_PER_REPLY);
                    summary = mediaResultSummary(step.args, args, chosen);
                    const reserved = await step.reserve(rows => {
                        const slot = mediaSlot(kind, args, rows, limit);
                        return slot && { ...slot, model, parents, ...(summary !== savedMediaSummary && { summary }) };
                    });
                    if (!reserved) return { error: 'Duplicate generation, previous failure or reply limit. Do not retry.' };
                    index = reserved.imageIndex;
                    const apiKey = await key(false);
                    phase = 'submitting';
                    const result = await requestMedia(apiKey, base, AbortSignal.any([signal, AbortSignal.timeout(180000)]), { kind, body });
                    bytes = result.bytes;
                    poll = result.poll;
                    if (poll) await step.checkpoint({ poll });
                }
                const recover = (handle: string) => {
                    const expires = startedAt + 86_400_000;
                    const recovery = sealVideo(credential, job.userId, workspaceId, handle, model, expires);
                    const summary = 'Video polling interrupted. Use Retrieve existing video in chat. Do not submit another generation.';
                    return { result: JSON.stringify({ kind, workspaceId, model, recovery, expires, summary }), modelResult: summary };
                };
                let failures = 0;
                while (poll && !bytes) {
                    phase = 'polling';
                    if (kind !== 'video') throw new MediaFailure('Invalid video job.');
                    if (Date.now() - startedAt > 900000) return recover(poll);
                    await delay(5000, undefined, { signal });
                    try {
                        const result = await requestMedia(await key(true), base, AbortSignal.any([signal, AbortSignal.timeout(120000)]), { poll });
                        bytes = result.bytes;
                        failures = 0;
                    } catch (error) {
                        signal.throwIfAborted();
                        const status = error instanceof MediaFailure ? error.status : Number((error as { statusCode?: number })?.statusCode);
                        if (![408, 429, 500, 502, 503, 504].includes(status)) throw error;
                        if (!(error instanceof MediaFailure) || ++failures > 2 || (error.retryAfter ?? 0) > 60) return recover(poll);
                        if (error.retryAfter) await delay(error.retryAfter * 1000, undefined, { signal });
                    }
                }
                if (!bytes) throw new MediaFailure('The provider returned no output.');
                phase = 'saving';
                const type = mediaType(kind, bytes);
                const name = plugin.label + '-' + startedAt + '.' + type.split('/')[1];
                fileId = await saveToolFile(job, step, check, {
                    bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), type, name,
                });
                if (!fileId) throw new Error('Missing media file.');
            }
            return { result: JSON.stringify({ kind, imageIndex: index, fileId, model, parents, workspaceId, summary }) };
        } catch (error) {
            signal.throwIfAborted();
            const status = Number((error as { statusCode?: number }).statusCode);
            if (phase === 'saving') {
                // The original receipt predates this attempt's checkpoints.
                const upload = step.records().find(row => row.id === step.receipt.id)?.state.upload;
                const stage = (upload as { stage?: string } | undefined)?.stage;
                logBackgroundEvent('warn', 'background.media.save.failed', {
                    jobId: job.id, kind, statusCode: Number.isInteger(status) ? status : undefined,
                    stage: stage === 'uploaded' || stage === 'committed' || stage === 'pending' ? stage : 'preparing',
                });
            }
            const detail = error instanceof MediaFailure ? error.message
                : status === 429 ? 'Request limit reached.' : phase === 'saving' ? 'Generated media could not be saved to Files. Check Files before generating again to avoid a second charge.'
                : phase === 'preparing' ? 'Check your model, workspace access and synced reference files.'
                : 'Generation interrupted. The provider outcome may be unknown.';
            return { error: redactErrorText(model, 180) + ' — ' + detail + ' Do not retry automatically.' };
        }
    }
    return tools;
}
