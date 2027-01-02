/**
 * The bridge between the bundled Mac window and its shell. No arbitrary commands or file paths.
 * Finder actions use connector IDs. The shell puts one object under `DESKTOP_BRIDGE_KEY` on `window` before
 * the page's own code runs, so nothing in the app depends on Tauri.
 */
import { hasShape, isBoolean, isCount, isId, isObject, isOneOf, isText } from './check.ts';
import { isRequestPath, type RequestMethod } from './frames.ts';
import { MAX_MESSAGE_BYTES } from './limits.ts';
import type { PipeEnd } from './provider.ts';

export const DESKTOP_BRIDGE_KEY = '__OR3_DESKTOP__';
export const DESKTOP_BRIDGE_VERSION = 1;

export interface DesktopRequest {
    method: RequestMethod;
    path: string;
    body?: unknown;
}
export interface DesktopResponse {
    status: number;
    body: unknown;
}
export interface DesktopNotification {
    title: string;
    body: string;
    /** Opened when the notification is chosen. */
    threadId?: string;
}
export interface DesktopSettings {
    startAtLogin: boolean;
    keepAwake: boolean;
    automaticUpdates: boolean;
    /** Optional for older Mac shells. */
    quickChat?: boolean;
    quickChatKey?: 'option-space' | 'control-shift-space' | 'command-option-shift-a';
    readonly quickChatUnavailable?: boolean;
    agentNotifications?: boolean;
    notificationDetails?: boolean;
    replyNotifications?: 'never' | 'long' | 'always';
    /** Read only. The OR3 server in use. The person changes it by signing in to another. */
    siteOrigin: string;
    provider: 'iroh';
    /** Read only. */
    appVersion: string;
    /** Read only. A version that installs on the next restart. */
    updateReady?: string;
}
export type DesktopSettingsChange =
    Partial<Pick<DesktopSettings, 'startAtLogin' | 'keepAwake' | 'automaticUpdates' | 'provider' | 'quickChat' | 'quickChatKey' | 'agentNotifications' | 'notificationDetails' | 'replyNotifications'>>;

/** Why a server can't be used, or why signing in stopped. */
export const SERVER_PROBLEMS = ['address', 'unreachable', 'insecure', 'not_or3', 'moved', 'cancelled', 'sign_in'] as const;
export type ServerProblem = (typeof SERVER_PROBLEMS)[number];
export type LocalServerAction = 'admin' | 'credentials' | 'copy' | 'backup' | 'restore' | 'stop' | 'start' | 'restart';
export interface ServerStatus {
    /** The address asked about, or the server in use. Empty when what was typed isn't an address. */
    origin: string;
    /** What the server calls itself. Anyone can call theirs OR3, so show the address too. */
    name?: string;
    /** The person's workspace on the server in use is part of this app. */
    inUse: boolean;
    /** This workspace belongs to the server started and managed by this Mac. */
    managedLocal?: boolean;
    localStopped?: boolean;
    /** The Mac app allows workspace agent requests. Older shells omit this flag. */
    workspaceAgents?: boolean;
    /** From before the Mac app. Ordinary chat works, agents don't. */
    old: boolean;
    problem?: ServerProblem;
    /** With `moved`: where it sends people now. */
    movedTo?: string;
}
export type ServerRequest =
    | { action: 'status' }
    /** Is OR3 there? Changes nothing. */
    | { action: 'check'; address?: string }
    /** Opens the normal browser, then shows the workspace. Without an address, the server in use. */
    | { action: 'signIn'; address?: string }
    /** Stops the switch requested by the app's server screen, leaving other browser sessions alone. */
    | { action: 'cancelServer' }
    /** Ends whatever the browser was asked: signing in, or connecting OpenRouter. */
    | { action: 'cancel' }
    /** Shows the workspace. With a chat, rejects unless the workspace could open it. */
    | { action: 'open'; threadId?: string }
    /** Signs out here and deletes what the server kept in this app, after a macOS dialog. */
    | { action: 'forget' };

