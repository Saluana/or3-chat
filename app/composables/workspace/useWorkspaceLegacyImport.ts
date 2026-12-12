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
        baseDb.projects.toArray(),
        baseDb.threads.toArray(),
        baseDb.messages.toArray(),
        baseDb.kv.toArray(),
        baseDb.attachments.toArray(),
        baseDb.file_meta.toArray(),
        baseDb.file_blobs.toArray(),
        baseDb.posts.toArray(),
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
        targetDb.posts,
    ];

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
            if (projects.length) await targetDb.projects.bulkPut(projects);
            if (threads.length) await targetDb.threads.bulkPut(threads);
            if (messages.length) await targetDb.messages.bulkPut(messages);
            if (workspaceKv.length) await targetDb.kv.bulkPut(workspaceKv);
            if (attachments.length) {
                await targetDb.attachments.bulkPut(attachments);
            }
            if (fileMeta.length) await targetDb.file_meta.bulkPut(fileMeta);
            if (fileBlobs.length) {
                await targetDb.file_blobs.bulkPut(fileBlobs);
            }
            if (posts.length) await targetDb.posts.bulkPut(posts);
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
        await copyLegacyWorkspaceData(baseDb, target.db, assertCurrent);
    }

    return {
        destination,
        legacyStats,
        legacyHasData,
        loadLegacyStats,
        importLocalData,
    };
}
