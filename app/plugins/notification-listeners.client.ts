import { errorDiagnostics, presentError } from '~~/shared/errors';
/**
 * Notification Listeners Plugin
 * 
 * Sets up listeners for system events that should create notifications:
 * - Sync conflicts (from conflict-resolver)
 * - System warnings and errors
 * 
 * Phase 5: Event Source Integration (Tasks 12 & 13)
 */

import { defineNuxtPlugin } from '#app';
import { useRuntimeConfig } from '#imports';
import { useHooks } from '~/core/hooks/useHooks';
import { NotificationService } from '~/core/notifications/notification-service';
import { resolveNotificationUserId } from '~/core/notifications/notification-user';
import { getActiveWorkspaceId, getDb, getWorkspaceGeneration } from '~/db/client';
import { newId } from '~/db/util';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import type { NotificationAction, SyncScopePayload } from '~~/shared/hooks/hook-domain-types';

/**
 * Create a notification for system warnings and errors
 * Task 13.2: Helper function for system notification emission
 */
function isClientRuntime(): boolean {
    const override = (globalThis as { __OR3_TEST_CLIENT?: boolean })
        ?.__OR3_TEST_CLIENT;
    if (typeof override === 'boolean') return override;
    return Boolean(import.meta.client);
}

export async function emitSystemNotification(payload: {
    title: string;
    body: string;
    threadId?: string;
    documentId?: string;
    actions?: NotificationAction[];
}): Promise<void> {
    if (!isClientRuntime()) return;
    
    const runtimeConfig = useRuntimeConfig();
    const sessionContext =
        runtimeConfig.public?.ssrAuthEnabled === true
            ? useSessionContext()
            : null;
    const hooks = useHooks();
    const userId = resolveNotificationUserId(
        sessionContext?.data.value?.session
    );
    const service = new NotificationService(getDb(), hooks, userId);
    await service.create({
        type: 'system.warning',
        title: payload.title,
        body: payload.body,
        threadId: payload.threadId,
        documentId: payload.documentId,
        actions: payload.actions,
    });
}

