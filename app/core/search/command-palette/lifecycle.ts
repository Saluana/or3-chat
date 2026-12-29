import { getActiveWorkspaceId, getDb, getWorkspaceGeneration } from '~/db/client';
import { subscribeFileMetadata } from '~/db/file-cache-invalidation';
import { useHooks } from '~/core/hooks/useHooks';
import type { PaletteCoordinator } from './coordinator';
import { listPaletteSources } from './registry';
import { searchIndexEvents } from '../index-events';

const RECONCILE_DEBOUNCE_MS = 250;

/**
 * Bind DB-hook incremental updates and sync-event reconciliation to a coordinator.
 * Multiple sync events inside the debounce window coalesce into one warm rebuild.
 */
export function bindPaletteLifecycle(
    coordinator: PaletteCoordinator
): () => void {
    const hooks = useHooks();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const registrations: Array<{ name: string; fn: () => void }> = [];
    // A full source refresh supersedes all earlier and later deltas in this batch.
    const pending = new Map<string, Set<string> | 'all'>();
    let fullReconcilePending = false;

    const scheduleReconcile = (
        sourceIds?: readonly string[],
        recordIds?: ReadonlyMap<string, readonly string[]>
    ) => {
        if (!sourceIds) {
            fullReconcilePending = true;
            pending.clear();
        } else if (!fullReconcilePending) {
            for (const sourceId of sourceIds) {
                const previous = pending.get(sourceId);
                if (previous === 'all') continue;
                const ids = recordIds?.get(sourceId);
                if (!ids) {
                    pending.set(sourceId, 'all');
                } else {
                    const merged = previous ?? new Set<string>();
                    for (const id of ids) merged.add(id);
                    pending.set(sourceId, merged);
                }
            }
        }
        if (timer) clearTimeout(timer);
        const generation = getWorkspaceGeneration();
        timer = setTimeout(() => {
            timer = null;
            const ids = fullReconcilePending ? undefined : [...pending.keys()];
            let records: Map<string, string[]> | undefined;
            for (const [sourceId, delta] of pending) {
                if (delta === 'all') continue;
                records ??= new Map();
                records.set(sourceId, [...delta]);
            }
            pending.clear();
            fullReconcilePending = false;
            if (generation !== getWorkspaceGeneration()) return;
            void (records ? coordinator.refreshSources(ids, records) : coordinator.refreshSources(ids));
        }, RECONCILE_DEBOUNCE_MS);
    };
    const scheduleFullReconcile = () => scheduleReconcile();
    const stopMetadata = subscribeFileMetadata((db, hashes) => {
        if (db === getDb()) scheduleReconcile(['image'], new Map([['image', [...hashes]]]));
    });

    function listen(name: string, fn: () => void) {
        hooks.addAction(name, fn);
        registrations.push({ name, fn });
    }

    for (const event of searchIndexEvents.sync) {
        listen(event, scheduleFullReconcile);
    }

    const localMutationGroups: ReadonlyArray<{
        names: readonly string[];
        sourceIds: () => readonly string[];
    }> = [
        {
            names: [
                'ai.chat.answer:action:selected',
                'ai.chat.job:action:finished',
                ...searchIndexEvents.threadWrites,
                'db.threads.updateSystemPrompt:action:after',
                ...searchIndexEvents.threadDeletes,
                'db.messages.create:action:after',
                'db.messages.upsert:action:after',
                'db.messages.append:action:after',
                'db.messages.move:action:after',
                'db.messages.copy:action:after',
                'db.messages.insertAfter:action:after',
                'db.messages.normalize:action:after',
                'db.messages.delete:action:soft:after',
                'db.messages.delete:action:hard:after',
            ],
            sourceIds: () => ['chat'],
        },
        {
            names: searchIndexEvents.documents,
            sourceIds: () => ['document'],
        },
        {
            names: [
                'db.projects.create:action:after',
                'db.projects.upsert:action:after',
                'db.projects.delete:action:soft:after',
                'db.projects.delete:action:hard:after',
            ],
            sourceIds: () => ['project'],
        },
        {
            names: [
                'db.prompts.create:action:after',
                'db.prompts.update:action:after',
                'db.prompts.delete:action:soft:after',
                'db.prompts.delete:action:hard:after',
            ],
            sourceIds: () => ['prompt'],
        },
        {
            names: [
                searchIndexEvents.fileCreated,
                'db.files.refchange:action:after',
                ...searchIndexEvents.fileVisibility,
            ],
            sourceIds: () => ['image', 'file'],
        },
        {
            names: searchIndexEvents.posts,
            sourceIds: () => [
                'document',
                'file',
                ...listPaletteSources()
                    .filter((source) => Boolean(source.pluginId))
                    .map((source) => source.id),
            ],
        },
    ];
    for (const group of localMutationGroups) {
        for (const name of group.names) {
            const listener = (payload?: unknown, origin?: { workspaceId?: string }) => {
                if (name === 'branch.fork:action:after' && origin?.workspaceId &&
                    origin.workspaceId !== (getActiveWorkspaceId() ?? 'local')) return;
                // Background answers are written directly to the message table.
                // Their completion hook can arrive after a workspace switch.
                if (name === 'ai.chat.job:action:finished' &&
                    (payload as { workspaceId?: string } | undefined)?.workspaceId !==
                        (getActiveWorkspaceId() ?? 'local')) return;
                const records = new Map<string, readonly string[]>();
                const chatIds = chatThreadIds(name, payload);
                if (chatIds) records.set('chat', chatIds);
                const documentIds = documentRecordIds(name, payload);
                if (documentIds) records.set('document', documentIds);
                const hashes = imageRecordIds(name, payload);
                if (hashes) records.set('image', hashes);
                scheduleReconcile(group.sourceIds(), records);
            };
            listen(name, listener);
        }
    }

    return () => {
        stopMetadata();
        if (timer) clearTimeout(timer);
        pending.clear();
        fullReconcilePending = false;
        for (const { name, fn } of registrations) {
            hooks.removeAction(name, fn);
        }
    };
}

