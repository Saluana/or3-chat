# Notification Center

The OR3 Notification Center provides real-time, in-app notifications for AI completions, system warnings, and custom plugin events. It works offline-first and syncs across devices when OR3 Cloud is enabled.

A background-job tracker keeps its known originating account when callers reuse
the job identifier. A request from another account does not replace that owner
or its tracker metadata. Same-account reuse and filling a previously unknown
account remain supported.

Detached completion checks the originating workspace's thread mute settings.
An identically named thread in the active workspace has independent preferences.
Mute and unmute writes retain the workspace database and user key captured when
the operation starts, including when a workspace switch occurs during storage.
Same-account completions can still notify after switching workspaces; older
trackers without an origin DB retain the active-workspace lookup fallback.

Detached chat completions cannot deliver their error details or navigation actions
to a different authenticated account, including an account change during the
asynchronous mute lookup. Switching workspaces within the same account retains
completion notifications. When no session is available, the existing tracker-user
fallback remains available.

---

## Overview

### What You Get

- **AI Streaming Notifications** - Alerts when background AI responses complete
- **Sync Error Warnings** - Warnings when a local sync operation fails permanently
- **System Warnings** - Errors and important system events
- **Plugin Events** - Custom notifications from plugins and workflows

### Key Features

| Feature | Description |
|---------|-------------|
| **Local-First** | Works offline, stores data in IndexedDB |
| **Cross-Device Sync** | Notifications sync across all your devices (with OR3 Cloud) |
| **Zero Configuration** | Works immediately in both static and SSR builds |
| **Extensible** | Create custom notifications via hooks or composables |

---

## User Guide

### Using the Notification Center

1. **Bell Icon** - Look for the bell (🔔) in the sidebar
2. **Unread Badge** - Shows the unread count, capped at `9+` (the tooltip shows up to `99+`)
3. **Click to Open** - Opens the notification panel
4. **One Row per Chat** - Chat notifications are grouped under the chat's current title, with a reply count and a preview of the newest reply; a deleted chat shows as "Deleted chat"
5. **Click Notification** - Marks the row read (every notification for that chat) and navigates (if applicable)
6. **Opening a Chat** - Showing a chat in any pane, or returning to a tab where it is open, marks that chat's notifications read
7. **Bulk Actions** - "Mark all as read" or "Clear all" buttons

### Notification Types

| Type | Icon | Description |
|------|------|-------------|
| `ai.message.received` | 🤖 | AI response is ready |
| `sync.conflict` | 🔄 | Reserved type; conflicts are resolved silently and never create notifications |
| `system.warning` | ⚠️ | System error or warning |
| `custom.*` | 🔌 | Plugin-specific notifications |

### Sync Conflict Notifications

Conflicts do **not** create notifications. When OR3 Cloud resolves a conflict
across devices using Last-Write-Wins, it only emits a development log through
the `sync.conflict:action:detected` hook. Nothing appears in the Notification
Center, so there is no notification storm during initial sync or after a cursor
reset.

The only sync-related notification is the sync error warning: a
`system.warning` created when a local operation fails permanently. Those
warnings are suppressed during bootstrap and rescan, deduplicated within a
15-second window per record and message, and burst-limited (more than 5 in 10
seconds starts a 60-second cooldown).

---

## Source extension guide

These private imports are for application source and trusted source extensions. Installable packages must use the [SDK](/documentation/plugins/plugin-sdk) and its supported runtime/permission surfaces.

### Creating Notifications

#### Method 1: Via Composable (Recommended)

```typescript
import { useNotifications } from '~/composables/notifications';

const { push } = useNotifications();

await push({
    type: 'custom.event',
    title: 'Custom Event',
    body: 'Something important happened!',
    threadId: 'optional-thread-id',
    actions: [
        {
            id: 'action-1',
            label: 'View Details',
            kind: 'navigate',
            target: { route: '/custom-page' },
        },
    ],
});
```

#### Method 2: Via Hook (Event-Driven)

```typescript
import { useHooks } from '~/core/hooks/useHooks';

const hooks = useHooks();

await hooks.doAction('notify:action:push', {
    type: 'workflow.completed',
    title: 'Workflow Complete',
    body: 'Your workflow finished successfully.',
});
```

#### Method 3: System Warnings

```typescript
import { emitSystemNotification } from '~/plugins/notification-listeners.client';

await emitSystemNotification({
    title: 'Custom Warning',
    body: 'Something needs attention.',
    threadId: 'optional-thread-id',
});
```

### Filtering Notifications

Block or modify notifications before storage:

```typescript
import { useHooks } from '~/core/hooks/useHooks';

const hooks = useHooks();

hooks.addFilter('notify:filter:before_store', (notification, context) => {
    if (!notification) return false; // A previous filter may have vetoed it.
    // Block spam notifications
    if (notification.title.includes('SPAM')) {
        return false; // Reject
    }
    
    // Modify notification
    if (notification.type === 'custom.event') {
        return {
            ...notification,
            title: `[Custom] ${notification.title}`,
        };
    }
    
    // Allow unchanged
    return notification;
});
```

### Reacting to Events

