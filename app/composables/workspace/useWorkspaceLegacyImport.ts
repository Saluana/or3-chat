import type { Table } from 'dexie';
import { getStorageTransferQueue } from '~/core/storage/transfer-queue';
import { createRuntimeUuid } from '~~/shared/runtime-id';
import { nextSyncClock } from '~~/shared/sync/prepare-sync-write';
import { computed, onScopeDispose, ref, type Ref } from 'vue';
import type { SessionPayload } from '~/composables/auth/useSessionContext';
import { canUseOfflineWorkspaceDb } from '~/composables/auth/offline-workspace';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration, subscribeActiveWorkspaceDb, type Or3DB } from '~/db/client';
import { getHookBridge, getLocalOnlyKvNames } from '~/core/sync/hook-bridge';
import { invalidateFirstBindEligibility } from '~/core/sync/history-incarnation';
import { isLocalOnlyKvChange } from '~~/shared/sync/local-only-kv';

export type LegacyStats = {
    threads: number;
    messages: number;
    projects: number;
};

/**
 * Copy the legacy unscoped database into a workspace database.
 *
 * Source reads must finish before the target transaction begins: IndexedDB
 * transactions cannot safely await work from a different database. The target
 * transaction includes the sync bookkeeping tables so HookBridge can enqueue
 * every imported synced row atomically.
 */
export async function copyLegacyWorkspaceData(
    baseDb: Or3DB,
    targetDb: Or3DB,
    assertCurrent: () => void = () => {},
    accountId?: string,
): Promise<LegacyStats> {
    const [
        projects,
        threads,
        messages,
        kv,
        attachments,
        fileMeta,
        fileBlobs,
        posts,
    ] = await Promise.all([
        baseDb.projects.filter(row => !row.deleted).toArray(),
        baseDb.threads.filter(row => !row.deleted).toArray(),
        baseDb.messages.filter(row => !row.deleted).toArray(),
        baseDb.kv.filter(row => !row.deleted).toArray(),
        baseDb.attachments.filter(row => !row.deleted).toArray(),
        baseDb.file_meta.filter(row => !row.deleted).toArray(),
        baseDb.file_blobs.toArray(),
        baseDb.posts.filter(row => !row.deleted).toArray(),
    ]);

    assertCurrent();
    // The unscoped database also holds device secrets and settings for other
    // workspaces. Keep them out of both the destination and its sync queue.
    const localOnly = getLocalOnlyKvNames();
    const workspaceKv = kv.filter(row =>
        !isLocalOnlyKvChange('kv', row.id, row, localOnly) &&
        !row.name.startsWith('workspace.logout.policy.') &&
        !row.id.startsWith('kv:workspace.logout.policy.'));
    const targetTables = [
        targetDb.projects,
        targetDb.threads,
        targetDb.messages,
        targetDb.kv,
        targetDb.attachments,
        targetDb.file_meta,
        targetDb.file_blobs,
        targetDb.file_transfers,
        targetDb.posts,
    ];

    const hashes = new Set(fileMeta.map(row => row.hash));
    const blobs = fileBlobs.filter(row => hashes.has(row.hash));
    const uploads = new Set(blobs.map(row => row.hash));
    const workspaceId = targetDb.name.replace(/^or3-db-/, '');
    const queue = uploads.size ? getStorageTransferQueue() : null;

    async function copyRows<T extends { clock: number; id?: string; hash?: string }>(
        table: Table<T, string>, name: string, rows: T[]
    ) {
        if (!rows.length) return;
        const keys = rows.map(row => name === 'file_meta' ? row.hash! : row.id!);
        const tombstoneIds = keys.map(key => `${name}:${key}`);
        const [existing, tombstones] = await Promise.all([
            table.bulkGet(keys), targetDb.tombstones.bulkGet(tombstoneIds),
        ]);
        const values = rows.map((row, index) => ({
            ...row,
            clock: nextSyncClock(Math.max((row as { clock?: number }).clock ?? 0, existing[index]?.clock ?? 0, tombstones[index]?.clock ?? 0)),
        }));
        await table.bulkPut(values);
        await targetDb.tombstones.bulkDelete(tombstoneIds.filter((_, i) => !!tombstones[i]));
    }

    // The workspace manager is normally mounted while the sync engine is
    // running, but make capture explicit so imports cannot silently remain
    // local-only if plugin startup order changes.
    getHookBridge(targetDb).start();

    await targetDb.transaction(
        'rw',
        [...targetTables, targetDb.pending_ops, targetDb.tombstones, targetDb.sync_state],
        async () => {
            assertCurrent();
            await invalidateFirstBindEligibility(targetDb);
            await copyRows(targetDb.projects, 'projects', projects);
            await copyRows(targetDb.threads, 'threads', threads);
            await copyRows(targetDb.messages, 'messages', messages);
            for (const row of workspaceKv) {
                const match = await targetDb.kv.where('name').equals(row.name).first();
                if (match) row.id = match.id;
                else if (await targetDb.kv.get(row.id)) throw new Error('Legacy setting ID belongs to a different setting.');
            }
            await copyRows(targetDb.kv, 'kv', workspaceKv);
            await copyRows(targetDb.attachments, 'attachments', attachments);
            const destinationFiles = await targetDb.file_meta.bulkGet(fileMeta.map(row => row.hash));
            for (const [index, row] of fileMeta.entries()) {
                const existing = destinationFiles[index];
                delete row.storage_id;
                delete row.storage_provider_id;
                if (existing && !existing.deleted && existing.hash === row.hash && existing.storage_id && existing.storage_provider_id) {
                    row.storage_id = existing.storage_id;
                    row.storage_provider_id = existing.storage_provider_id;
                }
            }
            await copyRows(targetDb.file_meta, 'file_meta', fileMeta);
            if (blobs.length) await targetDb.file_blobs.bulkPut(blobs);
            for (const { hash, storage_id } of fileMeta) {
                if (storage_id || !uploads.has(hash)) continue;
                if (queue) {
                    await queue.enqueue(hash, 'upload', { db: targetDb, workspaceId, accountId, assertLocalUpload: assertCurrent });
                    continue;
                }
                // No provider is running yet. Persist the intent for its next startup.
                const pending = await targetDb.file_transfers.where('[hash+direction]').equals([hash, 'upload'])
                    .filter(row => row.workspace_id === workspaceId && row.account_id === accountId && row.state !== 'done' && row.state !== 'failed').first();
                if (pending) continue;
                const now = Math.floor(Date.now() / 1000);
                await targetDb.file_transfers.add({
                    id: createRuntimeUuid(), hash, workspace_id: workspaceId, account_id: accountId, direction: 'upload',
                    state: 'queued', bytes_total: 0, bytes_done: 0, attempts: 0, consecutive_deferrals: 0,
                    retry_at: 0, created_at: now, updated_at: now,
                });
            }
            await copyRows(targetDb.posts, 'posts', posts);
            // Throwing inside the transaction rolls back rows and outbox together.
            assertCurrent();
        }
    );

    return {
        threads: threads.length,
        messages: messages.length,
        projects: projects.length,
    };
}

