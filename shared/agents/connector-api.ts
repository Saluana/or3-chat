/**
 * What the connector can be asked, whichever way the request travels: the local browser, the Mac app's
 * bridge or a linked device. Every path here needs an entry in `packages/agent-link/src/contract/actions.ts`,
 * which says who may use it. The session, ticket and event-stream paths exist only over local HTTP, where
 * every request carries the session cookie plus `X-OR3-Session` and `X-OR3-CSRF`.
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
    search: (query: string) => `/api/search?q=${id(query)}`,
    /** POST → {catalog} */
    detect: () => '/api/catalog/detect',
    /** POST {lastEventId?} → {ticket, expiresAt}. Single use. */
    eventTicket: () => '/api/events/ticket',
    /** Server-sent events; each message is one journaled AgentEvent. */
    events: (ticket: string) => `/api/events?ticket=${id(ticket)}`,
    /** POST {agentKey, profileId} → {binding} */
    bindings: () => '/api/bindings',
    /** PATCH {displayName} or {bird: BirdChoice} → {binding}. DELETE to disconnect. */
    binding: (bindingId: string) => `/api/bindings/${id(bindingId)}`,
    pendingHatch: (bindingId: string, birdId: string) =>
        `/api/bindings/${id(bindingId)}/pending-hatch/${id(birdId)}`,
    birdImage: (bindingId: string, birdId: string, part: 'portrait' | 'poses') =>
        `/api/bindings/${id(bindingId)}/birds/${id(birdId)}/${part}`,
    openApp: (bindingId: string) => `/api/bindings/${id(bindingId)}/open-app`,
    pause: (bindingId: string) => `/api/bindings/${id(bindingId)}/pause`,
    resume: (bindingId: string) => `/api/bindings/${id(bindingId)}/resume`,
    reconnect: (bindingId: string) => `/api/bindings/${id(bindingId)}/reconnect`,
    /** POST {bindingId, title?} → {thread} */
    threads: () => '/api/threads',
    /** POST {agentKey, profileId} → {ok}. Answers when the agent's own browser sign-in ends; aborting cancels it. */
    signIn: () => '/api/sign-in',
    /**
     * PATCH {markRead?, viewed?, muted?} or {title} → {thread};
     * DELETE {hostGeneration, bindingGeneration, deleteAgentCopy?} → {ok}
     */
    thread: (threadId: string) => `/api/threads/${id(threadId)}`,
    /** POST 'once' opens the host picker, 'default' resets, 'remember'/'forget' reference the displayed infoSeq. */
    folder: (threadId: string) => `/api/threads/${id(threadId)}/folder`,
    /** GET → {thread, messages, activity, reasoning, turns, approvals, queue, queueRevision}. `after` is the lastEventId of an earlier answer: then only what came later. POST {text, attachments?, idempotencyKey, hostGeneration, bindingGeneration} → {turn} */
    messages: (threadId: string, after = 0) => `/api/threads/${id(threadId)}/messages${after ? `?after=${after}` : ''}`,
    /** GET authenticated, thread-scoped file bytes. */
    media: (threadId: string, mediaId: string) => `/api/threads/${id(threadId)}/media/${id(mediaId)}`,
    /** POST {hostGeneration, bindingGeneration, modelId?, effortId?} → the session's current model and choices. */
    models: (threadId: string) => `/api/threads/${id(threadId)}/models`,
    /** POST {hostGeneration, bindingGeneration, permissionId, confirmed: true} → the same as `models`. Never from a linked device. */
    permission: (threadId: string) => `/api/threads/${id(threadId)}/permission`,
    /** GET → {outcome: 'sent' | 'queued' | 'none', turn?, message?, queue?, queueRevision?}, for a send whose answer was lost. */
    sendOutcome: (threadId: string, idempotencyKey: string) => `/api/threads/${id(threadId)}/sends/${id(idempotencyKey)}`,
    /** POST {hostGeneration, bindingGeneration} → {thread} */
    fork: (threadId: string) => `/api/threads/${id(threadId)}/fork`,
    /** POST {summaryText?} → {thread} */
    freshSession: (threadId: string) => `/api/threads/${id(threadId)}/fresh-session`,
    checkTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/check`,
    acknowledgeTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/acknowledge`,
    /** POST a request ID or the original send key in this thread. Returns {turn} or the held {outcome: 'queued', queue, queueRevision}. */
    cancelTurn: (threadId: string, requestId: string) =>
        `/api/threads/${id(threadId)}/turns/${id(requestId)}/cancel`,
    /**
     * POST {text, attachments?, idempotencyKey, hostGeneration, bindingGeneration} → {outcome: 'sent' | 'queued', message?, queue, queueRevision}.
     * Queues by default. Only steer: true may join a running reply.
     */
    queue: (threadId: string) => `/api/threads/${id(threadId)}/queue`,
    /** GET → {message: {text, attachments}}; DELETE → {message, queue, queueRevision}, for editing. */
    queued: (threadId: string, messageId: string) => `/api/threads/${id(threadId)}/queue/${id(messageId)}`,
    /** Begin editing a waiting row or finish with its edit ID. */
    editQueued: (threadId: string, messageId: string) => `/api/threads/${id(threadId)}/queue/${id(messageId)}/edit`,
    /** Restore the removed message as held, optionally before a sibling. */
    restoreQueued: (threadId: string, messageId: string) => `/api/threads/${id(threadId)}/queue/${id(messageId)}/restore`,
    sendQueued: (threadId: string, messageId: string) => `/api/threads/${id(threadId)}/queue/${id(messageId)}/send`,
    /** POST {optionId, action, target, answers?, hostGeneration, bindingGeneration} → {approval, queue?, queueRevision?} */
    resolveApproval: (approvalId: string) => `/api/approvals/${id(approvalId)}/resolve`,
    /** GET → {devices} */
    devices: () => '/api/devices',
    /** PATCH {agentIds?, approvals?, lockReading?} → {device}; DELETE → {ok} */
    device: (deviceId: string) => `/api/devices/${id(deviceId)}`,
    /** POST → {device}. Clears a block and asks the device for a new PIN. */
    allowDeviceAgain: (deviceId: string) => `/api/devices/${id(deviceId)}/allow-again`,
    /** GET → {link}; POST starts an offer; DELETE ends it. */
    link: () => '/api/link',
    /** GET → {installs}; POST {agentKey} → {install}. The Mac app asks before anything is changed. */
    installs: () => '/api/installs',
    /** DELETE → {installs}. Stops it, or clears a finished line. */
    install: (agentKey: string) => `/api/installs/${id(agentKey)}`,
    stopAllRemote: () => '/api/remote/stop-all',
    /** PATCH {hostRemoteEnabled?, instanceEnabled?, userEnabled?} */
    toggles: () => '/api/host/toggles',
} as const;