/** How the server's page looks right now: two names, and never a colour, a style or a script. */
export const LOOK_MODES = [
    'light', 'dark', 'light-high-contrast', 'dark-high-contrast', 'light-medium-contrast', 'dark-medium-contrast',
] as const;
export interface WorkspaceLook {
    mode: (typeof LOOK_MODES)[number];
    /** A theme's name. One this app doesn't have is ignored. */
    theme?: string;
}
export const isWorkspaceLook = (value: unknown): value is WorkspaceLook =>
    hasShape(value, { mode: isOneOf(...LOOK_MODES) }, {
        theme: (name): name is string => typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name),
    });

export type RemoteAccessAction =
    | 'status' | 'enable' | 'disable' | 'private' | 'shared' | 'revoke' | 'pair'
    | 'copy' | 'keepAwake' | 'allowSleep' | 'approve' | 'decline' | 'invite';

/** Only display-safe state is available to the bundled settings window. */
export interface RemoteAccessStatus {
    manageUrl?: string;
    mode: 'off' | 'private' | 'shared';
    state: 'off' | 'authorizing' | 'connecting' | 'ready' | 'unavailable' | 'expired';
    origin?: string;
    devices: { id: string; name: string; hostname?: string }[];
    sharedAvailable: boolean;
    keepAwake: boolean;
    pairing: boolean;
    approval?: { id: string; code: string; name: string };
    problem?: string;
}

export interface DesktopBridge {
    readonly version: typeof DESKTOP_BRIDGE_VERSION;
    /** 1. Call the connector. Rejects only when no answer arrived, so the outcome is unknown. */
    request(request: DesktopRequest, signal?: AbortSignal): Promise<DesktopResponse>;
    /**
     * 2. Listen to events. `ended` runs once when the stream stops for any reason but the returned
     * function, and the page subscribes again.
     */
    events(after: number | undefined, listener: (item: ApiEvent) => void, ended: () => void): () => void;
    /** Show a connector-owned chat folder or Quick Look a saved attachment. Never accepts a path. */
    finder?(item: { threadId: string; mediaId?: string; mimeType?: string }): Promise<void>;
    /** 3. Open an https link in the normal browser. `sent`: a link offer the signed-in workspace posted itself. */
    openLink(url: string): Promise<'sent' | null | undefined | void>;
    /** 4. Show a notification. */
    notify(notification: DesktopNotification): Promise<void>;
    /** Start a stopped connector without taking over from Terminal. */
    retryConnector?(): Promise<void>;
    /** 5. Read the settings, or change some and read them back. */
    settings(change?: DesktopSettingsChange): Promise<DesktopSettings>;
    /** 6. The OR3 server behind the workspace window. The shell asks it, signs in and shows it. */
    server(request?: ServerRequest): Promise<ServerStatus>;
    /** OR3 origins on this Mac. The shell chooses the ports. Older shells only support typing an address. */
    localServers?(): Promise<string[]>;
    /** No paths, credentials or process arguments cross this bridge. */
    localServer?(): Promise<'absent' | 'stopped' | 'running' | 'unavailable'>;
    startLocalServer?(): Promise<ServerStatus>;
    manageLocalServer?(action: LocalServerAction): Promise<'ok' | 'cancelled' | 'failed' | 'rolled-back' | 'restore-restart'>;
    remoteAccess?(action?: RemoteAccessAction, deviceId?: string): Promise<RemoteAccessStatus>;
    /**
     * 7. Connect OpenRouter in the normal browser. The page keeps the PKCE secret. Resolves with the code to
     * exchange, or nothing when the person gave up or started again.
     */
    openRouter(attempt: { challenge: string; state: string }): Promise<string | null | undefined>;
    /**
     * 8. Follow how the page of the server in use looks, so the app's screens over it match. The listener gets
     * what is known now and every change, or null without a server. Older shells don't have it.
     */
    look?(listener: (look: WorkspaceLook | null) => void): () => void;
}