export function useWorkspaceLegacyImport(baseDb: Or3DB, sessionData: Readonly<Ref<SessionPayload | null>>) {
    const generation = ref(getWorkspaceGeneration());
    const unsubscribe = subscribeActiveWorkspaceDb(event => { generation.value = event.generation; });
    let disposed = false;
    onScopeDispose(() => { disposed = true; unsubscribe(); });

    const destination = computed(() => {
        const payload = sessionData.value;
        const session = payload?.session;
        const workspace = session?.workspace;
        const accountId = session?.user?.id;
        if (!payload?.appAccessAllowed || !session?.authenticated || !accountId || !workspace?.id ||
            (session.role !== 'owner' && session.role !== 'editor') ||
            generation.value !== getWorkspaceGeneration() || workspace.id !== getActiveWorkspaceId()) return null;
        return { ...workspace, accountId, generation: generation.value, db: getDb(), role: session.role,
            authorizationRevision: session.authorizationRevision };
    });
    const legacyStats = ref<LegacyStats>({
        threads: 0,
        messages: 0,
        projects: 0,
    });

    const legacyHasData = computed(
        () =>
            legacyStats.value.threads > 0 ||
            legacyStats.value.messages > 0 ||
            legacyStats.value.projects > 0
    );

    async function loadLegacyStats() {
        try {
            legacyStats.value = {
                threads: await baseDb.threads.count(),
                messages: await baseDb.messages.count(),
                projects: await baseDb.projects.count(),
            };
        } catch {
            legacyStats.value = { threads: 0, messages: 0, projects: 0 };
        }
    }

    async function importLocalData(
        target: NonNullable<typeof destination.value>,
        accountCurrent: () => boolean = () => true,
    ) {
        const assertCurrent = () => {
            const current = destination.value;
            const expiresAt = sessionData.value?.session?.expiresAt;
            if (disposed || !accountCurrent() || !current || current.accountId !== target.accountId || current.id !== target.id ||
                current.role !== target.role || current.authorizationRevision !== target.authorizationRevision ||
                getWorkspaceGeneration() !== target.generation || getDb() !== target.db ||
                getActiveWorkspaceId() !== target.id || !canUseOfflineWorkspaceDb(target.id, target.accountId) ||
                (expiresAt && Date.parse(expiresAt) <= Date.now())) {
                throw new Error('Workspace access changed. Check your active workspace and try again.');
            }
        };
        assertCurrent();
        await copyLegacyWorkspaceData(baseDb, target.db, assertCurrent, target.accountId);
    }

    return {
        destination,
        legacyStats,
        legacyHasData,
        loadLegacyStats,
        importLocalData,
    };
}
