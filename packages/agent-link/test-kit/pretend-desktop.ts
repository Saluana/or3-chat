/** The Mac app's bridge without a Mac app. Put it on `window` under `DESKTOP_BRIDGE_KEY`. */
import { isDesktopSettingsChange, type DesktopBridge, type DesktopNotification, type DesktopSettings } from '../src/contract/index.ts';
import type { PretendConnector } from './pretend-connector.ts';

export interface PretendDesktop extends DesktopBridge {
    /** What the shell was asked to do. */
    readonly opened: string[];
    readonly notified: DesktopNotification[];
    /** Ends every event stream, as a connector crash would. */
    crash(): void;
}
export function pretendDesktop(connector: PretendConnector): PretendDesktop {
    let settings: DesktopSettings = {
        startAtLogin: false, keepAwake: true, automaticUpdates: true, siteOrigin: 'https://or3.example', provider: 'iroh', appVersion: '0.0.0-pretend',
    };
    const streams = new Set<() => void>();
    const opened: string[] = [];
    const notified: DesktopNotification[] = [];
    return {
        version: 1,
        opened,
        notified,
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