```typescript
import { useHooks } from '~/core/hooks/useHooks';

const hooks = useHooks();

// Observe a request to create a notification (not proof of storage)
hooks.addAction('notify:action:push', (payload) => {
    console.log('Notification requested:', payload);
    // Filters may still veto storage.
});

// When notification is marked read
hooks.addAction('notify:action:read', ({ id, readAt }) => {
    console.log('Notification read:', id);
});

// When all notifications cleared
hooks.addAction('notify:action:cleared', ({ count }) => {
    console.log(`Cleared ${count} notifications`);
});
```

---

## Architecture

### Data Flow

```
Event Source → Hook Engine → Plugin Listener → NotificationService → Dexie → UI
```

1. **Event Source** emits a hook action (e.g., `notify:action:push` from a background job completion)
2. **Hook Engine** routes to registered listeners
3. **Plugin Listener** converts to notification payload
4. **NotificationService** applies filters and stores
5. **Dexie** persists to IndexedDB
6. **UI** updates via live query

### Background Job Notifications

Notifications for detached background chat jobs follow strict creation rules:

- A visible tab with in-app subscribers suppresses local completion alerts.
  A hidden tab or a tracker without subscribers can notify, provided the thread
  is not muted.
- Muting is stored in Dexie `kv` under `notification_muted_threads`
  (scoped per user as `notification_muted_threads:<userId>` with a legacy
  unscoped fallback).
- Local completion alerts use the originating user and job identity, so
  simultaneous or reattached trackers do not create another local row for the
  same job. Clearing an alert does not cause it to reappear on reconnect while
  its deleted row remains available.
- When server-side notifications are preferred and the tracker has no subscribers, the client skips its local alert. The **server** emits one only when no SSE viewers are connected to that instance (`hasJobViewers(jobId)`).
- Viewer tracking is process-local. In multi-instance deployments, a user
  watching on another server is not seen, so server notifications can still
  fire.

### Cross-Device Sync

When OR3 Cloud is enabled:

```
Device 1 → Dexie → selected sync backend → Device 2
```

- Notifications sync automatically
- Read status syncs across devices
- Conflicts resolved via Last-Write-Wins

### Components

| Component | Location | Purpose |
|-----------|----------|---------|
| `NotificationService` | `app/core/notifications/notification-service.ts` | Core CRUD logic |
| `useNotifications` | `app/composables/notifications/useNotifications.ts` | Reactive composable |
| `NotificationBell` | `app/components/notifications/NotificationBell.vue` | Bell icon + badge |
| `NotificationPanel` | `app/components/notifications/NotificationPanel.vue` | Notification list |
| `NotificationItem` | `app/components/notifications/NotificationItem.vue` | Single notification |

---

## Configuration

Local notifications need no Cloud configuration and work in static builds. Cross-device delivery requires an authenticated workspace with sync enabled and its selected backend configured. See [Set up Cloud](/documentation/cloud/setup) and [configuration](/documentation/cloud/configure). `OR3_CLOUD_ENABLED` is not a supported master switch.

Notification queries are scoped to the resolved internal user ID. A row in Dexie is not proof that it belongs in the active user's panel. Use the same `resolveNotificationUserId(session)` scope when creating and querying notifications.

## Troubleshooting

Use the central [notification diagnostics](/documentation/cloud/troubleshooting#notification-issues)
for missing, duplicate, or unsynced rows, and [sync warning diagnostics](/documentation/cloud/troubleshooting#too-many-conflict-notifications)
for repeated warnings. Background completion suppression is defined
[above](/documentation/cloud/notifications#background-job-notifications).

Logs use `[useNotifications]`, `[NotificationService]`, and `[notify]`.
There is no `debug:notifications` localStorage flag.

## API Reference

### NotificationCreatePayload

Import the source contract from `~/core/hooks/hook-types`. Creation generates a new UUID; deduplicate repeated source events before emitting a push request.

```typescript
interface NotificationCreatePayload {
    type: string;           // Notification type (e.g., 'custom.event')
    title: string;          // Short title
    body?: string;          // Detailed message
    threadId?: string;      // Associated thread
    documentId?: string;    // Associated document
    actions?: NotificationAction[];  // Action buttons
}
```

### NotificationAction

```typescript
interface NotificationAction {
    id: string;
    label: string;
    kind: 'navigate' | 'callback';
    target?: { route?: string; threadId?: string };
    data?: unknown;
}
```

### useNotifications Return Value

```typescript
{
    notifications: Ref<Notification[]>,  // All notifications
    unreadCount: Ref<number>,            // Unread count
    loading: Ref<boolean>,               // Loading state
    markRead: (id: string) => Promise<void>,
    markThreadRead: (threadId: string) => Promise<void>,
    markAllRead: () => Promise<void>,
    clearAll: () => Promise<number>,
    push: (payload) => Promise<void>,
    isThreadMuted: (threadId: string) => boolean,
    muteThread: (threadId: string) => Promise<void>,
    unmuteThread: (threadId: string) => Promise<void>,
}
```

---

## Related

- [Sync Layer](/documentation/cloud/sync-layer) - How data synchronization works
- [Auth System](/documentation/cloud/auth-system) - Authentication architecture
- [Hooks](/documentation/hooks/overview) - Hook system documentation
- [Troubleshooting](/documentation/cloud/troubleshooting) - Common issues and solutions

A completion that begins under an authenticated account is also discarded if logout clears that identity while its mute settings are being read. Delivery that starts with no available session keeps the existing tracker-scoped fallback for local and unavailable-session operation.