export default defineNuxtPlugin(() => {
    if (!isClientRuntime()) return;
    
    const runtimeConfig = useRuntimeConfig();
    const sessionContext =
        runtimeConfig.public?.ssrAuthEnabled === true
            ? useSessionContext()
            : null;
    const hooks = useHooks();
    const getNotificationUserId = () =>
        resolveNotificationUserId(sessionContext?.data.value?.session);
    // The Workspaces dashboard registers its Sync status page under the same conditions.
    const syncRecoveryAvailable =
        runtimeConfig.public?.ssrAuthEnabled === true &&
        (runtimeConfig.public.sync as { enabled?: boolean } | undefined)?.enabled === true;
    const errorDedupe = new Map<string, number>();
    const streamDedupe = new Map<string, number>();
    const DEDUPE_WINDOW_MS = 15_000;

    const SYNC_WARNING_WINDOW_MS = 30_000;

    // Scans may overlap or nest. A failed or cancelled scan ends without a
    // success notification, and must only release its own scope's mute.
    const scans = new Map<string, number>();
    // Older scopes lack a principal. Remember the account at start even if
    // the session has switched by the time the manager emits the end event.
    const owners = new WeakMap<SyncScopePayload, string>();
    const scanKey = (scope: SyncScopePayload) =>
        JSON.stringify([scope.workspaceId, scope.principalId ?? owners.get(scope) ?? getNotificationUserId()]);
    function beginScan({ scope }: { scope: SyncScopePayload }) {
        const key = scanKey(scope);
        if (!scope.principalId && !owners.has(scope)) owners.set(scope, getNotificationUserId());
        scans.set(key, (scans.get(key) ?? 0) + 1);
    }
    function endScan({ scope }: { scope: SyncScopePayload }) {
        const key = scanKey(scope);
        const remaining = (scans.get(key) ?? 0) - 1;
        if (remaining > 0) scans.set(key, remaining);
        else {
            scans.delete(key);
            owners.delete(scope);
        }
    }
    hooks.addAction('sync.bootstrap:action:start', beginScan);
    hooks.addAction('sync.bootstrap:action:end', endScan);
    hooks.addAction('sync.rescan:action:starting', beginScan);
    hooks.addAction('sync.rescan:action:end', endScan);

    function isThreadOpen(threadId?: string): boolean {
        if (!threadId) return false;
        const api = getGlobalMultiPaneApi();
        const panes = api?.panes?.value;
        if (!Array.isArray(panes)) return false;
        return panes.some(
            (pane) => pane?.mode === 'chat' && pane?.threadId === threadId
        );
    }

    // A chat's notifications are stale once the user is looking at that chat.
    async function markThreadNotificationsRead(threadId: string): Promise<void> {
        try {
            await new NotificationService(getDb(), hooks, getNotificationUserId())
                .markThreadRead(threadId);
        } catch (err) {
            console.error('[notification-listeners] Failed to mark chat notifications read:', err);
        }
    }

    hooks.addAction('ui.pane.thread:action:changed', (payload) => {
        if (!payload?.newThreadId || document.visibilityState === 'hidden') return;
        void markThreadNotificationsRead(payload.newThreadId);
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        const panes = getGlobalMultiPaneApi()?.panes?.value;
        if (!Array.isArray(panes)) return;
        for (const pane of panes) {
            if (pane?.mode === 'chat' && pane.threadId) {
                void markThreadNotificationsRead(pane.threadId);
            }
        }
    });

    function shouldDedupe(key: string): boolean {
        const now = Date.now();
        const lastSeen = streamDedupe.get(key);
        if (lastSeen && now - lastSeen < DEDUPE_WINDOW_MS) return true;
        streamDedupe.set(key, now);
        return false;
    }
    
    // Sync conflicts are not user-facing; keep dev-only logging for observability
    hooks.addAction('sync.conflict:action:detected', async (conflict) => {
        if (!import.meta.dev) return;
        const { tableName, local, remote, winner } = conflict;
        const localClock = (local as { clock?: number })?.clock;
        const remoteClock = (remote as { clock?: number })?.clock;
        console.debug('[notify] sync.conflict:detected', {
            tableName,
            winner,
            localClock,
            remoteClock,
        });
    });

    // Handle permanent sync errors with dedupe + noise filtering
    hooks.addAction('sync.error:action', async ({ op, error, permanent }) => {
        try {
            if (!permanent) return;

            if (op.tableName === 'notifications' || op.tableName === 'pending_ops') {
                return;
            }
            
            const presentation = presentError(error, { source: 'sync', fallbackMessage: 'This change could not be synced. Check your connection or workspace access.' });
            const message = presentation.message;
            const db = getDb();
            const workspaceId = getActiveWorkspaceId();
            const generation = getWorkspaceGeneration();
            const userId = getNotificationUserId();
            if (scans.has(scanKey({ workspaceId: workspaceId ?? 'local', principalId: userId }))) return;
            const isCurrent = () => {
                const session = sessionContext?.data.value?.session;
                return getDb() === db && generation === getWorkspaceGeneration() &&
                    getActiveWorkspaceId() === workspaceId && getNotificationUserId() === userId &&
                    (!syncRecoveryAvailable || (!!workspaceId && session?.authenticated === true &&
                        session.user?.id === userId && session.workspace?.id === workspaceId &&
                        'accountId' in op && op.accountId === userId));
            };
            if (!isCurrent()) return;

            // One server refusal can affect hundreds of rows. Preserve the
            // per-row diagnostics in Sync status and notify once per cause.
            const { code, status } = errorDiagnostics(error, { source: 'sync' });
            const errorKey = JSON.stringify([workspaceId, userId, code, status]);
            const now = Date.now();
            for (const [key, seen] of errorDedupe) {
                if (now - seen >= SYNC_WARNING_WINDOW_MS || now < seen) errorDedupe.delete(key);
            }
            if (errorDedupe.has(errorKey)) return;
            errorDedupe.set(errorKey, now);
            const bucket = Math.floor(now / SYNC_WARNING_WINDOW_MS);
            await new NotificationService(db, hooks, userId).create({
                type: 'system.warning',
                title: presentation.title,
                body: message,
                actions: syncRecoveryAvailable ? [{
                    id: newId(),
                    label: 'Review sync',
                    kind: 'navigate',
                    target: { route: '/chat?dashboard=workspaces&page=sync' },
                    data: { workspaceId: workspaceId ?? 'local' },
                }] : undefined,
            }, { idempotencyKey: `sync-warning:${bucket}:${errorKey}`, isCurrent });
        } catch (err) {
            if (import.meta.dev) console.debug('[notification-listeners] Could not store sync warning', errorDiagnostics(err));
        }
    });
    
    // Listen for storage failures if such hooks exist
    hooks.addAction('storage:action:error', async (error) => {
        try {
            const presentation = presentError(error, { source: 'storage', code: 'ERR_STORAGE_PROVIDER_ERROR' });
            await emitSystemNotification({ title: presentation.title, body: presentation.message });
        } catch (err) {
            console.error('[notification-listeners] Failed to create storage error notification:', err);
        }
    });

    // AI stream completion notifications (only when thread is not open)
    hooks.addAction('ai.chat.stream:action:complete', async (payload) => {
        try {
            if (!payload?.threadId) return;
            if (isThreadOpen(payload.threadId)) return;
            const dedupeKey = `complete:${payload.streamId || payload.assistantId}`;
            if (shouldDedupe(dedupeKey)) return;

            const service = new NotificationService(
                getDb(),
                hooks,
                getNotificationUserId()
            );
            const created = await service.create({
                type: 'ai.message.received',
                title: 'AI response ready',
                body: 'Your background response is ready.',
                threadId: payload.threadId,
                actions: [
                    {
                        id: newId(),
                        label: 'Open chat',
                        kind: 'navigate',
                        target: { threadId: payload.threadId },
                        data: { messageId: payload.assistantId },
                    },
                ],
            });
        } catch (err) {
            console.error('[notification-listeners] Failed to create AI completion notification:', err);
        }
    });

    // AI stream error notifications (skip aborts)
    hooks.addAction('ai.chat.stream:action:error', async (payload) => {
        try {
            if (!payload?.threadId) return;
            if (payload.aborted) return;
            if (isThreadOpen(payload.threadId)) return;
            const dedupeKey = `error:${payload.streamId || payload.threadId}`;
            if (shouldDedupe(dedupeKey)) return;

            const service = new NotificationService(
                getDb(),
                hooks,
                getNotificationUserId()
            );
            await service.create({
                type: 'system.warning',
                title: presentError(payload.error, { code: 'ERR_STREAM_FAILURE' }).title,
                body: presentError(payload.error, { code: 'ERR_STREAM_FAILURE' }).message,
                threadId: payload.threadId,
            });
        } catch (err) {
            console.error('[notification-listeners] Failed to create AI error notification:', err);
        }
    });
});
