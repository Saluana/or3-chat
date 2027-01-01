/**
 * Completion-notification policy for detached background chat jobs.
 *
 * This module owns notification suppression and delivery only. Tracker
 * transport and persistence stay in backgroundJobs.ts.
 */
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import type { HookEngine } from '~/core/hooks/hooks';
import type { TypedHookEngine } from '~/core/hooks/typed-hooks';
import { NotificationService } from '~/core/notifications/notification-service';
import { resolveNotificationUserId } from '~/core/notifications/notification-user';
import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { getDb, getActiveWorkspaceId } from '~/db/client';
import { newId } from '~/db/util';
import { getGlobalMultiPaneApi } from '~/utils/multiPaneApi';
import type { BackgroundJobStatus } from '~/utils/chat/openrouterStream';
import type { BackgroundJobTracker } from './types';

export const BACKGROUND_JOB_MUTED_KEY = 'notification_muted_threads';

let cachedNotificationHooks: TypedHookEngine | null = null;

function isClientRuntime(): boolean {
    const override = (globalThis as { __OR3_TEST_CLIENT?: boolean })
        .__OR3_TEST_CLIENT;
    if (typeof override === 'boolean') return override;
    return Boolean(import.meta.client);
}

function resolveNotificationHooks(): TypedHookEngine | null {
    if (cachedNotificationHooks) return cachedNotificationHooks;
    const globalHooks = globalThis as typeof globalThis & {
        __NUXT_HOOKS__?: HookEngine;
    };
    if (!globalHooks.__NUXT_HOOKS__) return null;
    cachedNotificationHooks = createTypedHookEngine(
        globalHooks.__NUXT_HOOKS__
    );
    return cachedNotificationHooks;
}

async function isThreadMuted(
    threadId: string,
    userId?: string,
    originDb?: BackgroundJobTracker['originDb']
): Promise<boolean> {
    if (!isClientRuntime()) return false;
    try {
        const scopedKey =
            userId && userId.length > 0
                ? `${BACKGROUND_JOB_MUTED_KEY}:${userId}`
                : null;
        const db = originDb ?? getDb();
        const kv =
            (scopedKey ? await db.kv.get(scopedKey) : null) ||
            (await db.kv.get(BACKGROUND_JOB_MUTED_KEY));
        if (!kv?.value) return false;
        const parsed: unknown = JSON.parse(kv.value);
        return Array.isArray(parsed) && parsed.includes(threadId);
    } catch {
        return false;
    }
}

export async function emitBackgroundComplete(
    tracker: BackgroundJobTracker,
    status: BackgroundJobStatus
): Promise<void> {
    if (!isClientRuntime() || !tracker.threadId) return;

    const originDb = tracker.originDb ?? (
        !tracker.workspaceId || tracker.workspaceId === (getActiveWorkspaceId() ?? 'local') ? getDb() : undefined
    );
    if (!originDb) return;
    const initialSession = getCachedSessionContext();
    const authenticatedAtStart = Boolean(initialSession?.authenticated && initialSession.user?.id);
    const belongsToCurrentAccount = () => {
        const session = getCachedSessionContext();
        if (!session?.authenticated || !session.user?.id) return !authenticatedAtStart;
        return session.user.id === tracker.userId;
    };
    // The mute read, plugin filters and deduplication can all outlive the
    // current viewer. Check the same policy again just before insertion.
    const shouldNotify = () => {
        if (!belongsToCurrentAccount()) return false;
        if (tracker.subscribers.size) return typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (tracker.preferServerNotifications) return false;
        // A finished row no longer reattaches. Its pane may already have
        // marked this thread read while the notification filter was pending.
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            const sameWorkspace = tracker.workspaceId
                ? tracker.workspaceId === (getActiveWorkspaceId() ?? 'local')
                : originDb === getDb();
            const panes = getGlobalMultiPaneApi()?.panes;
            if (sameWorkspace && panes?.value.some(pane => pane.mode === 'chat' && pane.threadId === tracker.threadId)) return false;
        }
        return true;
    };
    if (!shouldNotify()) return;
    if (await isThreadMuted(tracker.threadId, tracker.userId, originDb)) return;
    if (!shouldNotify()) return;

    const hooks = resolveNotificationHooks();
    if (!hooks) return;

    const isError = status.status === 'error';
    const isAbort = status.status === 'aborted';
    const payload = {
        type:
            isError || isAbort
                ? 'system.warning'
                : 'ai.message.received',
        title: isError
            ? 'AI response failed'
            : isAbort
              ? 'AI response stopped'
              : 'AI response ready',
        body: isError
            ? status.error || 'Background response failed.'
            : isAbort
              ? 'Background response was aborted.'
              : 'Your background response is ready.',
        threadId: tracker.threadId,
        actions: [
            {
                id: newId(),
                label: 'Open chat',
                kind: 'navigate' as const,
                target: { threadId: tracker.threadId },
                data: { messageId: tracker.messageId, workspaceId: tracker.workspaceId ?? getActiveWorkspaceId() ?? 'local' },
            },
        ],
    };

    try {
        // Push listeners belong to the currently active workspace and can
        // rebind while hooks await. Store through the captured service instead;
        // its normal before_store filter still applies.
        const session = getCachedSessionContext();
        const sessionUserId =
            session?.authenticated && session.user?.id ? session.user.id : null;
        const userId =
            sessionUserId ||
            tracker.userId ||
            resolveNotificationUserId(session);
        await new NotificationService(originDb, hooks, userId).create(payload, {
            idempotencyKey: `background-job:${tracker.jobId}`,
            isCurrent: shouldNotify,
        });
    } catch {
        // Notifications are best-effort and must never fail job finalization.
    }
}
