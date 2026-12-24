import { maxChatModelImages } from '~~/shared/chat/attachment-limits';
import { openRouterToolCapability } from '~~/shared/openrouter/selection';
import { computed, shallowRef, toValue, watch, onScopeDispose, type MaybeRefOrGetter } from 'vue';
import { getDb, getWorkspaceGeneration, getActiveWorkspaceId, subscribeActiveWorkspaceDb } from '~/db/client';
import { countTokensApprox } from '~/utils/chat/tokens';
import { useAiSettings } from './useAiSettings';
import { useModelStore } from './useModelStore';
import { admitChatContext, type ContextAdmission, type CountableChatMessage } from '~~/shared/chat/context-budget';
import { useChatToolPreferences } from './useChatToolPreferences';
import { readChatToolPreferences } from '~/utils/chat/tool-preferences';
import { useToolRegistryRead } from '~/utils/chat/tool-registry-store';
import { acceptsAudioInput, acceptsVideoInput } from '~/utils/modelCatalog';
import { chatAudioFormat, isChatVideoMime, isSupportedRasterMimeType } from '~~/shared/files/file-kind';
import { parseFileHashes } from '~/db/files-util';
import { encodeProviderRequest } from '~~/shared/ai/provider-body';

/** Read-only advisory preview. It never resolves media bytes or invokes send hooks. */
export function useContextPreview(options: {
    threadId: MaybeRefOrGetter<string | undefined>;
    draftId?: MaybeRefOrGetter<string | undefined>;
    /** Reuse the owner's observer for this same thread or unsent draft. */
    toolPreferences?: Pick<ReturnType<typeof useChatToolPreferences>, 'preferences' | 'ready'>;
    enabled?: MaybeRefOrGetter<boolean>;
    model: MaybeRefOrGetter<string>;
    text: MaybeRefOrGetter<string>;
    extraText?: MaybeRefOrGetter<string>;
    attachments?: MaybeRefOrGetter<readonly { kind: 'image' | 'pdf' | 'audio' | 'video' | 'text'; hash?: string; name: string; mime?: string; meta?: { width?: number; height?: number } }[]>;
    promptSelection?: MaybeRefOrGetter<string | null | undefined>;
    revision?: MaybeRefOrGetter<unknown>;
    reasoning?: MaybeRefOrGetter<import('~/utils/chat/openrouterStream').OpenRouterReasoningConfig | undefined>;
}) {
    const state = shallowRef<{ admission?: ContextAdmission; pending: boolean; unavailable?: string }>({ pending: false });
    const preferences = useAiSettings(); const models = useModelStore();
    const tools = useToolRegistryRead();
    const chatTools = options.toolPreferences ?? useChatToolPreferences({
        threadId: () => toValue(options.threadId), draftId: () => toValue(options.draftId),
    });
    // Model readiness can reload favorites and recreate an identical reasoning
    // config. Only a change in its wire values should cancel the pending estimate.
    const reasoningKey = computed(() => JSON.stringify(toValue(options.reasoning)));
    const workspaceRevision = shallowRef(getWorkspaceGeneration());
    let sequence = 0; let timer: ReturnType<typeof setTimeout> | undefined; let controller: AbortController | undefined;
    const memo = new Map<string, number>();
    let disposed = false;
    let historyBase: { db: ReturnType<typeof getDb>; generation: number; threadId: string | undefined;
        revision: unknown[]; promptSelection: string | null | undefined; masterPrompt: string | undefined;
        createdAt: number; messages: CountableChatMessage[]; usage: unknown } | undefined;
    const unsubscribe = subscribeActiveWorkspaceDb(() => { historyBase = undefined; memo.clear(); workspaceRevision.value = getWorkspaceGeneration(); });
    const stop = watch(() => toValue(options.enabled) === false ? false : [toValue(options.threadId), toValue(options.draftId), toValue(options.model), toValue(options.text),
        toValue(options.extraText), toValue(options.attachments)?.map((file) => [file.kind, file.hash, file.meta?.width, file.meta?.height]), toValue(options.promptSelection),
        toValue(options.revision), reasoningKey.value, tools.listTools.value.map((tool) => [tool.definition, tool.enabled.value]),
        preferences.settings.value, chatTools.preferences.value, chatTools.ready.value, workspaceRevision.value], (inputs) => {
        if (import.meta.server) return;
        const token = ++sequence; controller?.abort(); if (timer) clearTimeout(timer);
        if (inputs === false) {
            state.value = { pending: false };
            return;
        }
        state.value = { ...state.value, pending: true };
        timer = setTimeout(() => { timer = undefined; void refresh(token); }, 350);
    }, { immediate: true });
    async function refresh(token: number, bypassCache = false) {
        if (disposed || token !== sequence || toValue(options.enabled) === false) return;
        const db = getDb(); const generation = getWorkspaceGeneration();
        const threadId = toValue(options.threadId); const model = toValue(options.model);
        const text = [toValue(options.text), toValue(options.extraText)].filter(Boolean).join('\n\n');
        const attachments = toValue(options.attachments) ?? []; const promptSelection = toValue(options.promptSelection);
        controller = new AbortController(); const signal = controller.signal;
        const current = () => !signal.aborted && sequence === token && getDb() === db && getWorkspaceGeneration() === generation;
        const countText = async (text: string) => {
            const cached = memo.get(text); if (cached !== undefined) return cached;
            const count = await countTokensApprox(text);
            if (current()) memo.set(text, count);
            return count;
        };
        try {
            const [{ resolveThreadProjection }, { storedMessagesToCanonicalTranscript, projectTranscriptForOpenRouter },
                { buildSystemPromptMessage }, { estimateMeasuredChatRequest },
                { buildOpenRouterRequestBody, isBackgroundStreamingEnabled }, { selectOpenRouterImageCandidates }] = await Promise.all([
                import('~/utils/chat/compaction/history'), import('~/utils/chat/transcript'),
                import('~/utils/chat/useAi-internal/messageBuild'), import('~~/shared/chat/request-usage'),
                import('~/utils/chat/openrouterStream'), import('~/core/auth/openrouter-build'),
            ]);
            if (!current()) return;
            await preferences.ensureLoaded(); if (!current()) return;
            const settings = { ...preferences.settings.value };
            const revisionValue = toValue(options.revision);
            const revision: unknown[] = Array.isArray(revisionValue) ? Array.from<unknown>(revisionValue) : [revisionValue];
            const readiness = await models.resolveContextModel(model, { signal }); if (!current()) return;
            if (!readiness.ok) { state.value = { pending: false, admission: readiness }; return; }
            const catalogModel = models.catalog.value.find((row) => row.id === readiness.modelId)
                ?? models.favoriteModels.value.find((row) => row.id === readiness.modelId);
            const audioInput = acceptsAudioInput(catalogModel);
            const videoInput = acceptsVideoInput(catalogModel);
            revision.push(audioInput, videoInput);
            const cached = historyBase;
            const matches = !bypassCache && cached && cached.db === db && cached.generation === generation
                && cached.threadId === threadId && Object.is(cached.promptSelection, promptSelection)
                && Object.is(cached.masterPrompt, settings.masterSystemPrompt) && Date.now() - cached.createdAt < 5000
                && cached.revision.length === revision.length && cached.revision.every((value, index) => Object.is(value, revision[index]));
            const loadHistoryBase = async () => {
                const projection = threadId ? await resolveThreadProjection(threadId, db, undefined, { projectProvenance: false }) : undefined;
                if (!current()) return;
                const history = projection
                    ? projectTranscriptForOpenRouter(storedMessagesToCanonicalTranscript(projection.messages)) : [];
                const messages: CountableChatMessage[] = history.map(({ role, content, name, tool_call_id, tool_calls }) =>
                    ({ role, content, name, tool_call_id, tool_calls }));
                // File costs are unknown until the provider measures them. Use stored hashes in this preview.
                for (const [index, message] of history.entries()) {
                    for (const hash of parseFileHashes(message.file_hashes)) {
                        const meta = await db.file_meta.get(hash);
                        if (!current()) return;
                        if (!meta || meta.deleted) continue;
                        const format = message.role === 'user' && chatAudioFormat(meta.mime_type);
                        const video = message.role === 'user' && isChatVideoMime(meta.mime_type);
                        if (!format && !video && meta.mime_type !== 'application/pdf') continue;
                        const part = format
                            ? audioInput ? { type: 'input_audio', input_audio: { format, data: hash } }
                                : { type: 'text', text: `[Audio attachment: ${meta.name}. Audio was not sent to this model.]` }
                            : video ? videoInput ? { type: 'video_url', video_url: { url: hash } }
                                : { type: 'text', text: `[Video attachment: ${meta.name}. Video was not sent to this model.]` }
                            : { type: 'file', file: { filename: meta.name, file_data: hash } };
                        const row = messages[index]; if (!row) continue;
                        row.content = [...(typeof row.content === 'string' ? [{ type: 'text', text: row.content }]
                            : row.content ?? []), part];
                    }
                }
                // Match native replay's selection policy without loading media or invoking send filters.
                const { selected, inlineImageCandidates } = await selectOpenRouterImageCandidates(history, {
                    maxImageInputs: maxChatModelImages, imageInclusionPolicy: 'all',
                });
                for (const candidate of selected) {
                    const remote = /^(?:https?:|data:|blob:)/i.test(candidate.hash);
                    const meta = !remote && !inlineImageCandidates.has(candidate.hash)
                        ? await db.file_meta.get(candidate.hash) : undefined;
                    if (!current()) return;
                    if (meta && !isSupportedRasterMimeType(meta.mime_type)) continue;
                    const row = messages[candidate.messageIndex]; if (!row) continue;
                    row.content = [...(typeof row.content === 'string' ? [{ type: 'text', text: row.content }]
                        : row.content ?? []), { type: 'image_url', image_url: { url: candidate.hash }, width: meta?.width, height: meta?.height }];
                }
                const system = await buildSystemPromptMessage({ threadId, promptSelection,
                    activePromptContent: null, masterPrompt: settings.masterSystemPrompt });
                if (system) messages.unshift({ role: system.role, content: system.content as CountableChatMessage['content'] });
                let usage: unknown;
                for (const row of [...(projection?.messages ?? [])].reverse()) {
                    if (row.data && typeof row.data === 'object' && !Array.isArray(row.data)) {
                        usage = (row.data as Record<string, unknown>).usage; if (usage) break;
                    }
                }
                return { messages, usage };
            };
            const base = matches ? cached : await loadHistoryBase();
            if (!current() || !base) return;
            if (!matches) historyBase = { db, generation, threadId, revision, promptSelection,
                masterPrompt: settings.masterSystemPrompt, createdAt: Date.now(), ...base };
            const messages = [...base.messages];
            const usage = base.usage;
            if (text || attachments.length) messages.push({ role: 'user', content: [
                { type: 'text', text }, ...attachments.map((file) => file.kind === 'image'
                    ? { type: 'image_url', image_url: { url: file.hash }, width: file.meta?.width, height: file.meta?.height }
                    : file.kind === 'video' ? { type: 'video_url', video_url: { url: file.hash } }
                    : file.kind === 'audio' ? { type: 'input_audio', input_audio: { format: chatAudioFormat(file.mime), data: file.hash } }
                        : { type: 'file', file: { filename: file.name, file_data: file.hash } }),
            ] });
            const enabled = openRouterToolCapability(catalogModel) !== 'unsupported'
                ? tools.getEnabledDefinitions({ workspaceId: getActiveWorkspaceId() ?? 'local', threadId: threadId ?? null },
                    chatTools.ready.value && !bypassCache ? chatTools.preferences.value
                        : await readChatToolPreferences(db, threadId, toValue(options.draftId))) : [];
            const available = isBackgroundStreamingEnabled() ? enabled : enabled.filter((tool) => tool.runtime !== 'server');
            // Count the same discovery schema sent by the default tool router.
            const definitions = settings.experimentalToolRouting && available.length
                ? (await import('~~/shared/chat/tool-routing')).toolsWithToolRouting(available) : available;
            if (!current()) return;
            const body = encodeProviderRequest(buildOpenRouterRequestBody({ model, orMessages: messages as Parameters<typeof buildOpenRouterRequestBody>[0]['orMessages'],
                modalities: ['text'], tools: definitions.length ? definitions : undefined, reasoning: toValue(options.reasoning) }));
            const { messages: wireMessages, ...configuration } = body;
            const estimate = await estimateMeasuredChatRequest({ model: body.model, messages: wireMessages, tools: body.tools,
                modalities: body.modalities, configuration, usage, countText });
            if (current()) state.value = { pending: false, admission: admitChatContext({ model: readiness.metadata,
                inputTokens: estimate.input_tokens, estimate, userMaxContextTokens: settings.maxContextTokens, source: readiness.source }) };
            // Evict prior revisions, preserving all contributions used by the current estimate.
            // No conversation-length limit is applied: the memo is merely a reusable text-count cache.
            if (!current()) return;
            const used = new Set(messages.flatMap((row) => typeof row.content === 'string' ? [row.content]
                : (row.content ?? []).flatMap((part) => typeof part.text === 'string' ? [part.text] : [])));
            for (const key of memo.keys()) if (!used.has(key)) memo.delete(key);
        } catch {
            if (current()) state.value = { pending: false, unavailable: 'Context estimate unavailable. Refresh models or retry when this conversation has synced.' };
        }
    }
    onScopeDispose(() => { disposed = true; sequence++; controller?.abort(); if (timer) clearTimeout(timer); stop(); unsubscribe(); historyBase = undefined; memo.clear(); });
    return { state, refresh: async () => {
        if (disposed || toValue(options.enabled) === false) return;
        if (timer) { clearTimeout(timer); timer = undefined; }
        const token = ++sequence; controller?.abort(); state.value = { ...state.value, pending: true };
        try { await models.refreshModels(); } catch { /* Readiness below supplies the recoverable state. */ }
        if (sequence === token) await refresh(token, true);
    } };
}
