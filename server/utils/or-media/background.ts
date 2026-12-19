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
import { withProvider, MAX_IMAGES_PER_REPLY } from '~~/shared/or-media/operations';
import { publicCatalog, modelRules, selectModel, searchModels } from '~~/shared/or-media/catalog';
import { independentMedia, mediaResultSummary, savedMediaSummary, prepareMediaArgs, searchDefinition, rulesDefinition } from '~~/shared/or-media/tools';
import { requestMedia, buildRequest, mediaType, routerBase, MediaFailure } from '~~/shared/or-media/provider';
import type { MediaKind, MediaPlugin } from '~~/shared/or-media/types';
import { sealVideo } from '../or-media-receipt';
import { authorizeMediaPackages } from './packages';
import { mediaCredential } from './admission';
import { resolveMediaInputs } from './references';
import { mediaUploadBlock } from './preflight';
import { pendingRead } from './parallel';
import { videoHistory, continueVideo } from './continuation';
import { checkSceneSource, joinScene } from './scenes';
import { compatibleVideoDefault } from '~~/shared/or-media/tools';
import { mediaSlot } from './slots';
import { chargeMediaRequest } from './limits';

export function backgroundMediaTools(job: BackgroundJob, assertLease: () => Promise<void>) {
    const execution = getChatJobExecution(job)!;
    const media = execution.media!;
    const { workspaceId } = execution;
    const base = (useRuntimeConfig().openrouterBaseUrl || routerBase).replace(/\/+$/, '');
    const tools = new Map<string, DurableTool>();
    // A legacy job without a verified binding must never submit via a replacement.
    if (!Array.isArray(media.bindings) || !media.bindings.length) return tools;
    type Workspace = Pick<Awaited<ReturnType<typeof backgroundWorkspaceEvent>>, 'event' | 'session'>;
    type WorkspaceInput = Parameters<typeof backgroundWorkspaceEvent>[1];
    type Read<T> = (event: Workspace['event']) => Promise<T>;
    async function authorize<T>(signal: AbortSignal, model?: string, options: {
        input?: WorkspaceInput; packageKind?: MediaKind; identity?: string; pinDigest?: boolean; previous?: Workspace['session']; read?: Read<T>;
    } = {}) {
        const { input, packageKind, previous, read } = options;
        signal.throwIfAborted();
        const lease = pendingRead(assertLease());
        function start(event: Workspace['event'], session: Workspace['session']) {
            const cloud = pendingRead(requireCloudAccess(event, session, 'background'));
            const sync = getActiveSyncGatewayAdapter();
            const project = pendingRead(assertServerProjectExecutionSupported({ subject: job.userId, workspaceId,
                threadId: job.threadId, abortSignal: signal }, 'workspace.write'));
            const incarnation = sync?.getHistoryIncarnation && pendingRead(sync.getHistoryIncarnation(event, { workspaceId }));
            const history = sync?.readChatHistory && pendingRead(sync.readChatHistory({ userId: job.userId, workspaceId },
                { kind: 'messages', message_ids: [job.messageId] }, signal));
            const policy = model !== undefined && pendingRead(requireWorkspaceModel(event, workspaceId, model));
            const packages = packageKind && pendingRead(authorizeMediaPackages(event, workspaceId, [packageKind], { [packageKind]: options.identity }, { pinDigest: options.pinDigest }));
            const extra = read && pendingRead(read(event));
            return { cloud, project, incarnation, history, policy, packages, extra };
        }
        const workspace = pendingRead(backgroundWorkspaceEvent(job, input, { previous, start }));
        await lease;
        const { event, session, reads } = await workspace;
        const { cloud, project, incarnation, history, policy, packages, extra } = reads!;
        await cloud;
        await project;
        if (!incarnation || media.incarnation !== await incarnation || getActiveStorageGatewayAdapter()?.id !== media.storage)
            throw new Error('Workspace storage changed.');
        if (!history) throw new Error('Generation superseded.');
        const page = await history;
        const current = page.status === 'ok' && page.messages?.find(row => row.id === job.messageId);
        if (!current || current.deleted || current.thread_id !== job.threadId || current.role !== 'assistant' ||
            !current.pending || !execution.history ||
            (current.data as { generation_id?: string } | null)?.generation_id !== execution.history.generationId)
            throw new Error('Generation superseded.');
        await policy;
        await packages;
        signal.throwIfAborted();
        return { event, session, extra };
    }
    for (const definition of [searchDefinition, rulesDefinition]) {
        tools.set(definition.function.name, { definition, async execute({ signal, args }) {
            try {
                const { event } = await authorize(signal);
                const kind = args.kind as MediaKind;
                const owner = media.bindings.find(b => b.kind === kind);
                if (!owner) throw new Error('Media tool unavailable.');
                const [policy, catalog] = await Promise.all([readWorkspaceModels(event, workspaceId), publicCatalog(kind, base)]);
                const rows = catalog.filter(row => !isModelHidden(policy, row.id));
                const defaultModel = media.defaults[kind] ?? owner.defaultModel;
                const value = definition === searchDefinition ? { kind, defaultModel, ...searchModels(kind, rows,
                    args.query as string | undefined, args.provider as string | undefined, args.offset as number | undefined) }
                    : modelRules(kind, selectModel(rows, String(args.model ?? defaultModel)));
                return { result: JSON.stringify(value) };
            } catch { return { error: 'Media model lookup unavailable.' }; }
        } });
    }
    for (const binding of media.bindings) {
        const plugin = withProvider(binding);
        tools.set(plugin.tool.name, { definition: { type: 'function', function: plugin.tool },
            parallel: args => independentMedia(plugin.kind, args),
            execute: step => generate(plugin, binding.identity, step),
        });
    }

    async function generate(plugin: MediaPlugin, identity: string, step: DurableStep): Promise<Outcome> {
        const { kind } = plugin;
        const credential = media.credential;
        if (!credential) return { error: 'Connect OpenRouter to generate media. Do not retry automatically.' };
        const { state, startedAt } = step.receipt;
        const signal = step.signal;
        const preference = Object.hasOwn(plugin.tool.parameters.properties ?? {}, 'model') ? media.defaults[kind] : undefined;
        let model = String(state.model ?? step.args.model ?? preference ?? plugin.defaultModel);
        let parents = state.parents as string[] | undefined;
        let index = state.imageIndex;
        let summary = typeof state.summary === 'string' ? state.summary : savedMediaSummary;
        let separateScene = state.separateScene === true;
        let phase = 'preparing';
        let previous: Workspace['session'] | undefined;
        async function check<T>(input?: WorkspaceInput, read?: Read<T>) {
            const { event, session, extra } = await authorize(signal, model, { input, previous, read });
            previous = session;
            return { event, extra };
        }
        async function key(poll: boolean, verified?: Workspace) {
            const { event, session } = verified ?? await authorize(signal, model, { packageKind: kind, identity, pinDigest: !poll, previous });
            previous = session;
            const live = await mediaCredential(event, session);
            if (live.credential !== credential) throw new MediaFailure('OpenRouter connection changed.', 403);
            const lease = pendingRead(assertLease());
            await chargeMediaRequest(event, job.userId, kind, poll);
            await lease;
            signal.throwIfAborted();
            return live.apiKey;
        }
        const recover = (handle: string, saving = false) => {
            const expires = startedAt + 86_400_000;
            const recovery = sealVideo(credential, job.userId, workspaceId, handle, model, expires);
            const summary = (step.args.appendTo ? 'Retrieve the new scene separately. ' : '') + (saving ? 'Video finished but could not be saved.' : 'Video polling interrupted.')
                + ' Use Retrieve existing video in chat. Do not submit another generation.';
            return { result: JSON.stringify({ kind, workspaceId, model, recovery, expires, summary, ...(step.args.appendTo ? { separateScene: true } : {}) }), modelResult: summary };
        };
        try {
            const catalog = !state.poll && !state.upload && !state.submitted
                ? pendingRead(publicCatalog(kind, base)) : undefined;
            const initial = await authorize(signal, model, catalog ? {
                packageKind: kind, identity, read: event => mediaUploadBlock(event, kind, step.args.outputFormat),
            } : {});
            previous = initial.session;
            if (state.upload) phase = 'saving';
            let fileId = state.upload ? await saveToolFile(job, step, check) : undefined;
            if (!fileId) {
                let scene: Uint8Array | undefined;
                let ready = false;
                let bytes: Uint8Array<ArrayBuffer> | undefined;
                let poll = typeof state.poll === 'string' ? state.poll : undefined;
                if (!poll) {
                    if (state.submitted || state.upload) return { error: 'The provider outcome is unknown. Check Files before trying again. Do not retry automatically.' };
                    const rows = await catalog!;
                    let chosen = selectModel(rows, model);
                    if (kind === 'video' && preference && !step.args.model &&
                        (step.args.action === 'edit' || step.args.action === 'extend')) {
                        const policy = await readWorkspaceModels(initial.event, workspaceId);
                        chosen = compatibleVideoDefault(rows.filter(row => !isModelHidden(policy, row.id)),
                            chosen, plugin.defaultModel, step.args);
                    }
                    const changedModel = model !== chosen.id;
                    model = chosen.id;
                    let args;
                    try {
                        args = prepareMediaArgs(kind, chosen, step.args);
                    } catch (error) {
                        throw new MediaFailure(redactErrorText((error as Error).message, 260), 400);
                    }
                    const history = videoHistory(credential, job.userId, workspaceId, base, model);
                    const inputs = await resolveMediaInputs(job, step, plugin, async () => (await check()).event, chosen, args, history.lookup);
                    if (args.appendTo) {
                        if (!inputs.scene) throw new MediaFailure('Choose an original MP4 to add a scene.', 400);
                        await checkSceneSource(inputs.scene, signal);
                        scene = inputs.scene;
                    }
                    // Use the post-download event so a pause during a long
                    // reference transfer still blocks the paid submission.
                    const verified = !inputs.event && !changedModel ? initial : undefined;
                    const event = inputs.event ?? (changedModel ? (await check()).event : initial.event);
                    const uploadBlock = verified && initial.extra && args.outputFormat === step.args.outputFormat
                        ? initial.extra : pendingRead(mediaUploadBlock(event, kind, args.outputFormat));
                    parents = inputs.parents;
                    const body = inputs.previous
                        ? continueVideo(plugin.build(args, () => ''), inputs.previous)
                        : buildRequest(plugin, args, inputs.refs, 'server-encoded');
                    const limit = Math.min(MAX_IMAGES_PER_REPLY, execution.chatLimits?.generatedImages ?? MAX_IMAGES_PER_REPLY);
                    summary = mediaResultSummary(step.args, args, chosen);
                    const block = await uploadBlock;
                    if (block) throw new MediaFailure(block, 503);
                    const reserved = await step.reserve(rows => {
                        const slot = mediaSlot(kind, args, rows, limit, media.bindings);
                        return slot && { ...slot, model, parents, ...(summary !== savedMediaSummary && { summary }) };
                    });
                    if (!reserved) return { error: 'Duplicate generation, previous failure or reply limit. Do not retry.' };
                    index = reserved.imageIndex;
                    const apiKey = await key(false, verified);
                    phase = 'submitting';
                    const result = await requestMedia(apiKey, base, AbortSignal.any([signal, AbortSignal.timeout(180000)]), { kind, body });
                    bytes = result.bytes;
                    poll = result.poll;
                    if (poll) {
                        await step.checkpoint({ poll });
                        ready = result.ready === true;
                    }
                }
                let failures = 0;
                let attempts = 0;
                while (poll && !bytes) {
                    phase = 'polling';
                    if (kind !== 'video') throw new MediaFailure('Invalid video job.');
                    if (Date.now() - startedAt > 900000) return recover(poll);
                    if (!ready) await delay(Math.min(2000, 1000 + 500 * Math.floor(attempts++ / 2)), undefined, { signal });
                    ready = false;
                    try {
                        const result = await requestMedia(await key(true), base, AbortSignal.any([signal, AbortSignal.timeout(120000)]), { poll });
                        bytes = result.bytes;
                        failures = 0;
                    } catch (error) {
                        signal.throwIfAborted();
                        const status = error instanceof MediaFailure ? error.status : Number((error as { statusCode?: number } | null)?.statusCode);
                        if ((status === 401 || status === 403) && Date.now() < startedAt + 86_400_000)
                            return recover(poll);
                        if (![408, 429, 500, 502, 503, 504].includes(status)) throw error;
                        if (!(error instanceof MediaFailure) || ++failures > 2 || (error.retryAfter ?? 0) > 60) return recover(poll);
                        if (error.retryAfter) await delay(error.retryAfter * 1000, undefined, { signal });
                    }
                }
                if (!bytes) throw new MediaFailure('The provider returned no output.');
                phase = 'saving';
                if (kind === 'video' && step.args.appendTo && !separateScene) {
                    try {
                        if (!scene) {
                            // A resumed worker must re-resolve the same authorized source.
                            const chosen = selectModel(await publicCatalog(kind, base), model);
                            const inputs = await resolveMediaInputs(job, step, plugin, async () => (await check()).event,
                                chosen, prepareMediaArgs(kind, chosen, step.args));
                            if (!parents || parents[0] !== inputs.parents[0]) throw new Error('Source changed.');
                            scene = inputs.scene;
                        }
                        if (!scene) throw new Error('Missing original clip.');
                        bytes = await joinScene(scene, bytes, signal);
                    } catch {
                        signal.throwIfAborted();
                        // Never request another paid scene after a local processing failure.
                        await check();
                        separateScene = true;
                        summary = 'Saved the new scene separately. Joining failed. The original is unchanged. Do not resubmit.';
                        await step.checkpoint({ summary, separateScene });
                    }
                }
                const type = mediaType(kind, bytes);
                const name = plugin.label + '-' + startedAt + '.' + type.split('/')[1];
                fileId = await saveToolFile(job, step, check, {
                    bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), type, name,
                });
                if (!fileId) throw new Error('Missing media file.');
                if (poll && kind === 'video' && !step.args.appendTo)
                    videoHistory(credential, job.userId, workspaceId, base, model).remember(poll, bytes, startedAt + 86_400_000);
            }
            return { result: JSON.stringify({ kind, imageIndex: index, fileId, model, parents, workspaceId, summary, ...(separateScene && { separateScene }) }) };
        } catch (error) {
            signal.throwIfAborted();
            const status = Number((error as { statusCode?: number } | null)?.statusCode);
            if (phase === 'saving') {
                // The original receipt predates this attempt's checkpoints.
                const current = step.records().find(row => row.id === step.receipt.id)?.state;
                const upload = current?.upload;
                const stage = (upload as { stage?: string } | undefined)?.stage;
                logBackgroundEvent('warn', 'background.media.save.failed', {
                    jobId: job.id, kind, statusCode: Number.isInteger(status) ? status : undefined,
                    stage: stage === 'uploaded' || stage === 'committed' || stage === 'pending' ? stage : 'preparing',
                });
                // Re-open only the original paid job. The retrieval route checks
                // membership, plugin access, billing identity and model again.
                if (kind === 'video' && typeof current?.poll === 'string' && ![401, 403].includes(status)
                    && Date.now() < startedAt + 86_400_000) {
                    await check();
                    return recover(current.poll, true);
                }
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