/** What every transport gets from the connector, whichever way it travels. */
export type ApiEvent =
    /** The stream is open. Sent once, before any missed events. */
    | { type: 'ready' }
    /** One journaled agent event. */
    | { type: 'event'; seq: number; event: unknown }
    /** Reload the state. `seq` replaces the last event number when present. */
    | { type: 'reset'; seq?: number }
    | { type: 'deleted'; threadId: string }
    /** An install or a link moved on: read it again. Host screens only. */
    | { type: 'changed'; what: 'installs' | 'link' | 'devices' }
    /** Someone has to answer a dialog. The Mac app's shell only. */
    | { type: 'changed'; what: 'prompts' };
export const isApiEvent = (value: unknown): value is ApiEvent =>
    hasShape(value, { type: isOneOf('ready') }) ||
    hasShape(value, { type: isOneOf('event'), seq: isCount, event: isObject }) ||
    hasShape(value, { type: isOneOf('reset') }, { seq: isCount }) ||
    hasShape(value, { type: isOneOf('deleted'), threadId: isId }) ||
    hasShape(value, { type: isOneOf('changed'), what: isOneOf('installs', 'link', 'devices', 'prompts') });

/**
 * A question only a macOS dialog can answer. The connector writes the text and the shell draws it, so a
 * page can ask for these steps but never confirm them.
 */
export interface HostPrompt {
    id: string;
    kind: 'install' | 'allow_device' | 'device_approvals' | 'replace_pin' | 'take_over'
        /** Let the workspace window use agents. No other device is involved. */
        | 'allow_site'
        /** macOS asks for Touch ID, a watch or the Mac's password. */
        | 'unlock'
        /** The shell shows the action and then asks the same way. */
        | 'approve';
    title: string;
    message: string;
    /** The button that says yes. */
    confirm: string;
    cancel: string;
    /** The address of the page this is about. The shell answers only while that page is in front. */
    origin?: string;
    expiresAt?: number;
}
/** One action an agent wants a yes for, as a dialog shows it. */
export interface ApprovalQuestion { agent: string; action: string; target: string; summary: string; choice: string }
export const isHostPrompt = (value: unknown): value is HostPrompt =>
    hasShape(value, {
        id: isId,
        kind: isOneOf('install', 'allow_device', 'device_approvals', 'replace_pin', 'take_over', 'allow_site', 'unlock', 'approve'),
        title: isText(200),
        message: isText(4000, 0),
        confirm: isText(40),
        cancel: isText(40),
    }, { expiresAt: isCount, origin: isOrigin });

/**
 * The private socket between shell and connector: one JSON object per line, UTF-8, at most
 * `MAX_SOCKET_LINE_BYTES`. The first line from the shell is `hello`, with a one-time key the shell gave
 * the connector when it started it. The shell marks what the page asked for with `from: 'window'`.
 */
export const MAX_SOCKET_LINE_BYTES = 48 * 1024 * 1024;
export type SocketFromShell =
    | { type: 'hello'; version: typeof DESKTOP_BRIDGE_VERSION; key: string }
    | { type: 'request'; id: number; from: 'window' | 'shell'; method: RequestMethod; path: string; body?: unknown }
    | { type: 'abandon'; id: number }
    | { type: 'subscribe'; id: number; from: 'window' | 'shell'; after?: number }
    | { type: 'unsubscribe'; id: number }
    /** The computer is about to sleep, or woke up. */
    | { type: 'power'; state: 'sleeping' | 'awake' }
    /** The OR3 server this Mac uses, and its relay. Without a relay, no other device can be linked. */
    | { type: 'relay'; url?: string; server?: string }
    /** The workspace window wants to talk. `origin` is the page's address, which the shell looked up itself. */
    | { type: 'pipe.open'; id: number; origin: string }
    /** One frame, as base64. See `providers/this-mac/pipe.ts`. */
    | { type: 'pipe.data'; id: number; data: string }
    | { type: 'pipe.close'; id: number; reason: PipeEnd };
