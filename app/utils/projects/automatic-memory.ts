import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
import Dexie from 'dexie';
import { sha256Hex } from '~~/shared/runtime-crypto';
import { useRuntimeConfig } from '#imports';
import {
    useUserApiKey,
    getUserApiKeyGeneration,
} from '~/core/auth/useUserApiKey';
import { captureProjectOperation } from './operation';
import { projectSearchText, projectSearchWords } from './search-passages';
import { readDecisionModel, resolveFastModel, resolveLocalInference } from '~/utils/fast-model';
import { isOpenAiModel } from '~~/shared/openai/models';
import {
    PROJECT_MEMORY_LIMIT,
    readProjectPolicy,
    resolveChatProject,
    prepareProjectMemory,
} from '~/db/project-workspace';
import { prepareKvByName } from '~/db/kv';
import { getWriteTxTableNames } from '~/db/util';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import {
    PROJECT_POST_TYPES,
    ProjectMemorySchema,
    readPersistedProjectRecord,
} from '~~/shared/projects/workspace';
import {
    analyzeAutomaticMemory,
    automaticMemoryBatchId,
    AutomaticMemoryStateSchema,
    AutomaticMemoryOutputSchema,
    type AutomaticMemoryState,
} from '~~/shared/projects/automatic-memory';
import type { AiStreamCompletePayload } from '~/core/hooks/hook-types';
import {
    messageText,
    reportMemoryInferenceFailure,
    StaleMemoryError,
} from './memory';
import { MEMORY_CONTEXT_MAX_BYTES, inferenceHttpError } from '~~/shared/projects/memory-classification';

const OMITTED_ASSISTANT_TEXT = '[assistant reply omitted: too long]';
const normalized = (text: string) =>
    text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Cross-tab admission for one batch. Exactly one tab of this browser profile
 * dispatches it; the others return without a request because the holder either
 * advances the shared cursor or leaves the batch for the next completion. The
 * browser frees the lock if its holder crashes, and a browser without Web
 * Locks falls back to the cursor check alone. Returns null when declined.
 */
async function claimBatch(batchId: string): Promise<(() => void) | null> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks) return () => {};
    return new Promise((resolve) => {
        locks
            .request('or3-project-memory:' + batchId, { ifAvailable: true }, (lock) => {
                if (!lock) return void resolve(null);
                return new Promise<void>((release) => resolve(release));
            })
            .catch(() => resolve(() => {}));
    });
}

const isCurrent = (scope: WorkspaceOperationScope) => {
    try {
        scope.assertCurrent('write');
        return true;
    } catch {
        return false;
    }
};

/** Called only by the client plugin's completion listener; the hook never awaits inference. */
export function createAutomaticMemoryCapture() {
    const jobs = new Map<
        string,
        {
            scope: WorkspaceOperationScope;
            projectId: string;
            threadId: string;
            assistantId: string;
            ids: Set<string>;
            timer?: ReturnType<typeof setTimeout>;
            running: boolean;
            controller: AbortController;
        }
    >();
    const flush = async (key: string) => {
        const job = jobs.get(key);
        if (!job) return;
        clearTimeout(job.timer);
        job.timer = undefined;
        if (job.running) return;
        job.running = true;
        const assistantId = job.assistantId;
        job.ids.clear();
        try {
            await captureAutomaticMemories(
                job.scope,
                job.projectId,
                job.threadId,
                assistantId,
            );
        } catch (error) {
            // Stale evidence and revoked scopes are expected invalidations; real
            // inference failures are reported silently and never reach the chat.
            if (error instanceof StaleMemoryError || job.controller.signal.aborted || !isCurrent(job.scope)) {
                if (import.meta.dev && !job.controller.signal.aborted)
                    console.debug(
                        '[project-memory] automatic capture skipped',
                        error instanceof Error ? error.message : 'Unavailable',
                    );
            } else reportMemoryInferenceFailure(error, 'capture');
        } finally {
            job.running = false;
            const pending = jobs.get(key);
            if (pending !== job) return;
            // Keep the idle deadline of the last completion. If it already
            // elapsed or three turns accumulated, the next batch is due now.
            if (!pending.ids.size) jobs.delete(key);
            else if (pending.timer === undefined) void flush(key);
        }
    };
    return {
        notify(event: AiStreamCompletePayload) {
            if (!event.threadId || !event.projectId || !event.workspaceId)
                return;
            try {
                const key = event.workspaceId + ':' + event.threadId;
                let job = jobs.get(key);
                if (job && job.projectId !== event.projectId) {
                    clearTimeout(job.timer);
                    job.controller.abort();
                    jobs.delete(key);
                    job = undefined;
                }
                if (!job) {
                    if (jobs.size >= 16) return;
                    const controller = new AbortController();
                    const scope = captureProjectOperation(
                        controller.signal,
                        event.threadId,
                    );
                    if (
                        scope.workspaceId !== event.workspaceId ||
                        !scope.writable
                    )
                        return;
                    job = {
                        scope,
                        controller,
                        projectId: event.projectId,
                        threadId: event.threadId,
                        assistantId: event.assistantId,
                        ids: new Set(),
                        running: false,
                    };
                    jobs.set(key, job);
                }
                job.scope.assertCurrent('write');
                job.assistantId = event.assistantId;
                job.ids.add(event.assistantId);
                clearTimeout(job.timer);
                if (job.ids.size >= 3) void flush(key);
                else job.timer = setTimeout(() => void flush(key), 10000);
            } catch {
                /* Revoked/completed old workspace: no auxiliary work. */
            }
        },
        dispose() {
            for (const job of jobs.values()) {
                clearTimeout(job.timer);
                job.controller.abort();
            }
            jobs.clear();
        },
    };
}

