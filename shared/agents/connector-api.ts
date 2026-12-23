/**
 * Local OR3 Chat uses the connector API directly.
 * After the launch exchange every request, reads included, carries the session
 * cookie plus `X-OR3-Session` and `X-OR3-CSRF`.
 */
const id = encodeURIComponent;

export const SESSION_HEADER = 'X-OR3-Session';
export const CSRF_HEADER = 'X-OR3-CSRF';

export const connectorApi = {
    /** POST {nonce, publicKey?} → {sessionSecret, csrfToken, expiresAt}. The nonce comes from the `#or3-agent=<port>.<nonce>` launch fragment. */
    exchange: () => '/api/local/session/exchange',
    challenge: () => '/api/local/session/challenge',
    resumeSession: () => '/api/local/session/resume',
    /** GET → {expiresAt} */
    session: () => '/api/local/session',
    /** GET → {host, toggles, bindings, pastBindings, threads, pastThreads, needsYou, devices, catalog, lastEventId} */
    state: () => '/api/state',
    /** POST → {catalog} */
    detect: () => '/api/catalog/detect',
    /** POST {lastEventId?} → {ticket, expiresAt}. Single use. */
    eventTicket: () => '/api/events/ticket',
    /** Server-sent events; each message is one journaled AgentEvent. */
    events: (ticket: string) => `/api/events?ticket=${id(ticket)}`,
    /** POST {agentKey, profileId} → {binding} */
    bindings: () => '/api/bindings',
    /** DELETE to disconnect. */
    binding: (bindingId: string) => `/api/bindings/${id(bindingId)}`,
    pause: (bindingId: string) => `/api/bindings/${id(bindingId)}/pause`,
    resume: (bindingId: string) => `/api/bindings/${id(bindingId)}/resume`,
    reconnect: (bindingId: string) => `/api/bindings/${id(bindingId)}/reconnect`,
    /** POST {bindingId, title?} → {thread} */
    threads: () => '/api/threads',
    /** PATCH {markRead?, viewed?, muted?} → {thread} */
    thread: (threadId: string) => `/api/threads/${id(threadId)}`,
    /** GET → {thread, messages, turns, approvals}; POST {text, attachments?, idempotencyKey, hostGeneration, bindingGeneration} → {turn} */
    messages: (threadId: string) => `/api/threads/${id(threadId)}/messages`,
    /** GET authenticated, thread-scoped file bytes. */
    media: (threadId: string, mediaId: string) => `/api/threads/${id(threadId)}/media/${id(mediaId)}`,
    /** POST {hostGeneration, bindingGeneration, modelId?, effortId?, permissionId?, confirmed?} → the session's current model and choices. */
    models: (threadId: string) => `/api/threads/${id(threadId)}/models`,
    /** POST {hostGeneration, bindingGeneration} → {thread} */
    fork: (threadId: string) => `/api/threads/${id(threadId)}/fork`,
    /** POST {summaryText?} → {thread} */
    freshSession: (threadId: string) => `/api/threads/${id(threadId)}/fresh-session`,
    checkTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/check`,
    acknowledgeTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/acknowledge`,
    cancelTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/cancel`,
    /** POST {optionId, action, target, hostGeneration, bindingGeneration} → {approval} */
    resolveApproval: (approvalId: string) => `/api/approvals/${id(approvalId)}/resolve`,
    /** The pairing routes answer 503 until independent transport review finishes. */
    invitations: () => '/api/devices/invitations',
    approveInvitation: (invitationId: string) => `/api/devices/invitations/${id(invitationId)}/approve`,
    device: (deviceId: string) => `/api/devices/${id(deviceId)}`,
    stopAllRemote: () => '/api/remote/stop-all',
    /** PATCH {hostRemoteEnabled?, instanceEnabled?, userEnabled?} */
    toggles: () => '/api/host/toggles',
} as const;