export type SocketFromConnector =
    | { type: 'hello'; version: typeof DESKTOP_BRIDGE_VERSION }
    | { type: 'response'; id: number; status: number; body: unknown }
    | { type: 'event'; id: number; item: ApiEvent }
    | { type: 'unsubscribed'; id: number }
    | { type: 'pipe.data'; id: number; data: string }
    | { type: 'pipe.close'; id: number; reason: PipeEnd };

/** The largest pipe frame, one byte more than a message, as base64. */
const MAX_PIPE_TEXT = Math.ceil((MAX_MESSAGE_BYTES + 1) / 3) * 4;
const isMethod = isOneOf('GET', 'POST', 'PATCH', 'DELETE');
const isFrom = isOneOf('window', 'shell');
const isVersion = (value: unknown): value is typeof DESKTOP_BRIDGE_VERSION => value === DESKTOP_BRIDGE_VERSION;
export const isSocketFromShell = (value: unknown): value is SocketFromShell =>
    hasShape(value, { type: isOneOf('hello'), version: isVersion, key: isText(128, 32) }) ||
    hasShape(value, { type: isOneOf('request'), id: isCount, from: isFrom, method: isMethod, path: isRequestPath },
        { body: (_body): _body is unknown => true }) ||
    hasShape(value, { type: isOneOf('abandon', 'unsubscribe'), id: isCount }) ||
    hasShape(value, { type: isOneOf('subscribe'), id: isCount, from: isFrom }, { after: isCount }) ||
    hasShape(value, { type: isOneOf('power'), state: isOneOf('sleeping', 'awake') }) ||
    hasShape(value, { type: isOneOf('relay') }, { url: isText(300), server: isOrigin }) ||
    hasShape(value, { type: isOneOf('pipe.open'), id: isCount, origin: isOrigin }) ||
    hasShape(value, { type: isOneOf('pipe.data'), id: isCount, data: isText(MAX_PIPE_TEXT) }) ||
    hasShape(value, { type: isOneOf('pipe.close'), id: isCount, reason: isOneOf('closed', 'lost', 'refused') });

/** An OR3 server's address: https, or http on this Mac itself. */
export const isOrigin = (value: unknown): value is string => {
    if (typeof value !== 'string' || value.length > 200) return false;
    try {
        const url = new URL(value);
        return url.origin === value && (url.protocol === 'https:' ||
            // A copy of OR3 running on this Mac.
            (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
    } catch {
        return false;
    }
};
export const isDesktopSettingsChange = (value: unknown): value is DesktopSettingsChange =>
    hasShape(value, {}, {
        startAtLogin: isBoolean, keepAwake: isBoolean, automaticUpdates: isBoolean,
        quickChat: isBoolean, agentNotifications: isBoolean, notificationDetails: isBoolean,
        quickChatKey: isOneOf('option-space', 'control-shift-space', 'command-option-shift-a'),
        replyNotifications: isOneOf('never', 'long', 'always'),
        provider: isOneOf('iroh'),
    });

/** The bridge the shell provided, or undefined in an ordinary browser. */
export function findDesktopBridge(scope: object = globalThis): DesktopBridge | undefined {
    const bridge = (scope as Record<string, unknown>)[DESKTOP_BRIDGE_KEY];
    return isObject(bridge) && bridge.version === DESKTOP_BRIDGE_VERSION &&
        ['request', 'events', 'openLink', 'notify', 'settings', 'server', 'openRouter'].every((name) => typeof bridge[name] === 'function')
        ? bridge as unknown as DesktopBridge : undefined;
}