/** Snapshot, infer outside transactions, then atomically validate and save in the owning project. */
export async function captureAutomaticMemories(
    scope: WorkspaceOperationScope,
    projectId: string,
    threadId: string,
    assistantId: string,
) {
    scope.assertCurrent('write');
    const { apiKey } = useUserApiKey();
    const key = apiKey.value;
    const keyGeneration = getUserApiKeyGeneration();
    const server = useRuntimeConfig().public.ssrAuthEnabled === true;
    // Cloud reads the workspace fast model server-side; local installs infer OpenRouter
    // here and send OpenAI to the OR3 server, which owns the configured OpenAI endpoint.
    const local = server ? null : await resolveLocalInference(scope.db);
    if (!server && !local) return;
    const fastModel = local?.fastModel ?? await resolveFastModel(scope.db);
    const decisionModel = local?.decisionModel ?? await readDecisionModel(scope.db);
    const policy = await readProjectPolicy(scope.db, projectId);
    if (
        policy.settings.excluded_chat_ids.includes(threadId) ||
        (await resolveChatProject(scope.db, threadId)) !== projectId
    )
        return;
    const assistant = await scope.db.messages.get(assistantId);
    if (
        !assistant ||
        assistant.thread_id !== threadId ||
        assistant.role !== 'assistant' ||
        assistant.pending ||
        assistant.deleted ||
        assistant.error ||
        !messageText(assistant)
    )
        return;
    const cursorName = 'project-memory-cursor:' + threadId;
    const cursor = await scope.db.kv.where('name').equals(cursorName).first();
    const prior = cursor?.value ? JSON.parse(cursor.value) as { projectId?: unknown; index?: unknown } | null : null;
    const lastIndex =
        prior?.projectId === projectId && typeof prior.index === 'number' && Number.isInteger(prior.index)
            ? prior.index
            : -1;
    if (assistant.index <= lastIndex) return;
    const rows = (
        await scope.db.messages
            .where('[thread_id+index]')
            .between(
                [threadId, Dexie.minKey],
                [threadId, assistant.index],
                true,
                true,
            )
            .reverse()
            .limit(12)
            .toArray()
    )
        .filter(
            (row) =>
                !row.deleted &&
                !row.pending &&
                !row.error &&
                ['user', 'assistant'].includes(row.role) &&
                messageText(row),
        )
        .slice(0, 8)
        .reverse();
    if (!rows.some((row) => row.id === assistantId)) return;
    const memoryRows = await scope.db.posts
        .where('[postType+title]')
        .equals([PROJECT_POST_TYPES.memory, projectId])
        .filter((row) => !row.deleted)
        .limit(PROJECT_MEMORY_LIMIT + 1)
        .toArray();
    if (memoryRows.length > PROJECT_MEMORY_LIMIT) return;
    // Dismissed references aid semantic deduplication but never consume live
    // capacity. Bound retained history independently of the live catalog.
    const dismissedRows = await scope.db.posts
        .where('[postType+title]')
        .equals([PROJECT_POST_TYPES.memory, projectId])
        .filter((row) => !!row.deleted)
        .limit(20)
        .toArray();
    memoryRows.push(...dismissedRows);
    const memories = memoryRows.flatMap((row) => {
        const value = readPersistedProjectRecord(ProjectMemorySchema, row.content);
        return value ? [{ row, value }] : [];
    });
    const freshText = projectSearchText(rows
        .filter((row) => row.index > lastIndex)
        .map(messageText)
        .join(' '));
    // Cache substring checks for this batch only. Repeated terms still count each time.
    const matches = new Map<string, boolean>();
    const matchesFreshText = (term: string) => {
        const cached = matches.get(term);
        if (cached !== undefined) return cached;
        const hit = freshText.includes(term);
        if (matches.size < 2048) matches.set(term, hit);
        return hit;
    };
    const existing = memories.length < 2 ? memories : memories
        .map((memory) => ({
            memory,
            score: projectSearchWords(memory.value.text)
                .filter(matchesFreshText).length,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 20)
        .map(({ memory }) => memory);
    // Build per message, never clipping: an oversized user message is skipped
    // whole and an oversized assistant reply (context only) becomes a marker.
    const candidates = rows.flatMap((row) => {
        const text = messageText(row);
        const message = { id: row.id, role: row.role as 'user' | 'assistant', text, fresh: row.index > lastIndex };
        if (new TextEncoder().encode(text).byteLength <= MEMORY_CONTEXT_MAX_BYTES) return [message];
        return row.role === 'assistant' ? [{ ...message, text: OMITTED_ASSISTANT_TEXT }] : [];
    });
    const state: AutomaticMemoryState = {
        project: { name: policy.project.name, brief: policy.settings.brief },
        messages: [],
        existing: [],
    };
    const add = <T>(list: T[], item: T) => {
        list.push(item);
        if (new TextEncoder().encode(JSON.stringify(state)).byteLength > MEMORY_CONTEXT_MAX_BYTES) list.pop();
    };
    // Fresh user statements first (newest first), then dedupe references, then older context.
    const freshUsers = candidates.filter((message) => message.fresh && message.role === 'user');
    for (const message of [...freshUsers].reverse()) add(state.messages, message);
    for (const m of existing)
        add(state.existing, { id: m.row.id, text: m.value.text, replaceable: !m.row.deleted && m.value.origin === 'automatic' });
    for (const message of [...candidates].reverse())
        if (!freshUsers.includes(message)) add(state.messages, message);
    state.messages.sort((a, b) => candidates.indexOf(a) - candidates.indexOf(b));
    const validate = async () => {
        scope.assertCurrent('write');
        if (apiKey.value !== key || getUserApiKeyGeneration() !== keyGeneration || (local && !local.current()))
            throw new StaleMemoryError('Credentials changed.');
        const freshPolicy = await readProjectPolicy(scope.db, projectId);
        if (
            freshPolicy.settings.excluded_chat_ids.includes(threadId) ||
            (await resolveChatProject(scope.db, threadId)) !== projectId ||
            freshPolicy.project.name !== state.project.name ||
            freshPolicy.settings.brief !== state.project.brief
        )
            throw new StaleMemoryError('Memory evidence or project context changed.');
        const current = await scope.db.messages.bulkGet(
            rows.map((row) => row.id),
        );
        if (
            current.some(
                (row, i) =>
                    !row || JSON.stringify(row) !== JSON.stringify(rows[i]),
            )
        )
            throw new StaleMemoryError('Memory evidence changed.');
        const freshCursor = await scope.db.kv
            .where('name')
            .equals(cursorName)
            .first();
        if (JSON.stringify(freshCursor) !== JSON.stringify(cursor))
            throw new StaleMemoryError('Memory batch already processed.');
    };
    // Admission comes after the snapshot and before any request: a duplicate
    // tab spends nothing, and an interrupted holder leaves the cursor unmoved so
    // the next completed turn forms a superset batch from the same evidence.
    const release = await claimBatch(await automaticMemoryBatchId(scope.workspaceId, state, fastModel, decisionModel));
    if (!release) return;
    try {
        await validate();
        let result = { memories: [] } as ReturnType<
            typeof AutomaticMemoryOutputSchema.parse
        >;
        // With no processable fresh user statement the cursor advances without inference.
        if (state.messages.some((message) => message.fresh && message.role === 'user')
            && AutomaticMemoryStateSchema.safeParse(state).success) {
            if (server || isOpenAiModel(local!.fastModel)) {
                const response = await fetch('/api/openrouter/classify-memory', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-or3-cloud-intent': CLOUD_MUTATION_INTENT,
                        ...(local ? { 'x-or3-openai-key': local.apiKey } : key ? { 'x-or3-openrouter-key': key } : {}),
                    },
                    body: JSON.stringify({
                        workspaceId: scope.workspaceId,
                        capture: state,
                        decisionModel,
                        ...(local ? { model: local.fastModel } : {}),
                    }),
                    signal: AbortSignal.any([
                        scope.signal,
                        AbortSignal.timeout(20000),
                    ]),
                });
                if (!response.ok)
                    throw inferenceHttpError('Automatic memory inference unavailable.', response);
                result = AutomaticMemoryOutputSchema.parse(await response.json());
            } else
                result = await analyzeAutomaticMemory(state, local!, scope.signal, validate);
        }
        const prepared = await Promise.all(
            result.memories.map(async (candidate) => {
                const source = state.messages.find(
                    (message) =>
                        message.id === candidate.source_message_id &&
                        message.role === 'user' &&
                        message.fresh &&
                        message.text.includes(candidate.source_quote),
                );
                if (!source) return null;
                const prior = candidate.replace_id
                    ? existing.find(
                          (m) =>
                              m.row.id === candidate.replace_id &&
                              state.existing.some((sent) => sent.id === m.row.id) &&
                              !m.row.deleted &&
                              m.value.origin === 'automatic',
                      )
                    : undefined;
                if (candidate.replace_id && !prior) return null;
                const digest = await sha256Hex(projectId + '\0' + normalized(candidate.text));
                return {
                    candidate,
                    source,
                    prior,
                    id:
                        prior?.row.id ??
                        'project-auto-memory-' +
                            digest,
                };
            }),
        );
        await validate();
        // Declined candidates never invoke save hooks. Recheck the same admission
        // after preparation, since hooks and other tabs can change the catalog.
        const selectWritable = async <T extends NonNullable<(typeof prepared)[number]>>(items: readonly T[]) => {
            const currentMemories = await scope.db.posts
                .where('[postType+title]')
                .equals([PROJECT_POST_TYPES.memory, projectId])
                .filter(row => !row.deleted)
                .limit(PROJECT_MEMORY_LIMIT + 1)
                .toArray();
            if (currentMemories.length > PROJECT_MEMORY_LIMIT) throw new StaleMemoryError('Memory catalog changed.');
            const currentValues = currentMemories.map((row) => ({
                row,
                value: readPersistedProjectRecord(ProjectMemorySchema, row.content),
            }));
            let automaticCount = currentValues.filter(
                ({ row, value }) => !row.deleted && value?.origin === 'automatic',
            ).length;
            // A save deleted or edited during inference must not be recreated
            // under a new automatic ID. Check both the snapshot and live rows.
            const known = new Set([...currentValues, ...memories].flatMap(({ value }) =>
                value ? [normalized(value.text)] : []));
            let liveCount = currentMemories.length;
            const selected: T[] = [];
            for (const item of items) {
                if (known.has(normalized(item.candidate.text))) continue;
                if (item.prior) {
                    // Two corrections to one row cannot both commit against its original clock.
                    if (selected.some(other => other.id === item.id)) continue;
                    const current = await scope.db.posts.get(item.id);
                    if (!current || current.deleted || current.clock !== item.prior.row.clock
                        || current.content !== item.prior.row.content) continue;
                } else {
                    if (automaticCount >= 20 || liveCount >= PROJECT_MEMORY_LIMIT || await scope.db.posts.get(item.id)
                        || await scope.db.tombstones.get('posts:' + item.id)) continue;
                    automaticCount++;
                    liveCount++;
                }
                selected.push(item);
                known.add(normalized(item.candidate.text));
            }
            return selected;
        };
        const eligible = await scope.db.transaction('r', ['posts', 'tombstones'], () =>
            selectWritable(prepared.filter((item): item is NonNullable<typeof item> => item !== null)),
        );
        const writes: Array<(typeof eligible)[number] & {
            memory: Awaited<ReturnType<typeof prepareProjectMemory>>;
        }> = [];
        for (const item of eligible) {
            const memory = await prepareProjectMemory(scope, projectId, {
                text: item.candidate.text, kind: item.candidate.kind, origin: 'automatic',
                source_message_id: item.source.id, source_thread_id: threadId,
            }, item.id, item.prior?.row ?? null);
            writes.push({ ...item, memory });
        }
        const cursorWrite = await prepareKvByName(cursorName, JSON.stringify({ projectId, index: assistant.index }), scope.db, {
            ifClock: cursor?.clock ?? null, signal: scope.signal,
            isValid: () => { scope.assertCurrent('write'); return true; },
        });
        const notifications: typeof writes = [];
        await scope.db.transaction(
            'rw',
            getWriteTxTableNames(
                scope.db,
                ['projects', 'posts', 'threads', 'messages', 'file_meta', 'kv'],
                { includeTombstones: true },
            ),
            async () => {
                await validate();
                for (const item of await selectWritable(writes)) {
                    await item.memory.commit();
                    notifications.push(item);
                }
                await cursorWrite.commit();
            },
        );
        for (const item of notifications) await item.memory.afterCommit();
        try { await cursorWrite.afterCommit(); }
        catch (error) { console.warn('[project-memory] Capture saved; cursor notification failed', error); }
    } finally {
        release();
    }
}
