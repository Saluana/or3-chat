/** The workspace window's end. The Mac app puts a small object on the page, and only on its top frame. */
import { hasShape, isObject } from '../../contract/check.ts';
import { LinkError } from '../../contract/errors.ts';
import type { DeviceProvider, PipeEnd, Route } from '../../contract/provider.ts';
import { localPipe } from './pipe.ts';

export const THIS_MAC_KEY = '__OR3_THIS_MAC__';
export const THIS_MAC_ROUTE: Route = Object.freeze({ provider: 'this-mac', version: 1, data: 'this-mac' });

/** Nothing here can read a setting, answer a dialog or run anything. */
export interface ThisMac {
    readonly version: 1;
    /** Undefined while agents can't be used inside this window. */
    openPipe?(listener: { message(base64: string): void; ended(reason: PipeEnd): void }): {
        send(base64: string): Promise<void>;
        close(): void;
    };
    /** Shows the app's own agent screens. */
    showAgents(): void;
    /** Opens the local picker. The workspace never receives a recipe or permission to save one. */
    showBird?(bindingId: string): void;
    /** Opens the agent's name for editing on the app's own screen. The workspace can't set a name. */
    showRename?(bindingId: string): void;
    /** Only set by the native shell for its own server. */
    readonly managedLocal?: boolean;
    /** Requests owner sign-in locally or browser sign-in elsewhere. */
    signIn?(): void;
    /** What signing in through the browser left for this page. Given once, then null. */
    takeSignIn?(): Promise<{ code: string; verifier: string } | null>;
}
export function findThisMac(scope: object = globalThis): ThisMac | undefined {
    const value = (scope as Record<string, unknown>)[THIS_MAC_KEY];
    return isObject(value) && value.version === 1 && typeof value.showAgents === 'function' ? value as unknown as ThisMac : undefined;
}

export function toBase64(bytes: Uint8Array) {
    let text = '';
    for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    return btoa(text);
}
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

export function createThisMacProvider(mac: ThisMac): DeviceProvider {
    return {
        id: 'this-mac',
        async connect(route, signal) {
            signal.throwIfAborted();
            if (!hasShape(route, {
                provider: (id): id is string => id === 'this-mac', version: (version): version is 1 => version === 1,
                data: (data): data is string => data === THIS_MAC_ROUTE.data,
            }) || !mac.openPipe) throw new LinkError('host_unreachable');
            let line: ReturnType<NonNullable<ThisMac['openPipe']>>;
            const local = localPipe({ send: (frame) => line.send(toBase64(frame)), close: () => line.close() });
            line = mac.openPipe({
                message(base64) {
                    try {
                        local.receive(fromBase64(base64));
                    } catch {
                        local.end('lost');
                        line.close();
                    }
                },
                ended: (reason) => local.end(reason === 'closed' || reason === 'refused' ? reason : 'lost'),
            });
            return local.pipe;
        },
    };
}
