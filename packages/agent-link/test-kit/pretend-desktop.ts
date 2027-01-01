/** The Mac app's bridge without a Mac app. Put it on `window` under `DESKTOP_BRIDGE_KEY`. */
import { isDesktopSettingsChange, type DesktopBridge, type DesktopNotification, type DesktopSettings, type ServerRequest, type ServerStatus, type WorkspaceLook } from '../src/contract/index.ts';
import type { PretendConnector } from './pretend-connector.ts';

export interface PretendDesktop extends DesktopBridge {
    /** What the shell was asked to do. */
    readonly opened: string[];
    readonly notified: DesktopNotification[];
    /** What the server screens asked for, and what each address answers. Unknown addresses can't be reached. */
    readonly asked: ServerRequest[];
    readonly servers: Map<string, Omit<ServerStatus, 'origin' | 'inUse'>>;
    /** The workspace in use can't be shown. */
    setProblem(problem: ServerStatus['problem']): void;
    /** The server's page changed how it looks. Null when no server is in use. */
    setLook(next: WorkspaceLook | null): void;
    /** Ends every event stream, as a connector crash would. */
    crash(): void;
}
export function pretendDesktop(connector: PretendConnector): PretendDesktop {
    let settings: DesktopSettings = {
        quickChat: false, quickChatKey: 'option-space', agentNotifications: false, notificationDetails: false, replyNotifications: 'long',
        startAtLogin: false, keepAwake: true, automaticUpdates: true, siteOrigin: 'https://or3.example', provider: 'iroh', appVersion: '0.0.0-pretend',
    };
    const asked: ServerRequest[] = [];
    const servers: PretendDesktop['servers'] = new Map([[settings.siteOrigin, { name: 'OR3', old: false }]]);
    let inUse = false;
    let problem: ServerStatus['problem'];
    const about = (origin: string): ServerStatus => ({ origin, inUse, ...(servers.get(origin) ?? { old: false, problem: 'unreachable' }) });
    let look: WorkspaceLook | null = null;
    const looking = new Set<(look: WorkspaceLook | null) => void>();
    const streams = new Set<() => void>();
    const opened: string[] = [];
    const notified: DesktopNotification[] = [];
    return {
        version: 1,
        opened,
        notified,
        asked,
        servers,
        setProblem(next) {
            problem = next;
        },
        setLook(next) {
            look = next;
            for (const listener of looking) listener(look);
        },
        look(listener) {
            looking.add(listener);
            queueMicrotask(() => { if (looking.has(listener)) listener(look); });
            return () => { looking.delete(listener); };
        },
        async server(request = { action: 'status' }) {
            asked.push(request);
            const { siteOrigin } = settings;
            switch (request.action) {
                case 'check':
                case 'signIn': {
                    const text = request.address ?? siteOrigin;
                    const origin = URL.parse(text.includes('://') ? text : `https://${text}`)?.origin;
                    if (!origin) return { origin: '', inUse, old: false, problem: 'address' };
                    const found = about(origin);
                    if (request.action === 'check' || found.problem) return found;
                    settings = { ...settings, siteOrigin: origin };
                    inUse = true;
                    problem = undefined;
                    return about(origin);
                }
                case 'open':
                    // There is no workspace here to open it in.
                    if (request.threadId) throw new Error('OR3 couldn’t do that.');
                    problem = undefined;
                    break;
                case 'forget':
                    inUse = false;
                    break;
            }
            return { ...about(settings.siteOrigin), ...(problem && { problem }) };
        },
        async request(request, signal) {
            signal?.throwIfAborted();
            const answer = connector.request(request);
            if (!signal) return answer;
            return Promise.race([answer, new Promise<never>((_resolve, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }))]);
        },
        events(after, listener, ended) {
            let open = true;
            const stop = connector.subscribe(after, (item) => queueMicrotask(() => {
                if (open) listener(item);
            }));
            const finish = () => {
                open = false;
                streams.delete(crash);
                stop();
            };
            const crash = () => {
                finish();
                ended();
            };
            streams.add(crash);
            return finish;
        },
        async openLink(url) {
            if (new URL(url).protocol !== 'https:') throw new Error('Only https links open.');
            opened.push(url);
        },
        async openRouter() {
            return 'pretend-code';
        },
        async notify(notification) {
            notified.push(notification);
        },
        async settings(change) {
            if (change !== undefined) {
                if (!isDesktopSettingsChange(change)) throw new Error('Not a setting.');
                settings = { ...settings, ...change };
            }
            return { ...settings };
        },
        crash() {
            for (const end of [...streams]) end();
        },
    };
}