function imageRecordIds(name: string, payload: unknown): string[] | undefined {
    if (!name.startsWith('db.files.') || !payload || typeof payload !== 'object') return;
    const row = payload as Record<string, unknown>;
    const hashes = new Set<string>();
    for (const candidate of [row, row.entity, row.before, row.after]) {
        if (!candidate || typeof candidate !== 'object') continue;
        const hash = (candidate as Record<string, unknown>).hash;
        if (typeof hash === 'string' && hash) hashes.add(hash);
    }
    return hashes.size ? [...hashes] : undefined;
}

function documentRecordIds(name: string, payload: unknown): string[] | undefined {
    if (!name.startsWith('db.documents.') && !name.startsWith('db.posts.')) return;
    if (!payload || typeof payload !== 'object') return;
    const row = payload as Record<string, unknown>;
    // Updates carry `updated`; create/delete and Files Trash/restore carry
    // `entity`. Conflicting identities need a full source reconciliation.
    const ids = new Set<string>();
    for (const candidate of [row, row.entity, row.updated, row.existing]) {
        if (!candidate || typeof candidate !== 'object') continue;
        const id = (candidate as Record<string, unknown>).id;
        if (typeof id === 'string' && id) ids.add(id);
    }
    return ids.size === 1 ? [...ids] : undefined;
}

function chatThreadIds(name: string, payload: unknown): string[] | undefined {
    if (!payload || typeof payload !== 'object') return;
    // Move notifications do not retain the old thread ID: reconcile the source.
    if (name === 'db.messages.move:action:after') return;
    const row = payload as Record<string, unknown>;
    const entity = row.entity && typeof row.entity === 'object'
        ? row.entity as Record<string, unknown> : row;
    const id = name.startsWith('db.threads.') || name === 'branch.fork:action:after' ? entity.id
        : entity.thread_id ?? row.threadId ?? row.toThreadId;
    return typeof id === 'string' && id ? [id] : undefined;
}
