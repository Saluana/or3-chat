/**
 * Layer 3's one table. Every request to the connector is one of these actions, and an action that is
 * missing is refused. The connector enforces it. Screens use it only to hide what would be refused.
 */
import { isObject } from './check.ts';

export type ActionClass =
    /** Linked. Also unlocked, when "Also lock reading" is on. */
    | 'read'
    /** Linked. Never locked. */
    | 'stop'
    /** Unlocked, and signed with the device's sending key. */
    | 'send'
    /** Approvals on for this device, and a fresh passkey for this exact request. */
    | 'approve'
    /** Never from another device. */
    | 'host';

interface Action {
    method: string;
    /** `:name` stands for one part of the path. */
    path: string;
    class: ActionClass;
    /** Tells apart two actions that share a path. The first match wins. */
    when?: (body: Record<string, unknown>) => boolean;
    /** Only the Mac app's own code may do this, never a page in its window. */
    shellOnly?: true;
}

export const actions = {
    state: { method: 'GET', path: '/api/state', class: 'read' },
    search: { method: 'GET', path: '/api/search', class: 'read' },
    messages: { method: 'GET', path: '/api/threads/:thread/messages', class: 'read' },
    pendingHatch: { method: 'GET', path: '/api/bindings/:binding/pending-hatch/:bird', class: 'host' },
    birdImage: { method: 'GET', path: '/api/bindings/:binding/birds/:bird/:part', class: 'read' },
    media: { method: 'GET', path: '/api/threads/:thread/media/:media', class: 'read' },
    queuedContent: { method: 'GET', path: '/api/threads/:thread/queue/:message', class: 'read' },
    /** What happened to a send whose answer was lost. */
    sendOutcome: { method: 'GET', path: '/api/threads/:thread/sends/:send', class: 'read' },
    renameThread: { method: 'PATCH', path: '/api/threads/:thread', class: 'send', when: (body) => 'title' in body },
    /** Mark as read, mute, and which chat is on screen. */
    viewThread: { method: 'PATCH', path: '/api/threads/:thread', class: 'read' },
    /** Looks up what happened to an earlier message. It never sends it again. */
    checkTurn: { method: 'POST', path: '/api/threads/:thread/turns/:turn/check', class: 'read' },

    cancelTurn: { method: 'POST', path: '/api/threads/:thread/turns/:turn/cancel', class: 'stop' },

    openApp: { method: 'POST', path: '/api/bindings/:binding/open-app', class: 'send' },
    createThread: { method: 'POST', path: '/api/threads', class: 'send' },
    deleteThread: { method: 'DELETE', path: '/api/threads/:thread', class: 'send' },
    sendMessage: { method: 'POST', path: '/api/threads/:thread/messages', class: 'send' },
    freshSession: { method: 'POST', path: '/api/threads/:thread/fresh-session', class: 'send' },
    fork: { method: 'POST', path: '/api/threads/:thread/fork', class: 'send' },
    /** Reading the choices is here too: it may start the agent. */
    permissionByModels: {
        method: 'POST', path: '/api/threads/:thread/models', class: 'host', when: (body) => 'permissionId' in body,
    },
    models: { method: 'POST', path: '/api/threads/:thread/models', class: 'send' },
    acknowledgeTurn: { method: 'POST', path: '/api/threads/:thread/turns/:turn/acknowledge', class: 'send' },
    queueMessage: { method: 'POST', path: '/api/threads/:thread/queue', class: 'send' },
    takeQueued: { method: 'DELETE', path: '/api/threads/:thread/queue/:message', class: 'send' },
    editQueued: { method: 'POST', path: '/api/threads/:thread/queue/:message/edit', class: 'send' },
    restoreQueued: { method: 'POST', path: '/api/threads/:thread/queue/:message/restore', class: 'send' },
    sendQueued: { method: 'POST', path: '/api/threads/:thread/queue/:message/send', class: 'send' },
    /** A question the agent asked. The connector treats it as an approval unless the request really is a question. */
    resolveApproval: { method: 'POST', path: '/api/approvals/:approval/resolve', class: 'approve' },

    permission: { method: 'POST', path: '/api/threads/:thread/permission', class: 'host' },
    folder: { method: 'POST', path: '/api/threads/:thread/folder', class: 'host' },
    detect: { method: 'POST', path: '/api/catalog/detect', class: 'host' },
    signIn: { method: 'POST', path: '/api/sign-in', class: 'host' },
    connect: { method: 'POST', path: '/api/bindings', class: 'host' },
    renameBinding: { method: 'PATCH', path: '/api/bindings/:binding', class: 'host' },
    disconnect: { method: 'DELETE', path: '/api/bindings/:binding', class: 'host' },
    pause: { method: 'POST', path: '/api/bindings/:binding/pause', class: 'host' },
    resume: { method: 'POST', path: '/api/bindings/:binding/resume', class: 'host' },
    reconnect: { method: 'POST', path: '/api/bindings/:binding/reconnect', class: 'host' },
    toggles: { method: 'PATCH', path: '/api/host/toggles', class: 'host' },
    stopAllRemote: { method: 'POST', path: '/api/remote/stop-all', class: 'host' },

    installs: { method: 'GET', path: '/api/installs', class: 'host' },
    install: { method: 'POST', path: '/api/installs', class: 'host' },
    cancelInstall: { method: 'DELETE', path: '/api/installs/:agent', class: 'host' },
    linkStatus: { method: 'GET', path: '/api/link', class: 'host' },
    startLink: { method: 'POST', path: '/api/link', class: 'host' },
    cancelLink: { method: 'DELETE', path: '/api/link', class: 'host' },
    devices: { method: 'GET', path: '/api/devices', class: 'host' },
    changeDevice: { method: 'PATCH', path: '/api/devices/:device', class: 'host' },
    allowDeviceAgain: { method: 'POST', path: '/api/devices/:device/allow-again', class: 'host' },
    removeDevice: { method: 'DELETE', path: '/api/devices/:device', class: 'host' },

    prompts: { method: 'GET', path: '/api/prompts', class: 'host', shellOnly: true },
    answerPrompt: { method: 'POST', path: '/api/prompts/:prompt/answer', class: 'host', shellOnly: true },
} as const satisfies Record<string, Action>;

export type ActionName = keyof typeof actions;
export interface MatchedAction {
    name: ActionName;
    class: ActionClass;
    shellOnly: boolean;
    params: Record<string, string>;
}

const table = (Object.entries(actions) as [ActionName, Action][]).map(([name, action]) => ({
    name, action, parts: action.path.split('/'),
}));

/** Null means unknown, and unknown means refused. `path` may carry a query. */
export function matchAction(method: string, path: string, body?: unknown): MatchedAction | null {
    const parts = path.split('?')[0]!.split('/');
    for (const { name, action, parts: pattern } of table) {
        if (action.method !== method || pattern.length !== parts.length) continue;
        const params: Record<string, string> = {};
        const matches = pattern.every((part, index) => {
            const value = parts[index]!;
            if (!part.startsWith(':')) return part === value;
            params[part.slice(1)] = value;
            return value !== '';
        });
        if (!matches || (action.when && !action.when(isObject(body) ? body : {}))) continue;
        return { name, class: action.class, shellOnly: action.shellOnly === true, params };
    }
    return null;
}
